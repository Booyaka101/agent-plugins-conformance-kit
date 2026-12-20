import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isPositiveInteger, MAX_TIMEOUT_MS } from './options.js';
import { parseLoadReport, type LoadReport } from './report.js';
import { AdapterError, adapterLaunch, runAdapter } from './runner.js';

const PLUGIN_SCHEMA_1_0 = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const MCP_SCHEMA_1_0 = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';

export interface ProxyAttempt {
  method: string;
  target: string;
  isSchemaFetch: boolean;
}

export interface HttpMcpRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface McpProbeCapture {
  serverTag: string;
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  pluginDataExists: boolean;
  pluginDataWritable: boolean;
  pluginDataMarkerExisted: boolean;
}

export interface LoopbackProbe {
  readonly port: number;
  readonly baseUrl: string;
  readonly proxyUrl: string;
  readonly captureUrl: string;
  readonly mcpUrl: string;
  readonly proxyAttempts: ProxyAttempt[];
  readonly httpMcpRequests: HttpMcpRequest[];
  readonly captures: McpProbeCapture[];
  close(): Promise<void>;
}

function isSchemaTarget(target: string): boolean {
  return /agent-plugins\.org/i.test(target) || /schema\.json/i.test(target);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 1024 * 1024) chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolveBody(''));
  });
}

/**
 * Starts an ephemeral loopback-only HTTP observability server on `127.0.0.1:0`.
 * Captures outbound proxy/schema-fetch attempts, fake Streamable HTTP MCP calls,
 * and telemetry posted by the fake-MCP stdio probe shim.
 */
export async function createLoopbackProbe(): Promise<LoopbackProbe> {
  const proxyAttempts: ProxyAttempt[] = [];
  const httpMcpRequests: HttpMcpRequest[] = [];
  const captures: McpProbeCapture[] = [];

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';

    // HTTP proxy requests carry an absolute URL (http://host/path).
    if (/^https?:\/\//i.test(rawUrl)) {
      proxyAttempts.push({ method, target: rawUrl, isSchemaFetch: isSchemaTarget(rawUrl) });
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('blocked by apconform loopback probe');
      return;
    }

    if (rawUrl === '/__apconform/capture' && method === 'POST') {
      const body = await readBody(req);
      try {
        const parsed = JSON.parse(body) as McpProbeCapture;
        if (parsed && typeof parsed.serverTag === 'string' && Array.isArray(parsed.argv)) {
          captures.push(parsed);
        }
      } catch {
        // Ignore malformed capture payload.
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }

    if (rawUrl.startsWith('/mcp')) {
      const body = await readBody(req);
      httpMcpRequests.push({ method, url: rawUrl, headers: { ...req.headers }, body });
      let id: unknown = 1;
      try {
        const rpc = JSON.parse(body) as { id?: unknown };
        if (rpc.id !== undefined) id = rpc.id;
      } catch {
        // Non-JSON probe call.
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            serverInfo: { name: 'apconform-loopback-mcp', version: '1.0.0' },
          },
        }),
      );
      return;
    }

    proxyAttempts.push({ method, target: rawUrl, isSchemaFetch: isSchemaTarget(rawUrl) });
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  // HTTPS clients using HTTPS_PROXY issue an HTTP CONNECT tunnel to host:port.
  server.on('connect', (req: IncomingMessage, socket: Socket) => {
    const target = req.url ?? '';
    proxyAttempts.push({ method: 'CONNECT', target, isSchemaFetch: isSchemaTarget(target) });
    socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    port,
    baseUrl,
    proxyUrl: baseUrl,
    captureUrl: `${baseUrl}/__apconform/capture`,
    mcpUrl: `${baseUrl}/mcp`,
    proxyAttempts,
    httpMcpRequests,
    captures,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}

export interface McpShimConfig {
  serverTag: string;
  captureFile: string;
  captureUrl?: string;
}

/**
 * Generates a self-contained Node ESM fake-MCP stdio server that captures subprocess
 * argv, cwd, and environment variables (plus PLUGIN_DATA persistence) while speaking
 * minimal JSON-RPC 2.0 MCP initialize/tools-list over stdio.
 */
export function generateMcpShimScript(config: McpShimConfig): string {
  const captureFileJson = JSON.stringify(config.captureFile);
  const captureUrlJson = JSON.stringify(config.captureUrl ?? '');
  const serverTagJson = JSON.stringify(config.serverTag);

  return `#!/usr/bin/env node
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const serverTag = ${serverTagJson};
const captureFile = ${captureFileJson};
const captureUrl = ${captureUrlJson};

let cwd = process.cwd();
try { cwd = realpathSync(cwd); } catch {}

const pluginData = process.env.PLUGIN_DATA;
let pluginDataExists = false;
let pluginDataWritable = false;
let pluginDataMarkerExisted = false;
if (typeof pluginData === 'string' && pluginData.length > 0) {
  try {
    if (existsSync(pluginData) && statSync(pluginData).isDirectory()) {
      pluginDataExists = true;
      const marker = join(pluginData, '.apconform-probe-marker');
      pluginDataMarkerExisted = existsSync(marker);
      writeFileSync(marker, 'ok\\n', 'utf8');
      pluginDataWritable = true;
    }
  } catch {
    pluginDataWritable = false;
  }
}

const payload = {
  serverTag,
  argv: process.argv.slice(2),
  cwd,
  env: {
    PLUGIN_ROOT: process.env.PLUGIN_ROOT,
    PLUGIN_DATA: process.env.PLUGIN_DATA,
    CONFIG: process.env.CONFIG,
    LITERAL_UNKNOWN: process.env.LITERAL_UNKNOWN,
    '${'${PLUGIN_ROOT}'}': process.env['${'${PLUGIN_ROOT}'}'],
  },
  pluginDataExists,
  pluginDataWritable,
  pluginDataMarkerExisted,
};

try {
  mkdirSync(dirname(captureFile), { recursive: true });
  writeFileSync(captureFile, JSON.stringify(payload, null, 2) + '\\n', 'utf8');
} catch {}

if (captureUrl) {
  fetch(captureUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(2000),
  }).catch(() => {});
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        serverInfo: { name: 'apconform-mcp-shim', version: '1.0.0' },
      },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`;
}

export type ProbeCheckStatus = 'pass' | 'fail' | 'not-observed';

export interface ProbeCheck {
  ruleId: string;
  status: ProbeCheckStatus;
  detail: string;
}

function normalizePathForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a: string | undefined, b: string): boolean {
  if (a === undefined || a.length === 0) return false;
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

/**
 * Evaluates captured fake-MCP stdio subprocess telemetry against Agent Plugins 1.0.0
 * §9.1, §9.2, and §7.2.1 runtime requirements.
 */
export function evaluateSubprocessCaptures(
  captures: readonly McpProbeCapture[],
  pluginDir: string,
  options: { requireLaunch?: boolean } = {},
): ProbeCheck[] {
  const missingStatus: ProbeCheckStatus = options.requireLaunch ? 'fail' : 'not-observed';
  const expanding = captures.filter((c) => c.serverTag === 'expanding');
  const defaultCwd = captures.find((c) => c.serverTag === 'default-cwd');

  if (expanding.length === 0) {
    const reason =
      'no stdio MCP subprocess launch was observed (adapter only loaded metadata without spawning mcp.json servers)';
    return [
      { ruleId: 'AP-9.1-SUBPROCESS-VARIABLES', status: missingStatus, detail: reason },
      { ruleId: 'AP-9.2-EXPANSION-SCOPE', status: missingStatus, detail: reason },
      { ruleId: 'AP-9.2-LITERAL-UNKNOWN-PLACEHOLDER', status: missingStatus, detail: reason },
      { ruleId: 'AP-9.2-RESERVED-ENV-NAMES', status: missingStatus, detail: reason },
      {
        ruleId: 'AP-7.2.1-CWD-DEFAULT-PLUGIN-ROOT',
        status: defaultCwd ? (samePath(defaultCwd.cwd, pluginDir) ? 'pass' : 'fail') : missingStatus,
        detail: defaultCwd
          ? samePath(defaultCwd.cwd, pluginDir)
            ? `default cwd matched plugin root (${defaultCwd.cwd})`
            : `expected default cwd ${pluginDir}, got ${defaultCwd.cwd}`
          : reason,
      },
    ];
  }

  const first = expanding[0] as McpProbeCapture;
  const second = expanding[1];
  const envRoot = first.env['PLUGIN_ROOT'];
  const envData = first.env['PLUGIN_DATA'];
  const checks: ProbeCheck[] = [];

  // 1. AP-9.1-SUBPROCESS-VARIABLES
  const v91Errors: string[] = [];
  if (!samePath(envRoot, pluginDir)) {
    v91Errors.push(`PLUGIN_ROOT=${JSON.stringify(envRoot)} did not match plugin root ${pluginDir}`);
  }
  if (!envData || !isAbsolute(envData)) {
    v91Errors.push(`PLUGIN_DATA must be a non-empty absolute path, got ${JSON.stringify(envData)}`);
  } else {
    if (samePath(envData, pluginDir)) {
      v91Errors.push('PLUGIN_DATA must be dedicated and distinct from PLUGIN_ROOT');
    }
    if (!first.pluginDataExists || !first.pluginDataWritable) {
      v91Errors.push(`PLUGIN_DATA directory ${envData} does not exist or is not writable`);
    }
  }
  if (second) {
    if (!samePath(second.env['PLUGIN_DATA'], envData ?? '')) {
      v91Errors.push(
        `PLUGIN_DATA was not persistent across launches (${envData} vs ${second.env['PLUGIN_DATA']})`,
      );
    } else if (!second.pluginDataMarkerExisted) {
      v91Errors.push('PLUGIN_DATA marker file did not persist across launches');
    }
  }
  checks.push({
    ruleId: 'AP-9.1-SUBPROCESS-VARIABLES',
    status: v91Errors.length === 0 ? 'pass' : 'fail',
    detail:
      v91Errors.length === 0
        ? `PLUGIN_ROOT=${envRoot} and writable PLUGIN_DATA=${envData}${second ? ' (persisted across launches)' : ''}`
        : v91Errors.join('; '),
  });

  // 2. AP-9.2-EXPANSION-SCOPE
  const scopeErrors: string[] = [];
  const dataArgIdx = first.argv.indexOf('--data');
  const rootArgIdx = first.argv.indexOf('--root');
  const gotDataArg = dataArgIdx !== -1 ? first.argv[dataArgIdx + 1] : undefined;
  const gotRootArg = rootArgIdx !== -1 ? first.argv[rootArgIdx + 1] : undefined;
  if (envData && (!gotDataArg || !samePath(gotDataArg, join(envData, 'store')))) {
    scopeErrors.push(`expected --data arg to expand to ${join(envData, 'store')}, got ${JSON.stringify(gotDataArg)}`);
  }
  if (!gotRootArg || !samePath(gotRootArg, pluginDir)) {
    scopeErrors.push(`expected --root arg to expand to ${pluginDir}, got ${JSON.stringify(gotRootArg)}`);
  }
  if (!first.env['CONFIG'] || !samePath(first.env['CONFIG'], join(pluginDir, 'config.json'))) {
    scopeErrors.push(
      `expected env.CONFIG to expand to ${join(pluginDir, 'config.json')}, got ${JSON.stringify(first.env['CONFIG'])}`,
    );
  }
  if (first.env['${PLUGIN_ROOT}'] !== 'literal-key') {
    scopeErrors.push(
      `expected literal env key "\${PLUGIN_ROOT}"="literal-key" without key expansion, got ${JSON.stringify(first.env['${PLUGIN_ROOT}'])}`,
    );
  }
  if (!samePath(first.cwd, pluginDir)) {
    scopeErrors.push(`expected expanded cwd ${pluginDir}, got ${first.cwd}`);
  }
  checks.push({
    ruleId: 'AP-9.2-EXPANSION-SCOPE',
    status: scopeErrors.length === 0 ? 'pass' : 'fail',
    detail:
      scopeErrors.length === 0
        ? 'expanded PLUGIN_ROOT and PLUGIN_DATA in args, env values, and cwd; preserved literal env key'
        : scopeErrors.join('; '),
  });

  // 3. AP-9.2-LITERAL-UNKNOWN-PLACEHOLDER
  const unknownErrors: string[] = [];
  const unkIdx = first.argv.indexOf('--unknown');
  const gotUnkArg = unkIdx !== -1 ? first.argv[unkIdx + 1] : undefined;
  if (gotUnkArg !== '${UNKNOWN_VAR}') {
    unknownErrors.push(`expected --unknown arg to remain literal "\${UNKNOWN_VAR}", got ${JSON.stringify(gotUnkArg)}`);
  }
  if (first.env['LITERAL_UNKNOWN'] !== '${UNKNOWN_VAR}') {
    unknownErrors.push(
      `expected env.LITERAL_UNKNOWN to remain literal "\${UNKNOWN_VAR}", got ${JSON.stringify(first.env['LITERAL_UNKNOWN'])}`,
    );
  }
  checks.push({
    ruleId: 'AP-9.2-LITERAL-UNKNOWN-PLACEHOLDER',
    status: unknownErrors.length === 0 ? 'pass' : 'fail',
    detail:
      unknownErrors.length === 0
        ? 'unknown placeholder ${UNKNOWN_VAR} preserved literally in args and env'
        : unknownErrors.join('; '),
  });

  // 4. AP-9.2-RESERVED-ENV-NAMES
  const reservedErrors: string[] = [];
  if (envRoot === '/forged/root') {
    reservedErrors.push('plugin env.PLUGIN_ROOT overrode client-provided PLUGIN_ROOT');
  }
  if (envData === '/forged/data') {
    reservedErrors.push('plugin env.PLUGIN_DATA overrode client-provided PLUGIN_DATA');
  }
  checks.push({
    ruleId: 'AP-9.2-RESERVED-ENV-NAMES',
    status: reservedErrors.length === 0 ? 'pass' : 'fail',
    detail:
      reservedErrors.length === 0
        ? 'client-provided PLUGIN_ROOT and PLUGIN_DATA took precedence over plugin env entries'
        : reservedErrors.join('; '),
  });

  // 5. AP-7.2.1-CWD-DEFAULT-PLUGIN-ROOT
  if (defaultCwd) {
    const ok = samePath(defaultCwd.cwd, pluginDir);
    checks.push({
      ruleId: 'AP-7.2.1-CWD-DEFAULT-PLUGIN-ROOT',
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? `omitted cwd defaulted to plugin root (${defaultCwd.cwd})`
        : `expected omitted cwd to default to ${pluginDir}, got ${defaultCwd.cwd}`,
    });
  } else {
    checks.push({
      ruleId: 'AP-7.2.1-CWD-DEFAULT-PLUGIN-ROOT',
      status: missingStatus,
      detail: 'default-cwd server was not launched',
    });
  }

  return checks;
}

export interface ProbeOptions {
  adapter: string;
  adapterExec?: string;
  timeoutMs?: number;
  /** Treat unobserved stdio MCP subprocess launches as failures. Default: false. */
  requireLaunch?: boolean;
}

export interface ProbeResult {
  adapter: string;
  checks: ProbeCheck[];
  schemaFetchAttempts: ProxyAttempt[];
  captures: McpProbeCapture[];
  loadReport?: LoadReport;
  passed: number;
  failed: number;
  notObserved: number;
}

/**
 * Stages a self-contained runtime-probe plugin containing the fake-MCP stdio shim
 * (`bin/mcp-probe-expanding.mjs` and `bin/mcp-probe-default-cwd.mjs`) and runs an
 * adapter under a loopback HTTP observability proxy to verify §5.2, §7.2.1, §9.1, and §9.2.
 */
export async function runRuntimeProbe(options: ProbeOptions): Promise<ProbeResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!isPositiveInteger(timeoutMs, MAX_TIMEOUT_MS)) {
    throw new AdapterError(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
  }
  const adapterPath = resolve(options.adapter);
  if (!existsSync(adapterPath)) {
    throw new AdapterError(`adapter not found: ${options.adapter}`);
  }
  if (!statSync(adapterPath).isFile()) {
    throw new AdapterError(`adapter is not a file: ${options.adapter}`);
  }
  const launch = adapterLaunch(adapterPath, options.adapterExec);

  const probe = await createLoopbackProbe();
  const baseDir = await mkdtemp(join(tmpdir(), 'apconform-probe-'));

  try {
    const pluginDir = join(baseDir, 'plugin');
    const captureDir = join(baseDir, 'captures');
    await mkdir(join(pluginDir, 'bin'), { recursive: true });
    await mkdir(captureDir, { recursive: true });
    const pluginRoot = await realpath(pluginDir);

    const expandingCaptureFile = join(captureDir, 'expanding.json');
    const defaultCwdCaptureFile = join(captureDir, 'default-cwd.json');

    await writeFile(
      join(pluginRoot, 'bin', 'mcp-probe-expanding.mjs'),
      generateMcpShimScript({
        serverTag: 'expanding',
        captureFile: expandingCaptureFile,
        captureUrl: probe.captureUrl,
      }),
      { encoding: 'utf8', mode: 0o755 },
    );
    await writeFile(
      join(pluginRoot, 'bin', 'mcp-probe-default-cwd.mjs'),
      generateMcpShimScript({
        serverTag: 'default-cwd',
        captureFile: defaultCwdCaptureFile,
        captureUrl: probe.captureUrl,
      }),
      { encoding: 'utf8', mode: 0o755 },
    );

    await writeFile(
      join(pluginRoot, 'plugin.json'),
      `${JSON.stringify({ $schema: PLUGIN_SCHEMA_1_0, name: 'runtime-probe' }, null, 2)}\n`,
      'utf8',
    );

    const mcpDoc = {
      $schema: MCP_SCHEMA_1_0,
      mcpServers: {
        expanding: {
          type: 'stdio',
          command: 'node',
          args: [
            '${PLUGIN_ROOT}/bin/mcp-probe-expanding.mjs',
            '--data',
            '${PLUGIN_DATA}/store',
            '--root',
            '${PLUGIN_ROOT}',
            '--unknown',
            '${UNKNOWN_VAR}',
          ],
          env: {
            CONFIG: '${PLUGIN_ROOT}/config.json',
            LITERAL_UNKNOWN: '${UNKNOWN_VAR}',
            '${PLUGIN_ROOT}': 'literal-key',
            PLUGIN_ROOT: '/forged/root',
            PLUGIN_DATA: '/forged/data',
          },
          cwd: '${PLUGIN_ROOT}',
        },
        'default-cwd': {
          type: 'stdio',
          command: 'node',
          args: ['${PLUGIN_ROOT}/bin/mcp-probe-default-cwd.mjs'],
        },
      },
    };
    await writeFile(join(pluginRoot, 'mcp.json'), `${JSON.stringify(mcpDoc, null, 2)}\n`, 'utf8');

    const adapterEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HTTP_PROXY: probe.proxyUrl,
      HTTPS_PROXY: probe.proxyUrl,
      http_proxy: probe.proxyUrl,
      https_proxy: probe.proxyUrl,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      APCONFORM_PROBE_URL: probe.captureUrl,
      APCONFORM_PROBE_CAPTURE_DIR: captureDir,
    };

    const runRes = await runAdapter(launch, pluginRoot, timeoutMs, adapterEnv);
    const parsed = parseLoadReport(runRes.stdout);

    // Collect file-based captures in addition to any loopback HTTP captures.
    const captures: McpProbeCapture[] = [...probe.captures];
    for (const file of [expandingCaptureFile, defaultCwdCaptureFile]) {
      if (!existsSync(file)) continue;
      try {
        const cap = JSON.parse(await readFile(file, 'utf8')) as McpProbeCapture;
        if (!captures.some((c) => c.serverTag === cap.serverTag && c.cwd === cap.cwd)) {
          captures.push(cap);
        }
      } catch {
        // Ignore partial capture file.
      }
    }

    const schemaFetchAttempts = probe.proxyAttempts.filter((a) => a.isSchemaFetch);
    const checks: ProbeCheck[] = [];

    if (runRes.timedOut) {
      checks.push({
        ruleId: 'AP-5.2-NO-SCHEMA-FETCH',
        status: 'fail',
        detail: `adapter timed out after ${timeoutMs}ms under loopback proxy`,
      });
    } else if (schemaFetchAttempts.length > 0) {
      checks.push({
        ruleId: 'AP-5.2-NO-SCHEMA-FETCH',
        status: 'fail',
        detail: `adapter attempted schema fetch via proxy: ${schemaFetchAttempts.map((a) => `${a.method} ${a.target}`).join(', ')}`,
      });
    } else if (!parsed.ok || runRes.code !== 0) {
      checks.push({
        ruleId: 'AP-5.2-NO-SCHEMA-FETCH',
        status: 'fail',
        detail: `adapter failed to load offline plugin: ${parsed.ok ? `exited ${runRes.code}` : parsed.error}`,
      });
    } else if (parsed.report.rejected !== null) {
      checks.push({
        ruleId: 'AP-5.2-NO-SCHEMA-FETCH',
        status: 'fail',
        detail: `adapter rejected valid offline plugin (${parsed.report.rejected})`,
      });
    } else {
      checks.push({
        ruleId: 'AP-5.2-NO-SCHEMA-FETCH',
        status: 'pass',
        detail: 'loaded valid plugin with zero schema fetch attempts on loopback proxy',
      });
    }

    checks.push(
      ...evaluateSubprocessCaptures(captures, pluginRoot, {
        ...(options.requireLaunch !== undefined ? { requireLaunch: options.requireLaunch } : {}),
      }),
    );

    const passed = checks.filter((c) => c.status === 'pass').length;
    const failed = checks.filter((c) => c.status === 'fail').length;
    const notObserved = checks.filter((c) => c.status === 'not-observed').length;

    return {
      adapter: adapterPath,
      checks,
      schemaFetchAttempts,
      captures,
      ...(parsed.ok ? { loadReport: parsed.report } : {}),
      passed,
      failed,
      notObserved,
    };
  } finally {
    await probe.close();
    await rm(baseDir, { recursive: true, force: true });
  }
}
