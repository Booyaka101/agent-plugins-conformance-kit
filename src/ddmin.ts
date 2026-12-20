/**
 * Standalone, zero-dependency delta-debugging (ddmin) shrinker.
 *
 * Implements Zeller & Hildebrandt's (2002) ddmin algorithm to reduce any
 * ordered list, JSON object, or virtual plugin tree to a 1-minimal fixpoint
 * that preserves a caller-supplied predicate.
 */

export interface DdminOptions<T> {
  /** Maximum number of predicate evaluations before stopping early. Default: Infinity. */
  maxTests?: number;
  /** Optional deterministic key for memoizing candidate evaluations. */
  cacheKey?: (candidate: readonly T[]) => string;
  /** Verify the initial input matches the predicate before shrinking. Default: true. */
  verifyInitial?: boolean;
}

export interface DdminResult<T> {
  /** 1-minimal subset that satisfies the predicate (or best candidate if budget exhausted). */
  minimized: T[];
  /** Number of actual predicate invocations executed (excluding cache hits). */
  tests: number;
  /** Whether the initial input satisfied the predicate. */
  initialMatched: boolean;
  /** Whether shrinking stopped early because `maxTests` was reached. */
  exhausted: boolean;
}

export type Predicate<T> = (candidate: T) => boolean | Promise<boolean>;

/** Splits `items` into `n` contiguous non-empty slices (`1 <= n <= items.length`). */
function partition<T>(items: readonly T[], n: number): T[][] {
  const chunks: T[][] = [];
  const base = Math.floor(items.length / n);
  const extra = items.length % n;
  let offset = 0;
  for (let i = 0; i < n; i++) {
    const size = base + (i < extra ? 1 : 0);
    chunks.push(items.slice(offset, offset + size));
    offset += size;
  }
  return chunks;
}

/**
 * Reduces `items` to a 1-minimal subsequence for which `predicate` returns true.
 * Removing any single element from `minimized` makes `predicate` return false
 * (assuming monotonic/consistent predicate and sufficient `maxTests` budget).
 */
export async function ddmin<T>(
  items: readonly T[],
  predicate: Predicate<readonly T[]>,
  options: DdminOptions<T> = {},
): Promise<DdminResult<T>> {
  const maxTests = options.maxTests ?? Number.POSITIVE_INFINITY;
  if (maxTests !== Number.POSITIVE_INFINITY && (!Number.isSafeInteger(maxTests) || maxTests < 1)) {
    throw new RangeError(`ddmin maxTests must be a positive safe integer, got ${String(maxTests)}`);
  }

  const verifyInitial = options.verifyInitial ?? true;
  const cache = options.cacheKey ? new Map<string, boolean>() : undefined;
  let tests = 0;
  let exhausted = false;

  const check = async (candidate: readonly T[]): Promise<boolean> => {
    const key = options.cacheKey?.(candidate);
    if (key !== undefined && cache?.has(key)) {
      return cache.get(key) === true;
    }
    if (tests >= maxTests) {
      exhausted = true;
      return false;
    }
    tests += 1;
    const matched = Boolean(await predicate(candidate));
    if (key !== undefined) cache?.set(key, matched);
    return matched;
  };

  let current: T[] = [...items];

  if (verifyInitial) {
    const ok = await check(current);
    if (!ok) {
      return { minimized: current, tests, initialMatched: false, exhausted };
    }
  }

  let n = 2;
  while (current.length >= 2 && !exhausted) {
    const chunks = partition(current, n);
    let reduced = false;

    // 1. Try reducing to a single chunk (subset).
    for (const chunk of chunks) {
      if (exhausted) break;
      if (await check(chunk)) {
        current = chunk;
        n = 2;
        reduced = true;
        break;
      }
    }
    if (reduced || exhausted) continue;

    // 2. Try reducing to each complement. Skip for n === 2 because complements equal the
    //    two chunks already evaluated in step 1.
    if (n > 2) {
      for (let i = 0; i < chunks.length; i++) {
        if (exhausted) break;
        const complement: T[] = [];
        for (let j = 0; j < chunks.length; j++) {
          if (j !== i) complement.push(...(chunks[j] as T[]));
        }
        if (await check(complement)) {
          current = complement;
          n = Math.max(n - 1, 2);
          reduced = true;
          break;
        }
      }
    }
    if (reduced || exhausted) continue;

    // 3. Increase granularity until single-element complements have been tested.
    if (n < current.length) {
      n = Math.min(current.length, n * 2);
    } else {
      break;
    }
  }

  // Final check: when reduced to a single element, verify whether the empty list suffices.
  if (current.length === 1 && !exhausted) {
    if (await check([])) {
      current = [];
    }
  }

  return { minimized: current, tests, initialMatched: true, exhausted };
}

export interface DdminObjectResult<V> {
  minimized: Record<string, V>;
  tests: number;
  initialMatched: boolean;
  exhausted: boolean;
}

/**
 * Reduces a plain record's keys to a 1-minimal subset preserving `predicate`.
 */
export async function ddminObjectKeys<V>(
  obj: Readonly<Record<string, V>>,
  predicate: Predicate<Record<string, V>>,
  options: Omit<DdminOptions<string>, 'cacheKey'> = {},
): Promise<DdminObjectResult<V>> {
  const keys = Object.keys(obj).sort();
  const build = (subset: readonly string[]): Record<string, V> => {
    const out: Record<string, V> = {};
    for (const key of subset) {
      out[key] = obj[key] as V;
    }
    return out;
  };
  const result = await ddmin(keys, (subset) => predicate(build(subset)), {
    ...options,
    cacheKey: (subset) => subset.join('\0'),
  });
  return {
    minimized: build(result.minimized),
    tests: result.tests,
    initialMatched: result.initialMatched,
    exhausted: result.exhausted,
  };
}

export interface VirtualLink {
  /** Path of the symlink relative to the plugin root (POSIX separators). */
  path: string;
  /** Target path relative to the directory holding the link. */
  target: string;
  type: 'file' | 'dir';
}

export interface VirtualPluginTree {
  /** Plugin-relative POSIX file paths mapped to UTF-8 file contents. */
  files: Record<string, string>;
  /** Optional files staged in a sibling `outside/` directory for boundary-escape symlinks. */
  outsideFiles?: Record<string, string>;
  /** Optional symlinks created relative to the plugin root at staging time. */
  links?: VirtualLink[];
}

export interface DdminTreeOptions {
  /** Total predicate budget across all structural shrinking passes. Default: 256. */
  maxTests?: number;
  /** Verify the initial tree satisfies `predicate` before shrinking. Default: true. */
  verifyInitial?: boolean;
}

export interface DdminTreeSize {
  files: number;
  outsideFiles: number;
  links: number;
  bytes: number;
}

export interface DdminTreeResult {
  minimized: VirtualPluginTree;
  tests: number;
  passes: number;
  initialMatched: boolean;
  exhausted: boolean;
}

export function treeSize(tree: VirtualPluginTree): DdminTreeSize {
  let bytes = 0;
  for (const content of Object.values(tree.files)) bytes += content.length;
  for (const content of Object.values(tree.outsideFiles ?? {})) bytes += content.length;
  return {
    files: Object.keys(tree.files).length,
    outsideFiles: Object.keys(tree.outsideFiles ?? {}).length,
    links: tree.links?.length ?? 0,
    bytes,
  };
}

/** Stable canonical key for deduplicating identical virtual plugin trees. */
export function canonicalTreeKey(tree: VirtualPluginTree): string {
  const sortRecord = (rec: Record<string, string> | undefined): Array<[string, string]> =>
    rec ? Object.keys(rec).sort().map((k) => [k, rec[k] as string]) : [];
  const links = [...(tree.links ?? [])].sort((a, b) =>
    a.path.localeCompare(b.path) || a.target.localeCompare(b.target) || a.type.localeCompare(b.type),
  );
  return JSON.stringify({
    files: sortRecord(tree.files),
    outsideFiles: sortRecord(tree.outsideFiles),
    links,
  });
}

function cloneTree(tree: VirtualPluginTree): VirtualPluginTree {
  const out: VirtualPluginTree = { files: { ...tree.files } };
  if (tree.outsideFiles && Object.keys(tree.outsideFiles).length > 0) {
    out.outsideFiles = { ...tree.outsideFiles };
  }
  if (tree.links && tree.links.length > 0) {
    out.links = tree.links.map((link) => ({ ...link }));
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Hierarchically shrinks a `VirtualPluginTree` using `ddmin` across files, symlinks,
 * manifest keys (`plugin.json`), MCP entries (`mcp.json`), hook entries (`hooks.json`),
 * and `SKILL.md` frontmatter/body lines until a fixpoint is reached or `maxTests` is hit.
 */
export async function ddminPluginTree(
  tree: VirtualPluginTree,
  predicate: Predicate<VirtualPluginTree>,
  options: DdminTreeOptions = {},
): Promise<DdminTreeResult> {
  const maxTests = options.maxTests ?? 256;
  if (maxTests !== Number.POSITIVE_INFINITY && (!Number.isSafeInteger(maxTests) || maxTests < 1)) {
    throw new RangeError(`ddminPluginTree maxTests must be a positive safe integer, got ${String(maxTests)}`);
  }

  const verifyInitial = options.verifyInitial ?? true;
  const cache = new Map<string, boolean>();
  let tests = 0;
  let exhausted = false;

  const remaining = (): number =>
    maxTests === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Math.max(0, maxTests - tests);

  const checkTree = async (candidate: VirtualPluginTree): Promise<boolean> => {
    const key = canonicalTreeKey(candidate);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    if (tests >= maxTests) {
      exhausted = true;
      return false;
    }
    tests += 1;
    const matched = Boolean(await predicate(candidate));
    cache.set(key, matched);
    return matched;
  };

  let current = cloneTree(tree);
  if (verifyInitial) {
    if (!(await checkTree(current))) {
      return { minimized: current, tests, passes: 0, initialMatched: false, exhausted };
    }
  }

  const runSubDdmin = async <T>(
    items: readonly T[],
    apply: (subset: readonly T[]) => VirtualPluginTree,
    itemKey?: (subset: readonly T[]) => string,
  ): Promise<T[]> => {
    if (items.length === 0 || remaining() === 0) return [...items];
    const sub = await ddmin(items, (subset) => checkTree(apply(subset)), {
      verifyInitial: false,
      maxTests: Number.POSITIVE_INFINITY,
      ...(itemKey ? { cacheKey: itemKey } : {}),
    });
    return sub.minimized;
  };

  const shrinkJsonFile = async (
    filePath: string,
    shrinkNested?: (doc: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ): Promise<void> => {
    if (exhausted) return;
    const parsed = parseJsonObject(current.files[filePath]);
    if (!parsed) return;

    const keys = Object.keys(parsed).sort();
    const keptKeys = await runSubDdmin(
      keys,
      (subset) => {
        const nextObj: Record<string, unknown> = {};
        for (const k of subset) nextObj[k] = parsed[k];
        return { ...cloneTree(current), files: { ...current.files, [filePath]: formatJson(nextObj) } };
      },
      (subset) => `${filePath}:keys:${subset.join('\0')}`,
    );

    let nextDoc: Record<string, unknown> = parsed;
    if (keptKeys.length < keys.length) {
      nextDoc = {};
      for (const k of keptKeys) nextDoc[k] = parsed[k];
      current.files[filePath] = formatJson(nextDoc);
    }

    if (shrinkNested && !exhausted) {
      const updated = await shrinkNested(nextDoc);
      if (updated !== nextDoc) {
        current.files[filePath] = formatJson(updated);
      }
    }
  };

  const shrinkObjectAt = async (
    filePath: string,
    doc: Record<string, unknown>,
    prop: string,
  ): Promise<Record<string, unknown>> => {
    const nested = doc[prop];
    if (!isPlainObject(nested) || exhausted) return doc;
    const keys = Object.keys(nested).sort();
    if (keys.length === 0) return doc;
    const kept = await runSubDdmin(
      keys,
      (subset) => {
        const rebuilt: Record<string, unknown> = {};
        for (const k of subset) rebuilt[k] = nested[k];
        const nextDoc = { ...doc, [prop]: rebuilt };
        return { ...cloneTree(current), files: { ...current.files, [filePath]: formatJson(nextDoc) } };
      },
      (subset) => `${filePath}:${prop}:${subset.join('\0')}`,
    );
    if (kept.length === keys.length) return doc;
    const rebuilt: Record<string, unknown> = {};
    for (const k of kept) rebuilt[k] = nested[k];
    return { ...doc, [prop]: rebuilt };
  };

  const shrinkSkillMarkdown = async (filePath: string): Promise<void> => {
    if (exhausted) return;
    const text = current.files[filePath];
    if (text === undefined) return;
    const match = text.match(/^(---\r?\n)([\s\S]*?)(\r?\n---)([\s\S]*)$/);
    if (!match) return;
    const [, open, fmBody = '', close, rest = ''] = match;
    const fmLines = fmBody.split(/\r?\n/).filter((line) => line.length > 0);
    const bodyLines = rest.replace(/^\r?\n/, '').split(/\r?\n/).filter((line) => line.length > 0);

    const buildMd = (fm: readonly string[], body: readonly string[]): string =>
      `${open}${fm.join('\n')}${close}${body.length > 0 ? `\n${body.join('\n')}\n` : '\n'}`;

    const keptFm = await runSubDdmin(
      fmLines,
      (subset) => ({ ...cloneTree(current), files: { ...current.files, [filePath]: buildMd(subset, bodyLines) } }),
      (subset) => `${filePath}:fm:${subset.join('\0')}`,
    );
    const fmChanged = keptFm.length < fmLines.length;
    if (fmChanged) current.files[filePath] = buildMd(keptFm, bodyLines);

    const keptBody = await runSubDdmin(
      bodyLines,
      (subset) => ({ ...cloneTree(current), files: { ...current.files, [filePath]: buildMd(keptFm, subset) } }),
      (subset) => `${filePath}:body:${subset.join('\0')}`,
    );
    if (keptBody.length < bodyLines.length) {
      current.files[filePath] = buildMd(keptFm, keptBody);
    }
  };

  let passes = 0;
  for (;;) {
    if (exhausted) break;
    const beforeKey = canonicalTreeKey(current);
    passes += 1;

    // Pass 1: Shrink plugin files.
    const filePaths = Object.keys(current.files).sort();
    const keptFiles = await runSubDdmin(
      filePaths,
      (subset) => {
        const nextFiles: Record<string, string> = {};
        for (const p of subset) nextFiles[p] = current.files[p] as string;
        return { ...cloneTree(current), files: nextFiles };
      },
      (subset) => `files:${subset.join('\0')}`,
    );
    const nextFiles: Record<string, string> = {};
    for (const p of keptFiles) nextFiles[p] = current.files[p] as string;
    current.files = nextFiles;

    // Pass 2: Shrink symlinks and outside files.
    if (current.links && current.links.length > 0 && !exhausted) {
      const keptLinks = await runSubDdmin(
        current.links,
        (subset) => {
          const next = cloneTree(current);
          if (subset.length > 0) next.links = subset.map((l) => ({ ...l }));
          else delete next.links;
          return next;
        },
        (subset) => `links:${subset.map((l) => `${l.path}->${l.target}:${l.type}`).join('\0')}`,
      );
      if (keptLinks.length > 0) current.links = keptLinks;
      else delete current.links;
    }

    if (current.outsideFiles && Object.keys(current.outsideFiles).length > 0 && !exhausted) {
      const outPaths = Object.keys(current.outsideFiles).sort();
      const keptOut = await runSubDdmin(
        outPaths,
        (subset) => {
          const next = cloneTree(current);
          if (subset.length > 0) {
            const rebuilt: Record<string, string> = {};
            for (const p of subset) rebuilt[p] = current.outsideFiles?.[p] as string;
            next.outsideFiles = rebuilt;
          } else {
            delete next.outsideFiles;
          }
          return next;
        },
        (subset) => `outside:${subset.join('\0')}`,
      );
      if (keptOut.length > 0) {
        const rebuilt: Record<string, string> = {};
        for (const p of keptOut) rebuilt[p] = current.outsideFiles[p] as string;
        current.outsideFiles = rebuilt;
      } else {
        delete current.outsideFiles;
      }
    }

    // Pass 3: Shrink plugin.json top-level and nested object keys.
    await shrinkJsonFile('plugin.json', async (doc) => {
      let updated = await shrinkObjectAt('plugin.json', doc, 'extensions');
      updated = await shrinkObjectAt('plugin.json', updated, 'author');
      return updated;
    });

    // Pass 4: Shrink mcp.json top-level keys, mcpServers entries, and per-server fields.
    await shrinkJsonFile('mcp.json', async (doc) => {
      const updated = await shrinkObjectAt('mcp.json', doc, 'mcpServers');
      const servers = updated['mcpServers'];
      if (!isPlainObject(servers) || exhausted) return updated;
      const nextServers: Record<string, unknown> = { ...servers };
      let serverChanged = false;
      for (const serverName of Object.keys(nextServers).sort()) {
        if (exhausted) break;
        const entry = nextServers[serverName];
        if (!isPlainObject(entry)) continue;
        const entryKeys = Object.keys(entry).sort();
        const keptEntryKeys = await runSubDdmin(
          entryKeys,
          (subset) => {
            const rebuiltEntry: Record<string, unknown> = {};
            for (const k of subset) rebuiltEntry[k] = entry[k];
            const nextDoc = { ...updated, mcpServers: { ...nextServers, [serverName]: rebuiltEntry } };
            return { ...cloneTree(current), files: { ...current.files, 'mcp.json': formatJson(nextDoc) } };
          },
          (subset) => `mcp.json#${serverName}:keys:${subset.join('\0')}`,
        );
        let entryChanged = keptEntryKeys.length < entryKeys.length;
        const rebuiltEntry: Record<string, unknown> = entryChanged ? {} : { ...entry };
        if (entryChanged) {
          for (const k of keptEntryKeys) rebuiltEntry[k] = entry[k];
        }
        if (Array.isArray(rebuiltEntry['args']) && !exhausted) {
          const args = rebuiltEntry['args'] as unknown[];
          const keptArgs = await runSubDdmin(
            args,
            (subset) => {
              const nextDoc = {
                ...updated,
                mcpServers: { ...nextServers, [serverName]: { ...rebuiltEntry, args: [...subset] } },
              };
              return { ...cloneTree(current), files: { ...current.files, 'mcp.json': formatJson(nextDoc) } };
            },
            (subset) => `mcp.json#${serverName}:args:${JSON.stringify(subset)}`,
          );
          if (keptArgs.length < args.length) {
            rebuiltEntry['args'] = keptArgs;
            entryChanged = true;
          }
        }
        for (const mapField of ['env', 'headers'] as const) {
          const mapVal = rebuiltEntry[mapField];
          if (!isPlainObject(mapVal) || exhausted) continue;
          const mapKeys = Object.keys(mapVal).sort();
          const keptMapKeys = await runSubDdmin(
            mapKeys,
            (subset) => {
              const nextMap: Record<string, unknown> = {};
              for (const k of subset) nextMap[k] = mapVal[k];
              const nextDoc = {
                ...updated,
                mcpServers: { ...nextServers, [serverName]: { ...rebuiltEntry, [mapField]: nextMap } },
              };
              return { ...cloneTree(current), files: { ...current.files, 'mcp.json': formatJson(nextDoc) } };
            },
            (subset) => `mcp.json#${serverName}:${mapField}:${subset.join('\0')}`,
          );
          if (keptMapKeys.length < mapKeys.length) {
            const nextMap: Record<string, unknown> = {};
            for (const k of keptMapKeys) nextMap[k] = mapVal[k];
            rebuiltEntry[mapField] = nextMap;
            entryChanged = true;
          }
        }
        if (entryChanged) {
          nextServers[serverName] = rebuiltEntry;
          serverChanged = true;
        }
      }
      return serverChanged ? { ...updated, mcpServers: nextServers } : updated;
    });

    // Pass 5: Shrink hooks.json / hooks/hooks.json keys and hook event arrays.
    for (const hookFile of ['hooks.json', 'hooks/hooks.json']) {
      if (!(hookFile in current.files) || exhausted) continue;
      await shrinkJsonFile(hookFile, async (doc) => {
        const updated = await shrinkObjectAt(hookFile, doc, 'hooks');
        const container = isPlainObject(updated['hooks']) ? updated['hooks'] : updated;
        const inHooksSub = isPlainObject(updated['hooks']);
        const nextContainer: Record<string, unknown> = { ...container };
        let hookChanged = false;

        for (const eventName of Object.keys(nextContainer).sort()) {
          if (exhausted) break;
          const entries = nextContainer[eventName];
          if (!Array.isArray(entries) || entries.length === 0) continue;
          const keptEntries = await runSubDdmin(
            entries,
            (subset) => {
              const nextEvents = { ...nextContainer, [eventName]: [...subset] };
              const nextDoc = inHooksSub ? { ...updated, hooks: nextEvents } : nextEvents;
              return { ...cloneTree(current), files: { ...current.files, [hookFile]: formatJson(nextDoc) } };
            },
            (subset) => `${hookFile}:${eventName}:${JSON.stringify(subset)}`,
          );
          if (keptEntries.length < entries.length) {
            nextContainer[eventName] = keptEntries;
            hookChanged = true;
          }
        }
        if (!hookChanged) return updated;
        return inHooksSub ? { ...updated, hooks: nextContainer } : nextContainer;
      });
    }

    // Pass 6: Shrink SKILL.md frontmatter and body lines.
    for (const path of Object.keys(current.files).sort()) {
      if (exhausted) break;
      if (/^skills\/[^/]+\/skill\.md$/i.test(path)) {
        await shrinkSkillMarkdown(path);
      }
    }

    if (canonicalTreeKey(current) === beforeKey) break;
  }

  return { minimized: current, tests, passes, initialMatched: true, exhausted };
}
