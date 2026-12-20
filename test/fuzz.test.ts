import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRng, detectDivergence, fuzzAdapters, generateFuzzCase } from '../src/fuzz.js';
import { loadCorpus } from '../src/runner.js';
import { packageRoot } from '../src/rules.js';

const CLI = join(packageRoot, 'dist', 'cli.js');

function runCli(args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: packageRoot });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += String(c)));
    child.stderr.on('data', (c) => (stderr += String(c)));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('seeded fuzz generator determinism', () => {
  it('produces identical PRNG sequences and plugin trees for the same seed', () => {
    const r1 = createRng(1337);
    const r2 = createRng(1337);
    expect(Array.from({ length: 16 }, () => r1.next())).toEqual(
      Array.from({ length: 16 }, () => r2.next()),
    );

    const casesA = Array.from({ length: 14 }, (_, i) => generateFuzzCase(42, i));
    const casesB = Array.from({ length: 14 }, (_, i) => generateFuzzCase(42, i));
    expect(casesA).toEqual(casesB);

    // Different seed produces distinct trees.
    const casesC = Array.from({ length: 14 }, (_, i) => generateFuzzCase(99, i));
    expect(casesC).not.toEqual(casesA);
  });

  it('covers all grammar mutation families within 14 cases', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 14; i++) {
      for (const cat of generateFuzzCase(7, i).categories) seen.add(cat);
    }
    expect([...seen].sort()).toEqual([
      'hooks-json',
      'manifest-edge-cases',
      'mcp-malformed',
      'skills-structure',
      'skills-unicode-case',
      'symlink-escape',
      'unknown-manifest-fields',
    ]);
  });
});

describe('detectDivergence', () => {
  it('agrees when two reports differ only in rejection prose or ordering', () => {
    expect(
      detectDivergence([
        {
          kind: 'report',
          adapter: 'a',
          report: { rejected: 'bad-schema', loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] },
        },
        {
          kind: 'report',
          adapter: 'b',
          report: { rejected: 'schema-invalid', loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] },
        },
      ]),
    ).toBeNull();

    expect(
      detectDivergence([
        {
          kind: 'report',
          adapter: 'a',
          report: { rejected: null, loaded: { skills: ['b', 'a'], mcpServers: [] }, skipped: [], reported: [] },
        },
        {
          kind: 'report',
          adapter: 'b',
          report: { rejected: null, loaded: { skills: ['a', 'b'], mcpServers: [] }, skipped: [], reported: [] },
        },
      ]),
    ).toBeNull();
  });

  it('classifies rejected, skills, mcpServers, reported, and adapter-error disagreements', () => {
    const rej = detectDivergence([
      {
        kind: 'report',
        adapter: 'a',
        report: { rejected: null, loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] },
      },
      {
        kind: 'report',
        adapter: 'b',
        report: { rejected: 'strict', loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] },
      },
    ]);
    expect(rej?.channels).toEqual(['0:1|rejected']);

    const err = detectDivergence([
      { kind: 'error', adapter: 'a', error: 'crashed' },
      {
        kind: 'report',
        adapter: 'b',
        report: { rejected: null, loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] },
      },
    ]);
    expect(err?.channels).toEqual(['0:1|error:0']);
  });
});

describe('differential fuzzing with ddmin shrinking', () => {
  let workDir: string;
  let conformantAdapter: string;
  let strictUnknownKeyAdapter: string;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'apconform-fuzz-test-'));

    // Synthetic Adapter A: loads valid plugin.json, reports unknown top-level fields, ignores hooks.json.
    conformantAdapter = join(workDir, 'adapter-a.mjs');
    await writeFile(
      conformantAdapter,
      `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const PERMITTED = new Set(['$schema','name','version','description','author','homepage','repository','license','keywords','extensions']);
const root = process.argv[2];
let m;
try { m = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8')); } catch {
  console.log(JSON.stringify({ rejected: 'missing', loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] }));
  process.exit(0);
}
if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.$schema !== 'string' || typeof m.name !== 'string') {
  console.log(JSON.stringify({ rejected: 'invalid', loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] }));
  process.exit(0);
}
const reported = Object.keys(m).filter((k) => !PERMITTED.has(k)).map((field) => ({ field }));
console.log(JSON.stringify({ rejected: null, loaded: { skills: [], mcpServers: [] }, skipped: [], reported }));
`,
      'utf8',
    );

    // Synthetic Adapter B: deliberately buggy on §5.2 (spec issue #77): rejects on ANY
    // unknown top-level manifest field instead of reporting and ignoring it.
    strictUnknownKeyAdapter = join(workDir, 'adapter-b.mjs');
    await writeFile(
      strictUnknownKeyAdapter,
      `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const PERMITTED = new Set(['$schema','name','version','description','author','homepage','repository','license','keywords','extensions']);
const root = process.argv[2];
let m;
try { m = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8')); } catch {
  console.log(JSON.stringify({ rejected: 'missing', loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] }));
  process.exit(0);
}
if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.$schema !== 'string' || typeof m.name !== 'string') {
  console.log(JSON.stringify({ rejected: 'invalid', loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] }));
  process.exit(0);
}
const unknown = Object.keys(m).filter((k) => !PERMITTED.has(k));
if (unknown.length > 0) {
  console.log(JSON.stringify({ rejected: 'additional-properties', loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] }));
  process.exit(0);
}
console.log(JSON.stringify({ rejected: null, loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] }));
`,
      'utf8',
    );
  });

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('detects a synthetic divergence, shrinks it to the minimal file/keys, writes valid fixture.json, and cleans temp dirs', async () => {
    const outDir = join(workDir, 'out-1');
    const beforeTmp = new Set((await readdir(tmpdir())).filter((n) => n.startsWith('apconform-fuzz-')));

    const result = await fuzzAdapters({
      seed: 12,
      cases: 8,
      adapters: [
        { name: 'conformant', path: conformantAdapter },
        { name: 'strict-unknown', path: strictUnknownKeyAdapter },
      ],
      outDir,
      maxShrinkTests: 100,
    });

    const afterTmp = (await readdir(tmpdir())).filter(
      (n) => n.startsWith('apconform-fuzz-') && !beforeTmp.has(n),
    );
    expect(afterTmp).toEqual([]);

    expect(result.rawDivergences).toBeGreaterThanOrEqual(1);
    expect(result.divergences.length).toBeGreaterThanOrEqual(1);

    const first = result.divergences[0]!;
    expect(first.channels).toEqual(['0:1|rejected']);
    // ddmin must strip away all skills/, mcp.json, hooks.json, outside/, leaving ONLY plugin.json!
    expect(Object.keys(first.minimizedTree.files)).toEqual(['plugin.json']);
    expect(first.minimizedTree.outsideFiles).toBeUndefined();
    expect(first.minimizedTree.links).toBeUndefined();

    // And inside plugin.json, ONLY $schema, name, and 1 single unknown key remain!
    const shrunkManifest = JSON.parse(first.minimizedTree.files['plugin.json'] as string) as Record<string, unknown>;
    const keys = Object.keys(shrunkManifest).sort();
    expect(keys).toHaveLength(3);
    expect(keys).toContain('$schema');
    expect(keys).toContain('name');
    const unknownKey = keys.find((k) => k !== '$schema' && k !== 'name')!;
    expect(unknownKey).toBeTruthy();

    // Emitted directory contains fixture.json, divergence.json, plugin/plugin.json, and summary.json.
    expect(existsSync(join(outDir, 'summary.json'))).toBe(true);
    expect(existsSync(join(outDir, first.id, 'fixture.json'))).toBe(true);
    expect(existsSync(join(outDir, first.id, 'divergence.json'))).toBe(true);
    expect(existsSync(join(outDir, first.id, 'plugin', 'plugin.json'))).toBe(true);

    // Proves the emitted fixture.json + plugin/ is directly loadable by loadCorpus()!
    const corpusRoot = join(workDir, 'corpus-check');
    await mkdir(join(corpusRoot, 'regressions'), { recursive: true });
    await cp(join(outDir, first.id), join(corpusRoot, 'regressions', 'fuzz-repro'), { recursive: true });
    const loaded = await loadCorpus({ root: corpusRoot, groups: ['regressions'] });
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.expect.rejected).toBeNull();
    expect(loaded[0]?.expect.reported).toEqual([{ field: unknownKey }]);
  });

  it('produces identical outputs across two seeded CLI fuzz runs and exits 0 when adapters agree', async () => {
    const outA = join(workDir, 'cli-a');
    const outB = join(workDir, 'cli-b');

    const runA = await runCli([
      'fuzz',
      '--seed',
      '12',
      '--cases',
      '7',
      '--adapters',
      `${conformantAdapter},${strictUnknownKeyAdapter}`,
      '--out',
      outA,
      '--quiet',
    ]);
    const runB = await runCli([
      'fuzz',
      '--seed',
      '12',
      '--cases',
      '7',
      '--adapters',
      `${conformantAdapter},${strictUnknownKeyAdapter}`,
      '--out',
      outB,
      '--quiet',
    ]);

    expect(runA.code).toBe(1);
    expect(runB.code).toBe(1);
    expect(await readFile(join(outA, 'summary.json'), 'utf8')).toBe(
      await readFile(join(outB, 'summary.json'), 'utf8'),
    );
    expect(await readFile(join(outA, 'case-001', 'fixture.json'), 'utf8')).toBe(
      await readFile(join(outB, 'case-001', 'fixture.json'), 'utf8'),
    );

    // Agreeing adapters exit 0 with 0 divergences.
    const agree = await runCli([
      'fuzz',
      '--seed',
      '12',
      '--cases',
      '5',
      '--adapters',
      `${conformantAdapter},${conformantAdapter}`,
      '--quiet',
    ]);
    expect(agree.code).toBe(0);
    expect(agree.stdout).toContain('0 diverged (0 unique)');
  });

  it('rejects invalid CLI options with exit code 2', async () => {
    const missingSeed = await runCli(['fuzz', '--adapters', `${conformantAdapter},${strictUnknownKeyAdapter}`]);
    expect(missingSeed.code).toBe(2);
    expect(missingSeed.stderr).toContain('--seed requires a value');

    const oneAdapter = await runCli(['fuzz', '--seed', '1', '--adapters', conformantAdapter]);
    expect(oneAdapter.code).toBe(2);
    expect(oneAdapter.stderr).toContain('at least 2');

    const badSeed = await runCli(['fuzz', '--seed', '-5', '--adapters', `${conformantAdapter},${strictUnknownKeyAdapter}`]);
    expect(badSeed.code).toBe(2);
  });
});
