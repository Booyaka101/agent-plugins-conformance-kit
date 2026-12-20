import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLoopbackProbe, evaluateSubprocessCaptures, runRuntimeProbe } from '../src/probe.js';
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

describe('runtime observability probe (fake-MCP shim + loopback proxy)', () => {
  let workDir: string;
  let cleanLoadOnlyAdapter: string;
  let schemaFetchingAdapter: string;
  let conformantLauncherAdapter: string;
  let buggyLauncherAdapter: string;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'apconform-probe-test-'));

    // 1. Load-only adapter (does not fetch schema, does not launch MCP subprocesses).
    cleanLoadOnlyAdapter = join(workDir, 'load-only.mjs');
    await writeFile(
      cleanLoadOnlyAdapter,
      `console.log(JSON.stringify({ rejected: null, loaded: { skills: [], mcpServers: ['expanding', 'default-cwd'] }, skipped: [], reported: [] }));\n`,
      'utf8',
    );

    // 2. Non-conformant adapter that attempts to fetch plugin.schema.json through HTTP_PROXY.
    schemaFetchingAdapter = join(workDir, 'schema-fetcher.mjs');
    await writeFile(
      schemaFetchingAdapter,
      `import { request } from 'node:http';
const proxy = process.env.HTTP_PROXY;
if (proxy) {
  const u = new URL(proxy);
  await new Promise((resolve) => {
    const req = request({ host: u.hostname, port: Number(u.port), method: 'GET', path: 'http://agent-plugins.org/schemas/1.0.0/plugin.schema.json' }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', resolve);
    req.end();
  });
}
console.log(JSON.stringify({ rejected: null, loaded: { skills: [], mcpServers: [] }, skipped: [], reported: [] }));
`,
      'utf8',
    );

    // 3. Conformant runtime launcher adapter: launches mcp.json stdio servers with proper
    //    PLUGIN_ROOT, dedicated persistent PLUGIN_DATA, and §9.2 expansion rules.
    conformantLauncherAdapter = join(workDir, 'conformant-launcher.mjs');
    await writeFile(
      conformantLauncherAdapter,
      `import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pluginDir = realpathSync(process.argv[2]);
const pluginData = join(tmpdir(), 'apconform-probe-data-' + process.pid);
mkdirSync(pluginData, { recursive: true });

try {
  const expand = (str) =>
    str
      .replaceAll('\${PLUGIN_ROOT}', pluginDir)
      .replaceAll('\${PLUGIN_DATA}', pluginData);

  const mcp = JSON.parse(readFileSync(join(pluginDir, 'mcp.json'), 'utf8'));

  function launchServer(server) {
    const args = (server.args ?? []).map(expand);
    const env = { ...process.env };
    for (const [k, v] of Object.entries(server.env ?? {})) {
      // §9.2: expand values only, never keys; reserved names overridden by client below.
      env[k] = expand(v);
    }
    env.PLUGIN_ROOT = pluginDir;
    env.PLUGIN_DATA = pluginData;
    const cwd = server.cwd ? expand(server.cwd) : pluginDir;
    const initReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n';
    spawnSync(server.command, args, { input: initReq, cwd, env, encoding: 'utf8', timeout: 5000 });
  }

  // Launch expanding twice to verify PLUGIN_DATA persistence, plus default-cwd once.
  launchServer(mcp.mcpServers.expanding);
  launchServer(mcp.mcpServers.expanding);
  launchServer(mcp.mcpServers['default-cwd']);

  console.log(JSON.stringify({
    rejected: null,
    loaded: { skills: [], mcpServers: Object.keys(mcp.mcpServers) },
    skipped: [],
    reported: [],
  }));
} finally {
  rmSync(pluginData, { recursive: true, force: true });
}
`,
      'utf8',
    );

    // 4. Buggy runtime launcher adapter: violates §9.1, §9.2, and §7.2.1 default cwd.
    buggyLauncherAdapter = join(workDir, 'buggy-launcher.mjs');
    await writeFile(
      buggyLauncherAdapter,
      `import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pluginDir = realpathSync(process.argv[2]);
const mcp = JSON.parse(readFileSync(join(pluginDir, 'mcp.json'), 'utf8'));

// Buggy expander: strips unknown placeholders, expands env keys, lets plugin env override PLUGIN_ROOT, omits PLUGIN_DATA!
const buggyExpand = (str) =>
  str
    .replaceAll('\${PLUGIN_ROOT}', pluginDir)
    .replaceAll('\${PLUGIN_DATA}', pluginDir)
    .replace(/\\$\\{[A-Z0-9_]+\\}/g, '');

for (const [name, server] of Object.entries(mcp.mcpServers)) {
  const args = (server.args ?? []).map(buggyExpand);
  const env = { ...process.env, PLUGIN_ROOT: pluginDir };
  delete env.PLUGIN_DATA;
  for (const [k, v] of Object.entries(server.env ?? {})) {
    env[buggyExpand(k)] = buggyExpand(v);
  }
  // Bug: launches default-cwd in tmpdir instead of pluginDir.
  const cwd = server.cwd ? buggyExpand(server.cwd) : tmpdir();
  const initReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n';
  spawnSync(server.command, args, { input: initReq, cwd, env, encoding: 'utf8', timeout: 5000 });
}

console.log(JSON.stringify({
  rejected: null,
  loaded: { skills: [], mcpServers: Object.keys(mcp.mcpServers) },
  skipped: [],
  reported: [],
}));
`,
      'utf8',
    );
  });

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('catches schema fetch attempts on the loopback HTTP proxy', async () => {
    const res = await runRuntimeProbe({ adapter: schemaFetchingAdapter });
    expect(res.schemaFetchAttempts.length).toBeGreaterThanOrEqual(1);
    const noFetch = res.checks.find((c) => c.ruleId === 'AP-5.2-NO-SCHEMA-FETCH');
    expect(noFetch?.status).toBe('fail');
    expect(noFetch?.detail).toContain('agent-plugins.org');
  });

  it('passes all 6 runtime checks when a conformant adapter launches the fake-MCP shim and cleans temp dirs', async () => {
    const beforeTmp = new Set((await readdir(tmpdir())).filter((n) => n.startsWith('apconform-probe-')));
    const res = await runRuntimeProbe({ adapter: conformantLauncherAdapter, requireLaunch: true });
    const afterTmp = (await readdir(tmpdir())).filter(
      (n) => n.startsWith('apconform-probe-') && !beforeTmp.has(n),
    );

    expect(afterTmp).toEqual([]);
    expect(res.failed).toBe(0);
    expect(res.notObserved).toBe(0);
    expect(res.passed).toBe(6);
    for (const check of res.checks) {
      expect(check.status, `${check.ruleId}: ${check.detail}`).toBe('pass');
    }

    // Verify CLI exits 0 with --require-launch on conformant launcher.
    const cli = await runCli(['probe', '--adapter', conformantLauncherAdapter, '--require-launch']);
    expect(cli.code).toBe(0);
    expect(cli.stdout).toContain('6 pass  0 fail  0 not-observed');
  });

  it('catches every §9.1, §9.2, and §7.2.1 violation on a buggy runtime launcher', async () => {
    const res = await runRuntimeProbe({ adapter: buggyLauncherAdapter, requireLaunch: true });
    const byId = new Map(res.checks.map((c) => [c.ruleId, c]));

    expect(byId.get('AP-5.2-NO-SCHEMA-FETCH')?.status).toBe('pass');
    expect(byId.get('AP-9.1-SUBPROCESS-VARIABLES')?.status).toBe('fail');
    expect(byId.get('AP-9.2-EXPANSION-SCOPE')?.status).toBe('fail');
    expect(byId.get('AP-9.2-LITERAL-UNKNOWN-PLACEHOLDER')?.status).toBe('fail');
    expect(byId.get('AP-9.2-RESERVED-ENV-NAMES')?.status).toBe('fail');
    expect(byId.get('AP-7.2.1-CWD-DEFAULT-PLUGIN-ROOT')?.status).toBe('fail');

    const cli = await runCli(['probe', '--adapter', buggyLauncherAdapter, '--require-launch']);
    expect(cli.code).toBe(1);
  });

  it('marks subprocess checks not-observed on load-only adapters unless --require-launch is passed', async () => {
    const soft = await runCli(['probe', '--adapter', cleanLoadOnlyAdapter]);
    expect(soft.code).toBe(0);
    expect(soft.stdout).toContain('1 pass  0 fail  5 not-observed');

    const strict = await runCli(['probe', '--adapter', cleanLoadOnlyAdapter, '--require-launch']);
    expect(strict.code).toBe(1);
    expect(strict.stdout).toContain('1 pass  5 fail  0 not-observed');
  });

  it('records loopback HTTP MCP requests and closes cleanly', async () => {
    const probe = await createLoopbackProbe();
    try {
      const response = await fetch(probe.mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-custom': '${PLUGIN_ROOT}' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize', params: {} }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { id: number; result: { serverInfo: { name: string } } };
      expect(body.id).toBe(7);
      expect(body.result.serverInfo.name).toBe('apconform-loopback-mcp');
      expect(probe.httpMcpRequests).toHaveLength(1);
      expect(probe.httpMcpRequests[0]?.headers['x-custom']).toBe('${PLUGIN_ROOT}');
    } finally {
      await probe.close();
    }
  });

  it('evaluates PLUGIN_DATA persistence across two launches in evaluateSubprocessCaptures', () => {
    const root = join(workDir, 'fake-root');
    const data = join(workDir, 'fake-data');
    const baseCapture = {
      serverTag: 'expanding',
      argv: ['--data', join(data, 'store'), '--root', root, '--unknown', '${UNKNOWN_VAR}'],
      cwd: root,
      env: {
        PLUGIN_ROOT: root,
        PLUGIN_DATA: data,
        CONFIG: join(root, 'config.json'),
        LITERAL_UNKNOWN: '${UNKNOWN_VAR}',
        '${PLUGIN_ROOT}': 'literal-key',
      },
      pluginDataExists: true,
      pluginDataWritable: true,
      pluginDataMarkerExisted: false,
    };

    const nonPersistent = evaluateSubprocessCaptures(
      [baseCapture, { ...baseCapture, pluginDataMarkerExisted: false }],
      root,
    );
    expect(nonPersistent.find((c) => c.ruleId === 'AP-9.1-SUBPROCESS-VARIABLES')?.status).toBe('fail');

    const persistent = evaluateSubprocessCaptures(
      [baseCapture, { ...baseCapture, pluginDataMarkerExisted: true }],
      root,
    );
    expect(persistent.find((c) => c.ruleId === 'AP-9.1-SUBPROCESS-VARIABLES')?.status).toBe('pass');
  });
});
