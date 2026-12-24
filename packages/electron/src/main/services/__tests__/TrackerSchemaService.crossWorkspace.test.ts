/**
 * Cross-workspace tracker schema isolation (GitHub #1035 / NIM-2224).
 *
 * The tracker schema registry is process-global and keyed by TYPE NAME ONLY, so
 * two open projects that both define a `widget` type share one slot. A read-only
 * MCP call for project B used to `register()` B's models into the live view,
 * silently replacing project A's `widget` schema -- A then validated its items
 * against B's required fields and status options until restart.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Same electron / ipc / chokidar mocks as the sibling TrackerSchemaService tests
// so the real service can run headless against temp workspace dirs.
const { mockSafeHandle, mockWatch, mockWindowSend, testWindows, windowWorkspaces, testDb } = vi.hoisted(() => {
  const mockWindowSend = vi.fn();
  return {
    // Null unless a test installs a fake DB mirror for a DB-only type.
    testDb: { current: null as null | { query: (sql: string, params?: unknown[]) => Promise<unknown> } },
    mockSafeHandle: vi.fn(),
    mockWatch: vi.fn(() => ({
      on() {
        return this;
      },
      close: vi.fn().mockResolvedValue(undefined),
    })),
    mockWindowSend,
    testWindows: {
      list: [] as Array<{ id: number; isDestroyed: () => boolean; webContents: { send: (...args: unknown[]) => void } }>,
    },
    windowWorkspaces: new Map<number, string>(),
  };
});

vi.mock('electron', async () => ({
  app: {
    getPath: (await import('../../../../test-stubs/privateUserData')).testApp.getPath,
    isPackaged: false,
    getName: vi.fn(() => 'Nimbalyst'),
    getVersion: vi.fn(() => '0.0.0-test'),
    on: vi.fn(),
    off: vi.fn(),
    once: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve()),
    isReady: vi.fn(() => true),
    quit: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: () => testWindows.list,
  },
}));

vi.mock('../../window/windowState', () => ({
  getWindowIdForWindow: (win: { id: number }) => win.id,
  resolveActiveWorkspacePathForWindowId: (id: number) => windowWorkspaces.get(id),
}));

vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: mockSafeHandle,
  safeOn: vi.fn(),
  safeOnce: vi.fn(),
}));

vi.mock('chokidar', () => ({
  default: { watch: mockWatch },
}));

// TrackerSchemaService transitively imports ../../database/initialize (via
// trackerTypeDefStore -> getDatabase), which drags in the sync/auth graph. Stub
// it so this file owns its state; DB writes are best-effort and tolerate null.
vi.mock('../../database/initialize', () => ({
  getDatabase: () => testDb.current,
}));

// Keep schema loading independent of the team/auth graph during hook setup.
vi.mock('../TeamService', () => ({
  findTeamForWorkspace: vi.fn(async () => null),
}));
vi.mock('../TrackerIdentityService', () => ({
  getCurrentIdentity: vi.fn(() => ({ displayName: 'Test User', email: 'test@example.com' })),
}));

interface FieldLike {
  name: string;
  required?: boolean;
  options?: Array<{ value: string }>;
}

function widgetYaml(requiredOwner: boolean, statusOptions: string[]): string {
  return `packageVersion: 1.0.0
packageId: developer

type: widget
displayName: Widget
displayNamePlural: Widgets
icon: campaign
color: "#0f766e"

modes:
  inline: true
  fullDocument: false

sync:
  mode: local
  scope: project

idPrefix: wid
idFormat: ulid

fields:
  - name: title
    type: string
    required: true
  - name: owner
    type: string
    required: ${requiredOwner}
  - name: status
    type: select
    options:
${statusOptions.map((o) => `      - value: ${o}\n        label: ${o}`).join('\n')}

roles:
  title: title
`;
}

function gadgetYaml(): string {
  return `packageVersion: 1.0.0
packageId: developer

type: gadget
displayName: Gadget
displayNamePlural: Gadgets
icon: campaign
color: "#0f766e"

modes:
  inline: true
  fullDocument: false

sync:
  mode: local
  scope: project

idPrefix: gad
idFormat: ulid

fields:
  - name: title
    type: string
    required: true

roles:
  title: title
`;
}

/**
 * A type that exists ONLY in workspace B and is explicitly the team's. The
 * policy read must answer `team` for it on B's behalf; a registry miss answers
 * `personal`, so the two verdicts are distinguishable (they are not for a
 * `sharing: personal` type, which is why `gadget` cannot carry this test).
 */
function sprocketYaml(): string {
  return `packageVersion: 1.0.0
packageId: developer

type: sprocket
displayName: Sprocket
displayNamePlural: Sprockets
icon: campaign
color: "#0f766e"

modes:
  inline: true
  fullDocument: false

sharing: team
draftByDefault: false

idPrefix: spr
idFormat: ulid

fields:
  - name: title
    type: string
    required: true

roles:
  title: title
`;
}

async function writeSchema(workspacePath: string, fileName: string, content: string): Promise<void> {
  const dir = path.join(workspacePath, '.nimbalyst', 'trackers');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, fileName), content, 'utf-8');
}

function ownerRequired(model: { fields: FieldLike[] } | undefined): boolean | undefined {
  return model?.fields.find((f) => f.name === 'owner')?.required;
}

describe('TrackerSchemaService cross-workspace isolation (#1035)', () => {
  let wsA: string;
  let wsB: string;
  let service: typeof import('../TrackerSchemaService');
  let scope: typeof import('../tracker/trackerSchemaScope');
  let globalRegistry: import('@nimbalyst/runtime/plugins/TrackerPlugin/models').TrackerDataModelRegistry;

  beforeEach(async () => {
    vi.resetModules();
    wsA = await fs.mkdtemp(path.join(os.tmpdir(), 'tracker-ws-a-'));
    wsB = await fs.mkdtemp(path.join(os.tmpdir(), 'tracker-ws-b-'));

    // A: owner optional, `in-review` is a valid status.
    await writeSchema(wsA, 'widget.yaml', widgetYaml(false, ['open', 'in-review']));
    // B: same type NAME, stricter -- owner required, no `in-review`. Plus a
    // custom type that exists only in B.
    await writeSchema(wsB, 'widget.yaml', widgetYaml(true, ['open']));
    await writeSchema(wsB, 'gadget.yaml', gadgetYaml());
    await writeSchema(wsB, 'sprocket.yaml', sprocketYaml());

    testWindows.list = [{ id: 1, isDestroyed: () => false, webContents: { send: mockWindowSend } }];
    windowWorkspaces.clear();
    mockWindowSend.mockClear();
    testDb.current = null;

    service = await import('../TrackerSchemaService');
    scope = await import('../tracker/trackerSchemaScope');
    ({ globalRegistry } = await import('@nimbalyst/tracker-schema'));
  });

  it('pushes a type defined in a non-active workspace to that workspace window', async () => {
    // Window 1 shows A (the active schema workspace); window 2 shows B. An agent
    // in B defines a new type. B's window only learns about types through
    // `tracker-schema:changed`, so without a push the type is missing from its
    // tracker pane until the window reloads.
    const sendA = vi.fn();
    const sendB = vi.fn();
    testWindows.list = [
      { id: 1, isDestroyed: () => false, webContents: { send: sendA } },
      { id: 2, isDestroyed: () => false, webContents: { send: sendB } },
    ];
    windowWorkspaces.set(1, wsA);
    windowWorkspaces.set(2, wsB);
    service.initTrackerSchemaService(wsA);

    await service.upsertWorkspaceTrackerSchema(wsB, gadgetYaml().replace(/gadget/g, 'keystone').replace(/Gadget/g, 'Keystone'));

    await vi.waitFor(() => {
      const pushedToB = sendB.mock.calls
        .filter(([channel]) => channel === 'tracker-schema:changed')
        .flatMap(([, schemas]) => (schemas as Array<{ type: string }>).map((s) => s.type));
      expect(pushedToB).toContain('keystone');
    });
    // A's window must not receive B's type.
    const pushedToA = sendA.mock.calls
      .filter(([channel]) => channel === 'tracker-schema:changed')
      .flatMap(([, schemas]) => (schemas as Array<{ type: string }>).map((s) => s.type));
    expect(pushedToA).not.toContain('keystone');
    // And the active view stays A's.
    expect(service.getTrackerSchema('keystone')).toBeUndefined();
  });

  it('keeps the active workspace schema intact after a call targeting another workspace', () => {
    service.initTrackerSchemaService(wsA);

    // Baseline: A's schema is active.
    expect(ownerRequired(service.getTrackerSchema('widget') as any)).toBe(false);
    expect(globalRegistry.validate('widget', { title: 't', status: 'in-review' }).valid).toBe(true);

    // A read-only MCP call for workspace B.
    service.ensureWorkspaceTrackerSchemasLoaded(wsB);

    // A's schema must be untouched: owner still optional, `in-review` still valid.
    expect(ownerRequired(service.getTrackerSchema('widget') as any)).toBe(false);
    const result = globalRegistry.validate('widget', { title: 't', status: 'in-review' });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('does not leak the other workspace custom types into the active view', () => {
    service.initTrackerSchemaService(wsA);
    service.ensureWorkspaceTrackerSchemasLoaded(wsB);

    // `gadget` exists only in B and must not appear in A's registry.
    expect(service.getTrackerSchema('gadget')).toBeUndefined();
    expect(globalRegistry.has('gadget')).toBe(false);
    expect(service.getAllTrackerSchemas().map((m) => m.type)).not.toContain('gadget');
  });

  it('resolves the other workspace schemas when reads are scoped to it (NIM-760)', () => {
    service.initTrackerSchemaService(wsA);
    service.ensureWorkspaceTrackerSchemasLoaded(wsB);

    scope.runWithTrackerSchemaWorkspace(wsB, () => {
      // B's custom type is visible on B's behalf...
      expect(service.getTrackerSchema('gadget')?.type).toBe('gadget');
      expect(globalRegistry.has('gadget')).toBe(true);
      // ...and B's stricter `widget` override applies, not A's.
      expect(ownerRequired(service.getTrackerSchema('widget') as any)).toBe(true);
      const result = globalRegistry.validate('widget', { title: 't', status: 'in-review' });
      expect(result.valid).toBe(false);
      expect(result.errors.map((e) => e.field)).toContain('owner');
    });

    // Leaving the scope restores A's view.
    expect(ownerRequired(service.getTrackerSchema('widget') as any)).toBe(false);
    expect(service.getTrackerSchema('gadget')).toBeUndefined();
  });

  it('scoped reads fall back to built-ins, never to the active workspace override', async () => {
    const wsC = await fs.mkdtemp(path.join(os.tmpdir(), 'tracker-ws-c-'));
    service.initTrackerSchemaService(wsA);

    // wsC has no schema dir at all, so nothing was ever cached for it.
    scope.runWithTrackerSchemaWorkspace(wsC, () => {
      // A's custom `widget` must not be visible to an unrelated workspace...
      expect(service.getTrackerSchema('widget')).toBeUndefined();
      // ...but built-in types still resolve.
      expect(service.getTrackerSchema('bug')?.type).toBe('bug');
    });
  });

  it('still registers into the live view for the active workspace', () => {
    service.initTrackerSchemaService(wsB);

    // Same workspace: additive registration into the live view, as before.
    service.ensureWorkspaceTrackerSchemasLoaded(wsB);
    expect(service.getTrackerSchema('gadget')?.type).toBe('gadget');
    expect(ownerRequired(service.getTrackerSchema('widget') as any)).toBe(true);
  });

  it('registers into the live view when no workspace has claimed it yet', () => {
    // MCP can serve a tracker call before any workspace window opens; the live
    // view is nobody's to corrupt, so registration stays global there.
    service.initTrackerSchemaService(null);
    service.ensureWorkspaceTrackerSchemasLoaded(wsB);

    expect(service.getTrackerSchema('gadget')?.type).toBe('gadget');
    expect(ownerRequired(service.getTrackerSchema('widget') as any)).toBe(true);
  });

  /**
   * NIM-3702 leg 1. The sync lane is UNSCOPED -- it is driven from a WebSocket
   * `onStatusChange` callback with no relationship to whoever opened the
   * workspace -- so it cannot rely on `runWithTrackerSchemaWorkspace`. It passes
   * a workspace path explicitly, and until now that argument was discarded.
   */
  describe('policy resolution for a non-active workspace (NIM-3702)', () => {
    let policy: typeof import('../TrackerPolicyService');

    beforeEach(async () => {
      policy = await import('../TrackerPolicyService');
    });

    it('answers with the workspace own schema without an ambient scope', () => {
      service.initTrackerSchemaService(wsA);
      service.ensureWorkspaceTrackerSchemasLoaded(wsB);

      // No runWithTrackerSchemaWorkspace here -- this is the sync lane's shape.
      const resolution = policy.resolveTrackerSharingPolicy(wsB, 'sprocket');

      expect(resolution).toEqual({
        known: true,
        policy: { sharing: 'team', draftByDefault: false },
      });
    });

    it('does not answer for workspace B using workspace A view', () => {
      service.initTrackerSchemaService(wsA);
      service.ensureWorkspaceTrackerSchemasLoaded(wsB);

      // `sprocket` does not exist in A at all. The old unscoped read returned
      // A's `models`, missed, and collapsed to personal -- which for a
      // previously-shared row meant `delete`.
      expect(policy.resolveTrackerSharingPolicy(wsA, 'sprocket').known).toBe(false);
      expect(policy.resolveTrackerSharingPolicy(wsB, 'sprocket').known).toBe(true);
    });

    it('keeps resolving a workspace after it stops being the active one', () => {
      // The realistic shape: B was open and active, then the user focused A.
      // Nothing else ever asked for B's schemas, so without a demotion hook the
      // only copy of B's custom types was the live view A just overwrote -- and
      // B's drain would then resolve nothing and hold its items back forever.
      service.initTrackerSchemaService(wsB);
      expect(service.getTrackerSchema('sprocket')?.type).toBe('sprocket');

      service.updateTrackerSchemaWorkspace(wsA);

      expect(policy.resolveTrackerSharingPolicy(wsB, 'sprocket')).toEqual({
        known: true,
        policy: { sharing: 'team', draftByDefault: false },
      });
    });

    it('resolves built-ins for a workspace that has no layer at all', async () => {
      const wsC = await fs.mkdtemp(path.join(os.tmpdir(), 'tracker-ws-c-'));
      service.initTrackerSchemaService(wsA);

      // The unscoped path used to lose the builtin fallback that the scoped path
      // has, so `bug` -- `sharing: team` in its shipped YAML -- missed entirely.
      expect(policy.resolveTrackerSharingPolicy(wsC, 'bug')).toEqual({
        known: true,
        policy: { sharing: 'team', draftByDefault: false },
      });
    });
  });

  it('drops a cached layer type whose YAML was deleted', async () => {
    service.initTrackerSchemaService(wsA);
    service.ensureWorkspaceTrackerSchemasLoaded(wsB);

    scope.runWithTrackerSchemaWorkspace(wsB, () => {
      expect(service.getTrackerSchema('gadget')?.type).toBe('gadget');
    });

    await fs.unlink(path.join(wsB, '.nimbalyst', 'trackers', 'gadget.yaml'));
    service.ensureWorkspaceTrackerSchemasLoaded(wsB);

    // The layer is replaced from disk on each load, so the deleted type is gone.
    scope.runWithTrackerSchemaWorkspace(wsB, () => {
      expect(service.getTrackerSchema('gadget')).toBeUndefined();
    });
  });

  it("guards a reset in another workspace against that workspace's own schema", async () => {
    // A is active and has no `gadget`. Resetting B's `gadget` removes every
    // field, so it must need confirmation. Reading the active view found no
    // `gadget`, skipped the guard, and deleted B's file.
    service.initTrackerSchemaService(wsA);
    const gadgetFile = path.join(wsB, '.nimbalyst', 'trackers', 'gadget.yaml');

    await expect(service.resetWorkspaceTrackerSchemaOverride(wsB, 'gadget')).rejects.toMatchObject({
      code: 'TRACKER_SCHEMA_CHANGE_BLOCKED',
    });
    await expect(fs.access(gadgetFile)).resolves.toBeUndefined();

    // The confirm surface prices the same change for B.
    const preview = await service.previewWorkspaceTrackerSchemaChange(wsB, 'gadget');
    expect(preview.verdict.allowed).toBe(false);

    await service.resetWorkspaceTrackerSchemaOverride(wsB, 'gadget', { confirmDestructive: true });
    await expect(fs.access(gadgetFile)).rejects.toThrow();
  });

  it("guards an overwrite in another workspace against that workspace's own schema", async () => {
    // A is active and has no `gadget`. Replacing B's `gadget` with a model that
    // drops its title field is a removal and must need confirmation.
    service.initTrackerSchemaService(wsA);
    const gadgetFile = path.join(wsB, '.nimbalyst', 'trackers', 'gadget.yaml');
    const before = await fs.readFile(gadgetFile, 'utf-8');
    const stripped = gadgetYaml()
      .replace(/fields:[\s\S]*?roles:\n  title: title\n/, 'fields:\n  - name: summary\n    type: string\n\nroles:\n  title: summary\n');

    await expect(
      service.upsertWorkspaceTrackerSchema(wsB, stripped, { overwrite: true }),
    ).rejects.toMatchObject({ code: 'TRACKER_SCHEMA_CHANGE_BLOCKED' });
    expect(await fs.readFile(gadgetFile, 'utf-8')).toBe(before);
  });
  it("guards a builtin patch in another workspace against that workspace's own patch", async () => {
    // A is active with the plain builtin `task`. B patches `task` with an extra
    // field. Replacing B's patch with one that no longer adds it removes the
    // field from B's items; diffed against A's builtin it looked additive.
    service.initTrackerSchemaService(wsA);
    await service.upsertWorkspaceTrackerSchemaPatch(wsB, {
      type: 'task',
      fields: [{ name: 'severity', set: { type: 'string' } }],
    } as never);
    const patchFile = path.join(wsB, '.nimbalyst', 'trackers', 'task.patch.yaml');
    const before = await fs.readFile(patchFile, 'utf-8');
    expect(before).toContain('severity');

    await expect(
      service.upsertWorkspaceTrackerSchemaPatch(wsB, {
        type: 'task',
        fields: [{ name: 'status', options: { set: [{ value: 'archived', label: 'Archived' }] } }],
      } as never),
    ).rejects.toMatchObject({ code: 'TRACKER_SCHEMA_CHANGE_BLOCKED' });
    expect(await fs.readFile(patchFile, 'utf-8')).toBe(before);
  });

  it("guards a write to another workspace's DB-only team type", async () => {
    // `cog` exists in B only as a synced team row in the DB mirror, with no
    // YAML. A is active and has no `cog`. Writing a `cog` YAML that drops its
    // `severity` field is a team removal and must need confirmation.
    const cogModel = {
      type: 'cog',
      displayName: 'Cog',
      displayNamePlural: 'Cogs',
      icon: 'campaign',
      color: '#0f766e',
      modes: { inline: true, fullDocument: false },
      sharing: 'team',
      draftByDefault: false,
      idPrefix: 'cog',
      idFormat: 'ulid',
      fields: [
        { name: 'title', type: 'string', required: true },
        { name: 'severity', type: 'string' },
      ],
      roles: { title: 'title' },
    };
    testDb.current = {
      query: async (sql: string, params?: unknown[]) => {
        if (/FROM tracker_type_defs/.test(sql) && /synced_model/.test(sql) && params?.[0] === wsB) {
          return {
            rows: [{ type: 'cog', source: 'sync', model: JSON.stringify(cogModel), sync_id: 1, synced_model: null }],
          };
        }
        return { rows: [] };
      },
    };
    service.initTrackerSchemaService(wsA);
    const cogFile = path.join(wsB, '.nimbalyst', 'trackers', 'cog.yaml');
    const stripped = sprocketYaml()
      .replace('type: sprocket', 'type: cog')
      .replace('displayName: Sprocket', 'displayName: Cog')
      .replace('displayNamePlural: Sprockets', 'displayNamePlural: Cogs')
      .replace('idPrefix: spr', 'idPrefix: cog');

    await expect(service.upsertWorkspaceTrackerSchema(wsB, stripped)).rejects.toMatchObject({
      code: 'TRACKER_SCHEMA_CHANGE_BLOCKED',
    });
    await expect(fs.access(cogFile)).rejects.toThrow();
  });
});
