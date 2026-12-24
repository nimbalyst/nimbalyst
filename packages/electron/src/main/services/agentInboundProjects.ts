/**
 * One user-selected orchestration project, with explicit delegation targets.
 * Only Settings IPC writes this local configuration; no agent tool does.
 * Legacy peer grants do not designate an orchestration project.
 */
import * as path from 'path';
import { getStoredProjectOrchestration, saveProjectOrchestration } from '../utils/store';
import { resolveCallerWorkspaceId, sameWorkspaceIdentity } from '../utils/workspaceIdentity';

export function getProjectOrchestration(): { project: string | null; targets: string[] } {
  return getStoredProjectOrchestration();
}

export async function setOrchestrationProject(project: string | null): Promise<void> {
  if (project !== null && (typeof project !== 'string' || !path.isAbsolute(project))) {
    throw new Error('The orchestration project must be an absolute path');
  }
  const canonical = project === null ? null : resolveCallerWorkspaceId(project);
  const current = getProjectOrchestration();
  if (canonical && current.project && sameWorkspaceIdentity(canonical, current.project)) return;
  // Choosing a different hub never carries over the previous hub's authority.
  saveProjectOrchestration({ project: canonical, targets: [] });
}

export async function getInboundProjects(workspacePath: string): Promise<string[]> {
  const { project, targets } = getProjectOrchestration();
  return project && targets.some(target => sameWorkspaceIdentity(target, workspacePath)) ? [project] : [];
}

export async function addInboundProject(workspacePath: string, askingProject: string): Promise<void> {
  if (!path.isAbsolute(askingProject) || !path.isAbsolute(workspacePath)) throw new Error('Project paths must be absolute');
  const target = resolveCallerWorkspaceId(workspacePath);
  if (sameWorkspaceIdentity(target, askingProject)) throw new Error('A project does not need permission to delegate to itself');
  const config = getProjectOrchestration();
  if (!config.project || !sameWorkspaceIdentity(config.project, askingProject)) {
    throw new Error('Only the selected orchestration project can delegate tasks');
  }
  if (config.targets.some(entry => sameWorkspaceIdentity(entry, target))) return;
  saveProjectOrchestration({ ...config, targets: [...config.targets, target] });
}

export async function removeInboundProject(workspacePath: string, askingProject: string): Promise<void> {
  const config = getProjectOrchestration();
  if (!config.project || !sameWorkspaceIdentity(config.project, askingProject)) return;
  saveProjectOrchestration({ ...config, targets: config.targets.filter(entry => !sameWorkspaceIdentity(entry, workspacePath)) });
}

export async function clearInboundProjects(workspacePath: string): Promise<void> {
  const config = getProjectOrchestration();
  if (config.project && sameWorkspaceIdentity(config.project, workspacePath)) {
    saveProjectOrchestration({ project: null, targets: [] });
  } else if (config.project) {
    await removeInboundProject(workspacePath, config.project);
  }
}

/** `askingProject` may be any spelling of the project, or one of its worktrees. */
export async function isInboundProjectAllowed(workspacePath: string, askingProject: string): Promise<boolean> {
  return (await getInboundProjects(workspacePath)).some(entry => sameWorkspaceIdentity(entry, askingProject));
}

/** Rechecked for every task, follow-up and final report. */
export function listProjectsAcceptingFrom(askingProject: string): string[] {
  const { project, targets } = getProjectOrchestration();
  return project && sameWorkspaceIdentity(project, askingProject) ? [...targets] : [];
}

/** Project moves include nested project paths and can roll back all settings. */
export function moveProjectOrchestration(oldPath: string, newPath: string): () => void {
  const before = getProjectOrchestration();
  const moved = (value: string): string => {
    const relative = path.relative(oldPath, value);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      ? path.join(newPath, relative) : value;
  };
  const after = { project: before.project ? moved(before.project) : null, targets: before.targets.map(moved) };
  if (after.project === before.project && after.targets.every((p, i) => p === before.targets[i])) return () => {};
  saveProjectOrchestration(after);
  return () => saveProjectOrchestration(before);
}
