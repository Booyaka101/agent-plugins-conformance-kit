#!/usr/bin/env node
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { formatPassLine, formatVerdictLines, type Fixture, type Verdict } from './diff.js';
import {
  DEFAULT_SPEC_VERSION,
  isSpecVersion,
  loadRules,
  packageRoot,
  SUPPORTED_SPEC_VERSIONS,
  type SpecVersion,
} from './rules.js';
import {
  AdapterError,
  CorpusError,
  GROUPS,
  isDirectory,
  loadCorpus,
  runSuite,
  type RunResult,
} from './runner.js';
import { verifyCorpus } from './verify.js';
import { toJUnitXml } from './junit.js';
import {
  BaselineError,
  assertBaselineSpecVersion,
  compareToBaseline,
  readBaseline,
  writeBaseline,
  type Baseline,
} from './baseline.js';
import type { FixtureGroup } from './diff.js';
import { fuzzAdapters, type AdapterSpec } from './fuzz.js';
import { isPositiveInteger, MAX_TIMEOUT_MS } from './options.js';
import { runRuntimeProbe } from './probe.js';

const version = (createRequire(import.meta.url)('../package.json') as { version: string }).version;

const USAGE = `apconform ${version} - Agent Plugins client conformance suite (spec ${SUPPORTED_SPEC_VERSIONS.join(', ')})

Usage:
  apconform run --adapter <path> [options]
  apconform fuzz --seed <n> [--cases <k>] [--adapters <a,b>] [--out <dir>] [options]
  apconform probe --adapter <path> [--require-launch] [--json <file>]
  apconform list [--spec <version>] [--only <groups>] [--fixture <substring>] [--fixtures <dir>]
  apconform rules [--spec <version>] [--json]
  apconform verify [--spec <version>] [--fixtures <dir>]
  apconform explain <rule-id> [--spec <version>]
  apconform show <fixture-id> [--spec <version>]

Run options:
  --adapter <path>       Executable that takes a plugin directory as argv[2] and prints
                         a load report to stdout. See ADAPTERS.md.
  --adapter-exec <cmd>   Launch the adapter with this program instead of guessing from
                         the file extension, e.g. --adapter-exec "deno run -A".
  --spec <version>       Agent Plugins specification version: ${SUPPORTED_SPEC_VERSIONS.join(' or ')}. Default: ${DEFAULT_SPEC_VERSION}.
  --only <groups>        core, disputed, regressions or all. Comma-separated. Default: all.
  --fixture <substring>  Run only fixtures whose id contains this text.
  --json <file>          Write the full machine-readable result to this file.
  --junit <file>         Write JUnit XML, for CI systems that render test reports.
  --strict-reporting     Treat SHOULD-report mismatches in "skipped" as failures.
  --timeout <ms>         Integer milliseconds, 1 to 2147483647. Default: 30000.
  --concurrency <n>      Positive integer workers. Default: min(8, cpus).
  --fixtures <dir>       Use a different corpus root.
  --baseline <file>      Gate on change instead of on the total. Only fixtures that
                         regressed against this file fail the run.
  --update-baseline      Write the current result to --baseline and exit 0.
  --quiet                Only print the summary and any failures.

Fuzz options:
  --seed <n>             Non-negative integer seed for deterministic tree generation.
  --cases <k>            Number of fuzz cases to generate. Default: 25.
  --adapters <a,b>       Comma-separated list of 2+ adapter paths to compare.
                         Defaults to the shipped kuralle and pi adapters.
  --adapter-execs <e,f>  Optional comma-separated exec overrides matching --adapters.
  --out <dir>            Write minimized fixture.json reproducers and summary here.
  --max-shrink-tests <n> Max ddmin evaluations per divergence. Default: 150.

Probe options:
  --require-launch       Fail when stdio MCP servers are not launched during probing.

Use --help after any command to show this help.

Exit codes: 0 all passed, 1 conformance failures or adapter errors, 2 could not run.
`;

interface Args {
  command: string;
  flags: Map<string, string | true>;
  positional: string[];
}

function parseArgs(argv: string[]): Args {
  const [rawCommand = 'help', ...rest] = argv;
  const command = ['--help', '-h'].includes(rawCommand) ? 'help'
    : ['--version', '-v'].includes(rawCommand) ? 'version' : rawCommand;
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] as string;
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const name = token.slice(2, eq === -1 ? undefined : eq);
    if (flags.has(name)) throw new UsageError(`duplicate option --${name}`);
    if (eq !== -1) {
      flags.set(name, token.slice(eq + 1));
      continue;
    }
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(name, next);
      i++;
    } else {
      flags.set(name, true);
    }
  }
  return { command, flags, positional };
}

function requireString(flags: Map<string, string | true>, name: string): string {
  const value = flags.get(name);
  if (typeof value !== 'string' || value.length === 0) {
    throw new UsageError(`--${name} requires a value`);
  }
  return value;
}

/**
 * A value-taking flag given no value is a typo, not a request for the default. Silently
 * treating `--fixture --quiet` as "run everything" is the kind of thing you only notice
 * when a CI run takes ten minutes instead of one.
 */
function optionalString(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined) return undefined;
  if (value === true || value.length === 0) throw new UsageError(`--${name} requires a value`);
  return value;
}

function optionalNumber(
  flags: Map<string, string | true>, name: string, max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const value = optionalString(flags, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!isPositiveInteger(parsed, max)) {
    throw new UsageError(`--${name} must be an integer between 1 and ${max}, got "${value}"`);
  }
  return parsed;
}

class UsageError extends Error {}

const CORPUS_OPTIONS = ['only', 'fixture', 'fixtures', 'spec'];
const COMMAND_OPTIONS: Record<string, { values: string[]; switches: string[]; positional?: boolean }> = {
  run: {
    values: [
      ...CORPUS_OPTIONS, 'adapter', 'adapter-exec', 'timeout', 'concurrency', 'json', 'junit', 'baseline',
    ],
    switches: ['quiet', 'strict-reporting', 'update-baseline'],
  },
  fuzz: {
    values: ['seed', 'cases', 'adapters', 'adapter-execs', 'out', 'timeout', 'max-shrink-tests', 'json'],
    switches: ['quiet', 'strict-reporting'],
  },
  probe: {
    values: ['adapter', 'adapter-exec', 'timeout', 'json'],
    switches: ['require-launch'],
  },
  list: { values: CORPUS_OPTIONS, switches: [] },
  rules: { values: ['spec'], switches: ['json'] },
  verify: { values: ['fixtures', 'spec'], switches: [] },
  show: { values: ['spec'], switches: [], positional: true },
  explain: { values: ['spec'], switches: [], positional: true },
  help: { values: [], switches: [] },
  version: { values: [], switches: [] },
};

function validateArgs(args: Args): void {
  const options = Object.hasOwn(COMMAND_OPTIONS, args.command) ? COMMAND_OPTIONS[args.command] : undefined;
  if (options === undefined) throw new UsageError(`unknown command "${args.command}"`);
  for (const [name, value] of args.flags) {
    if (options.values.includes(name)) {
      optionalString(args.flags, name);
    } else if (name === 'help' || options.switches.includes(name)) {
      if (value !== true) throw new UsageError(`--${name} does not take a value`);
    } else {
      throw new UsageError(`unknown option --${name} for ${args.command}`);
    }
  }
  const extra = args.positional[options.positional ? 1 : 0];
  if (extra !== undefined) throw new UsageError(`unexpected argument "${extra}" for ${args.command}`);
  if (args.flags.has('update-baseline') && !args.flags.has('baseline')) {
    throw new UsageError('--update-baseline requires --baseline');
  }
}

function validateReportPaths(flags: Map<string, string | true>): void {
  const paths = new Map<string, string>();
  for (const name of ['baseline', 'json', 'junit']) {
    const value = optionalString(flags, name);
    if (value === undefined) continue;
    const path = resolve(value);
    const key = process.platform === 'win32' ? path.toLowerCase() : path;
    const previous = paths.get(key);
    if (previous !== undefined) {
      throw new UsageError(`--${previous} and --${name} must use different paths`);
    }
    paths.set(key, name);
  }
}

function parseGroups(flags: Map<string, string | true>): FixtureGroup[] {
  const raw = optionalString(flags, 'only');
  if (raw === undefined || raw === 'all') return GROUPS;
  const requested = raw.split(',').map((part) => part.trim()).filter(Boolean);
  const unknown = requested.filter((name) => !GROUPS.includes(name as FixtureGroup));
  if (unknown.length > 0) {
    throw new UsageError(`--only accepts ${GROUPS.join(', ')} or all, got "${unknown.join(', ')}"`);
  }
  return requested as FixtureGroup[];
}

function parseSpecVersion(flags: Map<string, string | true>): SpecVersion {
  const raw = optionalString(flags, 'spec');
  if (raw === undefined) return DEFAULT_SPEC_VERSION;
  if (!isSpecVersion(raw)) {
    throw new UsageError(`--spec accepts ${SUPPORTED_SPEC_VERSIONS.join(' or ')}, got "${raw}"`);
  }
  return raw;
}

async function corpusFor(flags: Map<string, string | true>, specVersion: SpecVersion): Promise<Fixture[]> {
  const root = optionalString(flags, 'fixtures');
  const filter = optionalString(flags, 'fixture');
  const fixtures = await loadCorpus({
    ...(root !== undefined ? { root: resolve(root) } : {}),
    groups: parseGroups(flags),
    ...(filter !== undefined ? { filter } : {}),
    specVersion,
  });
  if (fixtures.length === 0) {
    throw new UsageError(
      filter !== undefined ? `no fixtures match --fixture "${filter}"` : 'no fixtures selected',
    );
  }
  return fixtures;
}

async function commandRun(args: Args): Promise<number> {
  // Every option is validated before anything is printed or spawned, so a typo in a flag
  // never lands halfway through a run.
  const specVersion = parseSpecVersion(args.flags);
  const adapter = requireString(args.flags, 'adapter');
  const adapterExec = optionalString(args.flags, 'adapter-exec');
  const timeoutMs = optionalNumber(args.flags, 'timeout', MAX_TIMEOUT_MS);
  const concurrency = optionalNumber(args.flags, 'concurrency');
  const jsonPath = optionalString(args.flags, 'json');
  const junitPath = optionalString(args.flags, 'junit');
  const baselinePath = optionalString(args.flags, 'baseline');
  const updateBaseline = args.flags.get('update-baseline') === true;
  const quiet = args.flags.get('quiet') === true;
  validateReportPaths(args.flags);

  // The baseline is read before the run, so a missing or corrupt one is reported in a
  // second rather than after the whole corpus, and so a failure the baseline already knows
  // about can be printed as KNOWN instead of as a red FAIL the summary then contradicts.
  let baseline: Baseline | null = null;
  if (baselinePath !== undefined && !updateBaseline) {
    baseline = await readBaseline(resolve(baselinePath));
    if (baseline === null) {
      throw new UsageError(
        `no baseline at ${resolve(baselinePath)}. Create one with --baseline ${baselinePath} --update-baseline.`,
      );
    }
    assertBaselineSpecVersion(baseline, specVersion);
  }
  const wasFailing = (id: string): boolean => {
    const before = baseline?.fixtures[id];
    return before === 'fail' || before === 'error';
  };

  const fixtures = await corpusFor(args.flags, specVersion);

  process.stdout.write(
    `apconform ${version}  spec ${specVersion}  ${fixtures.length} fixtures  adapter ${relative(process.cwd(), resolve(adapter)) || adapter}\n\n`,
  );

  const result: RunResult = await runSuite(fixtures, {
    adapter,
    specVersion,
    ...(adapterExec !== undefined ? { adapterExec } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    strictReporting: args.flags.get('strict-reporting') === true,
    onVerdict: (verdict) => {
      if (quiet && verdict.status === 'pass' && verdict.warnings.length === 0) return;
      process.stdout.write(renderVerdict(verdict, wasFailing(verdict.fixture)));
    },
  });

  const { summary } = result;
  process.stdout.write('\n');
  for (const group of GROUPS) {
    const stats = summary.byGroup[group];
    if (stats.total === 0) continue;
    process.stdout.write(
      `${group.padEnd(12)} ${String(stats.pass).padStart(4)} pass  ${String(stats.fail).padStart(3)} fail  ` +
        `${String(stats.error).padStart(3)} error  ${String(stats.skipped).padStart(3)} skipped\n`,
    );
  }
  process.stdout.write(
    `${'total'.padEnd(12)} ${String(summary.pass).padStart(4)} pass  ${String(summary.fail).padStart(3)} fail  ` +
      `${String(summary.error).padStart(3)} error  ${String(summary.skipped).padStart(3)} skipped  ` +
      `${summary.warnings} warning${summary.warnings === 1 ? '' : 's'}\n`,
  );

  let exitCode = summary.fail > 0 || summary.error > 0 ? 1 : 0;

  if (baselinePath !== undefined) {
    const resolved = resolve(baselinePath);
    if (updateBaseline) {
      await writeBaseline(resolved, specVersion, result.verdicts);
      process.stdout.write(`\nwrote baseline ${resolved} (${result.verdicts.length} fixtures)\n`);
      exitCode = 0;
    } else {
      exitCode = reportAgainstBaseline(result, baseline as Baseline, specVersion);
    }
  }

  if (junitPath !== undefined) {
    const xml = toJUnitXml(result.verdicts, summary, specVersion);
    await writeFile(resolve(junitPath), xml);
    process.stdout.write(`
wrote ${resolve(junitPath)}
`);
  }

  if (jsonPath !== undefined) {
    const payload = {
      tool: 'agent-plugins-conformance-kit',
      version,
      specVersion,
      adapter: resolve(adapter),
      summary,
      verdicts: result.verdicts,
    };
    await writeFile(resolve(jsonPath), `${JSON.stringify(payload, null, 2)}\n`);
    process.stdout.write(`\nwrote ${resolve(jsonPath)}\n`);
  }

  return exitCode;
}

/** Prints the ratchet view and returns the exit code: only regressions gate. */
function reportAgainstBaseline(result: RunResult, baseline: Baseline, specVersion: SpecVersion): number {
  const { regressions, known, fixed, missing } = compareToBaseline(result.verdicts, baseline, specVersion);

  process.stdout.write('\n');
  for (const verdict of regressions) {
    for (const line of formatVerdictLines(verdict)) {
      if (line.startsWith('FAIL') || line.startsWith('ERROR')) {
        process.stdout.write(`REGRESSION ${line.slice(line.indexOf(' ') + 1)}\n`);
      }
    }
  }
  for (const id of fixed) process.stdout.write(`FIXED ${id}\n`);
  for (const id of missing) process.stdout.write(`GONE ${id} was in the baseline but is not in this run\n`);

  process.stdout.write(
    `baseline     ${regressions.length} regression${regressions.length === 1 ? '' : 's'}  ` +
      `${known.length} known  ${fixed.length} fixed\n`,
  );
  if (fixed.length > 0 && regressions.length === 0) {
    process.stdout.write('re-run with --update-baseline to lock the fixes in\n');
  }
  return regressions.length > 0 ? 1 : 0;
}

/** `known` relabels a failure the baseline already recorded, so the log agrees with the summary. */
function renderVerdict(verdict: Verdict, known = false): string {
  const lines = formatVerdictLines(verdict);
  if (lines.length === 0) return `${formatPassLine(verdict)}\n`;
  const shown = known ? lines.map((line) => line.replace(/^(FAIL|ERROR) /, 'KNOWN ')) : lines;
  return `${shown.join('\n')}\n`;
}

async function commandList(args: Args): Promise<number> {
  const specVersion = parseSpecVersion(args.flags);
  const fixtures = await corpusFor(args.flags, specVersion);
  for (const fixture of fixtures) {
    const flag = fixture.observability === 'partial' ? ' [partial]' : '';
    process.stdout.write(`${fixture.id}\n  spec ${fixture.spec}  ${fixture.title}${flag}\n`);
  }
  process.stdout.write(`\n${fixtures.length} fixtures\n`);
  return 0;
}

function commandRules(args: Args): number {
  const table = loadRules(parseSpecVersion(args.flags));
  if (args.flags.get('json') !== undefined) {
    process.stdout.write(`${JSON.stringify(table, null, 2)}\n`);
    return 0;
  }
  for (const rule of table.rules) {
    process.stdout.write(`${rule.id}\n  spec ${rule.section}  ${rule.severity}  ${rule.confidence}\n`);
  }
  process.stdout.write(`\n${table.rules.length} rules from Agent Plugins ${table.specVersion}\n`);
  return 0;
}

function commandExplain(args: Args): number {
  const id = args.positional[0];
  if (id === undefined) throw new UsageError('explain needs a rule id, e.g. apconform explain AP-7.1-DEPTH');
  const table = loadRules(parseSpecVersion(args.flags));
  const rule = table.rules.find((r) => r.id.toLowerCase() === id.toLowerCase());
  if (!rule) throw new UsageError(`no rule "${id}". Run apconform rules for the list.`);

  process.stdout.write(`${rule.id}\n`);
  process.stdout.write(`  specification  §${rule.section} of Agent Plugins ${table.specVersion}\n`);
  process.stdout.write(`  severity       ${rule.severity} - ${table.severities[rule.severity]}\n`);
  process.stdout.write(`  confidence     ${rule.confidence} - ${table.confidence[rule.confidence]}\n`);
  process.stdout.write(`\n  "${rule.quote}"\n`);
  if (rule.agentSkills) {
    process.stdout.write(`\n  Agent Skills: "${rule.agentSkills.quote}"\n  ${rule.agentSkills.source}\n`);
  }
  if (rule.note) process.stdout.write(`\n  ${rule.note}\n`);
  if (rule.issue) process.stdout.write(`\n  ${rule.issue}\n`);
  process.stdout.write(`\n  ${table.specSource}\n`);
  return 0;
}

/**
 * The fixture behind a failing rule id. A verdict line names the rule; the next question
 * is always what the plugin on disk actually contains, and this answers it without
 * making anyone go spelunking in node_modules.
 */
async function commandShow(args: Args): Promise<number> {
  const wanted = args.positional[0];
  if (wanted === undefined) {
    throw new UsageError('show needs a fixture id, e.g. apconform show core/AP-7.1-DEPTH');
  }
  const specVersion = parseSpecVersion(args.flags);
  const all = await loadCorpus({ specVersion });
  const matches = all.filter((f) => f.id.toLowerCase().includes(wanted.toLowerCase()));
  if (matches.length === 0) {
    throw new UsageError(`no fixture matching "${wanted}". Run apconform list for the corpus.`);
  }
  if (matches.length > 1 && !matches.some((f) => f.id === wanted)) {
    process.stdout.write(`${matches.length} fixtures match "${wanted}":\n`);
    for (const fixture of matches) process.stdout.write(`  ${fixture.id}\n`);
    return 0;
  }
  const fixture = matches.find((f) => f.id === wanted) ?? (matches[0] as Fixture);

  process.stdout.write(`${fixture.id}\n  ${fixture.title}\n\n`);
  process.stdout.write(`  rule           ${fixture.ruleId}\n`);
  process.stdout.write(`  specification  §${fixture.spec}\n`);
  process.stdout.write(`  confidence     ${fixture.confidence}\n`);
  process.stdout.write(`  observability  ${fixture.observability}\n`);
  process.stdout.write(`\n  "${fixture.quote}"\n`);
  process.stdout.write(`\n  ${fixture.rationale}\n`);
  if (fixture.observabilityNote) process.stdout.write(`\n  ${fixture.observabilityNote}\n`);
  if (fixture.issue) process.stdout.write(`\n  ${fixture.issue}\n`);

  process.stdout.write('\nplugin/\n');
  for (const entry of await pluginTree(join(fixture.dir, 'plugin'))) {
    process.stdout.write(`  ${entry}\n`);
  }
  for (const link of fixture.links ?? []) {
    process.stdout.write(`  ${link.path} -> ${link.target}  (${link.type} link, created at run time)\n`);
  }

  for (const name of ['plugin.json', 'mcp.json', 'hooks.json']) {
    const path = join(fixture.dir, 'plugin', name);
    if (!existsSync(path) || (await isDirectory(path))) continue;
    process.stdout.write(`\n${name}\n`);
    const text = await readFile(path, 'utf8');
    for (const line of text.replace(/\s+$/, '').split('\n')) process.stdout.write(`  ${line}\n`);
  }

  process.stdout.write('\nexpected load report\n');
  for (const line of JSON.stringify(fixture.expect, null, 2).split('\n')) {
    process.stdout.write(`  ${line}\n`);
  }
  if (fixture.optional) {
    process.stdout.write(`\n  either way: ${JSON.stringify(fixture.optional)}\n`);
  }
  if (fixture.atLeastOne) {
    process.stdout.write(`  at least one of: ${JSON.stringify(fixture.atLeastOne)}\n`);
  }
  return 0;
}

/** Plugin-relative paths, directories marked, deepest last. */
async function pluginTree(root: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(`${rel}/`);
      out.push(...(await pluginTree(join(root, entry.name), rel)));
    } else {
      out.push(rel);
    }
  }
  return out;
}

async function commandVerify(args: Args): Promise<number> {
  const specVersion = parseSpecVersion(args.flags);
  const table = loadRules(specVersion);
  const root = optionalString(args.flags, 'fixtures');
  const fixtures = await loadCorpus({
    ...(root !== undefined ? { root: resolve(root) } : {}),
    specVersion,
  });
  const problems = await verifyCorpus(fixtures, table);
  if (problems.length === 0) {
    process.stdout.write(`corpus OK: ${fixtures.length} fixtures, ${table.rules.length} rules\n`);
    return 0;
  }
  for (const problem of problems) {
    process.stdout.write(`PROBLEM ${problem.where}: ${problem.message}\n`);
  }
  process.stdout.write(`\n${problems.length} problem${problems.length === 1 ? '' : 's'}\n`);
  return 1;
}

async function commandFuzz(args: Args): Promise<number> {
  const seedRaw = requireString(args.flags, 'seed');
  const seed = Number(seedRaw);
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new UsageError(`--seed must be a non-negative integer, got "${seedRaw}"`);
  }
  const cases = optionalNumber(args.flags, 'cases') ?? 25;
  const timeoutMs = optionalNumber(args.flags, 'timeout', MAX_TIMEOUT_MS);
  const maxShrinkTests = optionalNumber(args.flags, 'max-shrink-tests');
  const outDir = optionalString(args.flags, 'out');
  const jsonPath = optionalString(args.flags, 'json');
  const quiet = args.flags.get('quiet') === true;
  const strictReporting = args.flags.get('strict-reporting') === true;

  const adaptersRaw = optionalString(args.flags, 'adapters');
  const execsRaw = optionalString(args.flags, 'adapter-execs');
  const execParts = execsRaw !== undefined ? execsRaw.split(',').map((s) => s.trim()) : [];

  let adapters: AdapterSpec[];
  if (adaptersRaw !== undefined) {
    const paths = adaptersRaw.split(',').map((s) => s.trim()).filter(Boolean);
    if (paths.length < 2) {
      throw new UsageError('--adapters requires at least 2 comma-separated adapter paths');
    }
    if (execParts.length > 0 && execParts.length !== paths.length) {
      throw new UsageError(
        `--adapter-execs count (${execParts.length}) must match --adapters count (${paths.length})`,
      );
    }
    adapters = paths.map((p, i) => {
      const exec = execParts[i];
      return exec ? { path: p, exec } : { path: p };
    });
  } else {
    if (execParts.length > 0 && execParts.length !== 2) {
      throw new UsageError(`--adapter-execs count (${execParts.length}) must match default 2 adapters`);
    }
    adapters = [
      {
        name: 'kuralle.mjs',
        path: join(packageRoot, 'adapters', 'kuralle.mjs'),
        ...(execParts[0] ? { exec: execParts[0] } : {}),
      },
      {
        name: 'pi.mjs',
        path: join(packageRoot, 'adapters', 'pi.mjs'),
        exec: execParts[1] || 'node --experimental-strip-types',
      },
    ];
  }

  process.stdout.write(
    `apconform ${version}  fuzz seed=${seed} cases=${cases} adapters=${adapters.map((a) => a.name ?? relative(process.cwd(), resolve(a.path))).join(',')}\n\n`,
  );

  const result = await fuzzAdapters({
    seed,
    cases,
    adapters,
    ...(outDir !== undefined ? { outDir } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxShrinkTests !== undefined ? { maxShrinkTests } : {}),
    strictReporting,
    onCase: (ev) => {
      if (ev.status === 'diverged') {
        process.stdout.write(`DIVERGED case ${ev.index} (${(ev.channels ?? []).join(', ')})\n`);
      } else if (!quiet && ev.status === 'skipped') {
        process.stdout.write(`SKIP case ${ev.index} (${ev.reason ?? 'skipped'})\n`);
      }
    },
  });

  if (result.divergences.length > 0) {
    process.stdout.write('\n');
    for (const d of result.divergences) {
      const files = Object.keys(d.minimizedTree.files).sort().join(', ');
      process.stdout.write(
        `${d.id}  case=${d.caseIndex}  channels=${d.channels.join(',')}  ` +
          `shrunk=${d.originalSize.files}f/${d.originalSize.bytes}B -> ${d.minimizedSize.files}f/${d.minimizedSize.bytes}B ` +
          `(${d.shrinkTests} ddmin tests)  files=[${files}]\n`,
      );
      if (d.outputDir) process.stdout.write(`  wrote ${d.outputDir}\n`);
    }
  }

  process.stdout.write(
    `\nfuzz         ${result.agreed} agree  ${result.rawDivergences} diverged (${result.divergences.length} unique)  ${result.skipped} skipped\n`,
  );

  if (jsonPath !== undefined) {
    const resolved = resolve(jsonPath);
    await writeFile(resolved, `${JSON.stringify({ tool: 'agent-plugins-conformance-kit', version, ...result }, null, 2)}\n`);
    process.stdout.write(`\nwrote ${resolved}\n`);
  }

  return result.divergences.length > 0 ? 1 : 0;
}

async function commandProbe(args: Args): Promise<number> {
  const adapter = requireString(args.flags, 'adapter');
  const adapterExec = optionalString(args.flags, 'adapter-exec');
  const timeoutMs = optionalNumber(args.flags, 'timeout', MAX_TIMEOUT_MS);
  const requireLaunch = args.flags.get('require-launch') === true;
  const jsonPath = optionalString(args.flags, 'json');

  process.stdout.write(
    `apconform ${version}  probe  adapter ${relative(process.cwd(), resolve(adapter)) || adapter}\n\n`,
  );

  const result = await runRuntimeProbe({
    adapter,
    ...(adapterExec !== undefined ? { adapterExec } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    requireLaunch,
  });

  for (const check of result.checks) {
    const tag = check.status === 'pass' ? 'PASS' : check.status === 'fail' ? 'FAIL' : 'SKIP';
    process.stdout.write(`${tag} ${check.ruleId} ${check.detail}\n`);
  }
  process.stdout.write(
    `\nprobe        ${result.passed} pass  ${result.failed} fail  ${result.notObserved} not-observed\n`,
  );

  if (jsonPath !== undefined) {
    const resolved = resolve(jsonPath);
    await writeFile(resolved, `${JSON.stringify({ tool: 'agent-plugins-conformance-kit', version, ...result }, null, 2)}\n`);
    process.stdout.write(`\nwrote ${resolved}\n`);
  }

  return result.failed > 0 ? 1 : 0;
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  validateArgs(args);
  if (args.flags.has('help')) {
    process.stdout.write(USAGE);
    return 0;
  }
  switch (args.command) {
    case 'run':
      return commandRun(args);
    case 'fuzz':
      return commandFuzz(args);
    case 'probe':
      return commandProbe(args);
    case 'list':
      return commandList(args);
    case 'rules':
      return commandRules(args);
    case 'explain':
      return commandExplain(args);
    case 'verify':
      return commandVerify(args);
    case 'show':
      return commandShow(args);
    case 'help':
      process.stdout.write(USAGE);
      return 0;
    case 'version':
      process.stdout.write(`${version}\n`);
      return 0;
    default:
      throw new UsageError(`unknown command "${args.command}"`);
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    if (
      err instanceof UsageError ||
      err instanceof AdapterError ||
      err instanceof CorpusError ||
      err instanceof BaselineError
    ) {
      process.stderr.write(`apconform: ${err.message}\n\n`);
      if (err instanceof UsageError) process.stderr.write(USAGE);
    } else {
      process.stderr.write(`apconform: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    }
    process.exitCode = 2;
  });
