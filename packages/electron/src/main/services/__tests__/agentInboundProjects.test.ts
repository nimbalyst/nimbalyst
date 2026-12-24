// @vitest-environment node
/**
 * Which projects' agents may ask this one. A wrong direction, a grant lost on a
 * trust change, or a spelling that no longer matches are all invisible in the
 * settings panel until an agent is wrongly refused or wrongly let in.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({ entries: {} as Record<string, unknown> }));

vi.mock('electron-store', () => ({
  default: class {
    path = '/mock/path/workspace-settings.json';
    get store() { return structuredClone(disk.entries); }
    get(key: string) { return structuredClone(disk.entries[key]); }
    set(key: string, value: unknown) { disk.entries[key] = JSON.parse(JSON.stringify(value)); }
    delete(key: string) { delete disk.entries[key]; }
  },
}));
// Only worktree targets need the database; trust inheritance has its own tests.
vi.mock('../PermissionService', () => ({ resolveWorkspacePathForPermissions: async (p: string) => p }));

import * as store from '../../utils/store';
import {
  addInboundProject, getInboundProjects, isInboundProjectAllowed, listProjectsAcceptingFrom, removeInboundProject,
  getProjectOrchestration, setOrchestrationProject,
  moveProjectOrchestration, clearInboundProjects,
} from '../agentInboundProjects';

let root: string;
let asking: string;
let asked: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'inbound-projects-')));
  asking = path.join(root, 'asking');
  asked = path.join(root, 'asked');
  mkdirSync(asking);
  mkdirSync(asked);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(async () => {
  disk.entries = {};
  store.invalidateWorkspaceStoreCache();
  await setOrchestrationProject(asking);
});

describe('agent inbound projects', () => {
  it('keeps subfolder project identities distinct from a trusted parent and clears the exact target', async () => {
    const hub = path.join(asking, 'subfolder');
    const target = path.join(asked, 'subfolder');
    await setOrchestrationProject(hub);
    await addInboundProject(target, hub);
    expect(getProjectOrchestration()).toEqual({ project: hub, targets: [target] });
    expect(listProjectsAcceptingFrom(asking)).toEqual([]);
    expect(await isInboundProjectAllowed(asked, hub)).toBe(false);
    await clearInboundProjects(target);
    expect(listProjectsAcceptingFrom(hub)).toEqual([]);
  });

  it('moves the central project and targets and restores them on rollback', async () => {
    await addInboundProject(asked, asking);
    const undoHub = moveProjectOrchestration(asking, asking + '-moved');
    const undoTarget = moveProjectOrchestration(asked, asked + '-moved');
    expect(getProjectOrchestration()).toEqual({ project: asking + '-moved', targets: [asked + '-moved'] });
    undoTarget();
    undoHub();
    expect(getProjectOrchestration()).toEqual({ project: asking, targets: [asked] });
  });
  it('requires an explicit central project; old peer grants confer no authority', async () => {
    await setOrchestrationProject(null);
    store.updateWorkspaceState(asked, s => { s.agentInboundProjects = [asking]; });
    expect(listProjectsAcceptingFrom(asking)).toEqual([]);
    await expect(addInboundProject(asked, asking)).rejects.toThrow('orchestration project');
    expect(getProjectOrchestration()).toEqual({ project: null, targets: [] });
  });

  it('only the selected central project delegates, and replacing it clears targets', async () => {
    await addInboundProject(asked, asking);
    await expect(addInboundProject(asking, asked)).rejects.toThrow('orchestration project');
    await setOrchestrationProject(asked);
    expect(listProjectsAcceptingFrom(asking)).toEqual([]);
    expect(listProjectsAcceptingFrom(asked)).toEqual([]);
    expect(getProjectOrchestration()).toEqual({ project: asked, targets: [] });
    await setOrchestrationProject(asking);
    expect(listProjectsAcceptingFrom(asking)).toEqual([]);
  });
  it('starts empty and allows one direction only', async () => {
    expect(await isInboundProjectAllowed(asked, asking)).toBe(false);
    await addInboundProject(asked, asking);
    expect(await isInboundProjectAllowed(asked, asking)).toBe(true);
    expect(await isInboundProjectAllowed(asking, asked)).toBe(false);
    expect(listProjectsAcceptingFrom(asking)).toEqual([asked]);
    expect(listProjectsAcceptingFrom(asked)).toEqual([]);
  });

  // Both setters rebuild agentPermissions from known fields.
  it('survives every trust change, and stops applying once removed', async () => {
    await addInboundProject(asked, asking);
    store.setWorkspaceTrusted(asked, false);
    store.setWorkspaceTrusted(asked, true, 'bypass-all');
    store.saveAgentPermissions(asked, { permissionMode: 'ask' });
    expect(await getInboundProjects(asked)).toEqual([asking]);
    await removeInboundProject(asked, asking);
    expect(await isInboundProjectAllowed(asked, asking)).toBe(false);
    expect(listProjectsAcceptingFrom(asking)).toEqual([]);
  });

  it('recognises the asking project through a symlink and from one of its worktrees, but not a lookalike', async () => {
    const link = path.join(root, 'asking-link');
    symlinkSync(asking, link);
    const worktree = path.join(root, 'asking_worktrees', 'brave-fox');
    const registration = path.join(asking, '.git', 'worktrees', 'brave-fox');
    mkdirSync(worktree, { recursive: true });
    mkdirSync(registration, { recursive: true });
    writeFileSync(path.join(worktree, '.git'), `gitdir: ${registration}\n`);
    writeFileSync(path.join(registration, 'gitdir'), `${path.join(worktree, '.git')}\n`);

    await addInboundProject(asked, link);
    await addInboundProject(asked, asking);
    expect(await getInboundProjects(asked)).toHaveLength(1);
    for (const spelling of [asking, link, worktree]) {
      expect(await isInboundProjectAllowed(asked, spelling)).toBe(true);
    }
    expect(await isInboundProjectAllowed(asked, `${asking}-other`)).toBe(false);
  });

  it('refuses a relative path and the project itself', async () => {
    await expect(addInboundProject(asked, 'asking')).rejects.toThrow('absolute');
    await expect(addInboundProject(asked, asked)).rejects.toThrow('itself');
    expect(await getInboundProjects(asked)).toEqual([]);
  });
});
