// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Trust-boundary coverage for the worktree/subfolder permission cascade.
 *
 * The subfolder cascade must inherit a project's trust for its own subfolders,
 * but must NOT let a distinct project (its own `.git`) nested under a trusted
 * parent directory inherit that trust - otherwise a freshly-cloned repo under a
 * once-trusted `~/code` would silently skip the trust prompt.
 *
 * getAgentPermissions/saveAgentPermissions are backed by an in-memory map so the
 * synchronous read path can run without the electron-store; findProjectRoot uses
 * the real filesystem, so the tests build actual `.git` markers in a temp tree.
 */

const store = new Map<string, { permissionMode: string | null; allowAllUsesClassifier?: boolean; trustSource?: 'default' | 'user' }>();

vi.mock('../../utils/store', () => ({
  getAgentPermissions: (p: string) => store.get(p),
  saveAgentPermissions: (p: string, v: { permissionMode: string | null }) => {
    store.set(p, { ...v });
  },
}));

import { PermissionService } from '../PermissionService';
import { clearWorktreeIdentityCache } from '../../utils/workspaceDetection';

describe('PermissionService trust boundary (nested projects vs subfolders)', () => {
  let tmpRoot: string;
  const service = PermissionService.getInstance();

  beforeEach(() => {
    store.clear();
    delete process.env.NIMBALYST_PERMISSION_MODE;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-trust-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('a nested repo (own .git) does NOT inherit a trusted parent directory', () => {
    // Parent dir was trusted (e.g. `~/code` opened as a workspace, Allow All).
    store.set(tmpRoot, { permissionMode: 'allow-all' });
    // A freshly-cloned, never-trusted repo lives under it with its own .git.
    const clone = path.join(tmpRoot, 'some-fresh-clone');
    fs.mkdirSync(path.join(clone, '.git'), { recursive: true });

    expect(service.isWorkspaceTrusted(clone)).toBe(false);
    expect(service.getPermissionMode(clone)).toBe(null);
  });

  it('a real subfolder of a trusted git project DOES inherit its trust', () => {
    fs.mkdirSync(path.join(tmpRoot, '.git'));
    store.set(tmpRoot, { permissionMode: 'allow-all' });
    const sub = path.join(tmpRoot, 'packages', 'electron');
    fs.mkdirSync(sub, { recursive: true });

    expect(service.isWorkspaceTrusted(sub)).toBe(true);
    expect(service.getPermissionMode(sub)).toBe('allow-all');
  });

  it('the trusted project itself still reads as trusted', () => {
    fs.mkdirSync(path.join(tmpRoot, '.git'));
    store.set(tmpRoot, { permissionMode: 'bypass-all' });

    expect(service.isWorkspaceTrusted(tmpRoot)).toBe(true);
    expect(service.getPermissionMode(tmpRoot)).toBe('bypass-all');
  });
});

/**
 * #1419: a checkout reached through a symlink stores its permissions under the
 * path the user opened, but every worktree of it resolves its parent through
 * realpath. The two spellings never matched, so worktrees inherited nothing and
 * the user was prompted for every tool call.
 */
describe('PermissionService inheritance through a symlinked checkout (#1419)', () => {
  let tmpRoot: string;
  /** The project as the user opened it: through the symlink. */
  let openedProject: string;
  /** A worktree of that project, also reached through the symlink. */
  let openedWorktree: string;
  /** The same project directory, fully symlink-resolved. */
  let realProject: string;
  let symlinksSupported = true;
  const service = PermissionService.getInstance();

  beforeEach(() => {
    store.clear();
    delete process.env.NIMBALYST_PERMISSION_MODE;
    clearWorktreeIdentityCache();
    symlinksSupported = true;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-symlink-trust-'));

    // <tmp>/real/{project, project_worktrees/wt}, reached via <tmp>/link.
    const realRoot = path.join(tmpRoot, 'real');
    realProject = path.join(realRoot, 'project');
    const realWorktree = path.join(realRoot, 'project_worktrees', 'wt');
    const registrationDir = path.join(realProject, '.git', 'worktrees', 'wt');
    fs.mkdirSync(registrationDir, { recursive: true });
    fs.mkdirSync(realWorktree, { recursive: true });
    fs.writeFileSync(path.join(realWorktree, '.git'), `gitdir: ${registrationDir}\n`);
    fs.writeFileSync(path.join(registrationDir, 'gitdir'), `${path.join(realWorktree, '.git')}\n`);

    const linkRoot = path.join(tmpRoot, 'link');
    try {
      fs.symlinkSync(realRoot, linkRoot, 'junction');
    } catch {
      // Symlink creation needs elevated privileges in some CI sandboxes.
      symlinksSupported = false;
    }
    openedProject = path.join(linkRoot, 'project');
    openedWorktree = path.join(linkRoot, 'project_worktrees', 'wt');
  });

  afterEach(() => {
    clearWorktreeIdentityCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('a worktree inherits the mode stored under the un-resolved (symlinked) project path', () => {
    if (!symlinksSupported) return;
    store.set(openedProject, { permissionMode: 'allow-all' });

    expect(service.getPermissionMode(openedWorktree)).toBe('allow-all');
    expect(service.isWorkspaceTrusted(openedWorktree)).toBe(true);
  });

  it('a project opened through the symlink inherits a mode stored under its real path', () => {
    // The reverse spelling: trust granted from inside a worktree is written
    // under the realpath'd parent, and must be visible from the opened project.
    if (!symlinksSupported) return;
    store.set(fs.realpathSync.native(realProject), { permissionMode: 'bypass-all' });

    expect(service.getPermissionMode(openedProject)).toBe('bypass-all');
  });

  it('does not invent trust when neither spelling of the project is trusted', () => {
    if (!symlinksSupported) return;
    expect(service.getPermissionMode(openedWorktree)).toBe(null);
    expect(service.isWorkspaceTrusted(openedProject)).toBe(false);
  });
});

describe('PermissionService automatic default trust (plan section 4)', () => {
  let tmpRoot: string;
  const service = PermissionService.getInstance();

  beforeEach(() => {
    store.clear();
    delete process.env.NIMBALYST_PERMISSION_MODE;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-default-trust-'));
    fs.mkdirSync(path.join(tmpRoot, '.git'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('sets Agent-verified, marked as the default, on a never-configured folder', () => {
    expect(service.applyDefaultTrust(tmpRoot)).toBe('applied');
    expect(store.get(tmpRoot)).toEqual({ permissionMode: 'bypass-all', allowAllUsesClassifier: true, trustSource: 'default' });
    expect(service.getTrustState(tmpRoot)).toMatchObject({ permissionMode: 'bypass-all', trustSource: 'default', neverConfigured: false });
  });

  it('never re-trusts a folder the user untrusted (stored null is not "never configured")', () => {
    store.set(tmpRoot, { permissionMode: 'bypass-all', allowAllUsesClassifier: true });
    service.revokeWorkspaceTrust(tmpRoot);
    expect(store.get(tmpRoot)?.permissionMode).toBeNull();

    expect(service.applyDefaultTrust(tmpRoot)).toBe('configured');
    expect(store.get(tmpRoot)?.permissionMode).toBeNull();
    expect(service.getTrustState(tmpRoot)).toMatchObject({ permissionMode: null, neverConfigured: false, trustSource: 'user' });
  });

  it.each(['.mcp.json', path.join('.claude', 'settings.json'), path.join('.claude', 'settings.local.json')])(
    'does not apply the default to a folder with its own configuration (%s)',
    (file) => {
      fs.mkdirSync(path.join(tmpRoot, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, file), '{}');
      expect(service.applyDefaultTrust(tmpRoot)).toBe('own-configuration');
      expect(store.has(tmpRoot)).toBe(false);
      expect(service.getTrustState(tmpRoot)).toMatchObject({ permissionMode: null, neverConfigured: true, hasOwnConfiguration: true });
    },
  );

  it('leaves an explicit user choice exactly as it was', () => {
    store.set(tmpRoot, { permissionMode: 'ask', allowAllUsesClassifier: false });
    expect(service.applyDefaultTrust(tmpRoot)).toBe('configured');
    expect(store.get(tmpRoot)).toEqual({ permissionMode: 'ask', allowAllUsesClassifier: false });
    expect(service.getTrustState(tmpRoot).trustSource).toBe('user');
  });

  it('turns a default-sourced record into a user choice when the user picks a mode', () => {
    service.applyDefaultTrust(tmpRoot);
    service.setPermissionMode(tmpRoot, 'bypass-all');
    service.setAllowAllUsesClassifier(tmpRoot, true);
    expect(service.getTrustState(tmpRoot)).toMatchObject({ permissionMode: 'bypass-all', trustSource: 'user' });
  });

  it('does not touch a subfolder of a project the user already trusted', () => {
    store.set(tmpRoot, { permissionMode: 'allow-all' });
    const sub = path.join(tmpRoot, 'src');
    fs.mkdirSync(sub);
    expect(service.applyDefaultTrust(sub)).toBe('configured');
    expect(store.has(sub)).toBe(false);
  });

  it('P1: the default-applied notice is pending until handled, and handled survives later reads', () => {
    service.applyDefaultTrust(tmpRoot);
    expect(service.getTrustState(tmpRoot).defaultNoticePending).toBe(true);
    // A second open answers 'configured' but the notice is still owed.
    expect(service.applyDefaultTrust(tmpRoot)).toBe('configured');
    expect(service.getTrustState(tmpRoot).defaultNoticePending).toBe(true);

    service.markDefaultTrustNoticeHandled(tmpRoot);
    expect(store.get(tmpRoot)).toMatchObject({ permissionMode: 'bypass-all', trustSource: 'default', defaultNoticeHandled: true });
    expect(service.getTrustState(tmpRoot)).toMatchObject({ trustSource: 'default', defaultNoticePending: false });
  });

  it('P1: marking the notice handled never touches a user choice', () => {
    store.set(tmpRoot, { permissionMode: 'ask', allowAllUsesClassifier: false });
    service.markDefaultTrustNoticeHandled(tmpRoot);
    expect(store.get(tmpRoot)).toEqual({ permissionMode: 'ask', allowAllUsesClassifier: false });
    expect(service.getTrustState(tmpRoot).defaultNoticePending).toBe(false);
  });

  it('writes nothing under the E2E permission override', () => {
    process.env.NIMBALYST_PERMISSION_MODE = 'allow-all';
    expect(service.applyDefaultTrust(tmpRoot)).toBe('test-override');
    expect(store.has(tmpRoot)).toBe(false);
  });
});
