// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { isProjectSynced, isProjectSyncOn, resolveProjectSyncMode } from '../sync/projectSyncMode';

const worktreeToProject = (path: string) => path.replace(/_worktrees\/[^/]+$/, '');

describe('projectSyncMode', () => {
  it('treats a config written before the mode existed as selected', () => {
    const legacy = { enabledProjects: ['/work/a'] };
    expect(resolveProjectSyncMode(legacy)).toBe('selected');
    expect(isProjectSynced(legacy, '/work/a')).toBe(true);
    expect(isProjectSynced(legacy, '/work/b')).toBe(false);
  });

  it('keeps sync off for a selected config with no projects and for no config', () => {
    expect(isProjectSyncOn({ enabledProjects: [] })).toBe(false);
    expect(isProjectSyncOn(null)).toBe(false);
    expect(isProjectSynced(null, '/work/a')).toBe(false);
  });

  it('covers every project in all mode, including one never listed, while the selected list is empty', () => {
    const all = { projectMode: 'all' as const, enabledProjects: [] };
    expect(isProjectSyncOn(all)).toBe(true);
    expect(isProjectSynced(all, '/work/opened-later')).toBe(true);
  });

  it('leaves out an excluded project in all mode and ignores the exclusions in selected mode', () => {
    const scope = { enabledProjects: ['/work/a'], excludedProjects: ['/work/a', '/work/b'] };
    expect(isProjectSynced({ ...scope, projectMode: 'all' }, '/work/a')).toBe(false);
    expect(isProjectSynced({ ...scope, projectMode: 'all' }, '/work/c')).toBe(true);
    expect(isProjectSynced({ ...scope, projectMode: 'selected' }, '/work/a')).toBe(true);
    expect(isProjectSynced({ ...scope, projectMode: 'selected' }, '/work/b')).toBe(false);
  });

  it('applies the parent project choice to a worktree path in both modes', () => {
    const worktree = '/work/a_worktrees/fix-1';
    expect(isProjectSynced({ enabledProjects: ['/work/a'] }, worktree, worktreeToProject)).toBe(true);
    expect(isProjectSynced({ projectMode: 'all', excludedProjects: ['/work/a'] }, worktree, worktreeToProject)).toBe(false);
  });

  it('does not resolve a path when there is nothing it could match', () => {
    const resolve = vi.fn(worktreeToProject);
    expect(isProjectSynced({ projectMode: 'all' }, '/work/a_worktrees/x', resolve)).toBe(true);
    expect(isProjectSynced({ enabledProjects: ['/work/a'] }, '/work/a', resolve)).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
  });
});
