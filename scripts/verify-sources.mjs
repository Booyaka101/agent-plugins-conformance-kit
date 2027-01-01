#!/usr/bin/env node
// Checks the kit still agrees with its sources. Run it in CI and before a release.
//
//   npm run verify:sources
//
// Fails if a rules.json quote has drifted from the published specification, if a
// checklist item this kit claims to cover has changed wording, or if either JSON schema
// no longer has the shape the fixtures assert against.

import { readFileSync } from 'node:fs';

const read = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));

const ruleTables = [
  { file: 'rules.json', expectedVersion: '1.0.0' },
  { file: 'rules.1.1.0.json', expectedVersion: '1.1.0' },
].map(({ file, expectedVersion }) => ({ file, expectedVersion, table: read(file) }));
const checklist = read('checklist.json');

const problems = [];
const notes = [];
const fail = (message) => problems.push(message);

async function get(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30_000),
    headers: { 'user-agent': 'agent-plugins-conformance-kit/verify-sources' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/** Visible text of an HTML page, whitespace-collapsed. */
function textOf(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x2F;/g, '/')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// Markup decides spacing on a rendered page: `hyphens (<code>--</code>)` reads as
// "hyphens ( -- )" once tags become separators. Comparing without whitespace still
// catches any wording change while ignoring where the author put a <code> span.
const squash = (text) => text.replace(/\s+/g, '');

// --- the specifications -----------------------------------------------------
for (const { file, expectedVersion, table } of ruleTables) {
  if (table.specVersion !== expectedVersion) {
    fail(`${file}: specVersion is ${JSON.stringify(table.specVersion)}, expected ${JSON.stringify(expectedVersion)}`);
  }
  try {
    const spec = await get(table.specSource);
    let drifted = 0;
    const sections = new Set(
      [...spec.matchAll(/^#{2,5} (\d+(?:\.\d+)*)[.\s]/gm)].map((match) => match[1]),
    );
    for (const rule of table.rules) {
      if (!spec.includes(rule.quote)) {
        fail(`${file} ${rule.id}: quote is no longer a verbatim substring of the specification`);
        drifted++;
      }
      if (!sections.has(rule.section)) {
        fail(`${file} ${rule.id}: section ${rule.section} no longer appears in the specification`);
      }
    }
    notes.push(`specification ${table.specVersion}: ${table.rules.length - drifted}/${table.rules.length} quotes verbatim`);
  } catch (err) {
    fail(`could not read ${table.specSource}: ${err.message}`);
  }
}

// --- Agent Skills -----------------------------------------------------------
const seenSkillQuotes = new Set();
const skillRules = ruleTables.flatMap(({ table }) =>
  table.rules.filter((rule) => {
    if (!rule.agentSkills) return false;
    const key = `${rule.id}:${rule.agentSkills.quote}`;
    if (seenSkillQuotes.has(key)) return false;
    seenSkillQuotes.add(key);
    return true;
  }),
);
const agentSkillsSource = ruleTables[0].table.agentSkillsSource;
try {
  const text = squash(textOf(await get(agentSkillsSource)));
  let drifted = 0;
  for (const rule of skillRules) {
    if (!text.includes(squash(rule.agentSkills.quote))) {
      fail(`${rule.id}: Agent Skills constraint "${rule.agentSkills.quote}" is not on the page any more`);
      drifted++;
    }
  }
  notes.push(`agent skills: ${skillRules.length - drifted}/${skillRules.length} constraints present`);
} catch (err) {
  fail(`could not read ${agentSkillsSource}: ${err.message}`);
}

// --- the non-normative client checklist -------------------------------------
const items = checklist.sections.flatMap((section) => section.items);
try {
  const text = squash(textOf(await get(checklist.source)));
  let drifted = 0;
  for (const item of items) {
    if (!text.includes(squash(item.text))) {
      fail(`checklist item "${item.text}" is not on the published checklist any more`);
      drifted++;
    }
  }
  notes.push(`checklist: ${items.length - drifted}/${items.length} items present`);
} catch (err) {
  fail(`could not read ${checklist.source}: ${err.message}`);
}

// --- the JSON schemas (1.0.0 and 1.1.0) -------------------------------------
const checkSchema = ({ expectedId, required, closed = false, props = [], defs = [], hooksEvents = [] }) => (schema) => {
  if (closed && schema.additionalProperties !== false) return 'additionalProperties is no longer false';
  if (schema.properties?.$schema?.const !== expectedId) {
    return `$schema const is ${JSON.stringify(schema.properties?.$schema?.const)}, expected ${JSON.stringify(expectedId)}`;
  }
  if (JSON.stringify(schema.required) !== JSON.stringify(required)) {
    return `required is ${JSON.stringify(schema.required)}, expected ${JSON.stringify(required)}`;
  }
  for (const prop of props) {
    if (!(prop in (schema.properties ?? {}))) return `properties no longer defines ${prop}`;
  }
  for (const def of defs) {
    if (!(def in (schema.$defs ?? {}))) return `$defs no longer defines ${def}`;
  }
  for (const event of hooksEvents) {
    if (!(event in (schema.properties?.hooks?.properties ?? {}))) {
      return `hooks.properties no longer defines ${event}`;
    }
  }
  return null;
};

const SCHEMAS = [
  {
    url: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    spec: { required: ['$schema', 'name'], closed: true },
  },
  {
    url: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    spec: { required: ['$schema', 'mcpServers'], defs: ['stdioServer', 'streamableHttpServer', 'sseServer'] },
  },
  {
    url: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
    spec: { required: ['$schema', 'name'], closed: true, props: ['displayName', 'privacyPolicyUrl', 'termsOfServiceUrl'] },
  },
  {
    url: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
    spec: { required: ['$schema', 'mcpServers'], defs: ['stdioServer', 'streamableHttpServer', 'sseServer', 'extensions'] },
  },
  {
    url: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
    spec: {
      required: ['$schema', 'hooks'],
      closed: true,
      defs: ['handlers', 'handler'],
      hooksEvents: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
    },
  },
].map(({ url, spec }) => ({ url, check: checkSchema({ expectedId: url, ...spec }) }));

for (const { url, check } of SCHEMAS) {
  try {
    const schema = JSON.parse(await get(url));
    const problem = check(schema);
    if (problem) fail(`${url}: ${problem}`);
    else {
      const label = url.split('/').slice(-2).join('/');
      notes.push(`schema: ${label} unchanged in the ways fixtures rely on`);
    }
  } catch (err) {
    fail(`could not read ${url}: ${err.message}`);
  }
}

// --- report -----------------------------------------------------------------
for (const note of notes) process.stdout.write(`ok   ${note}\n`);
for (const problem of problems) process.stdout.write(`FAIL ${problem}\n`);

if (problems.length > 0) {
  process.stdout.write(`\n${problems.length} source problem${problems.length === 1 ? '' : 's'}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`\nall sources agree\n`);
}
