import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SPEC_VERSION, packageRoot, type SpecVersion } from '../../src/rules.js';

const CACHE_DIR = join(packageRoot, '.cache');

/**
 * The published specification text, cached under .cache/ so a suite run costs one fetch.
 * Delete the cache (or run `npm run verify:sources`) to re-check against upstream.
 */
export async function fetchSpec(specVersion: SpecVersion = DEFAULT_SPEC_VERSION): Promise<string> {
  const specUrl = `https://raw.githubusercontent.com/agentplugins/agent-plugins-spec/main/spec/${specVersion}.md`;
  const cacheFile = join(CACHE_DIR, `spec-${specVersion}.md`);
  if (existsSync(cacheFile)) return readFile(cacheFile, 'utf8');

  let response: Response;
  try {
    response = await fetch(specUrl, { signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new Error(
      `could not fetch ${specUrl} (${err instanceof Error ? err.message : String(err)}). ` +
        'This test verifies rules against the published specification and needs network access.',
    );
  }
  if (!response.ok) throw new Error(`${specUrl} returned HTTP ${response.status}`);

  const text = await response.text();
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(cacheFile, text);
  return text;
}

/** Section numbers the specification actually defines, from its own headings. */
export function specSections(spec: string): Set<string> {
  const sections = new Set<string>();
  for (const match of spec.matchAll(/^#{2,5} (\d+(?:\.\d+)*)[.\s]/gm)) {
    const number = match[1];
    if (number !== undefined) sections.add(number);
  }
  return sections;
}
