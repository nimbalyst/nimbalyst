// @vitest-environment node
import { describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { hasRunSheetFrontmatter } from '../../../../shared/runSheet';
import { readRunSheetHead, resolveRunSheetForSession, type RunSheetSessionRow } from '../runSheetDiscovery';

const WS = '/ws/project';

function row(id: string, over: Partial<RunSheetSessionRow> = {}): RunSheetSessionRow {
  return {
    id,
    workspacePath: WS,
    createdBySessionId: null,
    originalSpawnerSessionId: null,
    worktreePath: null,
    ...over,
  };
}

const RUN_SHEET_HEAD = '---\nrunSheet:\n  allowed: []\n---\n# Effort\n';

/** `files` are run sheets; `ledgers` exist without `runSheet:` frontmatter. */
function deps(rows: RunSheetSessionRow[], files: string[], ledgers: string[] = []) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const lookups: string[] = [];
  return {
    lookups,
    getSession: async (id: string) => {
      lookups.push(id);
      return byId.get(id) ?? null;
    },
    readHead: async (p: string) => (files.includes(p) ? RUN_SHEET_HEAD : ledgers.includes(p) ? '# Ledger\n\n| a | b |\n' : null),
  };
}

const sheet = (root: string, id: string) => path.join(root, 'nimbalyst-local', 'orchestration', `${id}.md`);

describe('resolveRunSheetForSession', () => {
  it('resolves a child three levels below the coordinator to the coordinator sheet', async () => {
    const d = deps(
      [row('coord'), row('a', { createdBySessionId: 'coord' }), row('b', { createdBySessionId: 'a' }), row('c', { createdBySessionId: 'b' })],
      [sheet(WS, 'coord')],
    );
    await expect(resolveRunSheetForSession('c', WS, d)).resolves.toEqual({
      coordinatorSessionId: 'coord',
      filePath: sheet(WS, 'coord'),
    });
  });

  it('finds the sheet of the session itself first', async () => {
    const d = deps([row('coord'), row('a', { createdBySessionId: 'coord' })], [sheet(WS, 'coord'), sheet(WS, 'a')]);
    await expect(resolveRunSheetForSession('a', WS, d)).resolves.toEqual({ coordinatorSessionId: 'a', filePath: sheet(WS, 'a') });
  });

  it('returns null for a session with no sheet anywhere up the tree', async () => {
    const d = deps([row('coord'), row('a', { createdBySessionId: 'coord' })], []);
    await expect(resolveRunSheetForSession('a', WS, d)).resolves.toBeNull();
  });

  it('finds a worktree coordinator sheet under the worktree, not the workspace', async () => {
    const wt = '/ws/project_worktrees/brave-otter';
    const d = deps(
      [row('coord', { worktreePath: wt }), row('a', { createdBySessionId: 'coord' })],
      [sheet(wt, 'coord')],
    );
    await expect(resolveRunSheetForSession('a', WS, d)).resolves.toEqual({ coordinatorSessionId: 'coord', filePath: sheet(wt, 'coord') });
  });

  it('follows originalSpawnerSessionId when a user move nulled the edge', async () => {
    const d = deps(
      [row('coord'), row('a', { createdBySessionId: null, originalSpawnerSessionId: 'coord' })],
      [sheet(WS, 'coord')],
    );
    await expect(resolveRunSheetForSession('a', WS, d)).resolves.toEqual({ coordinatorSessionId: 'coord', filePath: sheet(WS, 'coord') });
  });

  it('terminates on a cycle', async () => {
    const d = deps(
      [row('a', { createdBySessionId: 'b' }), row('b', { createdBySessionId: 'c' }), row('c', { createdBySessionId: 'a' })],
      [],
    );
    await expect(resolveRunSheetForSession('a', WS, d)).resolves.toBeNull();
    expect(d.lookups).toEqual(['a', 'b', 'c']);
  });

  it('skips a same-named file without runSheet frontmatter and keeps walking up (V14)', async () => {
    const d = deps(
      [row('coord'), row('child', { createdBySessionId: 'coord' })],
      [sheet(WS, 'coord')],
      [sheet(WS, 'child')],
    );
    await expect(resolveRunSheetForSession('child', WS, d)).resolves.toEqual({ coordinatorSessionId: 'coord', filePath: sheet(WS, 'coord') });
  });

  it('returns null for an unknown session', async () => {
    const d = deps([], [sheet(WS, 'x')]);
    await expect(resolveRunSheetForSession('x', WS, d)).resolves.toBeNull();
  });

  it('requires a session id and workspace path', async () => {
    const d = deps([], []);
    await expect(resolveRunSheetForSession('', WS, d)).rejects.toThrow(/sessionId/);
    await expect(resolveRunSheetForSession('a', '', d)).rejects.toThrow(/workspacePath/);
  });
});

describe('hasRunSheetFrontmatter', () => {
  it('needs a runSheet key inside leading frontmatter', () => {
    expect(hasRunSheetFrontmatter('---\nrunSheet:\n  allowed: []\n---\n')).toBe(true);
    expect(hasRunSheetFrontmatter('---\ntitle: x\nrunSheet: {}\n---\n')).toBe(true);
    expect(hasRunSheetFrontmatter('# Ledger\nrunSheet: no frontmatter\n')).toBe(false);
    expect(hasRunSheetFrontmatter('---\ntitle: x\n---\nrunSheet: after\n')).toBe(false);
  });
});

describe('readRunSheetHead (V22)', () => {
  it('propagates a failed read instead of reporting a missing sheet', async () => {
    await expect(readRunSheetHead('invalid\0path')).rejects.toThrow();
  });

  it('reads past a long frontmatter to its closing delimiter, and gives up on one that never closes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'run-sheet-head-'));
    try {
      const long = path.join(dir, 'long.md');
      await fs.writeFile(long, `---\nrunSheet: {}\nnotes: "${'n'.repeat(4200)}"\n---\n# Effort\n${'body '.repeat(5000)}`);
      const head = await readRunSheetHead(long);
      expect(head !== null && hasRunSheetFrontmatter(head)).toBe(true);
      // Stops at the delimiter rather than reading the whole body.
      expect(head!.length).toBeLessThan(4200 + 4096 * 2);

      const unclosed = path.join(dir, 'unclosed.md');
      await fs.writeFile(unclosed, `---\nrunSheet: {}\nnotes: "${'n'.repeat(20_000)}"\n`);
      const capped = await readRunSheetHead(unclosed, { capBytes: 8192 });
      expect(capped !== null && hasRunSheetFrontmatter(capped)).toBe(false);

      expect(await readRunSheetHead(path.join(dir, 'missing.md'))).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
