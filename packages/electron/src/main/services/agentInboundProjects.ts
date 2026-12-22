/**
 * The projects whose agents may ask this one (ask_project).
 *
 * Stored on the receiving project, beside its trust record but not inside it:
 * the trust setters rebuild `agentPermissions` from known fields. Only the
 * Project Permissions panel writes the list; no agent tool may. An entry covers
 * one direction, and has no effect while the receiving project is untrusted.
 */
import * as path from 'path';
import { getWorkspaceStateField, getWorkspacePathsWithInboundProjects, updateWorkspaceState } from '../utils/store';
import { resolveCallerWorkspaceId, sameWorkspaceIdentity } from '../utils/workspaceIdentity';
import { resolveWorkspacePathForPermissions } from './PermissionService';

function read(projectPath: string): string[] {
  const stored: unknown = getWorkspaceStateField(projectPath, 'agentInboundProjects');
  return Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === 'string' && entry !== '') : [];
}

const includes = (list: string[], projectPath: string) => list.some((entry) => sameWorkspaceIdentity(entry, projectPath));

export async function getInboundProjects(workspacePath: string): Promise<string[]> {
  return read(await resolveWorkspacePathForPermissions(workspacePath));
}

export async function addInboundProject(workspacePath: string, askingProject: string): Promise<void> {
  if (!path.isAbsolute(askingProject)) throw new Error('The asking project must be an absolute path');
  const target = await resolveWorkspacePathForPermissions(workspacePath);
  if (sameWorkspaceIdentity(target, askingProject)) throw new Error('A project does not need permission to ask itself');
  const current = read(target);
  if (includes(current, askingProject)) return;
  updateWorkspaceState(target, (state) => {
    state.agentInboundProjects = [...current, resolveCallerWorkspaceId(askingProject)];
  });
}

export async function removeInboundProject(workspacePath: string, askingProject: string): Promise<void> {
  const target = await resolveWorkspacePathForPermissions(workspacePath);
  const remaining = read(target).filter((entry) => !sameWorkspaceIdentity(entry, askingProject));
  updateWorkspaceState(target, (state) => { state.agentInboundProjects = remaining; });
}

export async function clearInboundProjects(workspacePath: string): Promise<void> {
  const target = await resolveWorkspacePathForPermissions(workspacePath);
  if (read(target).length > 0) updateWorkspaceState(target, (state) => { state.agentInboundProjects = []; });
}

/** `askingProject` may be any spelling of the project, or one of its worktrees. */
export async function isInboundProjectAllowed(workspacePath: string, askingProject: string): Promise<boolean> {
  return includes(await getInboundProjects(workspacePath), askingProject);
}

/** Every project that lists `askingProject`, trusted or not. */
export function listProjectsAcceptingFrom(askingProject: string): string[] {
  return getWorkspacePathsWithInboundProjects().filter((projectPath) => includes(read(projectPath), askingProject));
}
