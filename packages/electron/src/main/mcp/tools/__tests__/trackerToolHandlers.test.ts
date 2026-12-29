// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const {
  mockQuery,
  mockGetEngine,
  mockUpsertWorkspaceTrackerSchema,
  mockUpsertWorkspaceTrackerSchemaPatch,
  mockResetWorkspaceTrackerSchemaOverride,
  mockPreviewWorkspaceTrackerSchemaChange,
  mockDeleteWorkspaceTrackerSchema,
  mockGetTrackerSchemaOwnershipDetails,
  mockWriteThroughTeamTrackerSchemaEdit,
  mockGetAllTrackerSchemas,
  mockIsBuiltinTrackerSchema,
  mockGlobalRegistry,
  mockApplyHeadlessBodyMarkdown,
  mockOnTrackerItemApplied,
  mockAwaitServerIssueKey,
  mockDocumentServices,
  mockDocService,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockGetEngine: vi.fn(() => 'pglite'),
  mockUpsertWorkspaceTrackerSchema: vi.fn(),
  mockUpsertWorkspaceTrackerSchemaPatch: vi.fn(),
  mockResetWorkspaceTrackerSchemaOverride: vi.fn(),
  // Default: nothing to price. Tests that exercise the destructive guard rail
  // override this with a real classification.
  mockPreviewWorkspaceTrackerSchemaChange: vi.fn(async () => ({
    classification: { classification: 'none' as const, changes: [], renameCandidates: [] },
    verdict: { allowed: true as const, reason: 'no-change' as const },
    blastRadius: [],
    blastRadiusText: 'No items are affected.',
    actorRole: 'admin' as const,
    sharing: undefined,
  })),
  mockDeleteWorkspaceTrackerSchema: vi.fn(),
  // Annotated with the real return type: inferring it from this default fixture
  // pins `lastChangedBy` to `null` and `activity` to `never[]`, so a per-test
  // override supplying a real editor or trail no longer type-checks.
  mockGetTrackerSchemaOwnershipDetails: vi.fn(async (
    _workspacePath: string,
    models: any[],
  ): Promise<Map<string, import(
    '../../../services/TrackerSchemaService'
  ).TrackerSchemaOwnershipDetails>> => new Map(
    models.map((model) => [model.type, {
      owner: model.sharing === 'team' ? 'team:Acme' : 'personal',
      lastChangedBy: null,
      activity: [],
      fileName: `${model.type}.yaml`,
      gitTracked: false,
      ownershipNotice: model.sharing === 'team'
        ? 'Shared with Acme. Saving this file updates it for everyone. Last changed by unknown.'
        : undefined,
    }]),
  )),
  mockWriteThroughTeamTrackerSchemaEdit: vi.fn(async () => undefined),
  mockGetAllTrackerSchemas: vi.fn((): any[] => []),
  mockIsBuiltinTrackerSchema: vi.fn(() => false),
  mockGlobalRegistry: {
    // `(): any` so tests can return partial models; inferring `undefined` from
    // this default made every such override an error.
    get: vi.fn((_type?: string): any => undefined),
    getAll: vi.fn(() => []),
    validate: vi.fn(() => ({ valid: true, errors: [] as Array<{ field: string; message: string }> })),
  },
  mockApplyHeadlessBodyMarkdown: vi.fn<(...args: any[]) => Promise<boolean>>(async () => true),
  mockOnTrackerItemApplied: vi.fn<(listener: any) => () => void>(() => () => {}),
  mockAwaitServerIssueKey: vi.fn<(...args: any[]) => Promise<string | null>>(async () => null),
  mockDocumentServices: new Map<string, any>(),
  mockDocService: {
    getTrackerItemById: vi.fn<(...args: any[]) => Promise<any>>(async () => null),
    listTrackerItems: vi.fn<(...args: any[]) => Promise<any[]>>(async () => []),
    ensureTrackerProjection: vi.fn<(...args: any[]) => Promise<any>>(async () => null),
    updateTrackerItemInFile: vi.fn<(...args: any[]) => Promise<any>>(async () => null),
    propagateInverseForUpdate: vi.fn<(...args: any[]) => Promise<void>>(async () => undefined),
    archiveTrackerItem: vi.fn<(...args: any[]) => Promise<any>>(async () => null),
    setTrackerItemPublished: vi.fn<(...args: any[]) => Promise<any>>(async () => null),
    destroy: vi.fn(),
  },
}));

vi.mock('../../../database/initialize', () => ({
  getDatabase: () => ({
    query: mockQuery,
    runTransaction: async (statements: Array<{ sql: string; params: unknown[] }>) => { for (const statement of statements) await mockQuery(statement.sql, statement.params); },
    getEngine: mockGetEngine,
  }),
}));

vi.mock('../../../services/TrackerIdentityService', () => ({
  getCurrentIdentity: vi.fn(() => ({ displayName: 'Test User' })),
}));

vi.mock('../../../services/TrackerPolicyService', () => ({
  getEffectiveTrackerSharingPolicy: vi.fn(() => ({ sharing: 'personal', draftByDefault: false })),
  getInitialTrackerSyncStatus: vi.fn(() => 'local'),
  shouldSyncTrackerItem: vi.fn(() => false),
}));

vi.mock('../../../services/TrackerSyncManager', () => ({
  isTrackerSyncActive: vi.fn(() => false),
  isTrackerSyncConfigured: vi.fn(() => false),
  syncTrackerItem: vi.fn(),
  onTrackerItemApplied: mockOnTrackerItemApplied,
  // The wire shape, minus the labels CRDT these tests never exercise.
  trackerItemToPayload: (item: any) => {
    const record = trackerItemToRecord(item);
    return {
      itemId: record.id,
      primaryType: record.primaryType,
      archived: record.archived,
      bodyVersion: 0,
      fields: { ...record.fields },
      labels: {},
      comments: record.system.comments ?? [],
      activity: record.system.activity ?? [],
      system: {},
    };
  },
}));

// The wait itself (ack listener, pre-read, timeout) is covered in
// awaitServerIssueKey.test.ts; here we only care what the handler reports for
// each of its two outcomes.
vi.mock('../../../services/tracker/awaitServerIssueKey', () => ({
  awaitServerIssueKey: mockAwaitServerIssueKey,
  SERVER_ISSUE_KEY_TIMEOUT_MS: 2000,
}));

vi.mock('../../../services/TrackerSchemaService', () => {
  class MockTrackerTypeExistsError extends Error {
    readonly code = 'TRACKER_TYPE_EXISTS';
    constructor(readonly type: string, readonly filePath: string) {
      super(`Tracker type '${type}' already exists at ${filePath}.`);
      this.name = 'TrackerTypeExistsError';
    }
  }
  return {
    getTrackerRoleField: vi.fn(() => null),
    ensureWorkspaceTrackerSchemasLoaded: vi.fn(),
    upsertWorkspaceTrackerSchema: mockUpsertWorkspaceTrackerSchema,
    upsertWorkspaceTrackerSchemaPatch: mockUpsertWorkspaceTrackerSchemaPatch,
    resetWorkspaceTrackerSchemaOverride: mockResetWorkspaceTrackerSchemaOverride,
    previewWorkspaceTrackerSchemaChange: mockPreviewWorkspaceTrackerSchemaChange,
    deleteWorkspaceTrackerSchema: mockDeleteWorkspaceTrackerSchema,
    getTrackerSchemaOwnershipDetails: mockGetTrackerSchemaOwnershipDetails,
    writeThroughTeamTrackerSchemaEdit: mockWriteThroughTeamTrackerSchemaEdit,
    getAllTrackerSchemas: mockGetAllTrackerSchemas,
    isBuiltinTrackerSchema: mockIsBuiltinTrackerSchema,
    applyWorkspacePredicateRegistryInProcess: vi.fn(),
    applyWorkspaceLabelRegistryInProcess: vi.fn(),
    TrackerTypeExistsError: MockTrackerTypeExistsError,
  };
});

vi.mock('../../../utils/store', () => ({
  getWorkspaceState: vi.fn(() => ({ issueKeyPrefix: 'NIM' })),
  isAnalyticsEnabled: vi.fn(() => true),
}));

vi.mock('../../../window/WindowManager', () => ({
  findWindowByWorkspace: vi.fn(() => null),
  documentServices: mockDocumentServices,
}));

vi.mock('../../../../../../tracker-schema/src/TrackerDataModel', () => ({
  globalRegistry: mockGlobalRegistry,
  getRoleField: (model: any, role: string) => model?.roles?.[role],
}));

vi.mock('electron', async () => ({
  app: {
    getPath: (await import('../../../../../test-stubs/privateUserData')).testApp.getPath,
    isPackaged: false,
    getName: vi.fn(() => 'Nimbalyst'),
  },
  BrowserWindow: { getAllWindows: () => [] },
}));

// NIM-640 regression guard: `handleTrackerUpdate` must seed the live
// DocumentRoom Y.Doc when description changes, otherwise the body lands
// only in PGLite + cache and shared `fullDocument` trackers (incident,
// plan, decision) render blank for every peer.
const mockInitializeHeadlessBodyMarkdown = vi.hoisted(() => vi.fn(async (..._args: any[]) => {}));
vi.mock('../../../services/MainBodyDocService', () => ({
  applyHeadlessBodyMarkdown: mockApplyHeadlessBodyMarkdown,
  initializeHeadlessBodyMarkdown: mockInitializeHeadlessBodyMarkdown,
}));

// What the recorder keeps is covered in typedPageBodyHistory.test.ts; here we
// only care that every MCP body write reaches it.
const mockRecordTypedPageBodySnapshot = vi.hoisted(() => vi.fn(async (..._args: any[]) => true));
vi.mock('../../../services/tracker/typedPageBodyHistory', () => ({
  recordTypedPageBodySnapshot: mockRecordTypedPageBodySnapshot,
}));

// Counter behaviour lives in tracker/__tests__/localKeyAllocator.test.ts; the
// create path only has to sweep itself.
vi.mock('../../../services/tracker/localKeyAllocator', () => ({
  assignLocalKeysToRows: vi.fn(async () => new Map<string, string>()),
}));

import {
  broadcastSessionLinkedTrackers,
  createBidirectionalLink,
  handleTrackerCreate,
  handleTrackerAddComment,
  handleTrackerDefineType,
  handleTrackerDeleteType,
  handleTrackerGet,
  handleTrackerLinkSession,
  handleTrackerList,
  handleTrackerListTypes,
  handleTrackerReady,
  handleWorkRadar,
  handleTrackerUnlinkSession,
  handleTrackerUpdate,
  readLinkedTrackerItemIds,
  removeBidirectionalLink,
  rowToTrackerItem,
} from '../trackerToolHandlers';
import { prepareTrackerUpdateInput } from '../trackerToolUpdateInput';
import { getTrackerDisplayRef, issueKeyMessage, issueKeyStatus } from '../trackerToolResult';
import { isTrackerSyncActive, isTrackerSyncConfigured, syncTrackerItem } from '../../../services/TrackerSyncManager';
import { assignLocalKeysToRows } from '../../../services/tracker/localKeyAllocator';
import { getEffectiveTrackerSharingPolicy, shouldSyncTrackerItem } from '../../../services/TrackerPolicyService';
import {
  resolveTrackerPromotionEligibility,
  TRACKER_LOCAL_ISSUE_KEY_MESSAGE,
} from '@nimbalyst/runtime/plugins/TrackerPlugin/models/trackerLifecycle';
import { READINESS_FILTER_FIELD } from '@nimbalyst/tracker-schema';
import { trackerItemToRecord } from '@nimbalyst/runtime/core/TrackerRecord';
import { humanOnlyStatusMessage } from '@nimbalyst/runtime/plugins/TrackerPlugin/models/trackerReview';

describe('work radar activity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
    mockGlobalRegistry.get.mockReturnValue(undefined);
  });

  it('returns compact issue-scoped actor threads and shared-item signals', async () => {
    const now = Date.now();
    const item = {
      id: 'bug-radar',
      issueKey: 'NIM-900',
      type: 'bug',
      typeTags: ['bug'],
      title: 'Concurrent fix',
      status: 'in-review',
      workspace: '/tmp/ws',
      module: '',
      lastIndexed: new Date(now),
      updated: new Date(now).toISOString(),
      customFields: {
        activity: [
          {
            id: 'mine',
            authorIdentity: { email: null, displayName: 'Test User', gitName: null, gitEmail: null },
            action: 'created',
            timestamp: now - 3 * 60 * 60 * 1000,
          },
          {
            id: 'theirs',
            authorIdentity: { email: 'dana@example.com', displayName: 'Dana', gitName: null, gitEmail: null },
            action: 'status_changed',
            field: 'status',
            oldValue: 'in-progress',
            newValue: 'in-review',
            timestamp: now - 60 * 60 * 1000,
          },
        ],
      },
    };
    mockDocService.listTrackerItems.mockResolvedValue([item]);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleWorkRadar({ issueKey: 'NIM-900', windowHours: 8 }, '/tmp/ws');
    const payload = JSON.parse(result.content[0]!.text!);

    expect(payload.structured.threads).toHaveLength(2);
    expect(payload.structured.sameItem).toEqual([
      expect.objectContaining({ issueKey: 'NIM-900', actors: ['Test User', 'Dana'], kind: 'review' }),
    ]);
    expect(payload.structured.waitingOnYou).toEqual([
      expect.objectContaining({ itemId: 'bug-radar', actor: expect.objectContaining({ displayName: 'Dana' }) }),
    ]);
  });

  it('bounds a team-wide radar payload while reporting the full thread count', async () => {
    const now = Date.now();
    mockDocService.listTrackerItems.mockResolvedValue(Array.from({ length: 60 }, (_, index) => ({
      id: `bug-radar-${index}`,
      issueKey: `NIM-${900 + index}`,
      type: 'bug',
      typeTags: ['bug'],
      title: `Concurrent fix ${index}`,
      status: 'in-progress',
      workspace: '/tmp/ws',
      module: '',
      lastIndexed: new Date(now),
      updated: new Date(now - index * 11 * 60 * 1000).toISOString(),
      customFields: {
        activity: [{
          id: `event-${index}`,
          authorIdentity: { email: 'dana@example.com', displayName: 'Dana', gitName: null, gitEmail: null },
          action: 'updated',
          field: 'title',
          timestamp: now - index * 11 * 60 * 1000,
        }],
      },
    })));
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleWorkRadar({ windowHours: 24 }, '/tmp/ws');
    const payload = JSON.parse(result.content[0]!.text!);

    expect(payload.structured.totalThreads).toBe(60);
    expect(payload.structured.threads).toHaveLength(50);
    expect(payload.structured.truncated).toBe(true);
  });

  it('adds a recent teammate advisory when reading an item', async () => {
    const now = Date.now();
    const item = {
      id: 'bug-radar',
      issueKey: 'NIM-900',
      type: 'bug',
      typeTags: ['bug'],
      title: 'Concurrent fix',
      status: 'in-review',
      workspace: '/tmp/ws',
      module: '',
      lastIndexed: new Date(now),
      updated: new Date(now).toISOString(),
      customFields: {
        activity: [{
          id: 'theirs',
          authorIdentity: { email: 'dana@example.com', displayName: 'Dana', gitName: null, gitEmail: null },
          action: 'commented',
          timestamp: now - 40 * 60 * 1000,
        }],
      },
    };
    mockDocService.getTrackerItemById.mockResolvedValue(item);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleTrackerGet({ id: 'NIM-900' }, '/tmp/ws');
    const payload = JSON.parse(result.content[0]!.text!);

    expect(payload.summary).toContain('**Radar**: Dana commented');
  });
});

describe('handleTrackerList structured records', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
    mockGlobalRegistry.get.mockReturnValue(undefined);
  });

  it('returns custom fields under `full` and honors the all-items sentinel', async () => {
    const items = Array.from({ length: 260 }, (_, index) => ({
      id: `release-${index}`,
      issueKey: `NIM-${index}`,
      type: 'release',
      typeTags: ['release'],
      title: `Release ${index}`,
      status: 'planned',
      priority: '',
      workspace: '/tmp/ws',
      customFields: {
        version: `1.0.${index}`,
        items: [{ itemId: `member-${index}` }],
      },
      updated: `2026-07-23T00:${String(index % 60).padStart(2, '0')}:00.000Z`,
    }));
    mockDocService.listTrackerItems.mockResolvedValue(items);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleTrackerList({ type: 'release', limit: -1, full: true }, '/tmp/ws');
    const payload = JSON.parse(result.content[0].text!);

    expect(result.isError).toBeFalsy();
    expect(payload.structured.items).toHaveLength(260);
    expect(payload.structured.items[0].customFields).toMatchObject({
      version: expect.any(String),
      items: [expect.objectContaining({ itemId: expect.any(String) })],
    });
  });

  it('treats a where `=` with an empty operand as "match empties"', async () => {
    mockDocService.listTrackerItems.mockResolvedValue([
      { id: 'a', type: 'bug', typeTags: ['bug'], title: 'No owner', status: 'to-do', workspace: '/tmp/ws', customFields: { owner: '' } },
      { id: 'b', type: 'bug', typeTags: ['bug'], title: 'Has owner', status: 'to-do', workspace: '/tmp/ws', customFields: { owner: 'greg' } },
    ]);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleTrackerList(
      { where: [{ field: 'owner', op: '=', value: '' }] },
      '/tmp/ws',
    );
    const items = JSON.parse(result.content[0].text!).structured.items;

    // The blank binary clause must select the empty-owner item, not vanish and
    // return everything (the pre-`is-empty` idiom).
    expect(items.map((i: any) => i.id)).toEqual(['a']);
  });

  it('computes readiness before open and archive filters remove blockers', async () => {
    mockGlobalRegistry.get.mockImplementation((type?: string) => type === 'task' ? {
      type: 'task',
      roles: { workflowStatus: 'status' },
      fields: [
        {
          name: 'status',
          type: 'select',
          options: [
            { value: 'to-do', label: 'To Do', category: 'unstarted' },
            { value: 'in-progress', label: 'In Progress', category: 'started' },
            { value: 'done', label: 'Done', category: 'done' },
          ],
        },
        {
          name: 'dependsOn',
          type: 'relationship',
          relationshipTypeKey: 'depends-on',
        },
      ],
    } : undefined);
    mockDocService.listTrackerItems.mockResolvedValue([
      {
        id: 'terminal-blocker',
        type: 'task',
        typeTags: ['task'],
        title: 'Terminal blocker',
        status: 'done',
        workspace: '/tmp/ws',
        archived: 1,
      },
      {
        id: 'open-blocker',
        type: 'task',
        typeTags: ['task'],
        title: 'Open blocker',
        status: 'in-progress',
        workspace: '/tmp/ws',
        archived: 1,
      },
      {
        id: 'cleared-dependent',
        type: 'task',
        typeTags: ['task'],
        title: 'Cleared dependent',
        status: 'to-do',
        workspace: '/tmp/ws',
        archived: 0,
        customFields: { dependsOn: [{ itemId: 'terminal-blocker' }] },
      },
      {
        id: 'blocked-dependent',
        type: 'task',
        typeTags: ['task'],
        title: 'Blocked dependent',
        status: 'to-do',
        workspace: '/tmp/ws',
        archived: 0,
        customFields: { dependsOn: [{ itemId: 'open-blocker' }] },
      },
    ]);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleTrackerList(
      { where: [{ field: READINESS_FILTER_FIELD, op: '=', value: 'ready' }] },
      '/tmp/ws',
    );
    const items = JSON.parse(result.content[0].text!).structured.items;

    expect(items.map((item: any) => item.id)).toEqual(['cleared-dependent']);
  });

  it('ranks ready work by leverage before priority', async () => {
    mockGlobalRegistry.get.mockImplementation((type?: string) => type === 'task' ? {
      type: 'task',
      roles: { workflowStatus: 'status', priority: 'priority' },
      fields: [
        {
          name: 'status',
          type: 'select',
          options: [
            { value: 'to-do', label: 'To Do', category: 'unstarted' },
            { value: 'done', label: 'Done', category: 'done' },
          ],
        },
        {
          name: 'priority',
          type: 'select',
          options: ['low', 'medium', 'high', 'critical'],
        },
        {
          name: 'dependsOn',
          type: 'relationship',
          relationshipTypeKey: 'depends-on',
        },
      ],
    } : undefined);
    mockDocService.listTrackerItems.mockResolvedValue([
      {
        id: 'high-priority',
        type: 'task',
        typeTags: ['task'],
        title: 'High priority',
        status: 'to-do',
        priority: 'critical',
        workspace: '/tmp/ws',
        updated: '2026-08-22T12:00:00.000Z',
      },
      {
        id: 'high-leverage',
        type: 'task',
        typeTags: ['task'],
        title: 'High leverage',
        status: 'to-do',
        priority: 'low',
        workspace: '/tmp/ws',
        updated: '2026-08-22T11:00:00.000Z',
      },
      ...['dependent-a', 'dependent-b'].map((id) => ({
        id,
        type: 'task',
        typeTags: ['task'],
        title: id,
        status: 'to-do',
        priority: 'high',
        workspace: '/tmp/ws',
        customFields: { dependsOn: [{ itemId: 'high-leverage' }] },
      })),
    ]);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleTrackerReady({ type: 'task' }, '/tmp/ws');
    const items = JSON.parse(result.content[0].text!).structured.items;

    expect(items.map((item: any) => item.id)).toEqual(['high-leverage', 'high-priority']);
    expect(items.map((item: any) => item.unblocks)).toEqual([2, 0]);
  });

  // Readiness is derived over the unfiltered corpus (pinned by the test above)
  // and must stay that way, so the explanation reaching the caller is the only
  // thing the caller's own scope may narrow. A blocker the filters excluded
  // still has to be counted -- work that reads unready with no reason is its own
  // bug -- but its title is attacker-influenced free text landing in an agent's
  // context, and its dotted ref is private to this machine.
  it('counts a filtered-out blocker without disclosing its title or ref', async () => {
    mockGlobalRegistry.get.mockImplementation((type?: string) => {
      const statusField = (options: Array<{ value: string; category: string }>) => ({
        name: 'status',
        type: 'select',
        options: options.map((option) => ({ ...option, label: option.value })),
      });
      if (type === 'bug') {
        return {
          type: 'bug',
          roles: { workflowStatus: 'status' },
          fields: [
            statusField([
              { value: 'to-do', category: 'unstarted' },
              { value: 'in-progress', category: 'started' },
              { value: 'done', category: 'done' },
            ]),
            { name: 'dependsOn', type: 'relationship', relationshipTypeKey: 'depends-on' },
          ],
        };
      }
      if (type === 'plan') {
        return {
          type: 'plan',
          roles: { workflowStatus: 'status' },
          fields: [
            statusField([
              { value: 'in-progress', category: 'started' },
              { value: 'completed', category: 'done' },
            ]),
          ],
        };
      }
      return undefined;
    });
    mockDocService.listTrackerItems.mockResolvedValue([
      {
        id: 'visible-blocker',
        localKey: 'NIM.10',
        type: 'bug',
        typeTags: ['bug'],
        title: 'Open bug blocker',
        status: 'in-progress',
        workspace: '/tmp/ws',
        archived: 0,
      },
      {
        id: 'hidden-blocker',
        localKey: 'NIM.9001',
        type: 'plan',
        typeTags: ['plan'],
        title: 'Confidential roadmap',
        status: 'in-progress',
        workspace: '/tmp/ws',
        archived: 1,
      },
      {
        id: 'dependent',
        localKey: 'NIM.11',
        type: 'bug',
        typeTags: ['bug'],
        title: 'Dependent bug',
        status: 'to-do',
        workspace: '/tmp/ws',
        archived: 0,
        customFields: {
          dependsOn: [{ itemId: 'hidden-blocker' }, { itemId: 'visible-blocker' }],
        },
      },
    ]);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleTrackerList({ type: 'bug', readiness: 'blocked' }, '/tmp/ws');
    const text = result.content[0].text!;
    const items = JSON.parse(text).structured.items;

    expect(items.map((item: any) => item.id)).toEqual(['dependent']);
    // Exact, not `objectContaining`: the point of the redaction is the fields
    // that are absent, and a partial match would pass with the title present.
    expect(items[0].blockedBy).toEqual([
      {
        itemId: 'hidden-blocker',
        type: 'plan',
        status: 'in-progress',
        statusCategory: 'started',
        outOfScope: true,
      },
      {
        itemId: 'visible-blocker',
        ref: 'NIM.10',
        refStatus: 'local',
        title: 'Open bug blocker',
        type: 'bug',
        status: 'in-progress',
        statusCategory: 'started',
      },
    ]);
    expect(text).not.toContain('Confidential roadmap');
    expect(text).not.toContain('NIM.9001');
  });

  // A dangling target does not block -- it is far likelier to be a deletion than
  // real outstanding work -- but swallowing it leaves the item indistinguishable
  // from genuinely dependency-free work with a broken link nobody can see.
  it('reports a dangling dependency on work it still classifies as ready', async () => {
    mockGlobalRegistry.get.mockImplementation((type?: string) => type === 'task' ? {
      type: 'task',
      roles: { workflowStatus: 'status' },
      fields: [
        {
          name: 'status',
          type: 'select',
          options: [
            { value: 'to-do', label: 'To Do', category: 'unstarted' },
            { value: 'done', label: 'Done', category: 'done' },
          ],
        },
        { name: 'dependsOn', type: 'relationship', relationshipTypeKey: 'depends-on' },
      ],
    } : undefined);
    mockDocService.listTrackerItems.mockResolvedValue([
      {
        id: 'orphaned',
        type: 'task',
        typeTags: ['task'],
        title: 'Declares a deleted blocker',
        status: 'to-do',
        workspace: '/tmp/ws',
        customFields: { dependsOn: [{ itemId: 'deleted-blocker' }] },
      },
    ]);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const payload = JSON.parse(
      (await handleTrackerReady({ type: 'task' }, '/tmp/ws')).content[0].text!,
    );

    expect(payload.structured.items).toEqual([
      expect.objectContaining({
        id: 'orphaned',
        blockedBy: [],
        unresolvedBlockerIds: ['deleted-blocker'],
      }),
    ]);
    expect(payload.summary).toContain('no longer in this workspace');
  });

  it('groups ready work into graph-derived tracks and reports the independent track count', async () => {
    mockGlobalRegistry.get.mockImplementation((type?: string) => type === 'task' ? {
      type: 'task',
      roles: { workflowStatus: 'status' },
      fields: [
        {
          name: 'status',
          type: 'select',
          options: [
            { value: 'to-do', label: 'To Do', category: 'unstarted' },
            { value: 'done', label: 'Done', category: 'done' },
          ],
        },
        {
          name: 'dependsOn',
          type: 'relationship',
          relationshipTypeKey: 'depends-on',
        },
      ],
    } : undefined);
    mockDocService.listTrackerItems.mockResolvedValue([
      {
        id: 'component-a-dependent',
        type: 'task',
        typeTags: ['task'],
        title: 'Component A dependent',
        status: 'to-do',
        workspace: '/tmp/ws',
        customFields: {
          dependsOn: [{ itemId: 'component-a-root-1' }, { itemId: 'component-a-root-2' }],
        },
      },
      {
        id: 'component-a-root-1',
        type: 'task',
        typeTags: ['task'],
        title: 'Component A root 1',
        status: 'to-do',
        workspace: '/tmp/ws',
        updated: '2026-08-22T14:00:00.000Z',
      },
      {
        id: 'isolated',
        type: 'task',
        typeTags: ['task'],
        title: 'Isolated',
        status: 'to-do',
        workspace: '/tmp/ws',
        updated: '2026-08-22T13:00:00.000Z',
      },
      {
        id: 'component-a-root-2',
        type: 'task',
        typeTags: ['task'],
        title: 'Component A root 2',
        status: 'to-do',
        workspace: '/tmp/ws',
        updated: '2026-08-22T12:00:00.000Z',
      },
      {
        id: 'component-b-dependent',
        type: 'task',
        typeTags: ['task'],
        title: 'Component B dependent',
        status: 'to-do',
        workspace: '/tmp/ws',
        customFields: { dependsOn: [{ itemId: 'component-b-root' }] },
      },
      {
        id: 'component-b-root',
        type: 'task',
        typeTags: ['task'],
        title: 'Component B root',
        status: 'to-do',
        workspace: '/tmp/ws',
        updated: '2026-08-22T11:00:00.000Z',
      },
    ]);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleTrackerReady({ type: 'task' }, '/tmp/ws');
    const payload = JSON.parse(result.content[0].text!);

    expect(payload.structured.trackCount).toBe(3);
    expect(payload.structured.items.map((item: any) => [item.id, item.trackId])).toEqual([
      ['component-b-root', 'component-b-dependent'],
      ['component-a-root-1', 'component-a-dependent'],
      ['component-a-root-2', 'component-a-dependent'],
      ['isolated', 'isolated'],
    ]);
  });

  it('formats personal blocker refs and emits the local caveat once per response', async () => {
    mockGlobalRegistry.get.mockImplementation((type?: string) => type === 'task' ? {
      type: 'task',
      roles: { workflowStatus: 'status' },
      fields: [
        {
          name: 'status',
          type: 'select',
          options: [
            { value: 'to-do', label: 'To Do', category: 'unstarted' },
            { value: 'done', label: 'Done', category: 'done' },
          ],
        },
        {
          name: 'dependsOn',
          type: 'relationship',
          relationshipTypeKey: 'depends-on',
        },
      ],
    } : undefined);
    mockDocService.listTrackerItems.mockResolvedValue([
      {
        id: 'blocker',
        localKey: 'NIM.75',
        type: 'task',
        typeTags: ['task'],
        title: 'Local blocker',
        status: 'to-do',
        workspace: '/tmp/ws',
      },
      {
        id: 'dependent',
        localKey: 'NIM.76',
        type: 'task',
        typeTags: ['task'],
        title: 'Local dependent',
        status: 'to-do',
        workspace: '/tmp/ws',
        customFields: { dependsOn: [{ itemId: 'blocker' }] },
      },
    ]);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleTrackerList({ readiness: 'blocked' }, '/tmp/ws');
    const text = result.content[0].text!;
    const payload = JSON.parse(text);

    expect(payload.structured.items).toEqual([
      expect.objectContaining({
        id: 'dependent',
        localKey: 'NIM.76',
        blockedBy: [expect.objectContaining({
          itemId: 'blocker',
          ref: 'NIM.75',
          refStatus: 'local',
        })],
        unblocks: 0,
      }),
    ]);
    expect(payload.structured.items[0]).not.toHaveProperty('issueKey');
    expect(payload.summary).toContain('[ref: NIM.76]');
    expect(text).not.toContain('NIM-75');
    expect(text.split(TRACKER_LOCAL_ISSUE_KEY_MESSAGE)).toHaveLength(2);
  });

  // NIM-2072 / NIM-2280: on the SQLite backend `archived` reaches the handler as
  // 0/1, so the old `=== true` / `!== true` pair listed archived items in the
  // default view and returned nothing for `archived: true`.
  it('splits archived from active items when the flag is a database integer', async () => {
    const items = [
      { id: 'active', type: 'bug', typeTags: ['bug'], title: 'Active', status: 'to-do', workspace: '/tmp/ws', archived: 0 },
      { id: 'gone', type: 'bug', typeTags: ['bug'], title: 'Gone', status: 'to-do', workspace: '/tmp/ws', archived: 1 },
    ];
    mockDocService.listTrackerItems.mockResolvedValue(items);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const active = await handleTrackerList({}, '/tmp/ws');
    expect(JSON.parse(active.content[0].text!).structured.items.map((i: any) => i.id)).toEqual(['active']);

    const archived = await handleTrackerList({ archived: true }, '/tmp/ws');
    expect(JSON.parse(archived.content[0].text!).structured.items.map((i: any) => i.id)).toEqual(['gone']);
  });

  it('registers workspace schemas before resolving roles', async () => {
    const { ensureWorkspaceTrackerSchemasLoaded } = await import('../../../services/TrackerSchemaService');
    vi.mocked(ensureWorkspaceTrackerSchemasLoaded).mockClear();
    mockDocService.listTrackerItems.mockResolvedValue([]);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    await handleTrackerList({ inbox: true }, '/tmp/ws');

    expect(ensureWorkspaceTrackerSchemasLoaded).toHaveBeenCalledWith('/tmp/ws');
  });

  it('omits the heavy fields by default so an ordinary list stays small', async () => {
    mockDocService.listTrackerItems.mockResolvedValue([
      {
        id: 'release-0',
        issueKey: 'NIM-0',
        type: 'release',
        typeTags: ['release'],
        title: 'Release 0',
        status: 'planned',
        priority: '',
        workspace: '/tmp/ws',
        customFields: { version: '1.0.0', items: [{ itemId: 'member-0' }] },
        linkedSessions: ['session-1'],
        origin: 'agent',
        updated: '2026-07-23T00:00:00.000Z',
      },
    ]);
    mockDocumentServices.set('/tmp/ws', mockDocService);

    const result = await handleTrackerList({ type: 'release' }, '/tmp/ws');
    const item = JSON.parse(result.content[0].text!).structured.items[0];

    // Lean identity fields survive; the heavy fields are gone without `full`.
    expect(item.title).toBe('Release 0');
    expect(item.status).toBe('planned');
    expect(item.customFields).toBeUndefined();
    expect(item.linkedSessions).toBeUndefined();
    expect(item.origin).toBeUndefined();
  });
});

describe('handleTrackerAddComment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([undefined, null, 42, '   '])('rejects an invalid body %j before touching the row', async (body) => {
    const result = await handleTrackerAddComment({ trackerId: 'NIM-1', body }, '/tmp/ws');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/body/i);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('persists an agent comment and attributed activity through the tracker row', async () => {
    const row = makeRow({ workspace: '/tmp/ws' });
    mockQuery
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row] });

    const result = await handleTrackerAddComment(
      { trackerId: 'NIM-1', body: '**Agent** comment' },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const updateCall = mockQuery.mock.calls.find((call) =>
      String(call[0]).includes('UPDATE tracker_items SET data'),
    );
    expect(updateCall).toBeTruthy();
    const data = JSON.parse(updateCall![1]![0] as string);
    expect(data.comments).toHaveLength(1);
    expect(data.comments[0].body).toBe('**Agent** comment');
    expect(data.activity).toHaveLength(1);
    expect(data.activity[0]).toMatchObject({
      action: 'commented',
      authorIdentity: { displayName: 'Test User' },
    });
  });
});

describe('handleTrackerCreate issue-key timing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
    mockGlobalRegistry.get.mockReturnValue(undefined);
    mockGlobalRegistry.validate.mockReturnValue({ valid: true, errors: [] });
    mockAwaitServerIssueKey.mockResolvedValue(null);
    vi.mocked(isTrackerSyncActive).mockReturnValue(true);
    // Connected implies a room exists; only the offline test parts them.
    vi.mocked(isTrackerSyncConfigured).mockReturnValue(true);
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(true);
  });

  afterEach(() => {
    // `isTrackerSyncActive` / `shouldSyncTrackerItem` are shared with every
    // other describe here, and an unconsumed `mockResolvedValueOnce` queue
    // survives `clearAllMocks` -- either one leaking turns a later test's
    // unrelated create into a synced one.
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);
    vi.mocked(isTrackerSyncConfigured).mockReturnValue(false);
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(false);
    mockQuery.mockReset();
  });

  function setupUnkeyedCreateQueue({ published, serverKeyArrives }: { published: boolean; serverKeyArrives: boolean }) {
    const base = makeRow({ id: 'bug_test', workspace: '/tmp/ws', issue_key: null, issue_number: null });
    mockQuery
      .mockResolvedValueOnce({ rows: [] })     // INSERT
      .mockResolvedValueOnce({ rows: [base] }); // resolve created
    if (published) {
      mockQuery.mockResolvedValueOnce({ rows: [base] }); // re-resolve after sync
    }
    mockQuery.mockResolvedValueOnce({ rows: [base] }); // notifyTrackerItemAdded
    if (serverKeyArrives) {
      mockQuery.mockResolvedValueOnce({
        rows: [{ ...base, issue_key: 'NIM-2615', issue_number: 2615 }],
      });
    }
  }

  function parseResult(result: any) {
    return JSON.parse(result.content[0].text);
  }

  // NIM-3659: `canIssueKeys` used to be `isTrackerSyncActive`, which is false
  // whenever the room is merely disconnected. A published item in a real team
  // tracker created offline was therefore told the workspace has no team and
  // that publishing would never produce a key -- both false, and the opposite
  // polarity of the #1346 failure this message exists to prevent. Whether a key
  // can EVER be minted is a question about the team, not about the socket.
  it('refuses to create an item with a status its type does not define (#2099)', async () => {
    (mockGlobalRegistry.get as any).mockReturnValue({ type: 'bug', fields: [{ name: 'status', type: 'select', options: [{ value: 'to-do' }, { value: 'done' }] }] });
    const result = await handleTrackerCreate({ type: 'bug', title: 'Bug', status: 'shipped' }, '/tmp/ws');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('to-do, done');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('tells an offline create the key is pending, not that there is no team', async () => {
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);
    vi.mocked(isTrackerSyncConfigured).mockReturnValue(true);
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(true);
    setupUnkeyedCreateQueue({ published: true, serverKeyArrives: false });

    const result = await handleTrackerCreate({ type: 'bug', title: 'Offline bug' }, '/tmp/ws');
    const { structured } = parseResult(result);

    expect(structured.item.issueKeyStatus).toBe('unassigned');
    expect(structured.item.issueKeyMessage).toMatch(/still pending/);
    expect(structured.item.issueKeyMessage).not.toMatch(/no team/);
    // Nothing to wait for while the socket is closed -- that stays on the
    // connected predicate, or every offline create pays the 2s timeout.
    expect(mockAwaitServerIssueKey).not.toHaveBeenCalled();
  });

  it('leaves a personal tracker item without any key', async () => {
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);
    vi.mocked(isTrackerSyncConfigured).mockReturnValue(false);
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(false);
    setupUnkeyedCreateQueue({ published: false, serverKeyArrives: false });

    const result = await handleTrackerCreate({ type: 'bug', title: 'Personal bug' }, '/tmp/ws');
    const { structured, summary } = parseResult(result);

    expect(structured.item.issueKey).toBeUndefined();
    expect(structured.item.issueKeyStatus).toBe('unassigned');
    expect(summary).toContain('This item has no key until it is published.');
    expect(mockAwaitServerIssueKey).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls.some(([sql]) => /UPDATE tracker_items[\s\S]*SET[\s\S]*issue_key|MAX\(issue_number\)|LC-/.test(String(sql)))).toBe(false);
  });

  // Without the sweep + the `local_key` mapping in `rowToTrackerItem`, an
  // unpublished item reports its uuid to the agent: it has no team key, and
  // its number was only minted by a later list (NIM.2842).
  it('reports the local number as the ref for an unpublished item', async () => {
    mockGlobalRegistry.get.mockImplementation((type?: string) => type === 'bug' ? {} : undefined);
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(false);
    const numbered = makeRow({
      id: 'bug_test',
      workspace: '/tmp/ws',
      issue_key: null,
      issue_number: null,
      local_key: 'NIM.7',
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [] })         // INSERT
      .mockResolvedValueOnce({ rows: [numbered] }) // resolve created
      .mockResolvedValueOnce({ rows: [numbered] }); // notifyTrackerItemAdded

    const result = await handleTrackerCreate({ type: 'bug', title: 'Personal bug' }, '/tmp/ws');
    const { structured, summary } = parseResult(result);

    // The handler mints the id, so match the shape rather than a literal.
    expect(assignLocalKeysToRows).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      '/tmp/ws',
      [expect.any(String)],
    );
    expect(summary).toContain('**Ref**: NIM.7');
    // A local number is not a *shared* key -- `issueKey` stays empty and only
    // the room can fill it. But it is a real reference, so the status says
    // `local`, not `unassigned`. Reporting a numbered item as unassigned is
    // what made the tool contradict its own ref one line above (#1346).
    expect(structured.item.issueKeyStatus).toBe('local');
    expect(structured.item.issueKey).toBeUndefined();
    expect(structured.item.localKey).toBe('NIM.7');
    // Sync is inactive here, so "publish it" is not advice this workspace can
    // act on and must not appear.
    expect(summary).not.toContain('until it is published');
  });

  // Local numbers are opt-in per type; a type that says nothing gets none.
  it('does not number an item whose type has not opted in to local numbers', async () => {
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(false);
    const plain = makeRow({ id: 'bug_test', workspace: '/tmp/ws', issue_key: null, issue_number: null, local_key: null });
    mockQuery
      .mockResolvedValueOnce({ rows: [] })       // INSERT
      .mockResolvedValueOnce({ rows: [plain] })  // resolve created
      .mockResolvedValueOnce({ rows: [plain] }); // notifyTrackerItemAdded

    const { structured } = parseResult(await handleTrackerCreate({ type: 'bug', title: 'Plain bug' }, '/tmp/ws'));

    expect(assignLocalKeysToRows).not.toHaveBeenCalled();
    expect(structured.item.localKey).toBeUndefined();
  });

  it('leaves a team draft without any key', async () => {
    (mockGlobalRegistry.get as any).mockReturnValue({ sharing: 'team', draftByDefault: true });
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(false);
    setupUnkeyedCreateQueue({ published: false, serverKeyArrives: false });

    const result = await handleTrackerCreate({ type: 'bug', title: 'Draft bug' }, '/tmp/ws');
    const { structured, summary } = parseResult(result);

    expect(structured.item.issueKey).toBeUndefined();
    expect(structured.item.issueKeyStatus).toBe('unassigned');
    expect(summary).toContain('This item has no key until it is published.');
    expect(mockAwaitServerIssueKey).not.toHaveBeenCalled();
  });

  it('reports exactly one server-issued key for a published team item', async () => {
    setupUnkeyedCreateQueue({ published: true, serverKeyArrives: true });
    mockAwaitServerIssueKey.mockResolvedValue('NIM-2615');

    const result = await handleTrackerCreate({ type: 'bug', title: 'Some bug' }, '/tmp/ws');
    const { structured, summary } = parseResult(result);

    expect(mockAwaitServerIssueKey).toHaveBeenCalledWith(expect.anything(), structured.item.id);
    expect(structured.item.issueKey).toBe('NIM-2615');
    expect(structured.item.issueKeyStatus).toBe('assigned');
    expect(summary).toContain('NIM-2615');
    expect(syncTrackerItem).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls.some(([sql]) => /UPDATE tracker_items[\s\S]*SET[\s\S]*issue_key|MAX\(issue_number\)|LC-/.test(String(sql)))).toBe(false);
  });

  it('explains that a published item still has no key when server assignment is pending', async () => {
    setupUnkeyedCreateQueue({ published: true, serverKeyArrives: false });
    mockAwaitServerIssueKey.mockResolvedValue(null);

    const result = await handleTrackerCreate({ type: 'bug', title: 'Some bug' }, '/tmp/ws');
    const { structured, summary } = parseResult(result);

    expect(structured.item.issueKey).toBeUndefined();
    expect(structured.item.issueKeyStatus).toBe('unassigned');
    expect(summary).toContain('server-issued key is still pending');
  });

  it('never asks for or rewrites a different key when one already exists', async () => {
    const base = makeRow({ id: 'bug_test', workspace: '/tmp/ws', issue_key: null, issue_number: null });
    const keyed = { ...base, issue_key: 'NIM-2521', issue_number: 2521 };
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [keyed] })
      .mockResolvedValueOnce({ rows: [keyed] })
      .mockResolvedValueOnce({ rows: [keyed] });

    const result = await handleTrackerCreate({ type: 'bug', title: 'Some bug' }, '/tmp/ws');
    const { structured, summary } = parseResult(result);

    expect(structured.item.issueKey).toBe('NIM-2521');
    expect(summary).toContain('NIM-2521');
    expect(mockAwaitServerIssueKey).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes('SET issue_key'))).toBe(false);
  });
});

describe('provisional keys are not resolvable references', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockDocumentServices.clear();
  });

  // An LC suffix is handed out again after the ack clears it, so matching one
  // against `issue_key` silently lands on whichever item holds it now.
  it('refuses to resolve an LC- reference instead of matching the wrong row', async () => {
    const result = await handleTrackerAddComment(
      { trackerId: 'LC-2', body: 'comment' },
      '/tmp/ws',
    );

    expect(result.isError).toBe(true);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'bug_internal',
    issue_key: 'NIM-1',
    issue_number: 1,
    type: 'bug',
    type_tags: ['bug'],
    data: JSON.stringify({
      title: 'Scoped bug',
      status: 'to-do',
      priority: 'high',
    }),
    updated: '2026-04-02T00:00:00.000Z',
    ...overrides,
  };
}

function makeItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'bug_target',
    issueNumber: 1,
    issueKey: 'NIM-1',
    type: 'bug',
    typeTags: ['bug'],
    title: 'Scoped bug',
    status: 'to-do',
    priority: 'high',
    workspace: '/tmp/ws',
    source: 'native',
    ...overrides,
  };
}

describe('rowToTrackerItem typeTags normalization', () => {
  it('parses the SQLite JSON-string shape into an array', () => {
    const item = rowToTrackerItem(makeRow({ type_tags: '["bug","task"]' }));
    expect(item.typeTags).toEqual(['bug', 'task']);
  });

  it('passes through the PGLite array shape unchanged', () => {
    const item = rowToTrackerItem(makeRow({ type_tags: ['bug', 'task'] }));
    expect(item.typeTags).toEqual(['bug', 'task']);
  });

  it('falls back to [type] when type_tags is missing or unparseable', () => {
    expect(rowToTrackerItem(makeRow({ type_tags: null })).typeTags).toEqual(['bug']);
    expect(rowToTrackerItem(makeRow({ type_tags: 'not json' })).typeTags).toEqual(['bug']);
  });

  it('un-nests a synced data.customFields bag instead of double-nesting it (NIM-1305 / NIM-1077)', () => {
    // Synced items store custom + relationship fields NESTED under
    // data.customFields. Double-nesting here (customFields.customFields) made the
    // sync round-trip bury sourceDocument/features one level deeper until they
    // vanished from the flattened read model.
    const item = rowToTrackerItem(
      makeRow({
        type: 'feature-module',
        type_tags: ['feature-module'],
        data: JSON.stringify({
          title: 'Module',
          status: 'current',
          customFields: {
            sourceDocument: 'doc.md',
            sourceHeading: 'H',
            features: [{ itemId: 'feat-1' }],
          },
        }),
      })
    );
    expect(item.customFields?.sourceDocument).toBe('doc.md');
    expect(item.customFields?.sourceHeading).toBe('H');
    expect(item.customFields?.features).toEqual([{ itemId: 'feat-1' }]);
    // The raw nested bag must NOT be carried through as a nested key.
    expect(item.customFields?.customFields).toBeUndefined();
  });

  it('surfaces data.origin as a top-level field (not buried in customFields)', () => {
    // Regression: origin landing in customFields made item.origin undefined, so
    // the TrackerRecord write-back dropped data.origin and the URN index went
    // empty -- imports could not resolve their own URN after the first sync.
    const origin = {
      kind: 'external',
      external: { providerId: 'github-issues', externalId: 'owner/repo#42', urn: 'github://owner/repo#42' },
    };
    const item = rowToTrackerItem(
      makeRow({ data: JSON.stringify({ title: 'Imported', status: 'to-do', origin }) })
    );
    expect(item.origin).toEqual(origin);
    expect(item.customFields?.origin).toBeUndefined();
  });
});

describe('rowToTrackerItem content decoding', () => {
  it('parses the JSON-encoded content column back into a plain markdown string', () => {
    // `content` is stored as JSON.stringify(markdown) (see updateTrackerItemContent /
    // tracker_create). Reading it back without JSON.parse leaves literal quotes and
    // escaped \n sequences, which is what rendered as raw text after close/reopen.
    const markdown = '**Objetivo**: validar\n\n### Links';
    const item = rowToTrackerItem(makeRow({ content: JSON.stringify(markdown) }));
    expect(item.content).toBe(markdown);
  });

  it('passes through non-JSON content unchanged (legacy/plain rows)', () => {
    const item = rowToTrackerItem(makeRow({ content: 'plain text' }));
    expect(item.content).toBe('plain text');
  });

  it('returns undefined when content is null', () => {
    const item = rowToTrackerItem(makeRow({ content: null }));
    expect(item.content).toBeUndefined();
  });
});

/**
 * The agent-facing key contract. A numbered item reporting `unassigned` sent
 * agents to a publish action that a personal tracker refuses outright, and told
 * team-less workspaces a key was still coming when nothing would ever mint one
 * (#1346, #1243). Table-driven because the bug lives in the combinations, not
 * in any single input.
 */
describe('issue key status and message', () => {
  const LOCAL = 'NIM.75';
  const TEAM = 'NIM-75';

  it.each([
    // ref,                        published, canIssueKeys, status,       messageMatch
    [{ issueKey: TEAM },                false, true,  'assigned',   null],
    [{ issueKey: TEAM, localKey: LOCAL }, false, true,  'assigned',   null],
    [{ localKey: LOCAL },               false, true,  'local',      /private to this project/],
    [{ localKey: LOCAL },               false, false, 'local',      /no team/],
    [{},                                false, true,  'unassigned', /until it is published/],
    [{},                                true,  true,  'unassigned', /still pending/],
    // The #1346 shape: published, healthy auth, and no room to answer.
    [{},                                true,  false, 'unassigned', /no team/],
  ] as const)(
    'reports %j as %s',
    (ref, published, canIssueKeys, expectedStatus, messageMatch) => {
      expect(issueKeyStatus(ref)).toBe(expectedStatus);
      const message = issueKeyMessage(ref, { published, canIssueKeys });
      if (messageMatch === null) expect(message).toBe('');
      else expect(message).toMatch(messageMatch);
    },
  );

  it('never advises publishing an item that has no room to publish to', () => {
    for (const ref of [{ localKey: LOCAL }, {}]) {
      const message = issueKeyMessage(ref, { canIssueKeys: false, published: true });
      expect(message).not.toMatch(/until it is published/);
      expect(message).not.toMatch(/still pending/);
    }
  });

  it('still explains the private number when it also explains the missing room', () => {
    // Both facts matter: why there is no key, and what the reference in hand
    // actually is. Reporting only the first leaves the agent with a number it
    // does not know the rules for.
    const message = issueKeyMessage({ localKey: LOCAL }, { canIssueKeys: false });
    expect(message).toMatch(/no team/);
    expect(message).toMatch(/private to this project/);
  });

  it('prefers the room key over the local number as the display ref', () => {
    expect(getTrackerDisplayRef({ id: 'row_1', issueKey: TEAM, localKey: LOCAL })).toBe(TEAM);
    expect(getTrackerDisplayRef({ id: 'row_1', localKey: LOCAL })).toBe(LOCAL);
    expect(getTrackerDisplayRef({ id: 'row_1' })).toBe('row_1');
  });
});

describe('handleTrackerGet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
  });

  afterEach(() => {
    mockDocService.getTrackerItemById.mockResolvedValue(null);
    mockDocService.listTrackerItems.mockResolvedValue([]);
  });

  it('reads items through the workspace document service', async () => {
    mockDocumentServices.set('/tmp/workspace-a', mockDocService);
    mockDocService.getTrackerItemById.mockResolvedValueOnce(
      makeItem({
        id: 'fm:plan:plans/example.md',
        issueKey: undefined,
        issueNumber: undefined,
        type: 'plan',
        typeTags: ['plan'],
        title: 'Example plan',
        workspace: '/tmp/workspace-a',
        source: 'frontmatter',
        sourceRef: 'plans/example.md',
        content: '# Body',
      }),
    );

    const result = await handleTrackerGet({ id: 'fm:plan:plans/example.md' }, '/tmp/workspace-a');

    expect(result.isError).toBe(false);
    expect(mockDocService.getTrackerItemById).toHaveBeenCalledWith('fm:plan:plans/example.md');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('refuses a provisional key before it can resolve to a reused row', async () => {
    mockDocumentServices.set('/tmp/workspace-a', mockDocService);

    const result = await handleTrackerGet({ id: 'LC-2' }, '/tmp/workspace-a');

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('stable ID');
    expect(mockDocService.getTrackerItemById).not.toHaveBeenCalled();
    expect(mockDocService.listTrackerItems).not.toHaveBeenCalled();
  });

  it('explains why an unpublished item has no issue key', async () => {
    mockDocService.getTrackerItemById.mockResolvedValue(makeItem({
      id: 'bug_draft',
      issueKey: undefined,
      issueNumber: undefined,
      workspace: '/tmp/workspace-a',
    }));
    mockDocumentServices.set('/tmp/workspace-a', mockDocService);

    const result = await handleTrackerGet({ id: 'bug_draft' }, '/tmp/workspace-a');

    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.item.issueKey).toBeUndefined();
    expect(payload.structured.item.issueKeyStatus).toBe('unassigned');
    expect(payload.summary).toContain('This item has no key until it is published.');
  });

  // #1224: an agent that archives an item read it back as active. The archived
  // column is INTEGER on SQLite and BOOLEAN on PGLite, so both row shapes have
  // to report the same boolean.
  it.each([
    ['SQLite integer', 1],
    ['PGLite boolean', true],
  ])('reports an archived item as archived (%s)', async (_label, archived) => {
    mockDocumentServices.set('/tmp/workspace-a', mockDocService);
    mockDocService.getTrackerItemById.mockResolvedValueOnce(rowToTrackerItem(makeRow({
      archived,
      archived_at: '2026-09-01T00:00:00.000Z',
    })));

    const result = await handleTrackerGet({ id: 'bug_internal' }, '/tmp/workspace-a');

    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.item.archived).toBe(true);
    expect(payload.structured.item.archivedAt).toBe('2026-09-01T00:00:00.000Z');
  });

  // #1224: comments are written to `data.comments` by tracker_add_comment and
  // land in customFields, where the internal-key filter dropped them -- so an
  // agent could never read back a comment it had just posted.
  it('reads back a comment posted through tracker_add_comment', async () => {
    mockDocumentServices.set('/tmp/workspace-a', mockDocService);
    mockDocService.getTrackerItemById.mockResolvedValueOnce(rowToTrackerItem(makeRow({
      data: JSON.stringify({
        title: 'Scoped bug',
        status: 'to-do',
        comments: [{
          id: 'comment_1',
          authorIdentity: { displayName: 'Test User' },
          body: 'Repro confirmed on main',
          createdAt: 1756684800000,
          updatedAt: null,
          deleted: false,
        }],
      }),
    })));

    const result = await handleTrackerGet({ id: 'bug_internal' }, '/tmp/workspace-a');

    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.item.comments).toHaveLength(1);
    expect(payload.structured.item.comments[0].body).toBe('Repro confirmed on main');
  });

  it('omits archived metadata and comments when the item has none', async () => {
    mockDocumentServices.set('/tmp/workspace-a', mockDocService);
    mockDocService.getTrackerItemById.mockResolvedValueOnce(rowToTrackerItem(makeRow({ archived: 0 })));

    const result = await handleTrackerGet({ id: 'bug_internal' }, '/tmp/workspace-a');

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.item.archived).toBe(false);
    expect(payload.structured.item.archivedAt).toBeUndefined();
    expect(payload.structured.item.comments).toBeUndefined();
  });
});

describe('tracker schema tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
    mockGetAllTrackerSchemas.mockReturnValue([]);
    mockIsBuiltinTrackerSchema.mockReturnValue(false);
    mockGlobalRegistry.get.mockReturnValue(undefined);
    mockDocService.listTrackerItems.mockResolvedValue([]);
    mockDocService.setTrackerItemPublished.mockResolvedValue(null);
    // Default: nothing destructive to price, so the guard rail stays out of the
    // way of every test that is not about it.
    mockPreviewWorkspaceTrackerSchemaChange.mockResolvedValue({
      classification: { classification: 'none' as const, changes: [], renameCandidates: [] },
      verdict: { allowed: true as const, reason: 'no-change' as const },
      blastRadius: [],
      blastRadiusText: 'No items are affected.',
      actorRole: 'admin' as const,
      sharing: undefined,
    });
  });

  it('lists tracker types with builtin metadata', async () => {
    mockGetAllTrackerSchemas.mockReturnValue([
      {
        type: 'incident',
        displayName: 'Incident',
        displayNamePlural: 'Incidents',
        icon: 'warning',
        color: '#f97316',
        modes: { inline: true, fullDocument: false },
        idPrefix: 'INC',
        idFormat: 'ulid',
        fields: [{ name: 'severity', type: 'select' }],
      },
      // Waiting on `claim`, which this workspace never installed: not offered.
      {
        type: 'citation',
        displayName: 'Citation',
        displayNamePlural: 'Citations',
        modes: { inline: true, fullDocument: false },
        idPrefix: 'cit',
        idFormat: 'ulid',
        fields: [],
        hiddenUntilType: 'claim',
      },
    ]);

    const result = await handleTrackerListTypes({});

    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.count).toBe(1);
    expect(payload.structured.items[0].type).toBe('incident');
    expect(payload.structured.items[0].builtin).toBe(false);
  });

  it('reports team ownership, last editor, activity, and git warning to agents', async () => {
    const teamModel = {
      type: 'incident',
      displayName: 'Incident',
      displayNamePlural: 'Incidents',
      sharing: 'team',
      fields: [],
    };
    mockGetAllTrackerSchemas.mockReturnValue([teamModel]);
    mockGetTrackerSchemaOwnershipDetails.mockResolvedValueOnce(new Map([['incident', {
      owner: 'team:Acme',
      lastChangedBy: 'Alice',
      activity: [{ action: 'schema_updated', authorIdentity: { displayName: 'Alice' }, timestamp: 1 }],
      fileName: 'incident.yaml',
      gitTracked: true,
      ownershipNotice: 'Shared with Acme. Saving this file updates it for everyone. Last changed by Alice.',
      warning: "This file is tracked by git. The team's copy will overwrite it. Restoring an older version while Nimbalyst is running updates it for everyone.",
    }]]));

    const result = await handleTrackerListTypes({}, '/tmp/ws');
    const payload = JSON.parse(result.content[0].text!);

    expect(payload.structured.items[0]).toMatchObject({
      owner: 'team:Acme',
      lastChangedBy: 'Alice',
      gitTracked: true,
      activity: [expect.objectContaining({ action: 'schema_updated' })],
      warning: expect.stringContaining("team's copy will overwrite it"),
    });
  });

  it('reports vocabulary it already wrote when the type half of the call then fails', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-define-type-'));
    try {
      mockUpsertWorkspaceTrackerSchema.mockRejectedValue(new Error('Type \'library\' extends unknown type \'technology\''));
      const result = await handleTrackerDefineType({
        predicates: [{ id: 'built-on', label: 'built on', subjectKinds: ['*'], valueShape: 'entity', direction: 'directed' }],
        schema: { type: 'library', extends: 'technology' },
      }, workspace);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('extends unknown type');
      expect(result.content[0].text).toContain('Merged into .nimbalyst/predicates.yaml');
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('refuses the retired `labels` argument without touching an existing labels.yaml', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-define-type-'));
    try {
      const labelsFile = path.join(workspace, '.nimbalyst', 'labels.yaml');
      fs.mkdirSync(path.dirname(labelsFile), { recursive: true });
      fs.writeFileSync(labelsFile, 'labels:\n  - id: feature\n    label: Feature\n');
      const result = await handleTrackerDefineType({
        predicates: [{ id: 'built-on', label: 'built on', subjectKinds: ['*'], valueShape: 'entity', direction: 'directed' }],
        labels: { labels: [{ id: 'capability', label: 'Capability' }] },
      }, workspace);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('`labels` is no longer supported');
      expect(fs.readFileSync(labelsFile, 'utf-8')).toBe('labels:\n  - id: feature\n    label: Feature\n');
      // Refused before any vocabulary was written.
      expect(fs.existsSync(path.join(workspace, '.nimbalyst', 'predicates.yaml'))).toBe(false);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('defines a custom tracker type through the schema service', async () => {
    mockUpsertWorkspaceTrackerSchema.mockResolvedValue({
      model: {
        type: 'incident',
        displayName: 'Incident',
        displayNamePlural: 'Incidents',
        icon: 'warning',
        color: '#f97316',
        modes: { inline: true, fullDocument: false },
        idPrefix: 'INC',
        idFormat: 'ulid',
        fields: [{ name: 'severity', type: 'select' }],
      },
      filePath: '/tmp/ws/.nimbalyst/trackers/incident.yaml',
    });

    const result = await handleTrackerDefineType(
      {
        schema: {
          type: 'incident',
          displayName: 'Incident',
          displayNamePlural: 'Incidents',
          icon: 'warning',
          color: '#f97316',
          modes: { inline: true, fullDocument: false },
          idPrefix: 'INC',
          fields: [{ name: 'severity', type: 'select' }],
        },
      },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    expect(mockUpsertWorkspaceTrackerSchema).toHaveBeenCalledWith(
      '/tmp/ws',
      expect.objectContaining({ type: 'incident' }),
      { fileName: undefined, overwrite: false, confirmDestructive: false },
    );
  });

  it('promotes a personal tracker by publishing every existing item and preserving existing keys', async () => {
    (mockGlobalRegistry.get as any).mockReturnValue({ type: 'incident', sharing: 'personal', draftByDefault: false });
    mockUpsertWorkspaceTrackerSchemaPatch.mockResolvedValue({
      model: { type: 'incident', sharing: 'team', draftByDefault: false, fields: [] },
      filePath: '/tmp/ws/.nimbalyst/trackers/incident.patch.yaml',
    });
    const unkeyed = makeRow({ id: 'incident-1', type: 'incident', workspace: '/tmp/ws', issue_key: null, issue_number: null });
    const keyed = makeRow({ id: 'incident-2', type: 'incident', workspace: '/tmp/ws', issue_key: 'NIM-2521', issue_number: 2521 });
    mockDocService.listTrackerItems.mockResolvedValue([rowToTrackerItem(unkeyed), rowToTrackerItem(keyed)]);
    mockDocService.setTrackerItemPublished.mockImplementation(async (id: string) =>
      id === 'incident-1' ? rowToTrackerItem(unkeyed) : rowToTrackerItem(keyed));
    mockDocumentServices.set('/tmp/ws', mockDocService);
    vi.mocked(isTrackerSyncActive).mockReturnValue(true);
    mockAwaitServerIssueKey.mockResolvedValue('NIM-2522');

    const result = await handleTrackerDefineType(
      {
        patch: { type: 'incident', sharing: 'team' },
        promoteExistingItems: true,
      },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    expect(mockDocService.setTrackerItemPublished).toHaveBeenCalledTimes(2);
    expect(syncTrackerItem).toHaveBeenCalledTimes(2);
    expect(mockAwaitServerIssueKey).toHaveBeenCalledTimes(1);
    expect(mockAwaitServerIssueKey).toHaveBeenCalledWith(expect.anything(), 'incident-1');
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.promotion).toEqual({
      publishedCount: 2,
      assignedKeyCount: 2,
      pendingKeyCount: 0,
    });
    expect(payload.structured).toMatchObject({
      owner: 'team:Acme',
      changeScope: 'team',
      ownershipNotice: expect.stringContaining('updates it for everyone'),
    });
    expect(mockWriteThroughTeamTrackerSchemaEdit).toHaveBeenCalledWith(
      '/tmp/ws',
      '/tmp/ws/.nimbalyst/trackers/incident.patch.yaml',
      expect.objectContaining({ type: 'incident', activity: [expect.objectContaining({ action: 'schema_updated' })] }),
    );
  });

  it('leaves a mid-sweep body failure as a team-owned, user-retryable promotion', async () => {
    const personalModel = { type: 'incident', sharing: 'personal', draftByDefault: false };
    const teamModel = { type: 'incident', sharing: 'team' as const, draftByDefault: false, fields: [] };
    (mockGlobalRegistry.get as any).mockReturnValue(personalModel);
    mockUpsertWorkspaceTrackerSchemaPatch.mockResolvedValue({
      model: teamModel,
      filePath: '/tmp/ws/.nimbalyst/trackers/incident.patch.yaml',
    });
    const items = ['incident-1', 'incident-2', 'incident-3'].map((id) =>
      rowToTrackerItem(makeRow({ id, type: 'incident', workspace: '/tmp/ws', issue_key: null, issue_number: null })));
    mockDocService.listTrackerItems.mockResolvedValue(items);
    let roomWriteFails = true;
    mockDocService.setTrackerItemPublished.mockImplementation(async (id: string) => {
      if (id === 'incident-2' && roomWriteFails) {
        throw new Error('could not move the body into the team tracker');
      }
      return items.find((item) => item.id === id);
    });
    mockDocumentServices.set('/tmp/ws', mockDocService);
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);

    const args = {
      patch: { type: 'incident', sharing: 'team' },
      promoteExistingItems: true,
    };
    const failed = await handleTrackerDefineType(args, '/tmp/ws');

    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toMatch(/team-owned|team tracker/i);
    expect(failed.content[0].text).toMatch(/retry|again/i);
    expect(mockUpsertWorkspaceTrackerSchemaPatch).toHaveBeenCalledTimes(1);
    expect(mockDocService.setTrackerItemPublished.mock.calls.map(([id]) => id)).toEqual([
      'incident-1',
      'incident-2',
    ]);

    // The schema write is intentionally one-way. The normal lifecycle action
    // remains available and replays the idempotent sweep instead of demoting.
    (mockGlobalRegistry.get as any).mockReturnValue(teamModel);
    expect(resolveTrackerPromotionEligibility(teamModel)).toMatchObject({
      canPromote: true,
      mode: 'resume',
    });
    roomWriteFails = false;

    const retried = await handleTrackerDefineType(args, '/tmp/ws');

    expect(retried.isError).toBe(false);
    expect(mockDocService.setTrackerItemPublished.mock.calls.slice(2).map(([id]) => id)).toEqual([
      'incident-1',
      'incident-2',
      'incident-3',
    ]);
    const payload = JSON.parse(retried.content[0].text!);
    expect(payload.structured.promotion.publishedCount).toBe(3);
  });

  it('requires an explicit backfill when promoting a personal tracker', async () => {
    (mockGlobalRegistry.get as any).mockReturnValue({ type: 'incident', sharing: 'personal', draftByDefault: false });

    const result = await handleTrackerDefineType(
      { patch: { type: 'incident', sharing: 'team' } },
      '/tmp/ws',
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('promoteExistingItems: true');
    expect(mockUpsertWorkspaceTrackerSchemaPatch).not.toHaveBeenCalled();
  });

  it('blocks deleting a tracker type that still has items', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: 2 }] });

    const result = await handleTrackerDeleteType({ type: 'incident' }, '/tmp/ws');

    expect(result.isError).toBe(true);
    expect(mockDeleteWorkspaceTrackerSchema).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain('still reference this type');
  });

  it('uses backend-portable SQL for SQLite tracker type usage checks', async () => {
    mockGetEngine.mockReturnValueOnce('sqlite');
    mockQuery.mockResolvedValueOnce({ rows: [{ count: 2 }] });

    const result = await handleTrackerDeleteType({ type: 'incident' }, '/tmp/ws');

    expect(result.isError).toBe(true);
    const usageSql = String(mockQuery.mock.calls[0][0]);
    expect(usageSql).toContain('COUNT(*) AS count');
    expect(usageSql).toContain('json_each(type_tags)');
    expect(usageSql).not.toContain('ANY(type_tags)');
    expect(usageSql).not.toContain('::int');
  });

  it('overrides a built-in via patch instead of refusing', async () => {
    mockIsBuiltinTrackerSchema.mockReturnValue(true); // 'feature' is a builtin
    mockUpsertWorkspaceTrackerSchemaPatch.mockResolvedValue({
      model: { type: 'feature', fields: [] },
      filePath: '/tmp/ws/.nimbalyst/trackers/feature.patch.yaml',
    });

    const patch = {
      type: 'feature',
      fields: [{ name: 'status', options: { set: [{ value: 'wont-do', label: "Won't Do" }] } }],
    };
    const result = await handleTrackerDefineType({ patch }, '/tmp/ws');

    expect(result.isError).toBe(false);
    expect(mockUpsertWorkspaceTrackerSchemaPatch).toHaveBeenCalledWith(
      '/tmp/ws',
      expect.objectContaining({ type: 'feature' }),
      { overwrite: true, confirmDestructive: false },
    );
    const payload = JSON.parse(result.content[0].text as string);
    expect(payload.structured.mode).toBe('patch');
  });

  it('still refuses a FULL-schema redefine of a built-in and points to patch', async () => {
    mockIsBuiltinTrackerSchema.mockReturnValue(true);

    const result = await handleTrackerDefineType(
      { schema: { type: 'bug', displayName: 'Bug', fields: [] } },
      '/tmp/ws',
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('patch');
    expect(mockUpsertWorkspaceTrackerSchema).not.toHaveBeenCalled();
  });

  it('resets a built-in override back to default via resetOverride', async () => {
    mockIsBuiltinTrackerSchema.mockReturnValue(true);
    mockResetWorkspaceTrackerSchemaOverride.mockResolvedValue({
      reset: true,
      filePath: '/tmp/ws/.nimbalyst/trackers/feature.patch.yaml',
    });

    const result = await handleTrackerDeleteType(
      { type: 'feature', resetOverride: true },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    expect(mockResetWorkspaceTrackerSchemaOverride).toHaveBeenCalledWith('/tmp/ws', 'feature', {
      confirmDestructive: false,
      actorRole: 'admin',
    });
    const payload = JSON.parse(result.content[0].text as string);
    expect(payload.structured.action).toBe('reset-override');
  });

  /**
   * `resetOverride: true` on a team tracker pushes a tombstone that resets the
   * type for everyone. Before W4-B it did so unwarned; these pin that it now
   * costs a stated blast radius, and that no tool argument gets a member past
   * the admin half of D3.
   */
  describe('destructive reset guard rail', () => {
    function destructiveReset(sharing: 'personal' | 'team', actorRole: 'admin' | 'member') {
      mockPreviewWorkspaceTrackerSchemaChange.mockResolvedValue({
        classification: {
          classification: 'destructive' as const,
          changes: [
            {
              kind: 'field-removed' as const,
              fieldName: 'severity',
              field: { name: 'severity', type: 'number' as const },
            },
          ],
          renameCandidates: [],
        },
        verdict: { allowed: false as const, reason: 'needs-confirmation' as const, blocking: [] },
        blastRadius: [],
        blastRadiusText: '7 items have `severity`.',
        actorRole,
        sharing,
      } as any);
    }

    beforeEach(() => {
      mockIsBuiltinTrackerSchema.mockReturnValue(true);
      mockResetWorkspaceTrackerSchemaOverride.mockResolvedValue({
        reset: true,
        filePath: '/tmp/ws/.nimbalyst/trackers/feature.patch.yaml',
      });
    });

    it('refuses an unconfirmed reset and reports the blast radius', async () => {
      destructiveReset('team', 'admin');

      const result = await handleTrackerDeleteType(
        { type: 'feature', resetOverride: true },
        '/tmp/ws',
      );

      expect(result.isError).toBe(true);
      expect(mockResetWorkspaceTrackerSchemaOverride).not.toHaveBeenCalled();
      // The attribution write must not run either: a refused call leaves no
      // trace, so nothing stamps a `schema_reset` entry onto the mirror row.
      expect(
        mockQuery.mock.calls.filter(([sql]) => String(sql).includes('tracker_type_defs')),
      ).toEqual([]);
      const payload = JSON.parse(result.content[0].text as string);
      expect(payload.structured).toMatchObject({
        action: 'schema-change-blocked',
        reason: 'needs-confirmation',
        blastRadius: '7 items have `severity`.',
        changeScope: 'team',
      });
      expect(payload.summary).toContain('confirmDestructive: true');
    });

    it('applies the reset once the caller confirms', async () => {
      destructiveReset('team', 'admin');

      const result = await handleTrackerDeleteType(
        { type: 'feature', resetOverride: true, confirmDestructive: true },
        '/tmp/ws',
      );

      expect(result.isError).toBe(false);
      expect(mockResetWorkspaceTrackerSchemaOverride).toHaveBeenCalledWith('/tmp/ws', 'feature', {
        confirmDestructive: true,
        actorRole: 'admin',
      });
    });

    it('refuses a member a team-wide reset even with confirmDestructive', async () => {
      destructiveReset('team', 'member');

      const result = await handleTrackerDeleteType(
        { type: 'feature', resetOverride: true, confirmDestructive: true },
        '/tmp/ws',
      );

      expect(result.isError).toBe(true);
      expect(mockResetWorkspaceTrackerSchemaOverride).not.toHaveBeenCalled();
      const payload = JSON.parse(result.content[0].text as string);
      expect(payload.structured.reason).toBe('requires-admin');
    });

    it('lets a member reset their own personal tracker once confirmed', async () => {
      destructiveReset('personal', 'member');

      const result = await handleTrackerDeleteType(
        { type: 'feature', resetOverride: true, confirmDestructive: true },
        '/tmp/ws',
      );

      expect(result.isError).toBe(false);
      expect(mockResetWorkspaceTrackerSchemaOverride).toHaveBeenCalled();
    });
  });

  it('makes a team-wide reset blast radius explicit', async () => {
    mockIsBuiltinTrackerSchema.mockReturnValue(true);
    mockGlobalRegistry.get.mockReturnValue({ type: 'feature', sharing: 'team', fields: [] });
    mockResetWorkspaceTrackerSchemaOverride.mockResolvedValue({
      reset: true,
      filePath: '/tmp/ws/.nimbalyst/trackers/feature.patch.yaml',
    });

    const result = await handleTrackerDeleteType(
      { type: 'feature', resetOverride: true },
      '/tmp/ws',
    );
    const payload = JSON.parse(result.content[0].text as string);

    expect(payload.structured).toMatchObject({
      owner: 'team:Acme',
      lastChangedBy: 'Test User',
      blastRadius: 'team',
      blastRadiusMessage: "This change updates tracker 'feature' for everyone in Acme.",
    });
    expect(payload.summary).toContain('for everyone in Acme');
  });

  it('refuses to reset a built-in that has no override', async () => {
    mockIsBuiltinTrackerSchema.mockReturnValue(true);
    mockResetWorkspaceTrackerSchemaOverride.mockResolvedValue({ reset: false });

    const result = await handleTrackerDeleteType(
      { type: 'feature', resetOverride: true },
      '/tmp/ws',
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no workspace override');
  });
});

describe('handleTrackerCreate session linking', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
    mockGlobalRegistry.get.mockReturnValue(undefined);
    mockGlobalRegistry.validate.mockReturnValue({ valid: true, errors: [] });
  });

  // Drive every query handleTrackerCreate makes through one queue. The handler
  // doesn't care about return shapes for the writes; the reads need just enough
  // to keep it walking through the create flow.
  function setupCreateQueueWithoutLink() {
    const createdRow = makeRow({
      id: 'bug_test',
      workspace: '/tmp/ws',
      issue_key: null,
      issue_number: null,
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [] })                              // INSERT
      .mockResolvedValueOnce({ rows: [createdRow] })                    // resolve created
      .mockResolvedValueOnce({ rows: [createdRow] });                   // notifyTrackerItemAdded
  }

  function setupCreateQueueWithDescription() {
    const createdRow = makeRow({
      id: 'bug_test',
      workspace: '/tmp/ws',
      issue_key: null,
      issue_number: null,
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // INSERT
      .mockResolvedValueOnce({ rows: [] }) // INSERT tracker_body_cache
      .mockResolvedValueOnce({ rows: [createdRow] }) // resolve created
      .mockResolvedValueOnce({ rows: [createdRow] }); // notifyTrackerItemAdded
  }

  it('does NOT auto-link the current session when linkSession is omitted', async () => {
    setupCreateQueueWithoutLink();

    const result = await handleTrackerCreate(
      { type: 'bug', title: 'Some bug' },
      '/tmp/ws',
      'session_abc',
    );

    expect(result.isError).toBe(false);
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes('UPDATE ai_sessions'))).toBe(false);
    expect(sqls.some((s) => s.includes('SELECT metadata FROM ai_sessions'))).toBe(false);
  });

  it('links the current session when linkSession: true', async () => {
    const createdRow = makeRow({
      id: 'bug_test',
      workspace: '/tmp/ws',
      issue_key: null,
      issue_number: null,
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [] })                              // INSERT
      .mockResolvedValueOnce({ rows: [createdRow] })                    // resolve created
      // createBidirectionalLink:
      .mockResolvedValueOnce({ rows: [{ data: {} }] })                  // SELECT data FROM tracker_items
      .mockResolvedValueOnce({ rows: [] })                              // UPDATE tracker_items
      .mockResolvedValueOnce({ rows: [{ metadata: {} }] })              // SELECT metadata FROM ai_sessions
      .mockResolvedValueOnce({ rows: [] })                              // UPDATE ai_sessions
      // notifySessionLinkedTrackerChanged read:
      .mockResolvedValueOnce({ rows: [{ metadata: { linkedTrackerItemIds: ['bug_test'] } }] })
      // notifyTrackerItemAdded:
      .mockResolvedValueOnce({ rows: [createdRow] });

    const result = await handleTrackerCreate(
      { type: 'bug', title: 'Some bug', linkSession: true },
      '/tmp/ws',
      'session_abc',
    );

    expect(result.isError).toBe(false);
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes('UPDATE ai_sessions'))).toBe(true);
  });

  it('does NOT link when linkSession: true but no session is active', async () => {
    setupCreateQueueWithoutLink();

    const result = await handleTrackerCreate(
      { type: 'bug', title: 'Some bug', linkSession: true },
      '/tmp/ws',
      undefined,
    );

    expect(result.isError).toBe(false);
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes('UPDATE ai_sessions'))).toBe(false);
  });

  it('persists a structured origin and derives source/source_ref for imports', async () => {
    setupCreateQueueWithoutLink();

    const origin = {
      kind: 'external' as const,
      external: {
        providerId: 'github-issues',
        externalId: 'owner/repo#42',
        urn: 'github://owner/repo#42',
        url: 'https://github.com/owner/repo/issues/42',
        titleSnapshot: 'Some bug',
        stateSnapshot: 'open',
        importedAt: '2026-06-07T00:00:00.000Z',
        lastSyncedAt: '2026-06-07T00:00:00.000Z',
      },
    };

    const result = await handleTrackerCreate(
      { type: 'bug', title: 'Some bug', origin, createdByAgent: false },
      '/tmp/ws',
      undefined,
    );

    expect(result.isError).toBe(false);
    const insertCall = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('INSERT INTO tracker_items'),
    );
    expect(insertCall).toBeTruthy();
    const params = insertCall![1] as unknown[];
    // External imports are native DB items; provenance lives in data.origin, not
    // the legacy source column (which would otherwise be treated as file-backed).
    expect(params[7]).toBe('native');
    expect(params[8]).toBeNull();
    const data = JSON.parse(params[3] as string);
    expect(data.origin.kind).toBe('external');
    expect(data.origin.external.urn).toBe('github://owner/repo#42');
    expect(data.createdByAgent).toBe(false);
  });

  it('seeds the body cache without team traffic for personal creation', async () => {
    setupCreateQueueWithDescription();

    const result = await handleTrackerCreate(
      { id: 'bug_test', type: 'bug', title: 'Some bug', description: 'Created body text' },
      '/tmp/ws',
      undefined,
    );

    expect(result.isError).toBe(false);

    const cacheInsert = mockQuery.mock.calls.find(
      (c) => /INSERT INTO tracker_body_cache/.test(String(c[0])),
    );
    expect(cacheInsert).toBeDefined();
    expect(cacheInsert![1]).toEqual([
      'bug_test',
      1,
      JSON.stringify('Created body text'),
    ]);

    expect(mockApplyHeadlessBodyMarkdown).not.toHaveBeenCalled();
    expect(mockInitializeHeadlessBodyMarkdown).not.toHaveBeenCalled();
    // A Personal typed page created by an agent has history from its first body.
    expect(mockRecordTypedPageBodySnapshot).toHaveBeenCalledWith('bug_test', 'bug', 'Created body text');
  });

  it('persists an explicitly empty create body instead of treating it as omitted', async () => {
    setupCreateQueueWithDescription();
    const result = await handleTrackerCreate({ id: 'bug_test', type: 'bug', title: 'Empty body', description: '' }, '/tmp/ws', undefined);
    expect(result.isError).toBe(false);
    const cache = mockQuery.mock.calls.find(([sql]) => /INSERT INTO tracker_body_cache/.test(String(sql)));
    expect(cache?.[1]).toEqual(['bug_test', 1, JSON.stringify('')]);
  });

  it('reports partial success when a shared create cannot store the collaborative body', async () => {
    setupCreateQueueWithDescription();
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(true);
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);
    mockInitializeHeadlessBodyMarkdown.mockRejectedValueOnce(new Error('No acknowledgment'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const result = await handleTrackerCreate(
        { id: 'bug_test', type: 'bug', title: 'Some bug', description: 'Body that did not propagate' },
        '/tmp/ws',
        undefined,
      );
      const payload = JSON.parse(result.content[0].text!);

      expect(result.isError).toBe(false);
      expect(payload.structured.bodyWrite).toEqual({
        status: 'failed',
        itemFieldsStored: true,
        localSnapshotStored: true,
        collaborativeBodyStored: false,
        message: expect.stringContaining('body was not stored in collaborative tracker content'),
      });
      expect(payload.summary).toContain('**Body write**: Failed');
      expect(payload.summary).toContain('body was not stored in collaborative tracker content');
      expect(errorSpy).toHaveBeenCalledWith(
        '[MCP Server] tracker_create collaborative body write failed:',
        expect.objectContaining({ itemId: 'bug_test', workspacePath: '/tmp/ws' }),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects tracker_create when the schema validation fails', async () => {
    mockGlobalRegistry.validate.mockReturnValue({
      valid: false,
      errors: [{ field: 'status', message: "Field 'status' has invalid option: invalid" }],
    });

    const result = await handleTrackerCreate(
      { type: 'bug', title: 'Some bug', status: 'invalid' },
      '/tmp/ws',
      undefined,
    );

    expect(result.isError).toBe(true);
    expect(mockQuery).not.toHaveBeenCalled();
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.action).toBe('validationFailed');
    expect(payload.structured.tool).toBe('tracker_create');
  });
});

describe('handleTrackerLinkSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
  });

  it('links the explicit target sessionId, not the ambient session', async () => {
    const trackerRow = makeRow({ id: 'bug_target', workspace: '/tmp/ws' });
    mockQuery
      // resolveTrackerRowByReference (existing item lookup)
      .mockResolvedValueOnce({ rows: [trackerRow] })
      // explicit-session existence check
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] })
      // createBidirectionalLink: SELECT data FROM tracker_items
      .mockResolvedValueOnce({ rows: [{ data: {} }] })
      // createBidirectionalLink: UPDATE tracker_items
      .mockResolvedValueOnce({ rows: [] })
      // createBidirectionalLink: SELECT metadata FROM ai_sessions
      .mockResolvedValueOnce({ rows: [{ metadata: {} }] })
      // createBidirectionalLink: UPDATE ai_sessions
      .mockResolvedValueOnce({ rows: [] })
      // post-link SELECT data FROM tracker_items (for linkedSessions count)
      .mockResolvedValueOnce({ rows: [{ data: { linkedSessions: ['session_explicit'] } }] })
      // notifyTrackerItemUpdated read
      .mockResolvedValueOnce({ rows: [trackerRow] })
      // notifySessionLinkedTrackerChanged read
      .mockResolvedValueOnce({ rows: [{ metadata: { linkedTrackerItemIds: ['bug_target'] } }] });

    const result = await handleTrackerLinkSession(
      { trackerId: 'NIM-1', sessionId: 'session_explicit' },
      'session_ambient',
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const updateSessionCalls = mockQuery.mock.calls.filter(
      (c) => String(c[0]).includes('UPDATE ai_sessions'),
    );
    expect(updateSessionCalls).toHaveLength(1);
    expect(updateSessionCalls[0][1]).toContain('session_explicit');
    expect(updateSessionCalls[0][1]).not.toContain('session_ambient');

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.sessionId).toBe('session_explicit');
  });

  it('falls back to the ambient session when sessionId is omitted', async () => {
    const trackerRow = makeRow({ id: 'bug_target', workspace: '/tmp/ws' });
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] })                              // resolveTrackerRowByReference
      .mockResolvedValueOnce({ rows: [{ data: {} }] })                            // SELECT data
      .mockResolvedValueOnce({ rows: [] })                                        // UPDATE tracker_items
      .mockResolvedValueOnce({ rows: [{ metadata: {} }] })                        // SELECT metadata
      .mockResolvedValueOnce({ rows: [] })                                        // UPDATE ai_sessions
      .mockResolvedValueOnce({ rows: [{ data: { linkedSessions: ['session_ambient'] } }] }) // post-link tracker read
      .mockResolvedValueOnce({ rows: [trackerRow] })                              // notifyTrackerItemUpdated
      .mockResolvedValueOnce({ rows: [{ metadata: { linkedTrackerItemIds: ['bug_target'] } }] });

    const result = await handleTrackerLinkSession(
      { trackerId: 'NIM-1' },
      'session_ambient',
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const sessionExistsChecks = mockQuery.mock.calls.filter((c) =>
      String(c[0]).includes('SELECT 1 FROM ai_sessions'),
    );
    expect(sessionExistsChecks).toHaveLength(0);

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.sessionId).toBe('session_ambient');
  });

  it('returns an error when an explicit sessionId does not exist', async () => {
    const trackerRow = makeRow({ id: 'bug_target', workspace: '/tmp/ws' });
    mockQuery
      // resolveTrackerRowByReference
      .mockResolvedValueOnce({ rows: [trackerRow] })
      // explicit session existence check returns no rows
      .mockResolvedValueOnce({ rows: [] });

    const result = await handleTrackerLinkSession(
      { trackerId: 'NIM-1', sessionId: 'session_missing' },
      undefined,
      '/tmp/ws',
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Session not found');
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes('UPDATE ai_sessions'))).toBe(false);
    expect(sqls.some((s) => s.includes('UPDATE tracker_items'))).toBe(false);
  });

  it('links a frontmatter-backed plan using its canonical public id', async () => {
    const publicId = 'fm:plan:plans/example.md';
    const trackerRow = makeRow({
      id: 'plan_projection',
      issue_key: null,
      issue_number: null,
      type: 'plan',
      source: 'frontmatter',
      source_ref: 'plans/example.md',
      document_path: 'plans/example.md',
      workspace: '/tmp/ws',
      data: JSON.stringify({ title: 'Example plan', status: 'to-do', priority: 'high' }),
    });
    mockDocumentServices.set('/tmp/ws', mockDocService);
    mockDocService.getTrackerItemById.mockResolvedValueOnce(
      makeItem({
        id: publicId,
        issueKey: undefined,
        issueNumber: undefined,
        type: 'plan',
        typeTags: ['plan'],
        title: 'Example plan',
        source: 'frontmatter',
        sourceRef: 'plans/example.md',
      }),
    );
    mockDocService.ensureTrackerProjection.mockResolvedValueOnce(
      makeItem({
        id: publicId,
        issueKey: undefined,
        issueNumber: undefined,
        type: 'plan',
        typeTags: ['plan'],
        title: 'Example plan',
        source: 'frontmatter',
        sourceRef: 'plans/example.md',
      }),
    );
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] }) // resolveTrackerRowByReference
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] }) // explicit-session existence
      .mockResolvedValueOnce({ rows: [{ data: {} }] }) // createBidirectionalLink: SELECT tracker
      .mockResolvedValueOnce({ rows: [] }) // createBidirectionalLink: UPDATE tracker
      .mockResolvedValueOnce({ rows: [{ metadata: {} }] }) // createBidirectionalLink: SELECT session
      .mockResolvedValueOnce({ rows: [] }) // createBidirectionalLink: UPDATE session
      .mockResolvedValueOnce({ rows: [{ data: { linkedSessions: ['session_explicit'] } }] }) // linked count
      .mockResolvedValueOnce({ rows: [trackerRow] }) // notifyTrackerItemUpdated
      .mockResolvedValueOnce({ rows: [{ metadata: { linkedTrackerItemIds: [publicId] } }] }); // notifySessionLinkedTrackerChanged

    const result = await handleTrackerLinkSession(
      { trackerId: publicId, sessionId: 'session_explicit' },
      'session_ambient',
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    expect(mockDocService.ensureTrackerProjection).toHaveBeenCalledWith(publicId);
    const updateSessionCall = mockQuery.mock.calls.find((call) =>
      String(call[0]).includes('UPDATE ai_sessions'),
    );
    expect(updateSessionCall?.[1]?.[0]).toContain(publicId);
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.trackerId).toBe(publicId);
  });
});

describe('handleTrackerUnlinkSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
  });

  it('unlinks the explicit target sessionId, not the ambient session', async () => {
    const trackerRow = makeRow({ id: 'bug_target', workspace: '/tmp/ws' });
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] }) // resolveTrackerRowByReference
      .mockResolvedValueOnce({ rows: [{ data: { linkedSessions: ['session_explicit', 'session_other'] } }] }) // SELECT data
      .mockResolvedValueOnce({ rows: [] }) // UPDATE tracker_items
      .mockResolvedValueOnce({ rows: [{ metadata: { linkedTrackerItemIds: ['bug_target', 'bug_other'] } }] }) // SELECT metadata
      .mockResolvedValueOnce({ rows: [] }) // UPDATE ai_sessions
      .mockResolvedValueOnce({ rows: [{ data: { linkedSessions: ['session_other'] } }] }) // post-unlink tracker read
      .mockResolvedValueOnce({ rows: [trackerRow] }) // notifyTrackerItemUpdated
      .mockResolvedValueOnce({ rows: [{ metadata: { linkedTrackerItemIds: ['bug_other'] } }] }); // notifySessionLinkedTrackerChanged read

    const result = await handleTrackerUnlinkSession(
      { trackerId: 'NIM-1', sessionId: 'session_explicit' },
      'session_ambient',
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const updateSessionCalls = mockQuery.mock.calls.filter(
      (c) => String(c[0]).includes('UPDATE ai_sessions'),
    );
    expect(updateSessionCalls).toHaveLength(1);
    expect(updateSessionCalls[0][1]).toContain('session_explicit');
    expect(updateSessionCalls[0][1]).not.toContain('session_ambient');

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.sessionId).toBe('session_explicit');
    expect(payload.structured.linkedCount).toBe(1);
    expect(payload.structured.removed).toBe(true);
  });

  it('falls back to the ambient session when sessionId is omitted', async () => {
    const trackerRow = makeRow({ id: 'bug_target', workspace: '/tmp/ws' });
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] }) // resolveTrackerRowByReference
      .mockResolvedValueOnce({ rows: [{ data: { linkedSessions: ['session_ambient'] } }] }) // SELECT data
      .mockResolvedValueOnce({ rows: [] }) // UPDATE tracker_items
      .mockResolvedValueOnce({ rows: [{ metadata: { linkedTrackerItemIds: ['bug_target'] } }] }) // SELECT metadata
      .mockResolvedValueOnce({ rows: [] }) // UPDATE ai_sessions
      .mockResolvedValueOnce({ rows: [{ data: {} }] }) // post-unlink tracker read
      .mockResolvedValueOnce({ rows: [trackerRow] }) // notifyTrackerItemUpdated
      .mockResolvedValueOnce({ rows: [{ metadata: {} }] }); // notifySessionLinkedTrackerChanged read

    const result = await handleTrackerUnlinkSession(
      { trackerId: 'NIM-1' },
      'session_ambient',
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const sessionExistsChecks = mockQuery.mock.calls.filter((c) =>
      String(c[0]).includes('SELECT 1 FROM ai_sessions'),
    );
    expect(sessionExistsChecks).toHaveLength(0);

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.sessionId).toBe('session_ambient');
    expect(payload.structured.linkedCount).toBe(0);
    expect(payload.structured.removed).toBe(true);
  });

  it('cleans the tracker side even when the explicit session no longer exists', async () => {
    const trackerRow = makeRow({ id: 'bug_target', workspace: '/tmp/ws' });
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] }) // resolveTrackerRowByReference
      .mockResolvedValueOnce({ rows: [{ data: { linkedSessions: ['session_missing'] } }] }) // SELECT data
      .mockResolvedValueOnce({ rows: [] }) // UPDATE tracker_items
      .mockResolvedValueOnce({ rows: [] }) // SELECT metadata (session missing)
      .mockResolvedValueOnce({ rows: [{ data: {} }] }) // post-unlink tracker read
      .mockResolvedValueOnce({ rows: [trackerRow] }) // notifyTrackerItemUpdated
      .mockResolvedValueOnce({ rows: [] }); // post-unlink session read for notification

    const result = await handleTrackerUnlinkSession(
      { trackerId: 'NIM-1', sessionId: 'session_missing' },
      undefined,
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes('SELECT 1 FROM ai_sessions'))).toBe(false);
    expect(sqls.some((s) => s.includes('UPDATE ai_sessions'))).toBe(false);

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.sessionId).toBe('session_missing');
    expect(payload.structured.linkedCount).toBe(0);
    expect(payload.structured.removed).toBe(true);
  });
});

describe('handleTrackerUpdate description / collab body', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
    mockGlobalRegistry.get.mockReturnValue(undefined);
    mockGlobalRegistry.validate.mockReturnValue({ valid: true, errors: [] });
    // Default: non-collab (local) workspace -- description writes proceed.
    vi.mocked(getEffectiveTrackerSharingPolicy).mockReturnValue({ sharing: 'personal', draftByDefault: false });
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(false);
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);
  });

  function setupUpdateQueueWithDescription(extraRowFields: Record<string, unknown> = {}) {
    const trackerRow = makeRow({
      id: 'bug_target',
      workspace: '/tmp/ws',
      source: 'native',
      document_path: '',
      ...extraRowFields,
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] })                          // resolveTrackerRowByReference (initial)
      .mockResolvedValueOnce({ rows: [] })                                    // UPDATE tracker_items SET data
      .mockResolvedValueOnce({ rows: [{ body_version: 1 }] })                 // UPDATE tracker_items SET content + body_version
      .mockResolvedValueOnce({ rows: [] })                                    // INSERT tracker_body_cache
      .mockResolvedValueOnce({ rows: [trackerRow] })                          // notifyTrackerItemUpdated read
      .mockResolvedValueOnce({ rows: [trackerRow] })                          // refreshedRow read for sync block
      .mockResolvedValueOnce({ rows: [trackerRow] })                          // postSyncRow read
      .mockResolvedValueOnce({ rows: [] })                                    // DELETE body-link edges (body has no links)
      .mockResolvedValueOnce({ rows: [{ type_tags: ['bug'] }] });             // re-read type_tags
    return trackerRow;
  }

  it('rejects tracker_update when the schema validation fails', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [makeRow({ id: 'bug_target', workspace: '/tmp/ws' })],
    });
    mockGlobalRegistry.validate.mockReturnValue({
      valid: false,
      errors: [{ field: 'priority', message: "Field 'priority' has invalid option: urgent" }],
    });

    const result = await handleTrackerUpdate(
      { id: 'NIM-1', priority: 'urgent' },
      '/tmp/ws',
    );

    expect(result.isError).toBe(true);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.action).toBe('validationFailed');
    expect(payload.structured.tool).toBe('tracker_update');
  });

  // #2099: the schema only warns on an unknown select option, so an invented status was saved silently.
  const statusModel = (type: string, values: string[]) => ({
    type,
    sharing: 'personal',
    draftByDefault: false,
    fields: [{ name: 'status', type: 'select', options: values.map((value) => ({ value, label: value })) }],
  });

  it('refuses a status the item type does not define and names the valid ones', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [makeRow({ id: 'bug_target', workspace: '/tmp/ws', source: 'native', document_path: '' })] });
    (mockGlobalRegistry.get as any).mockReturnValue(statusModel('bug', ['to-do', 'in-progress', 'in-review', 'done']));

    for (const args of [{ status: 'shipped' }, { fields: { status: 'shipped' } }]) {
      mockQuery.mockClear();
      mockQuery.mockResolvedValueOnce({ rows: [makeRow({ id: 'bug_target', workspace: '/tmp/ws', source: 'native', document_path: '' })] });
      const result = await handleTrackerUpdate({ id: 'NIM-1', ...args }, '/tmp/ws');
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("'shipped'");
      expect(result.content[0].text).toContain('to-do, in-progress, in-review, done');
      // Nothing was written: only the lookup ran.
      expect(mockQuery).toHaveBeenCalledTimes(1);
    }
  });

  it('accepts a status a custom type defines', async () => {
    mockQuery.mockResolvedValue({ rows: [makeRow({ id: 'inc_1', type: 'incident', workspace: '/tmp/ws', source: 'native', document_path: '' })] });
    (mockGlobalRegistry.get as any).mockReturnValue(statusModel('incident', ['open', 'mitigated', 'resolved']));
    const result = await handleTrackerUpdate({ id: 'inc_1', status: 'mitigated' }, '/tmp/ws');
    expect(result.content[0].text).not.toContain('is not a status');
    mockQuery.mockReset();
  });

  it('archives an item that predates a required field, and still refuses a write that clears it', async () => {
    const decision = makeRow({ id: 'dec_old', type: 'decision', workspace: '/tmp/ws', source: 'native', document_path: '' });
    mockQuery.mockResolvedValue({ rows: [decision] });
    mockGlobalRegistry.validate.mockReturnValue({
      valid: false,
      errors: [{ field: 'decisionId', message: "Field 'decisionId' is required" }],
    });

    const archived = await handleTrackerUpdate({ id: 'dec_old', archived: true }, '/tmp/ws');
    expect(JSON.parse(archived.content[0].text!).structured.action).not.toBe('validationFailed');

    const cleared = await handleTrackerUpdate({ id: 'dec_old', fields: { decisionId: '' } }, '/tmp/ws');
    expect(JSON.parse(cleared.content[0].text!).structured).toMatchObject({ action: 'validationFailed', errors: [{ field: 'decisionId' }] });
  });

  it('clears nested relationship fields with unsetFields and propagates inverse removals (NIM-1305)', async () => {
    mockDocumentServices.set('/tmp/ws', mockDocService);
    (mockGlobalRegistry.get as any).mockReturnValue({
      sharing: 'personal',
      draftByDefault: false,
      fields: [
        {
          name: 'modules',
          type: 'relationship',
          relationshipTypeKey: 'belongs-to',
          inverseFieldId: 'features',
          inverseRelationshipTypeKey: 'contains',
          multiValue: true,
        },
      ],
    });
    const trackerRow = makeRow({
      id: 'feature_target',
      type: 'product-feature',
      type_tags: ['product-feature'],
      workspace: '/tmp/ws',
      source: 'native',
      document_path: '',
      data: JSON.stringify({
        title: 'Feature',
        status: 'to-do',
        customFields: {
          modules: [{ itemId: 'module-1' }],
          sourceDocument: 'features.md',
        },
      }),
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] }) // resolveTrackerRowByReference
      .mockResolvedValueOnce({ rows: [] }) // UPDATE tracker_items SET data
      .mockResolvedValueOnce({ rows: [trackerRow] }) // notifyTrackerItemUpdated read
      .mockResolvedValueOnce({ rows: [trackerRow] }) // refreshedRow read for sync block
      .mockResolvedValueOnce({ rows: [trackerRow] }) // postSyncRow read
      // The edge projection this handler now writes itself: a DELETE, then no
      // upsert, because unsetting the field leaves no targets.
      .mockResolvedValueOnce({ rows: [] }) // DELETE tracker_relationship_index
      .mockResolvedValueOnce({ rows: [{ type_tags: ['product-feature'] }] }); // re-read type_tags

    const result = await handleTrackerUpdate(
      { id: 'NIM-1', unsetFields: ['modules'] },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const updateCall = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('UPDATE tracker_items SET data = $1'),
    );
    expect(updateCall).toBeDefined();
    const writtenData = JSON.parse(updateCall![1]![0] as string);
    expect(writtenData.customFields).toEqual({ sourceDocument: 'features.md' });
    expect(writtenData.modules).toBeUndefined();
    expect(mockDocService.propagateInverseForUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'feature_target', type: 'product-feature' }),
      { modules: undefined },
      expect.objectContaining({
        customFields: expect.objectContaining({ modules: [{ itemId: 'module-1' }] }),
      }),
      'personal',
      false,
    );
  });

  it('merges a fields.customFields object into the nested bag instead of replacing it', async () => {
    // Synced items keep comments and other fields under data.customFields.
    // Passing `customFields` as a field name used to replace that whole bag.
    const trackerRow = makeRow({
      id: 'synced_target',
      workspace: '/tmp/ws',
      source: 'native',
      document_path: '',
      data: JSON.stringify({
        title: 'Synced',
        status: 'to-do',
        customFields: {
          comments: [{ id: 'c1', body: 'Keep me' }],
          sourceDocument: 'doc.md',
        },
      }),
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] }) // resolveTrackerRowByReference
      .mockResolvedValueOnce({ rows: [] }) // UPDATE tracker_items SET data
      .mockResolvedValueOnce({ rows: [trackerRow] }) // notifyTrackerItemUpdated read
      .mockResolvedValueOnce({ rows: [trackerRow] }) // refreshedRow read for sync block
      .mockResolvedValueOnce({ rows: [trackerRow] }) // postSyncRow read
      .mockResolvedValueOnce({ rows: [{ type_tags: ['bug'] }] }); // re-read type_tags

    const result = await handleTrackerUpdate(
      { id: 'synced_target', fields: { customFields: { sourceDocument: 'new.md', severity: 'high' } } },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const updateCall = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('UPDATE tracker_items SET data = $1'),
    );
    expect(updateCall).toBeDefined();
    const writtenData = JSON.parse(updateCall![1]![0] as string);
    expect(writtenData.customFields.comments).toEqual([{ id: 'c1', body: 'Keep me' }]);
    expect(writtenData.customFields.sourceDocument).toBe('new.md');
    // A field the bag does not hold yet lands at the top level, where readers
    // lift it the same way as a nested one.
    expect(writtenData.severity).toBe('high');
  });

  it('refuses a human-only status hidden inside fields.customFields', async () => {
    const result = await handleTrackerUpdate(
      { id: 'synced_target', fields: { customFields: { status: 'approved' } } },
      '/tmp/ws',
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toBe(humanOnlyStatusMessage('approved'));
    expect(mockQuery.mock.calls.some((c) => String(c[0]).includes('UPDATE tracker_items SET data = $1'))).toBe(false);
  });

  it('lands an MCP field write on the nested copy the readers surface, not a top-level shadow (NIM-1305)', async () => {
    // The durable synced shape nests custom fields, and nested wins on read. A
    // writer whose schema no longer types `modules` as a relationship leaves the
    // nesting pass with nothing to move, so a plain top-level assignment is
    // shadowed by the stale nested value and the agent's edit silently reverts.
    const staleValue = [{ itemId: 'module-old' }];
    const editedValue = [{ itemId: 'module-new' }];
    (mockGlobalRegistry.get as any).mockReturnValue({
      sharing: 'personal',
      draftByDefault: false,
      fields: [{ name: 'title', type: 'string' }],
    });
    const trackerRow = makeRow({
      id: 'feature_target',
      type: 'product-feature',
      type_tags: ['product-feature'],
      workspace: '/tmp/ws',
      source: 'native',
      document_path: '',
      data: JSON.stringify({
        title: 'Feature',
        status: 'to-do',
        customFields: { modules: staleValue, sourceDocument: 'features.md' },
      }),
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] }) // resolveTrackerRowByReference
      .mockResolvedValueOnce({ rows: [] }) // UPDATE tracker_items SET data
      .mockResolvedValueOnce({ rows: [trackerRow] }) // notifyTrackerItemUpdated read
      .mockResolvedValueOnce({ rows: [trackerRow] }) // refreshedRow read for sync block
      .mockResolvedValueOnce({ rows: [trackerRow] }) // postSyncRow read
      .mockResolvedValueOnce({ rows: [{ type_tags: ['product-feature'] }] }); // re-read type_tags

    const result = await handleTrackerUpdate(
      { id: 'NIM-1', fields: { modules: editedValue } },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const updateCall = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('UPDATE tracker_items SET data = $1'),
    );
    const writtenData = JSON.parse(updateCall![1]![0] as string);
    expect(writtenData.customFields).toEqual({
      modules: editedValue,
      sourceDocument: 'features.md',
    });
    expect(writtenData.modules).toBeUndefined();
  });

  it('still canonicalizes and reports a known relationship write to inverse propagation', async () => {
    // The same routing must not run ahead of applyRelationshipFieldWrites: a
    // field the schema DOES know still has to be validated and serialized, and
    // inverse propagation still has to see the new value.
    mockDocumentServices.set('/tmp/ws', mockDocService);
    (mockGlobalRegistry.get as any).mockReturnValue({
      sharing: 'personal',
      draftByDefault: false,
      fields: [
        {
          name: 'modules',
          type: 'relationship',
          relationshipTypeKey: 'belongs-to',
          inverseFieldId: 'features',
          inverseRelationshipTypeKey: 'contains',
          multiValue: true,
        },
      ],
    });
    const trackerRow = makeRow({
      id: 'feature_target',
      type: 'product-feature',
      type_tags: ['product-feature'],
      workspace: '/tmp/ws',
      source: 'native',
      document_path: '',
      data: JSON.stringify({
        title: 'Feature',
        status: 'to-do',
        customFields: { modules: [{ itemId: 'module-1' }] },
      }),
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [trackerRow] })
      .mockResolvedValueOnce({ rows: [trackerRow] })
      .mockResolvedValueOnce({ rows: [trackerRow] })
      // The edge projection this handler now writes itself: a DELETE, then one
      // upsert for the single target.
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ type_tags: ['product-feature'] }] });

    // A bare id string is the uncanonicalized shape an agent may send.
    const result = await handleTrackerUpdate(
      { id: 'NIM-1', fields: { modules: ['module-2'] } },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const updateCall = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('UPDATE tracker_items SET data = $1'),
    );
    const writtenData = JSON.parse(updateCall![1]![0] as string);
    expect(writtenData.customFields.modules).toEqual([
      expect.objectContaining({ itemId: 'module-2' }),
    ]);
    expect(writtenData.modules).toBeUndefined();
    expect(mockDocService.propagateInverseForUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'feature_target' }),
      { modules: [expect.objectContaining({ itemId: 'module-2' })] },
      expect.anything(),
      'personal',
      false,
    );
  });

  it('writes description to PGLite for local-only items', async () => {
    setupUpdateQueueWithDescription();

    const result = await handleTrackerUpdate(
      { id: 'NIM-1', description: 'New body text' },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    const updateContentCalls = mockQuery.mock.calls.filter(
      (c) => /UPDATE tracker_items[\s\S]+SET content/.test(String(c[0])),
    );
    expect(updateContentCalls).toHaveLength(1);

    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.skippedFields).toBeUndefined();
    expect(payload.structured.changes.description).toEqual({ from: undefined, to: 'New body text' });
  });

  it('bumps body_version and writes a tracker_body_cache row on description write', async () => {
    setupUpdateQueueWithDescription();

    const result = await handleTrackerUpdate(
      { id: 'NIM-1', description: 'phase 5 body bump' },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);

    const updateContentSql = mockQuery.mock.calls.find(
      (c) => /UPDATE tracker_items[\s\S]+SET content[\s\S]+body_version/.test(String(c[0])),
    );
    expect(updateContentSql).toBeDefined();
    expect(String(updateContentSql![0])).toMatch(/RETURNING body_version/);

    const cacheInsert = mockQuery.mock.calls.find(
      (c) => /INSERT INTO tracker_body_cache/.test(String(c[0])),
    );
    expect(cacheInsert).toBeDefined();
    expect(cacheInsert![1]).toEqual([
      'bug_target',
      1,
      JSON.stringify('phase 5 body bump'),
    ]);
  });

  it('keeps the replaced body and the new one in local history', async () => {
    setupUpdateQueueWithDescription({ content: JSON.stringify('# Hand-written body') });

    const result = await handleTrackerUpdate({ id: 'NIM-1', description: '# Agent body' }, '/tmp/ws');

    expect(result.isError).toBe(false);
    expect(mockRecordTypedPageBodySnapshot).toHaveBeenCalledTimes(1);
    expect(mockRecordTypedPageBodySnapshot).toHaveBeenCalledWith('bug_target', 'bug', '# Agent body', {
      replaced: JSON.stringify('# Hand-written body'),
    });
  });

  it('seeds the body when description arrives via the fields bag (NIM-438)', async () => {
    setupUpdateQueueWithDescription();

    const result = await handleTrackerUpdate(
      { id: 'NIM-1', fields: { description: 'body via fields bag' } },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);

    const updateContentSql = mockQuery.mock.calls.find(
      (c) => /UPDATE tracker_items[\s\S]+SET content[\s\S]+body_version/.test(String(c[0])),
    );
    expect(updateContentSql).toBeDefined();

    const cacheInsert = mockQuery.mock.calls.find(
      (c) => /INSERT INTO tracker_body_cache/.test(String(c[0])),
    );
    expect(cacheInsert).toBeDefined();
    expect(cacheInsert![1]).toEqual([
      'bug_target',
      1,
      JSON.stringify('body via fields bag'),
    ]);
  });

  // The "refuse description writes when body is collaborative" tests (NIM-436)
  // were removed as part of phase 1 of the tracker-sync rewrite
  // (design/Collaboration/tracker-sync-redesign.md). With phase 5 the body
  // path bumps body_version + writes tracker_body_cache so cold peers learn
  // the body changed via the metadata layer; the live body Y.Doc in
  // DocumentRoom is still the source of truth for warm readers.

  // NIM-640: `tracker_update` was forgetting to seed the live DocumentRoom
  // Y.Doc the way `tracker_create` does, so shared `fullDocument` trackers
  // (incident, plan, decision) had their body land only in PGLite + cache.
  // Peers (including the editor panel) rendered blank until somebody opened
  // the editor and the renderer bootstrap pushed the local seed up. This
  // test pins the contract: when description is updated and a workspace is
  // attached, applyHeadlessBodyMarkdown is called with the matching
  // arguments.
  it('seeds the live Y.Doc via applyHeadlessBodyMarkdown when description changes (NIM-640)', async () => {
    setupUpdateQueueWithDescription();

    await handleTrackerUpdate(
      { id: 'NIM-1', description: 'NIM-640 description content' },
      '/tmp/ws',
    );

    expect(mockApplyHeadlessBodyMarkdown).toHaveBeenCalledTimes(1);
    expect(mockApplyHeadlessBodyMarkdown).toHaveBeenCalledWith(
      '/tmp/ws',
      'bug_target',
      'NIM-640 description content',
    );
  });

  it('reports partial success when an update cannot store the collaborative body', async () => {
    setupUpdateQueueWithDescription();
    vi.mocked(getEffectiveTrackerSharingPolicy).mockReturnValue({ sharing: 'team', draftByDefault: false });
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(true);
    vi.mocked(isTrackerSyncActive).mockReturnValue(true);
    mockApplyHeadlessBodyMarkdown.mockResolvedValueOnce(false);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const result = await handleTrackerUpdate(
        { id: 'NIM-1', description: 'Updated body that did not propagate' },
        '/tmp/ws',
      );
      const payload = JSON.parse(result.content[0].text!);

      expect(result.isError).toBe(false);
      expect(payload.structured.bodyWrite).toEqual({
        status: 'failed',
        itemFieldsStored: true,
        localSnapshotStored: true,
        collaborativeBodyStored: false,
        message: expect.stringContaining('body was not stored in collaborative tracker content'),
      });
      expect(payload.summary).toContain('**Body write**: Failed');
      expect(payload.summary).toContain('body was not stored in collaborative tracker content');
      expect(errorSpy).toHaveBeenCalledWith(
        '[MCP Server] tracker_update collaborative body write failed:',
        { itemId: 'bug_target', workspacePath: '/tmp/ws' },
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    { itemId: 'partner-person_target' },
    { itemId: 'NIM-4275' },
    {}, { id: null }, { id: '' }, { id: ' \t ' }, { id: 42 },
  ])('rejects malformed update target %j without touching an unkeyed frontmatter item', async (target) => {
    const plan = makeItem({ id: 'fm:plan:plans/unrelated.md', issueKey: undefined, source: 'frontmatter' });
    mockDocumentServices.set('/tmp/ws', mockDocService);
    mockDocService.getTrackerItemById.mockReset().mockResolvedValue(null);
    mockDocService.listTrackerItems.mockReset().mockResolvedValue([plan]);
    mockQuery.mockReset().mockResolvedValue({ rows: [] });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = await handleTrackerUpdate({ ...target, status: 'in-progress' }, '/tmp/ws');
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('tracker_update requires a non-empty string id');
      expect(result.content[0].text).toContain('Use id, not itemId');
      expect(mockDocService.getTrackerItemById).not.toHaveBeenCalled();
      expect(mockDocService.listTrackerItems).not.toHaveBeenCalled();
      expect(mockDocService.ensureTrackerProjection).not.toHaveBeenCalled();
      expect(mockDocService.updateTrackerItemInFile).not.toHaveBeenCalled();
      expect(mockDocService.setTrackerItemPublished).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockApplyHeadlessBodyMarkdown).not.toHaveBeenCalled();
      expect(vi.mocked(syncTrackerItem)).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      mockDocService.listTrackerItems.mockResolvedValue([]);
    }
  });

  // A wrongly shaped tags value used to become [], so the update wiped every tag and reported success.
  it.each([
    { tags: 'urgent' },
    { tags: { 0: 'urgent' } },
    { tags: ['urgent', 7] },
    { typeTags: 'bug' },
    { fields: { tags: 'urgent' } },
  ])('rejects wrongly shaped tags %j before touching the item', async (bad) => {
    mockQuery.mockReset().mockResolvedValue({ rows: [makeRow({ id: 'bug_target', workspace: '/tmp/ws', tags: ['keep'] })] });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = await handleTrackerUpdate({ id: 'NIM-1', ...bad }, '/tmp/ws');
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('must be a list of strings');
      expect(mockQuery).not.toHaveBeenCalled();
      expect(vi.mocked(syncTrackerItem)).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('still treats tags: null as clearing the tags', () => {
    const args: any = { id: 'NIM-1', tags: null };
    prepareTrackerUpdateInput(args);
    expect(args.tags).toEqual([]);
  });

  it('routes frontmatter-backed plan status updates through updateTrackerItemInFile', async () => {
    const publicId = 'fm:plan:plans/example.md';
    const trackerRow = makeRow({
      id: 'plan_projection',
      issue_key: null,
      issue_number: null,
      type: 'plan',
      source: 'frontmatter',
      source_ref: 'plans/example.md',
      document_path: 'plans/example.md',
      workspace: '/tmp/ws',
      data: JSON.stringify({ title: 'Example plan', status: 'to-do', priority: 'high' }),
    });
    const planItem = makeItem({
      id: publicId,
      issueKey: undefined,
      issueNumber: undefined,
      type: 'plan',
      typeTags: ['plan'],
      title: 'Example plan',
      status: 'to-do',
      priority: 'high',
      source: 'frontmatter',
      sourceRef: 'plans/example.md',
      workspace: '/tmp/ws',
    });
    mockDocumentServices.set('/tmp/ws', mockDocService);
    mockDocService.getTrackerItemById
      .mockResolvedValueOnce(planItem)
      .mockResolvedValueOnce({ ...planItem, status: 'in-progress' });
    mockDocService.ensureTrackerProjection.mockResolvedValueOnce(planItem);
    mockDocService.updateTrackerItemInFile.mockResolvedValueOnce({ ...planItem, status: 'in-progress' });
    mockQuery
      .mockResolvedValueOnce({ rows: [trackerRow] }) // resolveTrackerRowByReference after ensureProjection
      .mockResolvedValueOnce({ rows: [trackerRow] }) // resolveTrackerRowByReference after file update
      .mockResolvedValueOnce({ rows: [] }) // UPDATE tracker_items SET data
      .mockResolvedValueOnce({ rows: [trackerRow] }) // notifyTrackerItemUpdated
      .mockResolvedValue({ rows: [trackerRow] });

    const result = await handleTrackerUpdate(
      { id: publicId, status: 'in-progress' },
      '/tmp/ws',
    );

    expect(result.isError).toBe(false);
    expect(mockDocService.updateTrackerItemInFile).toHaveBeenCalledWith(publicId, {
      status: 'in-progress',
    });
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.id).toBe(publicId);
    expect(payload.structured.type).toBe('plan');
  });
});

describe('handleTrackerUpdate Draft/Published operation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockDocumentServices.clear();
    (mockGlobalRegistry.get as any).mockReturnValue({ sharing: 'team', draftByDefault: true });
    mockGlobalRegistry.validate.mockReturnValue({ valid: true, errors: [] });
    vi.mocked(isTrackerSyncActive).mockReturnValue(true);
    mockDocumentServices.set('/tmp/ws', mockDocService);
  });

  afterEach(() => {
    mockDocService.getTrackerItemById.mockResolvedValue(null);
    mockDocService.listTrackerItems.mockResolvedValue([]);
    mockDocService.setTrackerItemPublished.mockResolvedValue(null);
    mockGlobalRegistry.get.mockReturnValue(undefined);
    mockAwaitServerIssueKey.mockResolvedValue(null);
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);
  });

  it('publishes a draft and returns the one key minted by the server', async () => {
    const draftRow = makeRow({ id: 'bug_draft', workspace: '/tmp/ws', issue_key: null, issue_number: null });
    const draft = rowToTrackerItem(draftRow);
    const keyedRow = { ...draftRow, issue_key: 'NIM-2522', issue_number: 2522 };
    mockDocService.getTrackerItemById.mockResolvedValue(draft);
    mockDocService.setTrackerItemPublished.mockResolvedValue(draft);
    mockAwaitServerIssueKey.mockResolvedValue('NIM-2522');
    mockQuery
      .mockResolvedValueOnce({ rows: [draftRow] })
      .mockResolvedValueOnce({ rows: [keyedRow] });

    const result = await handleTrackerUpdate({ id: 'bug_draft', published: true }, '/tmp/ws');

    expect(result.isError).toBe(false);
    expect(mockDocService.setTrackerItemPublished).toHaveBeenCalledWith('bug_draft', true);
    expect(mockAwaitServerIssueKey).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured).toMatchObject({
      action: 'published',
      issueKey: 'NIM-2522',
      issueKeyStatus: 'assigned',
      published: true,
    });
  });

  it('keeps an existing key unchanged when publication is retried', async () => {
    const keyedRow = makeRow({ id: 'bug_keyed', workspace: '/tmp/ws', issue_key: 'NIM-2521', issue_number: 2521 });
    const keyed = rowToTrackerItem(keyedRow);
    mockDocService.getTrackerItemById.mockResolvedValue(keyed);
    mockDocService.setTrackerItemPublished.mockResolvedValue(keyed);
    mockQuery.mockResolvedValueOnce({ rows: [keyedRow] });

    const result = await handleTrackerUpdate({ id: 'bug_keyed', published: true }, '/tmp/ws');

    expect(result.isError).toBe(false);
    expect(mockAwaitServerIssueKey).not.toHaveBeenCalled();
    const payload = JSON.parse(result.content[0].text!);
    expect(payload.structured.issueKey).toBe('NIM-2521');
  });

  it('refuses to publish one item from a personal tracker', async () => {
    const personalRow = makeRow({ id: 'bug_personal', workspace: '/tmp/ws', issue_key: null, issue_number: null });
    (mockGlobalRegistry.get as any).mockReturnValue({ sharing: 'personal', draftByDefault: false });
    mockDocService.getTrackerItemById.mockResolvedValue(rowToTrackerItem(personalRow));
    mockQuery.mockResolvedValueOnce({ rows: [personalRow] });

    const result = await handleTrackerUpdate({ id: 'bug_personal', published: true }, '/tmp/ws');

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Promote the tracker');
    expect(mockDocService.setTrackerItemPublished).not.toHaveBeenCalled();
  });
});

/**
 * NIM-829: whole-column reads of ai_sessions.metadata return a parsed object on
 * PGLite but a raw JSON string on SQLite (see packages/electron/DATABASE.md).
 * The link helpers read metadata.linkedTrackerItemIds without parsing, so on
 * SQLite they always saw [] — linking a second item erased the first, unlink
 * silently no-oped, and the linked-tracker broadcast told renderers the session
 * had zero links (TrackerPanel never rendered).
 */
describe('session metadata parsing on SQLite (NIM-829)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('readLinkedTrackerItemIds parses string metadata (SQLite) and object metadata (PGLite)', () => {
    expect(readLinkedTrackerItemIds('{"linkedTrackerItemIds":["a","b"]}')).toEqual(['a', 'b']);
    expect(readLinkedTrackerItemIds({ linkedTrackerItemIds: ['a'] })).toEqual(['a']);
    expect(readLinkedTrackerItemIds(null)).toEqual([]);
    expect(readLinkedTrackerItemIds(undefined)).toEqual([]);
    expect(readLinkedTrackerItemIds('{}')).toEqual([]);
    expect(readLinkedTrackerItemIds({ linkedTrackerItemIds: 'not-an-array' })).toEqual([]);
  });

  it('broadcastSessionLinkedTrackers tells every window the session\'s current links (NIM-7657)', async () => {
    // The panel's tracker:link-session IPC writes the link then calls this; the
    // renderer's session registry only learns about the link from the event.
    const electron = await import('electron');
    const send = vi.fn();
    const original = electron.BrowserWindow.getAllWindows;
    (electron.BrowserWindow as any).getAllWindows = () => [{ isDestroyed: () => false, webContents: { send } }];
    try {
      mockQuery.mockResolvedValueOnce({
        rows: [{ metadata: '{"linkedTrackerItemIds":["gp_overlay","bug_1"]}' }],
      });
      await broadcastSessionLinkedTrackers('session_1');
    } finally {
      (electron.BrowserWindow as any).getAllWindows = original;
    }
    expect(send).toHaveBeenCalledWith('session-linked-tracker-changed', {
      sessionId: 'session_1',
      linkedTrackerItemIds: ['gp_overlay', 'bug_1'],
    });
  });

  it('createBidirectionalLink preserves existing links when metadata arrives as a string', async () => {
    mockQuery
      // SELECT tracker_items (local row -> linkedSessions persisted)
      .mockResolvedValueOnce({
        rows: [{ workspace: '/tmp/ws', type: 'bug', sync_status: 'local', data: '{}' }],
      })
      // UPDATE tracker_items (linkedSessions write)
      .mockResolvedValueOnce({ rows: [] })
      // SELECT metadata FROM ai_sessions — string shape, one existing link
      .mockResolvedValueOnce({
        rows: [{ metadata: '{"linkedTrackerItemIds":["bug_existing"]}' }],
      })
      // UPDATE ai_sessions
      .mockResolvedValueOnce({ rows: [] });

    const changed = await createBidirectionalLink('bug_new', 'session_1');

    expect(changed).toBe(true);
    const updateCall = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('UPDATE ai_sessions'),
    );
    expect(updateCall).toBeTruthy();
    const written = JSON.parse(updateCall![1]![0] as string);
    // Both the pre-existing link and the new one must survive; the unparsed
    // string read started from [] and clobbered bug_existing.
    expect(written.linkedTrackerItemIds).toEqual(['bug_existing', 'bug_new']);
  });

  it('removeBidirectionalLink removes a link when metadata arrives as a string', async () => {
    mockQuery
      // SELECT tracker_items
      .mockResolvedValueOnce({
        rows: [{ workspace: '/tmp/ws', type: 'bug', sync_status: 'local', data: '{}' }],
      })
      // SELECT metadata FROM ai_sessions — string shape, contains the link
      .mockResolvedValueOnce({
        rows: [{ metadata: '{"linkedTrackerItemIds":["bug_a","bug_b"]}' }],
      })
      // UPDATE ai_sessions
      .mockResolvedValueOnce({ rows: [] });

    const changed = await removeBidirectionalLink('bug_a', 'session_1');

    expect(changed).toBe(true);
    const updateCall = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('UPDATE ai_sessions'),
    );
    expect(updateCall).toBeTruthy();
    const written = JSON.parse(updateCall![1]![0] as string);
    expect(written.linkedTrackerItemIds).toEqual(['bug_b']);
  });
});

// NIM-879: tracker_create made session-linking opt-in (NIM-408), but
// tracker_update was left auto-linking the ambient session on every field
// change, re-polluting sessions with unrelated items. Linking on update must
// now require an explicit linkSession: true.
describe('handleTrackerUpdate session linking (NIM-879)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
    mockGlobalRegistry.validate.mockReturnValue({ valid: true, errors: [] });
    vi.mocked(getEffectiveTrackerSharingPolicy).mockReturnValue({ sharing: 'personal', draftByDefault: false });
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(false);
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);
  });

  it('does NOT link the ambient session on a status update when linkSession is omitted', async () => {
    // Catch-all: every read returns a consistent native row so the handler walks
    // its update path without us hand-counting each query.
    mockQuery.mockResolvedValue({ rows: [makeRow({ id: 'bug_target', workspace: '/tmp/ws', source: 'native', document_path: '' })] });

    const result = await handleTrackerUpdate(
      { id: 'NIM-1', status: 'in-progress' },
      '/tmp/ws',
      'session_abc',
    );

    expect(result.isError).toBe(false);
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes('UPDATE ai_sessions'))).toBe(false);
    expect(sqls.some((s) => s.includes('SELECT metadata FROM ai_sessions'))).toBe(false);
  });

  it('links the ambient session on update when linkSession: true', async () => {
    mockQuery.mockResolvedValue({ rows: [makeRow({ id: 'bug_target', workspace: '/tmp/ws', source: 'native', document_path: '', metadata: '{}', data: '{}' })] });

    const result = await handleTrackerUpdate(
      { id: 'NIM-1', status: 'in-progress', linkSession: true },
      '/tmp/ws',
      'session_abc',
    );

    expect(result.isError).toBe(false);
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes('UPDATE ai_sessions'))).toBe(true);
  });
});

describe('handleTrackerCreate schema defaults', () => {
  // A plan-shaped model: its status has no 'to-do' option, and planId is a
  // required, non-inline field no MCP caller ever supplies.
  const PLAN_MODEL = {
    type: 'plan',
    fields: [
      { name: 'planId', type: 'string', required: true, displayInline: false },
      { name: 'title', type: 'string', required: true, displayInline: true },
      {
        name: 'status',
        type: 'select',
        required: true,
        default: 'draft',
        options: [{ value: 'draft' }, { value: 'in-development' }, { value: 'completed' }],
      },
    ],
  };

  function setupCreateQueue() {
    const createdRow = makeRow({ id: 'plan_test', type: 'plan', workspace: '/tmp/ws', issue_key: null, issue_number: null });
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // INSERT
      .mockResolvedValueOnce({ rows: [createdRow] }) // resolve created
      .mockResolvedValueOnce({ rows: [createdRow] }); // notifyTrackerItemAdded
  }

  /** The data JSONB handed to the INSERT. */
  function insertedData(): Record<string, any> {
    const insert = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO tracker_items'));
    return JSON.parse(String((insert as any[])[1][3]));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockDocumentServices.clear();
    mockGlobalRegistry.get.mockReturnValue(PLAN_MODEL as any);
    mockGlobalRegistry.validate.mockReturnValue({ valid: true, errors: [] });
  });

  it('defaults status from the schema rather than a hardcoded "to-do"', async () => {
    setupCreateQueue();
    const result = await handleTrackerCreate({ type: 'plan', title: 'A plan' }, '/tmp/ws');
    expect(result.isError).toBe(false);
    expect(insertedData().status).toBe('draft');
  });

  it('honours an explicit status over the schema default', async () => {
    setupCreateQueue();
    await handleTrackerCreate({ type: 'plan', title: 'A plan', status: 'in-development' }, '/tmp/ws');
    expect(insertedData().status).toBe('in-development');
  });

  it('populates a required self-id field no caller supplies', async () => {
    setupCreateQueue();
    await handleTrackerCreate({ type: 'plan', title: 'A plan' }, '/tmp/ws');
    const data = insertedData();
    expect(typeof data.planId).toBe('string');
    expect(data.planId.length).toBeGreaterThan(0);
  });

  it('does not clobber a caller-supplied self-id field', async () => {
    setupCreateQueue();
    await handleTrackerCreate(
      { type: 'plan', title: 'A plan', fields: { planId: 'explicit-id' } },
      '/tmp/ws',
    );
    expect(insertedData().planId).toBe('explicit-id');
  });

  it('leaves inline required fields (title) alone', async () => {
    setupCreateQueue();
    await handleTrackerCreate({ type: 'plan', title: 'A plan' }, '/tmp/ws');
    expect(insertedData().title).toBe('A plan');
  });

  it('falls back to "to-do" when the schema declares no default', async () => {
    mockGlobalRegistry.get.mockReturnValue({
      type: 'task',
      fields: [{ name: 'title', type: 'string', required: true }, { name: 'status', type: 'select' }],
    } as any);
    setupCreateQueue();
    await handleTrackerCreate({ type: 'task', title: 'A task' }, '/tmp/ws');
    expect(insertedData().status).toBe('to-do');
  });

  // NIM-7964: the record view lifts data.customFields over the real status, so
  // a status hidden in that object must hit the same human-only check.
  it('refuses a human-only status hidden inside fields.customFields', async () => {
    // No query queue: the refusal happens before any read, and an unconsumed
    // mockResolvedValueOnce would leak into the next describe block.
    const result = await handleTrackerCreate(
      { type: 'plan', title: 'A plan', fields: { customFields: { status: 'approved' } } },
      '/tmp/ws',
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toBe(humanOnlyStatusMessage('approved'));
    expect(mockQuery.mock.calls.some((c) => String(c[0]).includes('INSERT INTO tracker_items'))).toBe(false);
  });

  it('stores fields.customFields entries as single fields, with a direct key winning', async () => {
    setupCreateQueue();
    const result = await handleTrackerCreate(
      {
        type: 'plan',
        title: 'A plan',
        fields: { severity: 'low', customFields: { severity: 'high', component: 'sync' } },
      },
      '/tmp/ws',
    );
    expect(result.isError).toBe(false);
    const data = insertedData();
    expect(data.customFields).toBeUndefined();
    expect(data.severity).toBe('low');
    expect(data.component).toBe('sync');
  });
});

// Saving first and letting the sync refusal be swallowed told the agent the
// write succeeded, queued nothing, and left a teammate's next edit to overwrite
// it. Activity caps do not bound field values or comments.
describe('agent writes that would make a shared item too large for its room', () => {
  const huge = 'x'.repeat(300 * 1024);
  const writes: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    writes.length = 0;
    mockGlobalRegistry.get.mockReturnValue(undefined);
    mockGlobalRegistry.validate.mockReturnValue({ valid: true, errors: [] });
    vi.mocked(getEffectiveTrackerSharingPolicy).mockReturnValue({ sharing: 'team', draftByDefault: false });
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(true);
    vi.mocked(isTrackerSyncActive).mockReturnValue(true);
    vi.mocked(isTrackerSyncConfigured).mockReturnValue(true);
    const row = makeRow({ workspace: '/tmp/ws', source: 'native', document_path: '', created: '2026-04-01T00:00:00.000Z', last_indexed: '2026-04-02T00:00:00.000Z' });
    mockQuery.mockImplementation(async (sql: string) => {
      const normalized = String(sql).replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT')) return { rows: [row] };
      writes.push(normalized);
      return { rows: [] };
    });
  });

  afterEach(() => {
    vi.mocked(getEffectiveTrackerSharingPolicy).mockReturnValue({ sharing: 'personal', draftByDefault: false });
    vi.mocked(shouldSyncTrackerItem).mockReturnValue(false);
    vi.mocked(isTrackerSyncActive).mockReturnValue(false);
    vi.mocked(isTrackerSyncConfigured).mockReturnValue(false);
    mockQuery.mockReset();
  });

  function expectRefusedBeforeAnyWrite(result: { isError: boolean; content: Array<{ text?: string }> }) {
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/too large/);
    expect(writes.filter(sql => sql.includes('tracker_items'))).toEqual([]);
    expect(syncTrackerItem).not.toHaveBeenCalled();
  }

  it('tracker_update refuses a field value', async () => {
    expectRefusedBeforeAnyWrite(await handleTrackerUpdate({ id: 'NIM-1', fields: { notes: huge } }, '/tmp/ws'));
  });

  it('tracker_create refuses a field value', async () => {
    expectRefusedBeforeAnyWrite(await handleTrackerCreate({ type: 'bug', title: 'Big', fields: { notes: huge } }, '/tmp/ws'));
  });

  it('tracker_add_comment refuses a comment body', async () => {
    expectRefusedBeforeAnyWrite(await handleTrackerAddComment({ trackerId: 'NIM-1', body: huge }, '/tmp/ws'));
  });
});
