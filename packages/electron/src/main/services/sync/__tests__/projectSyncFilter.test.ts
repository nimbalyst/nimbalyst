// @vitest-environment node
import { expect, it, vi } from 'vitest';

vi.mock('../../../utils/store', () => ({ store: { get: vi.fn() } }));
vi.mock('../../../utils/workspaceDetection', () => ({ resolveProjectPath: vi.fn((path: string) => path) }));

import { createEnabledProjectFilter, createLiveSessionSyncFilter, createTranscriptSyncDisabledPredicate } from '../projectSyncFilter';
import { createTranscriptBackfill } from '../transcriptBackfill';

it('uploads only sessions in enabled projects, worktrees included, and follows Settings changes (NIM-7479)', async () => {
  const workspaces: Record<string, string> = { a: '/repo', b: '/other', wt: '/repo_worktrees/fix' };
  const getWorkspaceId = vi.fn(async (id: string) => workspaces[id]);
  let enabled = ['/repo'];
  const resolve = vi.fn((path: string) => path.replace(/_worktrees\/.*$/, ''));
  const allowed = createLiveSessionSyncFilter(getWorkspaceId, () => ({ enabledProjects: enabled }), resolve);

  expect(await allowed('a')).toBe(true);
  expect(await allowed('wt')).toBe(true);
  expect(await allowed('b')).toBe(false);
  expect(await allowed('missing')).toBe(false);
  enabled = ['/other'];
  expect(await allowed('b')).toBe(true);
  expect(await allowed('a')).toBe(false);
  // One session lookup per session and one path resolution per workspace.
  await allowed('wt');
  expect(getWorkspaceId).toHaveBeenCalledTimes(4);
  expect(resolve.mock.calls.filter(([path]) => path === '/repo_worktrees/fix')).toHaveLength(1);
});

it('marks transcripts withheld for projects not enabled, held right after enabling, and owed to a session (NIM-7545)', () => {
  let persisted: unknown;
  const storage = { read: () => persisted, write: (state: unknown) => { persisted = structuredClone(state); } };
  const resolve = (path: string) => path.replace(/_worktrees\/.*$/, '');
  let enabled: string[] = [];
  const backfill = createTranscriptBackfill(storage, resolve);
  const isDisabled = createTranscriptSyncDisabledPredicate(backfill, () => ({ enabledProjects: enabled }), resolve);
  expect(isDisabled('/repo', 's1')).toBe(true);

  // Enabling holds the mark until a reconcile has read the server, across a restart.
  backfill.holdProjects(['/repo']);
  enabled = ['/repo'];
  const afterRestart = createTranscriptSyncDisabledPredicate(createTranscriptBackfill(storage, resolve), () => ({ enabledProjects: enabled }), resolve);
  expect(afterRestart('/repo', 's1')).toBe(true);
  expect(afterRestart('/repo_worktrees/fix', 's2')).toBe(true);

  // That reconcile found s1 owing its history and released the hold.
  backfill.recordReconcile(['s1'], backfill.heldProjects(), () => true);
  expect(isDisabled('/repo', 's1')).toBe(true);
  expect(isDisabled('/repo', 's2')).toBe(false);
  expect(backfill.settle('s1')).toBe(true);
  expect(isDisabled('/repo', 's1')).toBe(false);

  // A write that fails moves nothing.
  const failing = createTranscriptBackfill({ read: () => persisted, write: () => { throw new Error('disk full'); } }, resolve);
  expect(() => failing.holdProjects(['/other'])).toThrow('disk full');
  expect(failing.heldProjects().has('/other')).toBe(false);

  enabled = [];
  expect(isDisabled('/repo', 's2')).toBe(true);
});

it('covers every project except exclusions in all mode, worktrees following their project, and a config without a mode stays selected', async () => {
  const resolve = (path: string) => path.replace(/_worktrees\/.*$/, '');
  let scope: { projectMode?: 'all' | 'selected'; enabledProjects?: string[]; excludedProjects?: string[] } = {
    projectMode: 'all', enabledProjects: [], excludedProjects: ['/secret'],
  };
  const workspaces: Record<string, string> = { a: '/repo', b: '/secret', wt: '/secret_worktrees/fix', c: '/later' };
  const allowed = createLiveSessionSyncFilter(async (id) => workspaces[id], () => scope, resolve);
  expect(await allowed('a')).toBe(true);
  expect(await allowed('c')).toBe(true);
  expect(await allowed('b')).toBe(false);
  expect(await allowed('wt')).toBe(false);

  const reconcileFilter = createEnabledProjectFilter(() => scope, resolve);
  expect(['/repo', '/later', '/secret', '/secret_worktrees/fix'].filter(reconcileFilter)).toEqual(['/repo', '/later']);

  const isDisabled = createTranscriptSyncDisabledPredicate({ isWithheld: () => false }, () => scope, resolve);
  expect(isDisabled('/repo', 's')).toBe(false);
  expect(isDisabled('/secret_worktrees/fix', 's')).toBe(true);

  // A config written before the mode existed: only the enabled list, as before.
  scope = { enabledProjects: ['/secret'], excludedProjects: ['/secret'] };
  expect(createEnabledProjectFilter(() => scope, resolve)('/repo')).toBe(false);
  expect(createEnabledProjectFilter(() => scope, resolve)('/secret_worktrees/fix')).toBe(true);
  expect(await allowed('a')).toBe(false);
});

it('records a dropped transcript write for a from-the-start resend without marking it withheld, until delivered, and never evicts one', async () => {
  const { MAX_RESEND_SESSIONS } = await import('../transcriptBackfill');
  let persisted: unknown;
  const storage = { read: () => persisted, write: vi.fn((state: unknown) => { persisted = structuredClone(state); }) };
  const backfill = createTranscriptBackfill(storage, path => path);
  backfill.resendFromStart(['s1']);
  backfill.resendFromStart(['s1']);
  expect(storage.write).toHaveBeenCalledTimes(1);
  expect(backfill.pendingSessions().has('s1')).toBe(true);
  expect(backfill.isWithheld('/repo', 's1')).toBe(false);
  // Survives a restart, and settles on delivery.
  const restarted = createTranscriptBackfill(storage, path => path);
  expect(restarted.pendingSessions().has('s1')).toBe(true);
  expect(restarted.settle('s1')).toBe(true);
  expect(restarted.pendingSessions().has('s1')).toBe(false);
  // Past the bound nothing is evicted: the record becomes one durable resend-all obligation.
  restarted.resendFromStart(Array.from({ length: MAX_RESEND_SESSIONS }, (_, i) => `x${i}`));
  expect(restarted.resendAllGeneration()).toBe(0);
  restarted.resendFromStart(['overflow']);
  expect(restarted.pendingSessions().has('x0')).toBe(true);
  expect(restarted.resendAllGeneration()).toBe(1);
  expect(createTranscriptBackfill(storage, path => path).resendAllGeneration()).toBe(1);
  // A drop for a new session while it stands bumps the generation once, so a pass already running cannot clear it.
  const writes = storage.write.mock.calls.length;
  restarted.resendFromStart(['late']);
  restarted.resendFromStart(['late']);
  expect(storage.write.mock.calls.length).toBe(writes + 1);
  expect(restarted.clearResendAll(1)).toBe(false);
  expect(restarted.clearResendAll(2)).toBe(true);
  expect(restarted.resendAllGeneration()).toBe(0);
});

it('answers for the project alone when asked with an empty session id, so an owed transcript does not block its own batch', () => {
  let persisted: unknown;
  const backfill = createTranscriptBackfill({ read: () => persisted, write: state => { persisted = structuredClone(state); } }, path => path);
  backfill.recordReconcile(['owed'], new Set(), () => true);
  let excluded: string[] = [];
  const disabled = createTranscriptSyncDisabledPredicate(backfill, () => ({ projectMode: 'all', excludedProjects: excluded }), path => path);
  expect(disabled('/repo', 'owed')).toBe(true);
  expect(disabled('/repo', '')).toBe(false);
  excluded = ['/repo'];
  expect(disabled('/repo', '')).toBe(true);
});
