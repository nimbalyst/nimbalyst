// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';
import type { SyncProvider, ProjectConfig } from '@nimbalyst/runtime/sync/types';
import type { WorkspaceEventListener } from '../../file/WorkspaceEventBus';
import type { FileWatchHealth } from '../../../shared/fileWatchHealth';
const source = vi.hoisted(() => ({ filePath: undefined as string | undefined, clearCache: vi.fn(), count: 1, missingRoots: new Set<string>() }));
/**
 * A bus that behaves like the real one where these tests depend on it: subscribe
 * hands the listener the root's current health before it resolves (and can be
 * held open), unsubscribe delivers `stopped`, and a health change reaches every
 * listener on the root.
 */
const fakeBus = vi.hoisted(() => {
  const listeners = new Map<string, Map<string, WorkspaceEventListener>>();
  const health = new Map<string, FileWatchHealth>();
  const held = new Map<string, Promise<void>>();
  const current = (root: string) => health.get(root) ?? { state: 'watching' as const, generation: 1 };
  return {
    listeners, health, held, current,
    publish(root: string, next: FileWatchHealth) {
      health.set(root, next);
      for (const listener of [...(listeners.get(root)?.values() ?? [])]) listener.onHealthChanged?.(next);
    },
    reset() { listeners.clear(); health.clear(); held.clear(); },
  };
});
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>(), existsSync: (root: string) => !source.missingRoots.has(root) }));
vi.mock('@nimbalyst/runtime/ai/server/providers/claudeCode/claudeConfigDir', () => ({ resolveClaudeConfigDir: () => '/user/.claude' }));

vi.mock('../../file/WorkspaceEventBus', () => ({
  subscribe: vi.fn(async (root: string, id: string, listener: WorkspaceEventListener) => {
    let byId = fakeBus.listeners.get(root);
    if (!byId) fakeBus.listeners.set(root, byId = new Map());
    byId.set(id, listener);
    listener.onHealthChanged?.(fakeBus.current(root));
    await fakeBus.held.get(root);
  }),
  unsubscribe: vi.fn((root: string, id: string) => {
    const listener = fakeBus.listeners.get(root)?.get(id);
    if (!listener) return;
    fakeBus.listeners.get(root)!.delete(id);
    listener.onHealthChanged?.({ state: 'stopped', generation: fakeBus.current(root).generation });
  }),
  addGitignoreBypass: vi.fn(), removeGitignoreBypass: vi.fn(),
}));
vi.mock('../../utils/gitUtils', () => ({ getGitRemoteIdentities: async () => undefined }));
vi.mock('../../utils/store', () => ({ getDefaultAIModel: () => 'claude-code:opus' }));
vi.mock('../AgentWorkflowService', () => ({ getAgentWorkflowService: (workspacePath: string) => ({
  clearCache: () => source.clearCache(workspacePath), listEntries: async () => Array.from({ length: source.count }, (_, i) => ({ name: `review${i || ''}`, source: 'project', filePath: i ? source.filePath?.replace('/tool/', `/tool${i}/`) : source.filePath })),
}) }));

import * as bus from '../../file/WorkspaceEventBus';
import { PROJECT_CONFIG_REPUBLISH_SETTLE_MS, projectConfigSources } from '../sync/projectConfigSources';
import { createProjectConfigSync } from '../sync/projectConfigSync';
import { createProjectSyncWatch } from '../sync/projectSyncWatch';

let workspace = '';
afterEach(async () => { if (workspace) await rm(workspace, { recursive: true, force: true }); source.filePath = undefined; source.count = 1; source.missingRoots.clear(); fakeBus.reset(); vi.clearAllMocks(); vi.useRealTimers(); });

// Health in the shapes RecoveringFileWatcher publishes: an overflow episode keeps the generation.
const starting = (generation: number): FileWatchHealth => ({ state: 'starting', generation });
const watching = (generation: number): FileWatchHealth => ({ state: 'watching', generation });
const overflow = (generation: number): FileWatchHealth => ({ state: 'recovering', generation, reason: 'event_queue_overflow' });
const failed = (generation: number, reason = 'ENOSPC'): FileWatchHealth => ({ state: 'recovering', generation, reason, nextRetryAt: 60_000 });
const stopped = (generation: number): FileWatchHealth => ({ state: 'stopped', generation });
const flushImmediate = () => new Promise<void>((resolve) => setImmediate(resolve));
const SKILLS = '/user/.claude/skills';

it('skips absent global roots and subscribes once when a later refresh finds them', async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-'));
  const skillsRoot = '/user/.claude/skills';
  source.missingRoots.add(skillsRoot);
  const provider = { syncProjectConfig: vi.fn(async () => {}) } as unknown as SyncProvider;
  const sync = createProjectConfigSync({ ...projectConfigSources, getProvider: () => provider,
    getEnabledProjects: () => [workspace], isProjectEnabled: () => true, warn: vi.fn() });
  await sync.refresh();
  expect(bus.subscribe).not.toHaveBeenCalledWith(skillsRoot, expect.anything(), expect.anything());
  source.missingRoots.delete(skillsRoot);
  await sync.refresh();
  expect(bus.subscribe).toHaveBeenCalledWith(skillsRoot, expect.anything(), expect.anything());
  await sync.refresh();
  expect(vi.mocked(bus.subscribe).mock.calls.filter(([root]) => root === skillsRoot)).toHaveLength(1);
  sync.stop();
});

it('publishes disk actions at cold start and after add/edit/delete events without a renderer service', async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-'));
  const file = path.join(workspace, 'nimbalyst-local', 'ai-actions.md');
  await mkdir(path.dirname(file));
  await writeFile(file, '## Review\nReview the change\n');
  const send = vi.fn(async (_path: string, _config: ProjectConfig) => {});
  const provider = { syncProjectConfig: send } as unknown as SyncProvider;
  const warn = vi.fn();
  const sync = createProjectConfigSync({ ...projectConfigSources, getProvider: () => provider,
    getEnabledProjects: () => [workspace], isProjectEnabled: () => true, warn });
  await sync.refresh();
  expect(send.mock.calls.at(-1)![1]).toMatchObject({ commands: [{ name: 'review' }], actions: [{ label: 'Review', body: 'Review the change' }] });
  expect(bus.addGitignoreBypass).toHaveBeenCalledWith(workspace, file, expect.any(String));
  const listener = vi.mocked(bus.subscribe).mock.calls[0][2];
  await writeFile(file, '## Revised\nUpdated action\n');
  listener.onChange(file);
  await vi.waitFor(() => expect(send.mock.calls.at(-1)![1].actions?.[0].label).toBe('Revised'));
  const count = send.mock.calls.length;
  listener.onAdd(path.join(workspace, '.claude/commands/new.md'));
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(count + 1));
  await rm(file);
  listener.onUnlink(file);
  await vi.waitFor(() => expect(send.mock.calls.at(-1)![1].actions).toBeUndefined());
  expect(warn).not.toHaveBeenCalled();
  sync.stop();
  expect(bus.removeGitignoreBypass).toHaveBeenCalledWith(workspace, file, expect.any(String));
  expect(bus.unsubscribe).toHaveBeenCalledTimes(4);
});

it('publishes the Local wiki folder once its marker exists and republishes on marker or location changes', async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-'));
  const marker = path.join(workspace, 'docs', 'wiki', '.nimbalyst-wiki.yaml');
  const locationFile = path.join(workspace, '.nimbalyst', 'local-wiki.json');
  await mkdir(path.dirname(locationFile), { recursive: true });
  await writeFile(locationFile, JSON.stringify({ location: 'docs/wiki/' }));
  source.missingRoots.add(marker);
  const send = vi.fn(async (_path: string, _config: ProjectConfig) => {});
  const provider = { syncProjectConfig: send } as unknown as SyncProvider;
  const sync = createProjectConfigSync({ ...projectConfigSources, getProvider: () => provider,
    getEnabledProjects: () => [workspace], isProjectEnabled: () => true, warn: vi.fn() });
  await sync.refresh();
  expect(send.mock.calls.at(-1)![1].localWiki).toBeUndefined();
  expect(bus.addGitignoreBypass).toHaveBeenCalledWith(workspace, locationFile, expect.any(String));
  const listener = vi.mocked(bus.subscribe).mock.calls[0][2];
  source.missingRoots.delete(marker);
  listener.onAdd(marker);
  await vi.waitFor(() => expect(send.mock.calls.at(-1)![1].localWiki).toEqual({ folder: 'docs/wiki' }));
  // Wiki types (those declaring storage:) ride along; app-only types and the source path do not.
  const typesDir = path.join(workspace, '.nimbalyst', 'trackers');
  await mkdir(typesDir);
  await writeFile(path.join(typesDir, 'bug.yaml'), 'type: bug\ndisplayName: Bug\n');
  await writeFile(path.join(typesDir, 'partner.yaml'), 'type: partner\ndisplayName: Partner\nstorage: table\nroles: { title: name }\nfields:\n  - { name: name, type: string }\n  - { name: tags, type: array, itemType: string, multiValue: true }\n');
  listener.onAdd(path.join(typesDir, 'partner.yaml'));
  await vi.waitFor(() => expect(send.mock.calls.at(-1)![1].localWiki).toEqual({ folder: 'docs/wiki', types: [{
    typeId: 'partner', displayName: 'Partner', displayNamePlural: 'Partners', storage: 'table', titleField: 'name',
    fields: [{ name: 'name', type: 'string' }, { name: 'tags', type: 'array', itemType: 'string', multiValue: true }],
  }] }));
  // A location outside the project is refused, so no folder reaches the phone.
  await writeFile(locationFile, JSON.stringify({ location: '../elsewhere' }));
  listener.onChange(locationFile);
  await vi.waitFor(() => expect(send.mock.calls.at(-1)![1].localWiki).toBeUndefined());
  sync.stop();
});

it('rejects unreadable action content instead of publishing an empty slice', async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-'));
  await mkdir(path.join(workspace, 'nimbalyst-local', 'ai-actions.md'), { recursive: true });
  await expect(projectConfigSources.discoverActions(workspace)).rejects.toMatchObject({ code: 'EISDIR' });
});

it('bounds watcher roots for 180 commands, filters unrelated edits, and only invalidates on workflow edits', async () => {
  workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-'));
  source.filePath = '/user/.claude/plugins/cache/tool/commands/review.md';
  source.count = 180;
  const send = vi.fn(async () => {});
  const provider = { syncProjectConfig: send } as unknown as SyncProvider;
  const sync = createProjectConfigSync({ ...projectConfigSources, getProvider: () => provider,
    getEnabledProjects: () => [workspace], isProjectEnabled: () => true, warn: vi.fn() });
  await sync.refresh();
  expect(bus.subscribe).toHaveBeenCalledTimes(4);
  expect(source.clearCache).not.toHaveBeenCalled();
  await sync.refresh();
  expect(source.clearCache).not.toHaveBeenCalled();
  const root = '/user/.claude/plugins';
  const subscription = vi.mocked(bus.subscribe).mock.calls.find(([subscribedRoot]) => subscribedRoot === root)!;
  expect(subscription).toBeDefined();
  expect(bus.addGitignoreBypass).toHaveBeenCalledWith(root, source.filePath, expect.any(String));
  subscription[2].onChange('/user/.claude/plugins/cache/tool/log.txt');
  expect(source.clearCache).not.toHaveBeenCalled();
  subscription[2].onChange(source.filePath);
  expect(source.clearCache).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  expect(bus.subscribe).toHaveBeenCalledTimes(4);
  sync.stop();
  subscription[2].onChange(source.filePath);
  await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(3);
  expect(bus.unsubscribe).toHaveBeenCalledWith(root, expect.any(String));
});

describe('reload after a watcher outage (D slice 0)', () => {
  // The first element is the root's health when the project subscribes; the rest arrive later.
  const sequences: Array<[string, FileWatchHealth[], number]> = [
    ['(a) a first start does not reload', [starting(1), watching(1)], 0],
    ['(b) a failed first create reloads once', [starting(1), failed(2), starting(2), watching(2)], 1],
    ['(c) an overflow episode reloads once', [watching(1), overflow(1), watching(1)], 1],
    ['(d) an overflow during the first crawl reloads once', [starting(1), overflow(1), watching(1)], 1],
    ['(e) an overflow, then a native failure in the same episode, reloads once', [watching(1), overflow(1), failed(2), starting(2), watching(2)], 1],
    ['(f) recovering then stopped does not reload', [watching(1), overflow(1), stopped(1)], 0],
    ['(g) two episodes reload twice', [watching(1), overflow(1), watching(1), overflow(1), watching(1)], 2],
    ['(PM0-2) subscribing during an episode reloads when it ends', [overflow(1), watching(1)], 1],
  ];
  for (const root of ['workspace', SKILLS]) {
    it.each(sequences)(`PM0-1 ${root === SKILLS ? 'global root' : 'workspace root'} %s`, async (_name, [first, ...rest], reloads) => {
      workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const watchedRoot = root === SKILLS ? SKILLS : workspace;
      fakeBus.health.set(watchedRoot, first);
      const changed = vi.fn();
      const dispose = await projectConfigSources.subscribeChanges!(workspace, changed);
      for (const health of rest) {
        fakeBus.publish(watchedRoot, health);
        // The root stays `watching` for the whole settle period.
        if (health.state === 'watching') vi.advanceTimersByTime(PROJECT_CONFIG_REPUBLISH_SETTLE_MS);
      }
      expect(source.clearCache).toHaveBeenCalledTimes(reloads);
      if (reloads) expect(source.clearCache).toHaveBeenCalledWith(workspace);
      expect(changed).toHaveBeenCalledTimes(reloads);
      dispose();
    });
  }

  it('PM0-9 reloads nothing once disposed, through a stale listener or a subscribe that resolves after dispose', async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-'));
    source.missingRoots.add(SKILLS);
    const changed = vi.fn();
    const dispose = await projectConfigSources.subscribeChanges!(workspace, changed);
    const stale = fakeBus.listeners.get(workspace)!.values().next().value!;
    stale.onHealthChanged!(overflow(1));

    // A global root appears; its subscribe is still pending when the project is disabled.
    source.missingRoots.delete(SKILLS);
    let release!: () => void;
    fakeBus.held.set(SKILLS, new Promise<void>((resolve) => { release = resolve; }));
    const refreshing = projectConfigSources.refreshWatchers!(workspace);
    const pendingRoot = fakeBus.listeners.get(SKILLS)!.values().next().value!;
    dispose();
    pendingRoot.onHealthChanged!(overflow(1));
    pendingRoot.onHealthChanged!(watching(1));
    stale.onHealthChanged!(watching(1));
    release();
    await refreshing;
    expect(source.clearCache).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it('PM0-11 a shared global root reloads each enabled project once and no disabled one, keeping unchanged stamps', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const projects = await Promise.all(['a', 'b', 'c'].map((name) => mkdtemp(path.join(tmpdir(), `mobile-config-${name}-`))));
    const [a, b, c] = projects;
    try {
      const enabled = new Set(projects);
      const sends: Array<[string, ProjectConfig]> = [];
      let sent: (() => void) | undefined;
      const provider = { syncProjectConfig: vi.fn(async (project: string, config: ProjectConfig) => { sends.push([project, config]); sent?.(); }) } as unknown as SyncProvider;
      const sync = createProjectConfigSync({ ...projectConfigSources, getProvider: () => provider,
        getEnabledProjects: () => [...enabled], isProjectEnabled: (p) => enabled.has(p), warn: vi.fn() });
      await sync.refresh();
      enabled.delete(c);
      await sync.refresh();
      await flushImmediate();
      expect(fakeBus.listeners.get(SKILLS)!.size).toBe(2);
      const before = sends.length;
      const lastSend = (project: string) => sends.filter(([p]) => p === project).at(-1)![1];
      const previous = { a: lastSend(a), b: lastSend(b) };

      fakeBus.publish(SKILLS, overflow(1));
      fakeBus.publish(SKILLS, watching(1));
      await vi.advanceTimersByTimeAsync(PROJECT_CONFIG_REPUBLISH_SETTLE_MS);
      expect(source.clearCache.mock.calls.map(([p]) => p).sort()).toEqual([a, b].sort());

      const twoSends = new Promise<void>((resolve) => { sent = () => { if (sends.length === before + 2) resolve(); }; });
      await vi.advanceTimersByTimeAsync(500);
      await twoSends;
      expect(sends.slice(before).map(([p]) => p).sort()).toEqual([a, b].sort());
      for (const [project, prior] of [[a, previous.a], [b, previous.b]] as const) {
        expect(lastSend(project).lastCommandsUpdate).toBe(prior.lastCommandsUpdate);
        expect(lastSend(project).lastActionsUpdate).toBe(prior.lastActionsUpdate);
      }
      sync.stop();
    } finally {
      await Promise.all(projects.map((project) => rm(project, { recursive: true, force: true })));
    }
  });

  it('PM0-12 a global root finishing its first start does not cancel the workspace root\'s reload', async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    source.missingRoots.add(SKILLS);
    const changed = vi.fn();
    const dispose = await projectConfigSources.subscribeChanges!(workspace, changed);
    fakeBus.publish(workspace, overflow(1));
    source.missingRoots.delete(SKILLS);
    fakeBus.health.set(SKILLS, starting(1));
    await projectConfigSources.refreshWatchers!(workspace);
    fakeBus.publish(SKILLS, watching(1));
    vi.advanceTimersByTime(PROJECT_CONFIG_REPUBLISH_SETTLE_MS);
    expect(changed).not.toHaveBeenCalled();
    fakeBus.publish(workspace, watching(1));
    vi.advanceTimersByTime(PROJECT_CONFIG_REPUBLISH_SETTLE_MS);
    expect(changed).toHaveBeenCalledTimes(1);
    dispose();
  });

  // #2089 note S-N2: each republish sends about 66 KB to the phone, so a storm republishes once, as doc sync resyncs once.
  it('S-N2 a storm of overflow episodes republishes once, after the root has stayed watching for the settle period', async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const changed = vi.fn();
    const dispose = await projectConfigSources.subscribeChanges!(workspace, changed);
    fakeBus.publish(workspace, overflow(1));
    fakeBus.publish(workspace, watching(1));
    expect(changed).not.toHaveBeenCalled();
    const almost = () => vi.advanceTimersByTime(PROJECT_CONFIG_REPUBLISH_SETTLE_MS - 1);
    almost();
    for (let n = 0; n < 3; n++) {
      fakeBus.publish(workspace, overflow(1));
      almost();
      fakeBus.publish(workspace, watching(1));
      almost();
    }
    // A native failure in the same storm: its retry's `starting` does not end the wait.
    fakeBus.publish(workspace, failed(2));
    fakeBus.publish(workspace, starting(2));
    almost();
    fakeBus.publish(workspace, watching(2));
    almost();
    expect(changed).not.toHaveBeenCalled();
    // The desktop's workflow cache is still dropped as each episode ends.
    expect(source.clearCache.mock.calls).toEqual(Array(5).fill([workspace]));
    vi.advanceTimersByTime(1);
    expect(changed).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10 * PROJECT_CONFIG_REPUBLISH_SETTLE_MS);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(source.clearCache).toHaveBeenCalledTimes(5);

    // A second storm after the first has settled reloads again.
    fakeBus.publish(workspace, overflow(2));
    fakeBus.publish(workspace, watching(2));
    vi.advanceTimersByTime(PROJECT_CONFIG_REPUBLISH_SETTLE_MS);
    expect(changed).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('S-N2 a project disabled during the settle wait republishes nothing and leaves no timer', async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const changed = vi.fn();
    const dispose = await projectConfigSources.subscribeChanges!(workspace, changed);
    for (const root of [workspace, SKILLS]) {
      fakeBus.publish(root, overflow(1));
      fakeBus.publish(root, watching(1));
    }
    expect(vi.getTimerCount()).toBe(2);
    dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(PROJECT_CONFIG_REPUBLISH_SETTLE_MS);
    expect(changed).not.toHaveBeenCalled();
  });

  // Adopted from the adversary's measurement (60 episodes, ends 1 s apart): 60 sends of about 66 KB each before the fix.
  it('S-N2 a 60-episode storm sends one projectConfigUpdate, as doc sync resyncs once', async () => {
    workspace = await mkdtemp(path.join(tmpdir(), 'mobile-config-storm-'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sends: ProjectConfig[] = [];
    let sent: (() => void) | undefined;
    // Called as each publish starts, before any file is read, so the count does not depend on disk speed.
    const publishesStarted = vi.fn(async () => {});
    const provider = { waitForIndexReady: publishesStarted, syncProjectConfig: vi.fn(async (_p: string, config: ProjectConfig) => { sends.push(config); sent?.(); }) } as unknown as SyncProvider;
    const sync = createProjectConfigSync({ ...projectConfigSources, getProvider: () => provider,
      getEnabledProjects: () => [workspace], isProjectEnabled: () => true, warn: vi.fn() });
    await sync.refresh();
    const before = sends.length;
    expect(before).toBe(1);
    publishesStarted.mockClear();
    const resync = vi.fn();
    const docWatch = createProjectSyncWatch(workspace, 'doc', { addGitignoreBypass: vi.fn(), removeGitignoreBypass: vi.fn() },
      { saved: vi.fn(), deleted: vi.fn(), isOwnWrite: () => false, wikiCreated: vi.fn(), resync });
    fakeBus.listeners.get(workspace)!.set('doc', docWatch.listener as WorkspaceEventListener);
    for (let n = 0; n < 60; n++) {
      fakeBus.publish(workspace, overflow(1));
      await vi.advanceTimersByTimeAsync(200);
      fakeBus.publish(workspace, watching(1));
      await vi.advanceTimersByTimeAsync(800);
    }
    // Nothing is republished during the storm.
    expect(publishesStarted).not.toHaveBeenCalled();
    const oneSend = new Promise<void>((resolve) => { sent = resolve; });
    await vi.advanceTimersByTimeAsync(PROJECT_CONFIG_REPUBLISH_SETTLE_MS + 500);
    await oneSend;
    await vi.advanceTimersByTimeAsync(10 * PROJECT_CONFIG_REPUBLISH_SETTLE_MS);
    for (let turn = 0; turn < 3; turn++) await flushImmediate();
    expect(publishesStarted).toHaveBeenCalledTimes(1);
    expect(sends.length - before).toBe(1);
    expect(source.clearCache).toHaveBeenCalledTimes(60);
    expect(resync).toHaveBeenCalledTimes(1);
    docWatch.dispose();
    sync.stop();
  });
});
