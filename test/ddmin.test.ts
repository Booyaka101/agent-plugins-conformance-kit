import { describe, expect, it } from 'vitest';
import {
  ddmin,
  ddminObjectKeys,
  ddminPluginTree,
  treeSize,
  type VirtualPluginTree,
} from '../src/ddmin.js';

describe('ddmin', () => {
  it('reduces a list to a 1-minimal fixpoint for distant required elements', async () => {
    const input = Array.from({ length: 32 }, (_, i) => i);
    const required = new Set([5, 19, 28]);
    const predicate = (cand: readonly number[]) => [...required].every((x) => cand.includes(x));

    const result = await ddmin(input, predicate);
    expect(result.initialMatched).toBe(true);
    expect(result.exhausted).toBe(false);
    expect(result.minimized).toEqual([5, 19, 28]);

    // Verify 1-minimality: removing any single element breaks the predicate.
    for (let i = 0; i < result.minimized.length; i++) {
      const withoutOne = result.minimized.filter((_, idx) => idx !== i);
      expect(predicate(withoutOne)).toBe(false);
    }
  });

  it('reduces to empty array when predicate holds for empty input', async () => {
    const result = await ddmin(['a', 'b', 'c', 'd'], () => true);
    expect(result.initialMatched).toBe(true);
    expect(result.minimized).toEqual([]);
  });

  it('reduces a 1-element list to empty when empty matches, or keeps it when required', async () => {
    const emptyOk = await ddmin(['only'], () => true);
    expect(emptyOk.minimized).toEqual([]);

    const needed = await ddmin(['only'], (c) => c.includes('only'));
    expect(needed.minimized).toEqual(['only']);
  });

  it('returns initialMatched=false without shrinking when initial input fails predicate', async () => {
    const result = await ddmin([1, 2, 3], () => false);
    expect(result.initialMatched).toBe(false);
    expect(result.minimized).toEqual([1, 2, 3]);
    expect(result.tests).toBe(1);
  });

  it('memoizes candidate evaluations via cacheKey', async () => {
    const seen = new Set<string>();
    let duplicates = 0;
    const result = await ddmin(
      ['a', 'b', 'c', 'd', 'e', 'f'],
      (cand) => {
        const k = cand.join(',');
        if (seen.has(k)) duplicates += 1;
        seen.add(k);
        return cand.includes('b') && cand.includes('e');
      },
      { cacheKey: (cand) => cand.join(',') },
    );
    expect(result.minimized).toEqual(['b', 'e']);
    expect(duplicates).toBe(0);
  });

  it('respects maxTests budget and validates invalid maxTests', async () => {
    const res = await ddmin(
      Array.from({ length: 20 }, (_, i) => i),
      (c) => c.includes(3) && c.includes(14),
      { maxTests: 4 },
    );
    expect(res.exhausted).toBe(true);
    expect(res.tests).toBeLessThanOrEqual(4);
    expect(res.minimized.includes(3) && res.minimized.includes(14)).toBe(true);

    await expect(ddmin([1, 2], () => true, { maxTests: 0 })).rejects.toThrow(RangeError);
    await expect(ddmin([1, 2], () => true, { maxTests: 1.5 })).rejects.toThrow(RangeError);
  });

  it('supports async predicates', async () => {
    const res = await ddmin(['x', 'y', 'z', 'w'], async (c) => {
      await Promise.resolve();
      return c.includes('z');
    });
    expect(res.minimized).toEqual(['z']);
  });
});

describe('ddminObjectKeys', () => {
  it('shrinks a record to its 1-minimal key subset', async () => {
    const obj: Record<string, number> = {
      a: 1,
      b: 2,
      c: 3,
      d: 4,
      e: 5,
      f: 6,
      g: 7,
      h: 8,
    };
    const res = await ddminObjectKeys(obj, (cand) => 'c' in cand && 'g' in cand);
    expect(res.minimized).toEqual({ c: 3, g: 7 });
  });
});

describe('ddminPluginTree', () => {
  it('shrinks files, manifest keys, MCP entries, and hooks.json to the minimal reproducer', async () => {
    const noisyTree: VirtualPluginTree = {
      files: {
        'plugin.json': JSON.stringify(
          {
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'noisy-plugin',
            version: '1.0.0',
            description: 'extra description',
            keywords: ['a', 'b'],
            hooks: { PreToolUse: [] },
            agents: ['extra'],
          },
          null,
          2,
        ),
        'skills/alpha/SKILL.md': '---\nname: alpha\ndescription: valid skill\n---\n\n# Alpha\n',
        'skills/beta/SKILL.md': '---\nname: beta\ndescription: another valid skill\n---\n\n# Beta\n',
        'mcp.json': JSON.stringify(
          {
            $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
            mcpServers: {
              good: { type: 'stdio', command: 'node', args: ['--version'] },
              bad: {
                type: 'stdio',
                command: 'node',
                args: ['--a', '--b', '--trigger'],
                env: { FOO: '1', BAR: '2' },
              },
            },
          },
          null,
          2,
        ),
        'hooks.json': JSON.stringify(
          {
            hooks: {
              PreToolUse: [
                { matcher: 'Read', command: 'echo ok' },
                { matcher: 'Bash', command: 'echo trigger' },
              ],
              PostToolUse: [{ matcher: '*', command: 'echo done' }],
            },
          },
          null,
          2,
        ),
      },
      outsideFiles: {
        'unused.txt': 'noise',
      },
    };

    // Divergence requires ONLY `plugin.json` having `$schema`, `name`, and `hooks` key.
    const res = await ddminPluginTree(noisyTree, (cand) => {
      const raw = cand.files['plugin.json'];
      if (!raw) return false;
      try {
        const m = JSON.parse(raw) as Record<string, unknown>;
        return typeof m['$schema'] === 'string' && typeof m['name'] === 'string' && 'hooks' in m;
      } catch {
        return false;
      }
    });

    expect(res.initialMatched).toBe(true);
    expect(Object.keys(res.minimized.files)).toEqual(['plugin.json']);
    expect(res.minimized.outsideFiles).toBeUndefined();
    const manifest = JSON.parse(res.minimized.files['plugin.json'] as string) as Record<string, unknown>;
    expect(Object.keys(manifest).sort()).toEqual(['$schema', 'hooks', 'name']);
    expect(treeSize(res.minimized).bytes).toBeLessThan(treeSize(noisyTree).bytes);
  });

  it('shrinks hooks.json event arrays down to the single offending hook entry', async () => {
    const tree: VirtualPluginTree = {
      files: {
        'plugin.json': JSON.stringify({ name: 'p' }),
        'hooks.json': JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: 'Read', command: 'echo 1' },
              { matcher: 'Bash', command: 'echo boom' },
              { matcher: 'Edit', command: 'echo 3' },
            ],
            PostToolUse: [{ matcher: '*', command: 'echo 4' }],
          },
        }),
      },
    };

    const res = await ddminPluginTree(tree, (cand) => {
      const raw = cand.files['hooks.json'];
      if (!raw) return false;
      return raw.includes('echo boom');
    });

    expect(Object.keys(res.minimized.files)).toEqual(['hooks.json']);
    const parsed = JSON.parse(res.minimized.files['hooks.json'] as string) as {
      hooks: Record<string, Array<{ matcher: string; command: string }>>;
    };
    expect(Object.keys(parsed.hooks)).toEqual(['PreToolUse']);
    expect(parsed.hooks['PreToolUse']).toEqual([{ matcher: 'Bash', command: 'echo boom' }]);
  });

  it('shrinks mcp.json servers, args, and env keys down to the minimal trigger', async () => {
    const tree: VirtualPluginTree = {
      files: {
        'mcp.json': JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: {
            ok: { type: 'stdio', command: 'node' },
            suspect: {
              type: 'stdio',
              command: 'node',
              args: ['--one', '--two', '${BAD_ARG}', '--four'],
              env: { A: '1', B: '2', TRIGGER: 'yes' },
            },
          },
        }),
      },
    };

    const res = await ddminPluginTree(tree, (cand) => {
      const raw = cand.files['mcp.json'];
      if (!raw) return false;
      try {
        const doc = JSON.parse(raw) as {
          mcpServers?: Record<string, { args?: string[]; env?: Record<string, string> }>;
        };
        const srv = doc.mcpServers?.['suspect'];
        return Boolean(srv?.args?.includes('${BAD_ARG}') && srv.env?.['TRIGGER'] === 'yes');
      } catch {
        return false;
      }
    });

    const parsed = JSON.parse(res.minimized.files['mcp.json'] as string) as {
      mcpServers: Record<string, { args: string[]; env: Record<string, string> }>;
    };
    expect(Object.keys(parsed.mcpServers)).toEqual(['suspect']);
    expect(parsed.mcpServers['suspect']).toEqual({
      args: ['${BAD_ARG}'],
      env: { TRIGGER: 'yes' },
    });
  });

  it('shrinks SKILL.md frontmatter and body lines cleanly', async () => {
    const tree: VirtualPluginTree = {
      files: {
        'skills/ext/SKILL.md':
          '---\nname: ext\ndescription: desc\nmodel: sonnet\nweird-key: boom\n---\nline1\nline2\n',
      },
    };

    const res = await ddminPluginTree(tree, (cand) => {
      const md = cand.files['skills/ext/SKILL.md'] ?? '';
      return md.includes('name: ext') && md.includes('weird-key: boom');
    });

    expect(res.minimized.files['skills/ext/SKILL.md']).toBe('---\nname: ext\nweird-key: boom\n---\n');
  });
});
