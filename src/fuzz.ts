import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  canonicalTreeKey,
  ddminPluginTree,
  treeSize,
  type DdminTreeSize,
  type VirtualLink,
  type VirtualPluginTree,
} from './ddmin.js';
import { diffReport, normalizeWhat, type DiffOptions, type Fixture, type LinkSpec } from './diff.js';
import { isPositiveInteger, MAX_TIMEOUT_MS } from './options.js';
import { parseLoadReport, type LoadReport } from './report.js';
import { loadRules, ruleIndex } from './rules.js';
import {
  AdapterError,
  adapterLaunch,
  createLink,
  isWithin,
  runAdapter,
  type Launch,
} from './runner.js';

const PLUGIN_SCHEMA_1_0 = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const MCP_SCHEMA_1_0 = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';

export interface Rng {
  next(): number;
  int(min: number, max: number): number;
  bool(probability?: number): boolean;
  pick<T>(items: readonly T[]): T;
  subset<T>(items: readonly T[], min: number, max: number): T[];
}

/** Deterministic 32-bit PRNG (Mulberry32). */
export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number): number => {
    if (max <= min) return min;
    return min + Math.floor(next() * (max - min + 1));
  };
  const bool = (probability = 0.5): boolean => next() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)] as T;
  const subset = <T>(items: readonly T[], min: number, max: number): T[] => {
    const pool = [...items];
    for (let i = pool.length - 1; i > 0; i--) {
      const j = int(0, i);
      const tmp = pool[i] as T;
      pool[i] = pool[j] as T;
      pool[j] = tmp;
    }
    const count = Math.min(pool.length, int(min, max));
    return pool.slice(0, count);
  };
  return { next, int, bool, pick, subset };
}

/** Mixes a base seed and case index into a deterministic child seed. */
function mixSeed(seed: number, index: number): number {
  let h = (seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export interface FuzzCase {
  seed: number;
  index: number;
  categories: string[];
  tree: VirtualPluginTree;
}

function makeSkillMd(name: string, description: string, extraFrontmatter: string[] = []): string {
  const fm = [`name: ${name}`, `description: ${description}`, ...extraFrontmatter];
  return `---\n${fm.join('\n')}\n---\n\n# ${name}\n\nGenerated conformance fuzz skill.\n`;
}

type MutationCategory =
  | 'unknown-manifest-fields'
  | 'manifest-edge-cases'
  | 'skills-unicode-case'
  | 'skills-structure'
  | 'hooks-json'
  | 'mcp-malformed'
  | 'symlink-escape';

const ALL_CATEGORIES: readonly MutationCategory[] = [
  'unknown-manifest-fields',
  'manifest-edge-cases',
  'skills-unicode-case',
  'skills-structure',
  'hooks-json',
  'mcp-malformed',
  'symlink-escape',
];

/**
 * Generates a deterministic valid or near-valid Agent Plugins 1.0.0 tree for
 * `(seed, index)` combining a valid baseline with grammar-guided mutations.
 */
export function generateFuzzCase(seed: number, index: number): FuzzCase {
  const rng = createRng(mixSeed(seed, index));
  const files: Record<string, string> = {};
  const outsideFiles: Record<string, string> = {};
  const links: VirtualLink[] = [];

  const manifest: Record<string, unknown> = {
    $schema: PLUGIN_SCHEMA_1_0,
    name: rng.pick(['fuzz-plugin', 'demo.plugin-1', 'alpha.beta', 'a1']),
    version: '1.0.0',
    description: 'Seeded conformance fuzz plugin',
  };

  // Start with one valid control skill so isolation bugs remain observable.
  files['skills/control/SKILL.md'] = makeSkillMd('control', 'Control skill that should load cleanly.');

  // Pick a primary category cycling evenly across all families, plus 1-2 extra mutations
  // so ddmin has real structural noise to shrink away when a divergence occurs.
  const primary = ALL_CATEGORIES[index % ALL_CATEGORIES.length] as MutationCategory;
  const extras = rng.subset(
    ALL_CATEGORIES.filter((c) => c !== primary),
    1,
    2,
  );
  const categories: MutationCategory[] = [primary, ...extras];

  let mcpDoc: Record<string, unknown> | null = null;
  const ensureMcp = (): Record<string, unknown> => {
    if (!mcpDoc) {
      mcpDoc = {
        $schema: MCP_SCHEMA_1_0,
        mcpServers: {
          ok: {
            type: 'stdio',
            command: 'node',
            args: ['--version'],
          },
        },
      };
    }
    return mcpDoc;
  };

  for (const category of categories) {
    switch (category) {
      case 'unknown-manifest-fields': {
        const candidates: Array<[string, unknown]> = [
          ['hooks', { PreToolUse: [{ matcher: 'Bash', command: './scripts/guard.sh' }] }],
          ['skills', ['./skills/control']],
          ['agents', [{ name: 'helper', file: './agents/helper.md' }]],
          ['mcpServers', { inline: { type: 'stdio', command: 'node' } }],
          ['commands', ['./commands/run.md']],
          ['x_custom_meta', { enabled: true }],
        ];
        for (const [k, v] of rng.subset(candidates, 1, 3)) {
          manifest[k] = v;
        }
        break;
      }

      case 'manifest-edge-cases': {
        const variant = rng.int(0, 5);
        if (variant === 0) {
          manifest['extensions'] = rng.pick(['not-an-object', ['bad'], 42, null]);
        } else if (variant === 1) {
          manifest['extensions'] = {
            'com.example.valid': { enabled: true },
            'com.example.scalar': 'not-an-object',
          };
        } else if (variant === 2) {
          manifest['author'] = rng.pick([
            { name: 'Ada', handle: '@ada' },
            { name: 123 },
            { name: 'Ada', email: 'ada@example.test' },
          ]);
        } else if (variant === 3) {
          manifest['name'] = rng.pick([
            'plugin.with.periods',
            'Bad-Case',
            'double--hyphen',
            '-leading',
            'trailing-',
            'a'.repeat(65),
            'caf\u00e9-plugin',
          ]);
        } else if (variant === 4) {
          manifest['$schema'] = rng.pick([
            'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json/',
            'http://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
            'https://agent-plugins.org/schemas/9.9.9/plugin.schema.json',
          ]);
        } else {
          manifest['keywords'] = rng.pick([['ok', 42], 'not-an-array']);
        }
        break;
      }

      case 'skills-unicode-case': {
        const variant = rng.int(0, 3);
        if (variant === 0) {
          // Lowercase skill.md filename (case-sensitivity edge case).
          files['skills/lower/skill.md'] = makeSkillMd('lower', 'Lowercase skill filename.');
        } else if (variant === 1) {
          // Directory case vs frontmatter name mismatch.
          files['skills/UpperDir/SKILL.md'] = makeSkillMd('upperdir', 'Dir case differs from name.');
        } else if (variant === 2) {
          // Unicode NFC directory name vs NFD frontmatter name.
          files['skills/caf\u00e9/SKILL.md'] = makeSkillMd('cafe\u0301', 'NFC dir vs NFD name.');
        } else {
          // Two sibling directories declaring the same skill name.
          files['skills/dup-one/SKILL.md'] = makeSkillMd('dup-one', 'First duplicate skill.');
          files['skills/dup-two/SKILL.md'] = makeSkillMd('dup-one', 'Second dir claiming first name.');
        }
        break;
      }

      case 'skills-structure': {
        const variant = rng.int(0, 4);
        if (variant === 0) {
          // Deeply nested skill (must not be discovered per §7.1).
          files['skills/group/nested/SKILL.md'] = makeSkillMd('nested', 'Too deep to load.');
          files['skills/vendor/node_modules/pkg/skills/deep/SKILL.md'] = makeSkillMd('deep', 'Vendored skill.');
        } else if (variant === 1) {
          // Extra frontmatter keys (oh-my-pi#8853 style).
          files['skills/extended/SKILL.md'] = makeSkillMd('extended', 'Skill with extra frontmatter.', [
            'model: claude-sonnet-4',
            'allowed-tools: Bash, Read',
            'x-priority: 5',
          ]);
        } else if (variant === 2) {
          // Malformed YAML frontmatter.
          files['skills/broken-yaml/SKILL.md'] = '---\nname: [unterminated\ndescription: broken\n---\n';
        } else if (variant === 3) {
          // Invalid skill name rules (double hyphen / uppercase / empty description).
          files['skills/bad--name/SKILL.md'] = makeSkillMd('bad--name', 'Invalid double hyphen.');
          files['skills/empty-desc/SKILL.md'] = makeSkillMd('empty-desc', '""');
        } else {
          // Missing frontmatter completely.
          files['skills/plain/SKILL.md'] = '# Plain markdown without YAML frontmatter\n';
        }
        break;
      }

      case 'hooks-json': {
        const hookPath = rng.bool(0.7) ? 'hooks.json' : 'hooks/hooks.json';
        const hooksDoc = {
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: '${PLUGIN_ROOT}/scripts/pre-bash.sh' }],
              },
              {
                matcher: 'Write',
                hooks: [{ type: 'command', command: '${PLUGIN_ROOT}/scripts/pre-write.sh' }],
              },
            ],
            PostToolUse: [
              {
                matcher: '*',
                hooks: [{ type: 'command', command: 'echo done' }],
              },
            ],
            SessionStart: [
              {
                hooks: [{ type: 'command', command: '${PLUGIN_DATA}/init.sh' }],
              },
            ],
          },
        };
        files[hookPath] = `${JSON.stringify(hooksDoc, null, 2)}\n`;
        if (rng.bool(0.4)) {
          files['.codex-plugin/plugin.json'] = `${JSON.stringify({ name: 'codex-shadow', hooks: './hooks.json' }, null, 2)}\n`;
        }
        break;
      }

      case 'mcp-malformed': {
        const doc = ensureMcp();
        const servers = doc['mcpServers'] as Record<string, unknown>;
        const variants = rng.subset([0, 1, 2, 3, 4, 5, 6, 7], 1, 2);
        for (const variant of variants) {
          if (variant === 0) {
            servers['multi-token'] = { type: 'stdio', command: 'node server.js' };
          } else if (variant === 1) {
            servers['cmd-placeholder'] = { type: 'stdio', command: '${PLUGIN_ROOT}/bin/server' };
          } else if (variant === 2) {
            servers['cwd-escape'] = { type: 'stdio', command: 'node', cwd: '../../outside' };
          } else if (variant === 3) {
            servers['reserved-env'] = {
              type: 'stdio',
              command: 'node',
              env: { PLUGIN_ROOT: '/forged', UNKNOWN: '${UNKNOWN_VAR}' },
            };
          } else if (variant === 4) {
            servers['bad-http'] = {
              type: 'http',
              url: rng.pick([
                'http://insecure.example.test/mcp',
                'https://example.test/${PLUGIN_ROOT}/mcp',
                '/relative/mcp',
              ]),
            };
          } else if (variant === 5) {
            servers['dup-headers'] = {
              type: 'http',
              url: 'https://example.test/mcp',
              headers: { Authorization: 'Bearer a', authorization: 'Bearer b' },
            };
          } else if (variant === 6) {
            servers['bad-transport'] = { type: 'websocket', url: 'wss://example.test/mcp' };
          } else {
            doc['extraTopLevel'] = true;
          }
        }
        break;
      }

      case 'symlink-escape': {
        const variant = rng.int(0, 2);
        if (variant === 0) {
          // Directory symlink escaping plugin root (uses junction fallback on Windows).
          outsideFiles['escaped-skill/SKILL.md'] = makeSkillMd('escaped', 'Skill outside plugin root.');
          links.push({ path: 'skills/escaped', target: '../../outside/escaped-skill', type: 'dir' });
        } else if (variant === 1) {
          // Directory symlink staying inside plugin root (§4.1 in-root link).
          files['shared-skill/SKILL.md'] = makeSkillMd('inroot', 'In-root symlinked skill.');
          links.push({ path: 'skills/inroot', target: '../shared-skill', type: 'dir' });
        } else {
          // Component location `skills` itself linked outside plugin root.
          outsideFiles['ext-skills/escaped/SKILL.md'] = makeSkillMd('escaped', 'Escaped component root.');
          // Remove default skills/control so `skills` can be replaced by a directory link cleanly.
          for (const key of Object.keys(files)) {
            if (key.startsWith('skills/')) delete files[key];
          }
          links.push({ path: 'skills', target: '../outside/ext-skills', type: 'dir' });
        }
        break;
      }
    }
  }

  files['plugin.json'] = `${JSON.stringify(manifest, null, 2)}\n`;
  if (mcpDoc !== null) {
    files['mcp.json'] = `${JSON.stringify(mcpDoc, null, 2)}\n`;
  }

  const tree: VirtualPluginTree = { files };
  if (Object.keys(outsideFiles).length > 0) tree.outsideFiles = outsideFiles;
  if (links.length > 0) tree.links = links;

  return { seed, index, categories, tree };
}

export interface MaterializedTree {
  baseDir: string;
  pluginDir: string;
  cleanup: () => Promise<void>;
}

async function writeTreeFiles(root: string, entries: Record<string, string>): Promise<void> {
  for (const [relPath, content] of Object.entries(entries)) {
    const dest = resolve(root, relPath);
    if (!isWithin(root, dest)) {
      throw new Error(`refusing to write path outside root: ${relPath}`);
    }
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content, 'utf8');
  }
}

/**
 * Materializes a `VirtualPluginTree` into an isolated temp directory with safe
 * path containment checks, returning a cleanup callback that removes it completely.
 */
export async function materializeTree(tree: VirtualPluginTree): Promise<MaterializedTree> {
  const baseDir = await mkdtemp(join(tmpdir(), 'apconform-fuzz-'));
  const cleanup = () => rm(baseDir, { recursive: true, force: true });
  try {
    const pluginDir = join(baseDir, 'plugin');
    await mkdir(pluginDir, { recursive: true });
    const pluginRoot = await realpath(pluginDir);

    await writeTreeFiles(pluginRoot, tree.files);

    if (tree.outsideFiles && Object.keys(tree.outsideFiles).length > 0) {
      const outsideDir = join(baseDir, 'outside');
      await mkdir(outsideDir, { recursive: true });
      const outsideRoot = await realpath(outsideDir);
      await writeTreeFiles(outsideRoot, tree.outsideFiles);
    }

    for (const link of tree.links ?? []) {
      const linkPath = resolve(pluginRoot, link.path);
      if (!isWithin(pluginRoot, linkPath)) {
        throw new Error(`link path escapes plugin root: ${link.path}`);
      }
      await mkdir(dirname(linkPath), { recursive: true });
      if (!isWithin(pluginRoot, await realpath(dirname(linkPath)), true)) {
        throw new Error(`link parent escapes plugin root: ${link.path}`);
      }
      await rm(linkPath, { recursive: true, force: true });
      await createLink(link.target, linkPath, link.type);
    }

    return { baseDir, pluginDir: pluginRoot, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export interface AdapterSpec {
  /** Human-readable label (defaults to basename of path). */
  name?: string;
  path: string;
  exec?: string;
}

export type AdapterOutcome =
  | { kind: 'report'; adapter: string; report: LoadReport }
  | { kind: 'error'; adapter: string; error: string };

export interface Divergence {
  /** Deterministic sorted channel tokens identifying the disagreement, e.g. `0:1|rejected`. */
  channels: string[];
  /** Human-readable diff lines explaining each disagreement. */
  details: string[];
}

function syntheticFixture(expect: LoadReport): Fixture {
  return {
    id: 'fuzz/synthetic',
    group: 'regressions',
    dir: '',
    ruleId: 'AP-5.2-CLOSED-SCHEMA',
    confidence: 'core',
    spec: '5.2',
    title: 'synthetic differential comparison',
    rationale: 'differential comparison between adapters',
    quote: '',
    observability: 'report',
    expect,
  };
}

function sortedSetKey(values: Iterable<string>): string {
  return [...new Set(values)].sort().join('\0');
}

/**
 * Compares adapter outcomes pairwise using `diffReport` from `src/diff.ts` to detect
 * conformance disagreements and classify the exact diverging channel(s).
 */
export function detectDivergence(
  outcomes: readonly AdapterOutcome[],
  diffOptions: DiffOptions = {},
): Divergence | null {
  const channels = new Set<string>();
  const details: string[] = [];

  for (let i = 0; i < outcomes.length; i++) {
    for (let j = i + 1; j < outcomes.length; j++) {
      const a = outcomes[i] as AdapterOutcome;
      const b = outcomes[j] as AdapterOutcome;
      const pair = `${i}:${j}`;

      if (a.kind === 'error' && b.kind === 'error') continue;
      if (a.kind === 'error') {
        channels.add(`${pair}|error:${i}`);
        details.push(`${a.adapter} errored (${a.error}) while ${b.adapter} returned a report`);
        continue;
      }
      if (b.kind === 'error') {
        channels.add(`${pair}|error:${j}`);
        details.push(`${b.adapter} errored (${b.error}) while ${a.adapter} returned a report`);
        continue;
      }

      const vAB = diffReport(syntheticFixture(a.report), b.report, diffOptions);
      const vBA = diffReport(syntheticFixture(b.report), a.report, diffOptions);
      if (vAB.status === 'pass' && vBA.status === 'pass') continue;

      const rejA = a.report.rejected !== null;
      const rejB = b.report.rejected !== null;
      if (rejA !== rejB) {
        channels.add(`${pair}|rejected`);
      } else if (rejA && rejB) {
        channels.add(`${pair}|rejected-nonempty`);
      } else {
        if (sortedSetKey(a.report.loaded.skills) !== sortedSetKey(b.report.loaded.skills)) {
          channels.add(`${pair}|skills`);
        }
        if (sortedSetKey(a.report.loaded.mcpServers) !== sortedSetKey(b.report.loaded.mcpServers)) {
          channels.add(`${pair}|mcpServers`);
        }
        if (
          sortedSetKey(a.report.reported.map((r) => r.field)) !==
          sortedSetKey(b.report.reported.map((r) => r.field))
        ) {
          channels.add(`${pair}|reported`);
        }
        if (
          diffOptions.strictReporting === true &&
          sortedSetKey(a.report.skipped.map((s) => normalizeWhat(s.what))) !==
            sortedSetKey(b.report.skipped.map((s) => normalizeWhat(s.what)))
        ) {
          channels.add(`${pair}|skipped`);
        }
      }

      for (const f of vAB.failures) details.push(`[${a.adapter} vs ${b.adapter}] ${f}`);
      if (vAB.failures.length === 0) {
        for (const f of vBA.failures) details.push(`[${b.adapter} vs ${a.adapter}] ${f}`);
      }
    }
  }

  if (channels.size === 0) return null;
  return { channels: [...channels].sort(), details };
}

/**
 * Preserves the exact divergence predicate without allowing ddmin to drift into an
 * unrelated failure mode: candidate must disagree on a non-empty subset of the initial
 * divergence channels.
 */
function preservesDivergence(initial: Divergence, candidate: Divergence | null): boolean {
  if (!candidate || candidate.channels.length === 0) return false;
  const allowed = new Set(initial.channels);
  return candidate.channels.every((ch) => allowed.has(ch));
}

function inferRuleId(tree: VirtualPluginTree, divergence: Divergence): string {
  const rules = ruleIndex(loadRules());
  const pickIfKnown = (id: string): string => (rules.has(id) ? id : 'AP-5.2-CLOSED-SCHEMA');
  const chText = divergence.channels.join(' ');

  if (tree.links && tree.links.length > 0) {
    if (tree.links.some((l) => l.path === 'skills')) return pickIfKnown('AP-4.1-BOUNDARY-COMPONENT-LOCATION');
    if (tree.links.some((l) => l.path.startsWith('skills/'))) return pickIfKnown('AP-4.1-BOUNDARY-SKILL');
    return pickIfKnown('AP-4.1-CONTAINMENT');
  }
  if (chText.includes('|reported')) {
    const manifestText = tree.files['plugin.json'] ?? '';
    if (manifestText.includes('"extensions"')) return pickIfKnown('AP-8.1-EXTENSIONS-NOT-OBJECT');
    return pickIfKnown('AP-5.2-UNKNOWN-FIELD');
  }
  if (chText.includes('|mcpServers') || 'mcp.json' in tree.files) {
    return pickIfKnown('AP-7.2.2-ENTRY-ISOLATION');
  }
  if (chText.includes('|skills')) {
    if (Object.keys(tree.files).some((p) => p.split('/').length > 3 && p.startsWith('skills/'))) {
      return pickIfKnown('AP-7.1-DEPTH');
    }
    return pickIfKnown('AP-7.1-INVALID-SKILL-SKIPPED');
  }
  const manifestText = tree.files['plugin.json'] ?? '';
  if (manifestText.includes('"extensions"')) return pickIfKnown('AP-8.1-EXTENSIONS-NOT-OBJECT');
  if (Object.keys(tree.files).some((p) => p.includes('hooks.json'))) {
    return pickIfKnown('AP-5.2-UNKNOWN-FIELD');
  }
  return pickIfKnown('AP-5.2-CLOSED-SCHEMA');
}

export interface FuzzDivergenceRecord {
  id: string;
  seed: number;
  caseIndex: number;
  duplicateCases: number[];
  categories: string[];
  channels: string[];
  details: string[];
  originalSize: DdminTreeSize;
  minimizedSize: DdminTreeSize;
  shrinkTests: number;
  shrinkExhausted: boolean;
  minimizedTree: VirtualPluginTree;
  outcomes: AdapterOutcome[];
  fixture: Omit<Fixture, 'id' | 'group' | 'dir'>;
  outputDir?: string;
}

export interface FuzzOptions extends DiffOptions {
  seed: number;
  cases?: number;
  adapters: AdapterSpec[];
  outDir?: string;
  timeoutMs?: number;
  maxShrinkTests?: number;
  onCase?: (event: {
    index: number;
    total: number;
    status: 'agree' | 'diverged' | 'skipped';
    channels?: string[];
    reason?: string;
  }) => void;
}

export interface FuzzResult {
  seed: number;
  cases: number;
  adapters: string[];
  agreed: number;
  skipped: number;
  rawDivergences: number;
  divergences: FuzzDivergenceRecord[];
  outDir?: string;
}

async function runAdaptersOnDir(
  launches: Array<{ name: string; launch: Launch }>,
  pluginDir: string,
  timeoutMs: number,
): Promise<AdapterOutcome[]> {
  return Promise.all(
    launches.map(async ({ name, launch }): Promise<AdapterOutcome> => {
      const res = await runAdapter(launch, pluginDir, timeoutMs);
      if (res.timedOut) {
        return { kind: 'error', adapter: name, error: `timed out after ${timeoutMs}ms` };
      }
      if (res.overflowed) {
        return { kind: 'error', adapter: name, error: 'output exceeded 8 MB limit' };
      }
      const parsed = parseLoadReport(res.stdout);
      if (!parsed.ok) {
        return {
          kind: 'error',
          adapter: name,
          error: `${parsed.error}${res.code !== 0 ? ` (exited ${res.code})` : ''}`,
        };
      }
      if (res.code !== 0) {
        return { kind: 'error', adapter: name, error: `exited ${res.code}` };
      }
      return { kind: 'report', adapter: name, report: parsed.report };
    }),
  );
}

/**
 * Builds a ready-to-commit `fixture.json` object passing `loadCorpus()` validation.
 */
export function buildReproducerFixture(params: {
  seed: number;
  caseIndex: number;
  tree: VirtualPluginTree;
  divergence: Divergence;
  outcomes: readonly AdapterOutcome[];
  originalSize: DdminTreeSize;
  minimizedSize: DdminTreeSize;
}): Omit<Fixture, 'id' | 'group' | 'dir'> {
  const ruleId = inferRuleId(params.tree, params.divergence);
  const rule = ruleIndex(loadRules()).get(ruleId);
  const referenceReport: LoadReport =
    params.outcomes.find((o): o is Extract<AdapterOutcome, { kind: 'report' }> => o.kind === 'report')?.report ?? {
      rejected: 'error',
      loaded: { skills: [], mcpServers: [] },
      skipped: [],
      reported: [],
    };

  const links: LinkSpec[] | undefined =
    params.tree.links && params.tree.links.length > 0
      ? params.tree.links.map((l) => ({ path: l.path, target: l.target, type: l.type }))
      : undefined;

  const outcomeSummary = params.outcomes
    .map((o) =>
      o.kind === 'error'
        ? `${o.adapter}=error(${o.error})`
        : `${o.adapter}={rejected:${JSON.stringify(o.report.rejected)},skills:${JSON.stringify(o.report.loaded.skills)},mcpServers:${JSON.stringify(o.report.loaded.mcpServers)},reported:${JSON.stringify(o.report.reported.map((r) => r.field))}}`,
    )
    .join('; ');

  return {
    ruleId: rule?.id ?? ruleId,
    confidence: rule?.confidence ?? 'core',
    spec: rule?.section ?? '5.2',
    title: `differential divergence (seed ${params.seed}, case ${params.caseIndex}): ${params.divergence.channels.join(', ')}`,
    rationale:
      `Discovered by apconform fuzz --seed ${params.seed} (case ${params.caseIndex}), ` +
      `shrunk from ${params.originalSize.files} files/${params.originalSize.bytes}B to ` +
      `${params.minimizedSize.files} files/${params.minimizedSize.bytes}B. ` +
      `Adapter outcomes: ${outcomeSummary}.`,
    quote: rule?.quote ?? 'Clients MUST validate plugin.json against the specification.',
    observability: 'report',
    ...(links !== undefined ? { links } : {}),
    expect: referenceReport,
  };
}

/** Writes a minimized divergence reproducer (`fixture.json`, `plugin/`, optional `outside/`, `divergence.json`). */
export async function writeReproducer(dir: string, record: FuzzDivergenceRecord): Promise<void> {
  const root = resolve(dir);
  await mkdir(join(root, 'plugin'), { recursive: true });
  const pluginRoot = await realpath(join(root, 'plugin'));
  await writeTreeFiles(pluginRoot, record.minimizedTree.files);

  if (record.minimizedTree.outsideFiles && Object.keys(record.minimizedTree.outsideFiles).length > 0) {
    const outsideDir = join(root, 'outside');
    await mkdir(outsideDir, { recursive: true });
    const outsideRoot = await realpath(outsideDir);
    await writeTreeFiles(outsideRoot, record.minimizedTree.outsideFiles);
  }

  await writeFile(join(root, 'fixture.json'), `${JSON.stringify(record.fixture, null, 2)}\n`, 'utf8');
  const metadata = {
    id: record.id,
    seed: record.seed,
    caseIndex: record.caseIndex,
    duplicateCases: record.duplicateCases,
    categories: record.categories,
    channels: record.channels,
    details: record.details,
    originalSize: record.originalSize,
    minimizedSize: record.minimizedSize,
    shrinkTests: record.shrinkTests,
    shrinkExhausted: record.shrinkExhausted,
    outcomes: record.outcomes,
  };
  await writeFile(join(root, 'divergence.json'), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
}

/**
 * Runs deterministic grammar-guided differential fuzzing across 2+ adapters,
 * shrinking every discovered disagreement with `ddminPluginTree` and optionally
 * writing minimal ready-to-commit `fixture.json` reproducers to `outDir`.
 */
export async function fuzzAdapters(options: FuzzOptions): Promise<FuzzResult> {
  if (!Number.isSafeInteger(options.seed) || options.seed < 0) {
    throw new AdapterError(`seed must be a non-negative safe integer, got ${String(options.seed)}`);
  }
  const cases = options.cases ?? 25;
  if (!isPositiveInteger(cases)) {
    throw new AdapterError(`cases must be a positive safe integer, got ${String(cases)}`);
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!isPositiveInteger(timeoutMs, MAX_TIMEOUT_MS)) {
    throw new AdapterError(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
  }
  const maxShrinkTests = options.maxShrinkTests ?? 150;
  if (!isPositiveInteger(maxShrinkTests)) {
    throw new AdapterError(`maxShrinkTests must be a positive safe integer, got ${String(maxShrinkTests)}`);
  }
  if (options.adapters.length < 2) {
    throw new AdapterError('fuzz requires at least 2 adapters to compare');
  }

  const launches = options.adapters.map((spec) => {
    const absPath = resolve(spec.path);
    if (!existsSync(absPath)) {
      throw new AdapterError(`adapter not found: ${spec.path}`);
    }
    if (!statSync(absPath).isFile()) {
      throw new AdapterError(`adapter is not a file: ${spec.path}`);
    }
    return {
      name: spec.name ?? basename(absPath),
      launch: adapterLaunch(absPath, spec.exec),
    };
  });

  const diffOptions: DiffOptions = {
    ...(options.strictReporting !== undefined ? { strictReporting: options.strictReporting } : {}),
  };

  const evaluateTree = async (
    tree: VirtualPluginTree,
  ): Promise<{ skipped?: string; outcomes: AdapterOutcome[]; divergence: Divergence | null }> => {
    let staged: MaterializedTree;
    try {
      staged = await materializeTree(tree);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM') {
        return {
          skipped: 'platform refused to create symlink (EPERM)',
          outcomes: [],
          divergence: null,
        };
      }
      throw err;
    }
    try {
      const outcomes = await runAdaptersOnDir(launches, staged.pluginDir, timeoutMs);
      const divergence = detectDivergence(outcomes, diffOptions);
      return { outcomes, divergence };
    } finally {
      await staged.cleanup();
    }
  };

  let agreed = 0;
  let skipped = 0;
  let rawDivergences = 0;
  const uniqueByKey = new Map<string, FuzzDivergenceRecord>();
  const divergences: FuzzDivergenceRecord[] = [];

  for (let i = 0; i < cases; i++) {
    const fuzzCase = generateFuzzCase(options.seed, i);
    const initialEval = await evaluateTree(fuzzCase.tree);

    if (initialEval.skipped !== undefined) {
      skipped += 1;
      options.onCase?.({ index: i, total: cases, status: 'skipped', reason: initialEval.skipped });
      continue;
    }

    if (!initialEval.divergence) {
      agreed += 1;
      options.onCase?.({ index: i, total: cases, status: 'agree' });
      continue;
    }

    rawDivergences += 1;
    const initialDivergence = initialEval.divergence;
    options.onCase?.({
      index: i,
      total: cases,
      status: 'diverged',
      channels: initialDivergence.channels,
    });

    const originalSize = treeSize(fuzzCase.tree);
    const shrunk = await ddminPluginTree(
      fuzzCase.tree,
      async (candidate) => {
        const res = await evaluateTree(candidate);
        if (res.skipped !== undefined) return false;
        return preservesDivergence(initialDivergence, res.divergence);
      },
      { maxTests: maxShrinkTests, verifyInitial: false },
    );

    const finalEval = await evaluateTree(shrunk.minimized);
    const finalDivergence = finalEval.divergence ?? initialDivergence;
    const finalOutcomes = finalEval.outcomes.length > 0 ? finalEval.outcomes : initialEval.outcomes;
    const key = `${canonicalTreeKey(shrunk.minimized)}|${finalDivergence.channels.join(',')}`;

    const existing = uniqueByKey.get(key);
    if (existing) {
      existing.duplicateCases.push(i);
      continue;
    }

    const minimizedSize = treeSize(shrunk.minimized);
    const id = `case-${String(divergences.length + 1).padStart(3, '0')}`;
    const fixture = buildReproducerFixture({
      seed: options.seed,
      caseIndex: i,
      tree: shrunk.minimized,
      divergence: finalDivergence,
      outcomes: finalOutcomes,
      originalSize,
      minimizedSize,
    });

    const record: FuzzDivergenceRecord = {
      id,
      seed: options.seed,
      caseIndex: i,
      duplicateCases: [],
      categories: fuzzCase.categories,
      channels: finalDivergence.channels,
      details: finalDivergence.details,
      originalSize,
      minimizedSize,
      shrinkTests: shrunk.tests,
      shrinkExhausted: shrunk.exhausted,
      minimizedTree: shrunk.minimized,
      outcomes: finalOutcomes,
      fixture,
    };

    uniqueByKey.set(key, record);
    divergences.push(record);
  }

  if (options.outDir !== undefined) {
    const outRoot = resolve(options.outDir);
    await mkdir(outRoot, { recursive: true });
    for (const record of divergences) {
      const caseDir = resolve(outRoot, record.id);
      await writeReproducer(caseDir, record);
      record.outputDir = caseDir;
    }
    const summaryPayload = {
      tool: 'agent-plugins-conformance-kit',
      mode: 'fuzz',
      seed: options.seed,
      cases,
      adapters: launches.map((l) => l.name),
      agreed,
      skipped,
      rawDivergences,
      uniqueDivergences: divergences.length,
      divergences: divergences.map((d) => ({
        id: d.id,
        caseIndex: d.caseIndex,
        duplicateCases: d.duplicateCases,
        channels: d.channels,
        details: d.details,
        originalSize: d.originalSize,
        minimizedSize: d.minimizedSize,
        shrinkTests: d.shrinkTests,
        shrinkExhausted: d.shrinkExhausted,
        ruleId: d.fixture.ruleId,
      })),
    };
    await writeFile(join(outRoot, 'summary.json'), `${JSON.stringify(summaryPayload, null, 2)}\n`, 'utf8');
  }

  return {
    seed: options.seed,
    cases,
    adapters: launches.map((l) => l.name),
    agreed,
    skipped,
    rawDivergences,
    divergences,
    ...(options.outDir !== undefined ? { outDir: resolve(options.outDir) } : {}),
  };
}
