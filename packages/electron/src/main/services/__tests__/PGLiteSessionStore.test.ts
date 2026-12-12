// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  createPGLiteSessionStore,
  getAllSessionsForSync,
} from '../PGLiteSessionStore';

describe('PGLiteSessionStore archive filters', () => {
  it('passes hyphenated search text unchanged to the PGLite queries', async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    await createPGLiteSessionStore(db as any).search('/workspace', 'probe-int extra');
    expect(db.query.mock.calls.map((call: any) => call[1])).toEqual([
      ['/workspace', 'probe-int extra'],
      expect.arrayContaining(['probe-int extra']),
    ]);
  });
  it('filters out sessions that belong to archived worktrees in list()', async () => {
    const queries: string[] = [];
    const db = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        return { rows: [] };
      }),
    };

    const store = createPGLiteSessionStore(db as any);
    await store.list('/workspace');

    expect(queries[0]).toContain('LEFT JOIN worktrees w ON s.worktree_id = w.id');
    expect(queries[0]).toContain('(s.worktree_id IS NULL OR w.is_archived = FALSE OR w.is_archived IS NULL)');
  });

  it('filters out sessions that belong to archived worktrees in search()', async () => {
    const queries: string[] = [];
    const db = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        return { rows: [] };
      }),
    };

    const store = createPGLiteSessionStore(db as any);
    await store.search('/workspace', 'worktree');

    expect(queries[0]).toContain('LEFT JOIN worktrees w ON s.worktree_id = w.id');
    expect(queries[0]).toContain('(s.worktree_id IS NULL OR w.is_archived = FALSE OR w.is_archived IS NULL)');
  });
});

describe('PGLiteSessionStore personal sync snapshot', () => {
  it('excludes tutorial sessions identified by parsed metadata', async () => {
    const db = {
      query: vi.fn(async () => ({
        rows: [
          {
            id: 'tutorial-session',
            workspace_id: '/tutorial',
            provider: 'claude-code',
            title: 'Tutorial',
            created_at: new Date(0),
            updated_at: new Date(0),
            metadata: '{"tutorial":true}',
          },
          {
            id: 'personal-session',
            workspace_id: '/project',
            provider: 'claude-code',
            title: 'Personal',
            created_at: new Date(0),
            updated_at: new Date(0),
            metadata: '{"phase":"implementing"}',
          },
        ],
      })),
    };
    createPGLiteSessionStore(db as any);

    const sessions = await getAllSessionsForSync();

    expect(sessions.map((session) => session.id)).toEqual([
      'personal-session',
    ]);
  });

  // The startup/incremental reconciliation used to load every session row in
  // the database (with its full metadata blob) and throw away the disabled
  // projects in JS afterwards. Push the filter into SQL, resolving worktree
  // paths once per distinct project rather than once per session.
  it('loads only sessions from projects the caller enabled', async () => {
    const calls: Array<{ sql: string; params: any[] }> = [];
    const db = {
      query: vi.fn(async (sql: string, params: any[] = []) => {
        calls.push({ sql, params });
        if (sql.includes('DISTINCT')) {
          return {
            rows: [
              { workspace_id: '/enabled' },
              { workspace_id: '/enabled_worktrees/feature' },
              { workspace_id: '/disabled' },
            ],
          };
        }
        return {
          rows: [
            {
              id: 'enabled-session',
              workspace_id: '/enabled',
              provider: 'claude-code',
              title: 'Enabled',
              created_at: new Date(0),
              updated_at: new Date(0),
              metadata: null,
            },
          ],
        };
      }),
    };
    createPGLiteSessionStore(db as any);

    const sessions = await getAllSessionsForSync(false, {
      // Stands in for SyncManager's resolveProjectPath()-aware check.
      isProjectEnabled: (workspaceId: string) => workspaceId.startsWith('/enabled'),
    });

    expect(sessions.map((s) => s.id)).toEqual(['enabled-session']);
    const sessionQuery = calls.find((call) => !call.sql.includes('DISTINCT'))!;
    expect(sessionQuery.sql).toContain('WHERE s.workspace_id IN ($1, $2)');
    expect(sessionQuery.params).toEqual(['/enabled', '/enabled_worktrees/feature']);
  });

  it('never scans sessions when no project is enabled', async () => {
    const db = {
      query: vi.fn(async () => ({ rows: [{ workspace_id: '/disabled' }] })),
    };
    createPGLiteSessionStore(db as any);

    const sessions = await getAllSessionsForSync(false, { isProjectEnabled: () => false });

    expect(sessions).toEqual([]);
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('marks the message count unknown so a metadata-only publish cannot zero it', async () => {
    const db = {
      query: vi.fn(async (sql: string) => ({
        rows: sql.includes('DISTINCT') ? [] : [
          {
            id: 's1',
            workspace_id: '/project',
            provider: 'claude-code',
            title: 'A',
            created_at: new Date(0),
            updated_at: new Date(0),
            metadata: null,
          },
        ],
      })),
    };
    createPGLiteSessionStore(db as any);

    const [session] = await getAllSessionsForSync();

    // This query has no COUNT join, so the 0 is a placeholder. The flag is what
    // stops the sync producer publishing it over the server's real count.
    expect(session.messageCount).toBe(0);
    expect(session.messageCountKnown).toBe(false);
  });

  it('asks the database for the projected metadata, not the whole blob', async () => {
    const calls: string[] = [];
    const db = {
      query: vi.fn(async (sql: string) => {
        calls.push(sql);
        return { rows: [] };
      }),
    };
    createPGLiteSessionStore(db as any);

    await getAllSessionsForSync();

    // The projection has to be in SQL: trimming after the fact still pays the
    // transfer cost for every session's transcript summaries.
    expect(calls[0]).toContain("jsonb_build_object('tutorial', s.metadata->'tutorial'");
    expect(calls[0]).not.toMatch(/,\s*s\.metadata\s+FROM/);
    // Real-engine behavior for both backends is covered by
    // syncMetadataProjection.dialects.test.ts.
  });

  it('drops null metadata keys the projection always emits, on both row shapes', async () => {
    // What the SQL projection returns: every consumed key, null where the row
    // did not have one.
    const present = {
      tokenUsage: { totalTokens: 10, contextWindow: 200_000 },
      phase: 'implementing',
      tags: ['sync'],
      hostDeviceId: 'desktop-1',
      tutorial: false,
    };
    // The projection emits all seven keys; these two were never set on the row.
    const projected = { ...present, draftInput: null, draftUpdatedAt: null };
    const db = {
      query: vi.fn(async () => ({
        rows: [
          {
            // SQLite hands back JSON columns as raw strings.
            id: 'sqlite-row',
            workspace_id: '/project',
            provider: 'claude-code',
            title: 'A',
            created_at: new Date(0),
            updated_at: new Date(0),
            metadata: JSON.stringify(projected),
          },
          {
            // PGLite hands back the parsed object.
            id: 'pglite-row',
            workspace_id: '/project',
            provider: 'claude-code',
            title: 'B',
            created_at: new Date(0),
            updated_at: new Date(0),
            metadata: { ...projected },
          },
        ],
      })),
    };
    createPGLiteSessionStore(db as any);

    const sessions = await getAllSessionsForSync();

    expect(sessions).toHaveLength(2);
    for (const session of sessions) {
      // A null draftInput must stay ABSENT: present-but-null would publish a
      // draft clear the user never made.
      expect(session.metadata).toEqual(present);
      expect('draftInput' in (session.metadata ?? {})).toBe(false);
    }
  });
});

// Regression (GitHub #925 item 3 / NIM-1831): archiving a workstream PARENT
// left its child sessions (linked by parent_session_id) with is_archived=FALSE,
// so they became invisible orphans still counting toward the active total.
// updateMetadata must cascade an is_archived toggle down to direct children.
describe('PGLiteSessionStore archive cascade to workstream children', () => {
  const captureDb = () => {
    const calls: Array<{ sql: string; params: any[] }> = [];
    const db = {
      query: vi.fn(async (sql: string, params: any[] = []) => {
        calls.push({ sql, params });
        return { rows: [] };
      }),
    };
    return { db, calls };
  };

  it('cascades is_archived=true to child sessions by parent_session_id when archiving', async () => {
    const { db, calls } = captureDb();
    const store = createPGLiteSessionStore(db as any);

    await store.updateMetadata('parent-1', { isArchived: true });

    const cascade = calls.find(
      (c) => /UPDATE ai_sessions SET is_archived/i.test(c.sql) && /parent_session_id/i.test(c.sql),
    );
    expect(cascade, 'expected a cascade UPDATE keyed on parent_session_id').toBeTruthy();
    expect(cascade!.params).toContain('parent-1');
    expect(cascade!.params).toContain(true);
  });

  it('cascades is_archived=false to children when unarchiving', async () => {
    const { db, calls } = captureDb();
    const store = createPGLiteSessionStore(db as any);

    await store.updateMetadata('parent-1', { isArchived: false });

    const cascade = calls.find(
      (c) => /UPDATE ai_sessions SET is_archived/i.test(c.sql) && /parent_session_id/i.test(c.sql),
    );
    expect(cascade, 'expected a cascade UPDATE keyed on parent_session_id').toBeTruthy();
    expect(cascade!.params).toContain('parent-1');
    expect(cascade!.params).toContain(false);
  });

  it('does NOT emit a parent_session_id cascade when isArchived is not part of the update', async () => {
    const { db, calls } = captureDb();
    const store = createPGLiteSessionStore(db as any);

    await store.updateMetadata('parent-1', { title: 'Renamed' });

    const cascade = calls.find((c) => /parent_session_id/i.test(c.sql));
    expect(cascade).toBeFalsy();
  });
});

// Regression: under SQLite, `metadata` / `document_context` / `provider_config`
// / `last_document_state` come back from the driver as raw JSON strings, not
// parsed objects. Without normalization at this boundary, downstream callers
// like SessionManager.updateSessionTokenUsage spread `{...session.metadata}`
// and iterate the string character by character into numeric-keyed
// properties; the result is re-serialized and written back, growing the row
// ~9x per write cycle until a single metadata column hits hundreds of MB.
// See the comment on parseJsonColumn in PGLiteSessionStore.
describe('PGLiteSessionStore JSON-column read normalization', () => {
  const makeRow = (overrides: Record<string, unknown> = {}) => ({
    id: 's1',
    workspace_id: '/ws',
    provider: 'claude-code',
    model: null,
    title: 'Untitled',
    session_type: 'session',
    mode: 'agent',
    agent_role: 'standard',
    created_by_session_id: null,
    parent_session_id: null,
    worktree_id: null,
    worktree_path: null,
    worktree_project_path: null,
    is_archived: false,
    is_pinned: false,
    branched_from_session_id: null,
    branch_point_message_id: null,
    branched_at: null,
    branched_from_provider_session_id: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    last_read_ms: null,
    has_been_named: false,
    draft_input: null,
    document_context: null,
    provider_config: null,
    provider_session_id: null,
    last_document_state: null,
    metadata: '{}',
    ...overrides,
  });

  it('get() returns metadata as a parsed object even when the driver returns a JSON string', async () => {
    const db = {
      query: vi.fn(async () => ({
        rows: [makeRow({ metadata: '{"tags":["foo"],"phase":"validating","tokenUsage":{"totalTokens":42}}' })],
      })),
    };
    const store = createPGLiteSessionStore(db as any);
    const session = await store.get('s1');
    expect(session?.metadata).toEqual({
      tags: ['foo'],
      phase: 'validating',
      tokenUsage: { totalTokens: 42 },
    });
    // The crucial guarantee for the corruption bug: spreading metadata
    // must NOT iterate characters of the original string.
    const spread = { ...(session?.metadata as Record<string, unknown>) };
    expect(spread).not.toHaveProperty('0');
    expect(spread).toHaveProperty('tags');
  });

  it('returns hasBeenNamed as a boolean when SQLite stores the column as an integer', async () => {
    // A numeric hasBeenNamed reached the phone's client metadata, which iOS
    // decodes strictly as Bool, so every session created from the phone was
    // skipped as unreadable.
    const db = {
      query: vi.fn(async () => ({
        rows: [makeRow({ has_been_named: 0 }), makeRow({ id: 's2', has_been_named: 1 })],
      })),
    };
    const store = createPGLiteSessionStore(db as any);
    expect((await store.get('s1'))?.hasBeenNamed).toBe(false);
    if (!store.getMany) throw new Error('PGLite session store must support bulk reads');
    expect((await store.getMany(['s1', 's2'])).map(s => s.hasBeenNamed)).toEqual([false, true]);
  });

  it('get() falls back to {} when the metadata text is malformed', async () => {
    const db = {
      query: vi.fn(async () => ({
        rows: [makeRow({ metadata: 'not json' })],
      })),
    };
    const store = createPGLiteSessionStore(db as any);
    const session = await store.get('s1');
    expect(session?.metadata).toEqual({});
  });

  it('get() refuses to treat a bare JSON string as a metadata object', async () => {
    // `JSON.parse('"foo"')` succeeds but yields a string; spreading that
    // would again hit the char-by-char trap. The normalizer must reject.
    const db = {
      query: vi.fn(async () => ({
        rows: [makeRow({ metadata: '"foo"' })],
      })),
    };
    const store = createPGLiteSessionStore(db as any);
    const session = await store.get('s1');
    expect(session?.metadata).toEqual({});
  });

  it('get() parses document_context, provider_config, last_document_state from JSON strings', async () => {
    const db = {
      query: vi.fn(async () => ({
        rows: [
          makeRow({
            document_context: '{"path":"/foo.md"}',
            provider_config: '{"endpoint":"https://api"}',
            last_document_state: '{"version":2}',
          }),
        ],
      })),
    };
    const store = createPGLiteSessionStore(db as any);
    const session = await store.get('s1');
    expect(session?.documentContext).toEqual({ path: '/foo.md' });
    expect(session?.providerConfig).toEqual({ endpoint: 'https://api' });
    expect(session?.lastDocumentState).toEqual({ version: 2 });
  });

  // Regression: a session whose AskUserQuestion / GitCommitProposal /
  // ExitPlanMode / ToolPermission / PromptForUserInput prompt was open at
  // the time of a renderer reload could end up with
  // sessionHasPendingInteractivePromptAtom stuck `true`, because the only
  // recovery was a runtime resolve event the new renderer never saw. The
  // fix persists the bit to `metadata.hasPendingPrompt` and surfaces it as
  // `hasPendingInteractivePrompt` so the renderer rehydrates BOTH true and
  // false from the DB on session list refresh.
  it('list() surfaces hasPendingInteractivePrompt from metadata.hasPendingPrompt', async () => {
    const db = {
      query: vi.fn(async () => ({
        rows: [
          {
            ...makeRow({
              id: 'with-pending',
              metadata: '{"hasPendingPrompt":true}',
            }),
            child_count: 0,
            effective_updated_at: new Date(0),
          },
          {
            ...makeRow({
              id: 'without-pending',
              metadata: '{"hasPendingPrompt":false}',
            }),
            child_count: 0,
            effective_updated_at: new Date(0),
          },
          {
            ...makeRow({
              id: 'missing-field',
              metadata: '{}',
            }),
            child_count: 0,
            effective_updated_at: new Date(0),
          },
        ],
      })),
    };
    const store = createPGLiteSessionStore(db as any);
    const list = await store.list('/ws');
    const findById = (id: string) => list.find((s) => s.id === id) as any;
    expect(findById('with-pending').hasPendingInteractivePrompt).toBe(true);
    expect(findById('without-pending').hasPendingInteractivePrompt).toBe(false);
    expect(findById('missing-field').hasPendingInteractivePrompt).toBe(false);
  });

  it('list() returns metadata-derived fields (tags, phase, hasUnread) from JSON-string metadata', async () => {
    const db = {
      query: vi.fn(async () => ({
        rows: [{
          ...makeRow({
            metadata: '{"tags":["bug-fix","sqlite"],"phase":"validating","hasUnread":true}',
          }),
          child_count: 0,
          effective_updated_at: new Date(0),
        }],
      })),
    };
    const store = createPGLiteSessionStore(db as any);
    const list = await store.list('/ws');
    expect(list[0]?.tags).toEqual(['bug-fix', 'sqlite']);
    expect(list[0]?.phase).toBe('validating');
    expect(list[0]?.hasUnread).toBe(true);
  });
});

describe('PGLiteSessionStore.updateMetadata defense-in-depth', () => {
  it('refuses to merge when metadata.metadata is a string and warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = {
      query: vi.fn(async () => ({ rows: [{ metadata: '{}' }] })),
    };
    const store = createPGLiteSessionStore(db as any);
    await store.updateMetadata('s1', { metadata: '{"poison":true}' as any });
    // No UPDATE should have been issued for the metadata column. The only
    // queries that ran were the ensureReady-style precondition queries.
    const updateCalls = db.query.mock.calls.filter((c: any[]) =>
      typeof c[0] === 'string' && /UPDATE\s+ai_sessions\s+SET\s+metadata\s*=/i.test(c[0])
    );
    expect(updateCalls.length).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('refuses an array metadata payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = { query: vi.fn(async () => ({ rows: [{ metadata: '{}' }] })) };
    const store = createPGLiteSessionStore(db as any);
    await store.updateMetadata('s1', { metadata: ['a', 'b'] as any });
    const updateCalls = db.query.mock.calls.filter((c: any[]) =>
      typeof c[0] === 'string' && /UPDATE\s+ai_sessions\s+SET\s+metadata\s*=/i.test(c[0])
    );
    expect(updateCalls.length).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('PGLiteSessionStore.updateMetadata concurrent writes', () => {
  it('keeps both keys when two updates read before either writes', async () => {
    // A question's hasPendingPrompt vanished when a token-usage write overlapped it:
    // both read the same blob, and the second whole-blob write dropped the first key.
    let row: Record<string, unknown> = { phase: 'planning' };
    let reads = 0;
    let releaseReads!: () => void;
    const bothRead = new Promise<void>(resolve => { releaseReads = resolve; });
    const db = {
      query: vi.fn(async (sql: string, values: unknown[] = []) => {
        if (/^SELECT metadata FROM ai_sessions/.test(sql)) {
          const snapshot = JSON.stringify(row);
          if (++reads === 2) releaseReads();
          await bothRead;
          return { rows: [{ metadata: snapshot }] };
        }
        const merge = sql.match(/metadata = COALESCE\(metadata, '\{\}'::jsonb\) \|\| \$(\d+)::jsonb/);
        const replace = sql.match(/metadata = \$(\d+)/);
        if (merge) row = { ...row, ...JSON.parse(values[Number(merge[1]) - 1] as string) };
        else if (replace) row = JSON.parse(values[Number(replace[1]) - 1] as string);
        return { rows: [] };
      }),
    };
    const store = createPGLiteSessionStore(db as any);
    await Promise.all([
      store.updateMetadata('s1', { metadata: { hasPendingPrompt: true } }),
      store.updateMetadata('s1', { metadata: { tokenUsage: { totalTokens: 5 } } }),
    ]);
    expect(row).toMatchObject({ phase: 'planning', hasPendingPrompt: true, tokenUsage: { totalTokens: 5 } });
  });
});

describe('PGLiteSessionStore.updateMetadata nullable column clears', () => {
  // NIM-2308 / GH #1098: an expired Claude Code session could never be
  // recovered because the "clear the dead provider session id" write was a
  // silent no-op. Every column here is guarded by `!== undefined`, so the
  // clear must travel as an explicit null or it never reaches SQL.
  it('writes SQL NULL when provider_session_id is cleared with null', async () => {
    const db = { query: vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [] })) };
    const store = createPGLiteSessionStore(db as any);

    await store.updateMetadata('s1', { providerSessionId: null });

    const updateCall = db.query.mock.calls.find((c: any[]) =>
      typeof c[0] === 'string' && /UPDATE\s+ai_sessions\s+SET/i.test(c[0])
    );
    expect(updateCall).toBeDefined();
    expect(updateCall![0]).toContain('provider_session_id =');
    // values[0] is the session id; the bound clear value must be null, not
    // undefined -- undefined would leave the stale id on the row.
    expect(updateCall![1]).toEqual(['s1', null]);
  });

  it('still skips the column when providerSessionId is absent from the payload', async () => {
    const db = { query: vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [] })) };
    const store = createPGLiteSessionStore(db as any);

    await store.updateMetadata('s1', { title: 'Renamed' });

    const updateCall = db.query.mock.calls.find((c: any[]) =>
      typeof c[0] === 'string' && /UPDATE\s+ai_sessions\s+SET/i.test(c[0])
    );
    expect(updateCall).toBeDefined();
    expect(updateCall![0]).not.toContain('provider_session_id =');
  });
});


describe('PGLiteSessionStore provider identity lookup', () => {
  it('loads the local session behind a scoped provider resume handle', async () => {
    const db = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [{ id: 'local-id' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'local-id', provider: 'claude-code', provider_session_id: 'external-id', workspace_id: '/workspace', created_at: new Date(0), updated_at: new Date(0), metadata: '{"external":true}' }] }),
    };
    const store = createPGLiteSessionStore(db);
    const session = await store.findByProviderSessionId!('claude-code', 'external-id', '/workspace');
    expect(session).toMatchObject({ id: 'local-id', providerSessionId: 'external-id', workspacePath: '/workspace', metadata: { external: true } });
    expect(db.query.mock.calls[0][1]).toEqual(['claude-code', 'external-id', '/workspace', 'claude-code-cli', '/workspace']);
    expect(db.query.mock.calls[1][1]).toEqual(['local-id']);
  });

  it('returns no session when the scoped identity does not exist', async () => {
    const db = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const store = createPGLiteSessionStore(db);
    expect(await store.findByProviderSessionId!('openai-codex', 'missing', '/workspace')).toBeNull();
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});


describe('external session list provenance', () => {
  it.each([false, true])('reads validated provenance from metadata (JSON text: %s)', async (asText) => {
    const metadata = { externalSource: 'openai-codex', externalLastActivityAt: 1234 };
    const rows = [
      { id: 'external', metadata: asText ? JSON.stringify(metadata) : metadata },
      { id: 'invalid', metadata: asText ? '{"externalSource":"unknown","externalLastActivityAt":"1234"}' : { externalSource: 'unknown', externalLastActivityAt: '1234' } },
    ];
    const store = createPGLiteSessionStore({ query: vi.fn().mockResolvedValue({ rows }) });
    const sessions = await store.list('/workspace');
    expect(sessions[0]).toMatchObject(metadata);
    expect(sessions[1].externalSource).toBeUndefined();
    expect(sessions[1].externalLastActivityAt).toBeUndefined();
  });
});

describe('Claude instruction preferences at session creation', () => {
  it.each(['claude-code', 'claude-code-cli', 'openai-codex'])('snapshots both Claude choices for a new %s draft and preserves them on retry', async (provider) => {
    let saved: Record<string, unknown> | undefined;
    const db = {
      async query(sql: string, values?: unknown[]) {
        if (sql.includes('SELECT metadata, workspace_id')) {
          return { rows: saved ? [{ metadata: JSON.stringify(saved), workspace_id: '/project' }] : [] };
        }
        if (sql.includes('INSERT INTO ai_sessions')) saved = values?.[16] as Record<string, unknown>;
        return { rows: [] };
      },
    };
    const preference = { enabled: true, customText: 'Use plain text.' };
    const store = createPGLiteSessionStore(db as any, undefined, () => ({
      'claude-code': { ...preference }, 'claude-code-cli': { enabled: false, customText: 'Unsent draft' },
    }));
    const payload = { id: 'session', workspaceId: '/project', provider, metadata: { phase: 'planning' } };
    await store.create(payload);
    preference.customText = 'Use charts.';
    await store.create(payload);
    expect(saved).toEqual({
      phase: 'planning',
      claudeInstructionPreferences: {
        'claude-code': { enabled: true, customText: 'Use plain text.' },
        'claude-code-cli': { enabled: false },
      },
    });
  });
});
