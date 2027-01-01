import { sessionListMetadata } from '../atoms/sessionListMetadata';
import { sessionTreeRootId } from '../../components/AgenticCoding/sessionTreeModel';
import { sessionArchiveSubtreeIds } from '../../components/AgenticCoding/sessionArchiveSelection';
import {selectedMachineAtom, machineSessionSelectionsAtom} from '../atoms/remoteMachines';
/**
 * Action atoms for SessionHistory.
 *
 * The SessionHistory component used to take ~13 callback props from
 * `AgentMode`. Every render of `AgentMode` produced fresh function
 * identities for those props, which forced `SessionHistory` to re-render
 * even when nothing it actually displays had changed. The component
 * compensated with a hand-rolled `React.memo` equality comparator at the
 * bottom of the file, but that is exactly the "if you need React.memo you
 * have the wrong architecture" smell from packages/electron/CLAUDE.md.
 *
 * This file replaces those callbacks with write-only Jotai action atoms.
 * The setter returned by `useSetAtom(actionAtom)` is identity-stable across
 * renders, so consumers can call them without forcing parent re-renders.
 *
 * Each action atom reads the workspace path, registry, etc. via `get(...)`
 * instead of closing over React state — so the action implementations no
 * longer change identity when component state changes either.
 */

import { atom, type Getter, type Setter } from 'jotai';
import { atomFamily } from '../debug/atomFamilyRegistry';
import { resolveProviderFromModel } from '../../utils/modelUtils';
import type { SessionLaunchSource } from '../../../shared/analytics/sessionLaunch';
import type { TranscriptViewMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptProjector';
import { errorNotificationService } from '../../services/ErrorNotificationService';
import { saveSessionArchived } from '../../utils/saveSessionArchived';
import {
  store,
  addSessionFullAtom,
  updateSessionStoreAtom,
  removeSessionFullAtom,
  refreshSessionListAtom,
  sessionRegistryAtom,
  sessionStoreAtom,
  setSelectedWorkstreamAtom,
  selectedWorkstreamAtom,
  viewedWorkstreamAtom,
  setSessionDraftInputAtom,
  loadSessionChildrenAtom,
  setActiveSessionInWorkstreamAtom,
  markSessionReadAtom,
  type SessionMeta,
} from '../index';
import { activeWorkspacePathAtom } from '../atoms/openProjects';
import { forgetDeletedSessionsInManualOrderAtom } from '../atoms/agentMode';
import {
  refreshSessionCountsAtom,
  sessionListLoadedWorkspaceAtom,
  sessionListWorkspaceAtom,
} from '../atoms/sessions';
import { openSessionInOwningProject } from './sessionNotificationNavigation';
import { activeFileRepoPathAtom } from '../atoms/workspaceRepos';
import { defaultAgentModelAtom, worktreesFeatureAvailableAtom, alphaFeatureEnabledAtom } from '../atoms/appSettings';
import {
  workstreamStateAtom,
  setWorkstreamActiveChildAtom,
  setWorktreeActiveSessionAtom,
} from '../atoms/workstreamState';
import type { WorktreeCreateResult, SessionCreateResult } from '../../../shared/ipc/types';
import type { WorktreeNameSource } from '../../../shared/worktreeBranchNaming';

// ============================================================
// Signal / state atoms that replace pass-through props
// ============================================================

/**
 * Tracks the most recently renamed session. SessionHistory uses this to
 * patch its internal `workstreamChildrenCache` (which holds a denormalized
 * SessionItem copy that does NOT auto-update from `sessionRegistryAtom`).
 *
 * `revision` is bumped on each rename so SessionHistory's useEffect re-fires
 * even when the same session is renamed twice with the same `id+title`.
 */
export const recentlyRenamedSessionAtom = atom<{ id: string; title: string; revision: number } | null>(null);

/**
 * Counter-style signal: SessionHistory writes (increments) when the user
 * clicks the quick-search button (Cmd+L). The owner of the actual dialog
 * (App.tsx) subscribes and opens the dialog. Used instead of an
 * `onOpenQuickSearch` callback prop chain (App -> AgentMode -> SessionHistory).
 */
export const sessionQuickOpenRequestedAtom = atom<number>(0);

/**
 * Open state for the New Blitz dialog. The dialog component itself lives in
 * AgentMode (it needs the BlitzDialog mount point); SessionHistory only
 * triggers it via an action atom.
 */
export const blitzDialogOpenAtom = atom<boolean>(false);

/**
 * Per-workspace git-repo flag, `undefined` until the IPC answers. Populated
 * by `useGitRepoProbe`, which every consumer mounts for itself; consumed by
 * SessionHistory and the New Worktree / New Blitz action atoms to gate
 * worktree creation.
 *
 * Gate on an explicit `false`. A falsy check cannot tell "not a repository"
 * apart from "nobody has asked yet", which is how the worktree actions used
 * to end up permanently disabled inside a repository.
 */
export const isGitRepoAtom = atomFamily((_workspacePath: string) => atom<boolean | undefined>(undefined));

export interface CreateNewWorktreeSessionOptions {
  baseBranch?: string;
  name?: string;
  /** `'user'` when the user typed or edited `name`; see `worktree:create` */
  nameSource?: WorktreeNameSource;
  initialDraft?: string;
}

export interface CreateNewSessionOptions {
  initialDraft?: string;
  sessionId?: string;
  model?: string;
  metadata?: Record<string, unknown>;
  mode?: 'agent' | 'planning';
  /** Session title. Defaults to 'New Session'. */
  title?: string;
  /** Select the new session in Agent mode. Defaults to true for existing callers. */
  selectSession?: boolean;
  /**
   * Which surface asked for this session, for `create_ai_session` analytics.
   * Optional: a caller that omits it is reported as `unknown` rather than being
   * guessed at, because a wrong attribution is worse than a missing one here.
   */
  launchSource?: SessionLaunchSource;
  /**
   * Create the session inside the selected workstream when the selection is in
   * one. Only the user's own "new session" commands set this; launches from
   * trackers, PRs or canvases stay at top level.
   */
  intoSelectedWorkstream?: boolean;
}

/**
 * The workstream container the current selection sits in, if the user can see
 * it as a row. A legacy wrapper merged into its only session is invisible, so a
 * new session must not land in it and make it reappear.
 */
export function selectedWorkstreamContainerId(get: Getter, workspacePath: string): string | null {
  // The workstream on screen: none while a remote host session is shown, so a
  // new session never lands in the hidden local workstream.
  const selection = get(viewedWorkstreamAtom(workspacePath));
  if (!selection) return null;
  const registry = get(sessionRegistryAtom);
  const rootId = sessionTreeRootId(selection.id, registry);
  const root = registry.get(rootId);
  if (!root || root.sessionType !== 'workstream' || root.isArchived) return null;
  let children = 0;
  for (const row of registry.values()) if (row.parentSessionId === rootId) children++;
  return root.userWorkstream || children !== 1 ? rootId : null;
}

// ============================================================
// Internal helpers — shared logic between several action atoms
// ============================================================

function getWorkspacePath(get: (a: any) => any): string | null {
  return get(activeWorkspacePathAtom);
}

/** The project a session belongs to, or null when it cannot be read. */
async function owningWorkspacePath(sessionId: string): Promise<string | null> {
  try {
    const result = await window.electronAPI.invoke('sessions:get', sessionId) as
      { success?: boolean; session?: { workspacePath?: string | null } | null } | null;
    return result?.session?.workspacePath?.trim() || null;
  } catch (error) {
    console.error('[sessionHistoryActions] Failed to resolve the project of session', sessionId, error);
    return null;
  }
}

/**
 * Open a session by id: resolves whether it's a child, root session,
 * worktree, or workstream and updates `selectedWorkstreamAtom` accordingly.
 *
 * Exported as an action atom because branchSessionActionAtom needs to call
 * it after creating a fork, and the imperative AgentMode ref API exposes
 * it to App.tsx.
 */
export const openSessionInTabActionAtom = atom(null, async (get, set, sessionId: string) => {
  const workspacePath = getWorkspacePath(get);
  if (!workspacePath || typeof window === 'undefined' || !window.electronAPI) return;

  try {
    const result = await window.electronAPI.invoke('sessions:list', workspacePath, { includeArchived: false, includeUncommittedCounts: false });
    if (!result.success) throw new Error('Failed to load session list');

    // Callers name only a session id (a session chip, a comment's agent link,
    // a quick-open pick made before the rail switched). A session from another
    // rail project opens in that project, never under the active one.
    if (!result.sessions.some((row: { id: string }) => row.id === sessionId)) {
      const owner = await owningWorkspacePath(sessionId);
      if (owner && owner !== workspacePath) {
        await openSessionInOwningProject({ sessionId, workspacePath: owner, sourceLabel: '' });
        return;
      }
    }

    // `selectSessionActionAtom` selects under the active project. If the user
    // switched projects while the lookups above ran, selecting now would put
    // this project's session into the other one.
    if (get(activeWorkspacePathAtom) !== workspacePath) return;

    const registry = new Map(get(sessionRegistryAtom));
    for (const row of result.sessions) {
      const metadata = sessionListMetadata(row, workspacePath);
      // This list skipped the Git query, so its rows carry no counts. Keep the
      // badge already shown instead of zeroing it; the refresh below corrects it.
      if (!metadata.remoteHostDeviceId) metadata.uncommittedCount = registry.get(row.id)?.uncommittedCount ?? 0;
      registry.set(row.id, metadata);
    }
    set(sessionRegistryAtom, registry);
    void set(refreshSessionCountsAtom, workspacePath);
    await set(selectSessionActionAtom, sessionId);
  } catch (error) {
    console.error('[sessionHistoryActions] Failed to open session:', error);
    set(setSelectedWorkstreamAtom, {
      workspacePath,
      selection: { type: 'session', id: sessionId },
    });
  }
});

// ============================================================
// Action atoms — these replace the callback props
// ============================================================

/**
 * The tree root a selection opens at. A meta agent renders its own
 * orchestration view rather than its tree's transcript tabs, so a session
 * below a meta agent opens at the subtree directly beneath the nearest one
 * (#1906). Meta agents may nest, so the nearest, not the outermost, decides.
 */
function selectionRootId(sessionId: string, registry: Map<string, SessionMeta>): string {
  const rootId = sessionTreeRootId(sessionId, registry);
  const visited = new Set<string>();
  let current = sessionId;
  while (current !== rootId && !visited.has(current)) {
    visited.add(current);
    const parentId = registry.get(current)?.parentSessionId;
    if (!parentId) break;
    if (registry.get(parentId)?.agentRole === 'meta-agent') return current;
    current = parentId;
  }
  return rootId;
}

async function openUnderRoot(set: Setter, workspacePath: string, childSessionId: string, rootId: string) {
  await set(loadSessionChildrenAtom, { parentSessionId: rootId, workspacePath });
  set(setActiveSessionInWorkstreamAtom, { workstreamId: rootId, sessionId: childSessionId });
  set(setSelectedWorkstreamAtom, {
    workspacePath,
    selection: { type: 'workstream', id: rootId },
  });
}

async function openSession(get: Getter, set: Setter, sessionId: string) {
  const workspacePath = getWorkspacePath(get);
  if (!workspacePath) return;

  const registry = get(sessionRegistryAtom);
  const sessionMeta = registry.get(sessionId);
  const host = sessionMeta?.remoteHostDeviceId ?? "";
  set(selectedMachineAtom(workspacePath), host);
  set(machineSessionSelectionsAtom(workspacePath), previous => ({...previous, [host]: sessionId}));

  if (sessionMeta?.worktreeId) {
    set(setWorktreeActiveSessionAtom, { worktreeId: sessionMeta.worktreeId, sessionId });
    if (!(sessionMeta.childCount ?? 0)) set(workstreamStateAtom(sessionId), {type: 'worktree', worktreeId: sessionMeta.worktreeId});
  }
  const rootId = selectionRootId(sessionId, registry);
  if (rootId !== sessionId) {
    await openUnderRoot(set, workspacePath, sessionId, rootId);
    return;
  }
  if ((sessionMeta?.childCount ?? 0) > 0 && sessionMeta?.sessionType !== 'blitz') {
    await set(loadSessionChildrenAtom, { parentSessionId: sessionId, workspacePath });
    if (sessionMeta?.sessionType !== 'workstream') set(setActiveSessionInWorkstreamAtom, {workstreamId: sessionId, sessionId});
  }

  const state = get(workstreamStateAtom(sessionId));
  // A workstream container is never a transcript, even with no sessions in it yet.
  const type = sessionMeta?.sessionType === 'workstream' ? 'workstream'
    : state.type === 'worktree' ? 'worktree'
    : state.type === 'workstream' ? 'workstream'
    : 'session';

  const sessionData = get(sessionStoreAtom(sessionId));
  if (sessionData?.worktreeId) {
    set(setWorktreeActiveSessionAtom, {
      worktreeId: sessionData.worktreeId,
      sessionId,
    });
  }

  set(setSelectedWorkstreamAtom, {
    workspacePath,
    selection: { type, id: sessionId },
  });
}

/**
 * Select a child session within a workstream or worktree.
 */
export const selectChildSessionActionAtom = atom(
  null,
  async (get, set, payload: { childSessionId: string; parentId: string; parentType: 'workstream' | 'worktree' }) => {
    const { childSessionId, parentType } = payload;
    const registry = get(sessionRegistryAtom);
    const parentId = parentType === 'workstream' ? sessionTreeRootId(payload.parentId, registry) : payload.parentId;
    // Under a meta agent the child opens at its own selection root, not the tree root.
    if (parentType === 'workstream' && selectionRootId(childSessionId, registry) !== parentId) {
      await openSession(get, set, childSessionId);
      return;
    }
    const workspacePath = getWorkspacePath(get);
    if (!workspacePath) return;

    if (parentType === 'worktree') {
      set(setWorktreeActiveSessionAtom, { worktreeId: parentId, sessionId: childSessionId });
      set(setActiveSessionInWorkstreamAtom, { workstreamId: parentId, sessionId: childSessionId });
      set(setSelectedWorkstreamAtom, {
        workspacePath,
        selection: { type: 'session', id: childSessionId },
      });
    } else {
      await openUnderRoot(set, workspacePath, childSessionId, parentId);
    }
  },
);

/**
 * Select a root session (or redirect to its parent workstream for non-worktree children).
 */
export const selectSessionActionAtom = atom(null, (get, set, sessionId: string) => openSession(get, set, sessionId));

/**
 * Delete a session via IPC and clear selection if it was selected.
 */
export const deleteSessionActionAtom = atom(null, async (get, set, sessionId: string) => {
  const workspacePath = getWorkspacePath(get);
  if (!workspacePath || typeof window === 'undefined' || !window.electronAPI) return;

  try {
    const result = await window.electronAPI.invoke('sessions:delete', sessionId);
    if (result.success) {
      set(removeSessionFullAtom, sessionId);
      // A deleted session never comes back, so its place in the manual order goes too (#2028).
      // The workspace is the one the delete started in; the user may have switched since.
      void set(forgetDeletedSessionsInManualOrderAtom, [sessionId], workspacePath);
      const selected = get(selectedWorkstreamAtom(workspacePath));
      if (selected?.id === sessionId) {
        set(setSelectedWorkstreamAtom, { workspacePath, selection: null });
      }
    } else {
      console.error('[sessionHistoryActions] Failed to delete session:', result.error);
      errorNotificationService.showError('Failed to delete session', result.error || 'Unknown error');
    }
  } catch (err) {
    console.error('[sessionHistoryActions] Error deleting session:', err);
    errorNotificationService.showError('Failed to delete session', String(err));
  }
});

/**
 * Archive a session via IPC and clear selection if it was selected.
 * Shows an error when the archive is not saved. Returns the ids that were
 * archived (the session and everything under it), or an empty list on failure.
 */
export const archiveSessionActionAtom = atom(null, async (get, set, sessionId: string): Promise<string[]> => {
  const workspacePath = getWorkspacePath(get);
  if (!workspacePath || typeof window === 'undefined' || !window.electronAPI) return [];

  if (!(await saveSessionArchived(sessionId, true))) return [];

  const archivedIds = sessionArchiveSubtreeIds(get(sessionRegistryAtom), [sessionId]);
  archivedIds.forEach(id => set(updateSessionStoreAtom, { sessionId: id, updates: { isArchived: true } }));
  const selected = get(selectedWorkstreamAtom(workspacePath));
  if (selected && archivedIds.includes(selected.id)) {
    set(setSelectedWorkstreamAtom, { workspacePath, selection: null });
  }
  return archivedIds;
});

/**
 * Clear the workstream selection when it points at a session that was just
 * archived. The caller has already saved the archive; this only tidies the UI.
 */
export const deselectArchivedSessionActionAtom = atom(null, (get, set, sessionId: string) => {
  const workspacePath = getWorkspacePath(get);
  if (!workspacePath) return;
  if (get(selectedWorkstreamAtom(workspacePath))?.id === sessionId) {
    set(setSelectedWorkstreamAtom, { workspacePath, selection: null });
  }
});

/**
 * Rename a session via IPC, update the store, and broadcast a "recently
 * renamed" signal so SessionHistory's `workstreamChildrenCache` can patch
 * the cached SessionItem copy.
 */
export const renameSessionActionAtom = atom(
  null,
  async (get, set, payload: { sessionId: string; newName: string }) => {
    const { sessionId, newName } = payload;
    if (typeof window === 'undefined' || !window.electronAPI) return;

    try {
      const result = await window.electronAPI.invoke('sessions:update-metadata', sessionId, { title: newName });
      if (result.success) {
        set(updateSessionStoreAtom, {
          sessionId,
          updates: { title: newName, updatedAt: Date.now() },
        });
        const prev = get(recentlyRenamedSessionAtom);
        set(recentlyRenamedSessionAtom, {
          id: sessionId,
          title: newName,
          revision: (prev?.revision ?? 0) + 1,
        });
      } else {
        console.error('[sessionHistoryActions] Failed to rename session:', result.error);
      }
    } catch (err) {
      console.error('[sessionHistoryActions] Error renaming session:', err);
    }
  },
);

/**
 * Branch a session: create a fork at the current message and open the new branch.
 */
export const branchSessionActionAtom = atom(null, async (get, set, sessionId: string) => {
  const workspacePath = getWorkspacePath(get);
  if (!workspacePath || typeof window === 'undefined' || !window.electronAPI) return;

  try {
    const result = await window.electronAPI.invoke('sessions:branch', {
      parentSessionId: sessionId,
      workspacePath,
    });

    if (result.success && result.session) {
      set(refreshSessionListAtom);
      await set(openSessionInTabActionAtom, result.session.id);
    } else {
      console.error('[sessionHistoryActions] Failed to branch session:', result.error);
      errorNotificationService.showError('Failed to branch conversation', result.error || 'Unknown error');
    }
  } catch (err) {
    console.error('[sessionHistoryActions] Error branching session:', err);
    errorNotificationService.showError('Failed to branch conversation', String(err));
  }
});

/**
 * "Fork from here" on a user message (#2117): a new session whose history ends
 * just before `message`, opened with the message's text in its composer to
 * edit and send. `sessionId` is the session showing the message; a row read
 * from an ancestor into a fork forks that ancestor at that row.
 */
/** Forks in flight, by source session and message row: a double click makes one fork (#2117). */
const forksInFlight = new Set<string>();

export const forkSessionFromMessageActionAtom = atom(
  null,
  async (get, set, { sessionId, message }: {
    sessionId: string;
    message: Pick<TranscriptViewMessage, 'rawMessageId' | 'inheritedFrom' | 'text'>;
  }) => {
    const workspacePath = getWorkspacePath(get);
    if (!workspacePath || typeof window === 'undefined' || !window.electronAPI) return;
    if (message.rawMessageId == null) {
      errorNotificationService.showError('Could not fork from this message', 'This message has not been saved yet.');
      return;
    }
    const inFlightKey = `${message.inheritedFrom ?? sessionId}\u0000${message.rawMessageId}`;
    if (forksInFlight.has(inFlightKey)) return;
    forksInFlight.add(inFlightKey);

    try {
      const result = await window.electronAPI.invoke('sessions:branch', {
        parentSessionId: message.inheritedFrom ?? sessionId,
        branchPointMessageId: message.rawMessageId,
        workspacePath,
      });

      if (result.success && result.session) {
        // Set (and persist) the draft before the tab mounts so hydration keeps it.
        await set(setSessionDraftInputAtom, {
          sessionId: result.session.id,
          draftInput: message.text ?? '',
          workspacePath,
          persist: true,
        });
        set(refreshSessionListAtom);
        await set(openSessionInTabActionAtom, result.session.id);
      } else {
        console.error('[sessionHistoryActions] Failed to fork from message:', result.error);
        errorNotificationService.showError('Could not fork from this message', result.error || 'Unknown error');
      }
    } catch (err) {
      console.error('[sessionHistoryActions] Error forking from message:', err);
      errorNotificationService.showError('Could not fork from this message', String(err));
    } finally {
      forksInFlight.delete(inFlightKey);
    }
  },
);

/**
 * Create a new (non-worktree) session.
 *
 * Returns the new session id (or undefined). The legacy string argument is
 * treated as an initial draft; callers that need to reserve a session id or
 * choose a model before creation can pass CreateNewSessionOptions.
 */
export const createNewSessionActionAtom = atom(
  null,
  async (
    get,
    set,
    input?: string | CreateNewSessionOptions,
  ): Promise<string | undefined> => {
    const workspacePath = getWorkspacePath(get);
    if (!workspacePath || typeof window === 'undefined' || !window.electronAPI) return undefined;

    const options: CreateNewSessionOptions = typeof input === 'string'
      ? { initialDraft: input }
      : input ?? {};
    const model = options.model ?? get(defaultAgentModelAtom);
    const title = options.title ?? 'New Session';
    const host = get(selectedMachineAtom(workspacePath));
    if (host) {
      try {
      const id = await window.electronAPI.invoke('ai:createRemoteSession', workspacePath, host, {model: options.model ?? (model?.startsWith('claude-code:') ? model : undefined)});
      if (options.initialDraft) await window.electronAPI.invoke('ai:saveRemoteDraft', id, workspacePath, {text: options.initialDraft, attachments: []});
      set(machineSessionSelectionsAtom(workspacePath), previous => ({...previous, [host]: id}));
      if (options.selectSession !== false) window.dispatchEvent(new CustomEvent('open-ai-session', {detail: {sessionId: id, workspacePath}}));
      return id;
      } catch (error) { errorNotificationService.showError("Could not create remote session", String(error)); return undefined; }
    }


    try {
      const sessionId = options.sessionId ?? crypto.randomUUID();
      const provider = resolveProviderFromModel(model);
      // A peer inside the workstream: a parent but no manager, like a moved session.
      const parentSessionId = options.intoSelectedWorkstream ? selectedWorkstreamContainerId(get, workspacePath) : null;
      const result = await window.electronAPI.invoke('sessions:create', {
        session: {
          id: sessionId,
          provider,
          model,
          title,
          mode: options.mode,
          metadata: options.metadata,
          ...(parentSessionId ? { parentSessionId } : {}),
        },
        workspaceId: workspacePath,
        launchSource: options.launchSource,
        // A boolean, never the draft. The prompt text has no business crossing
        // into a payload that feeds an analytics emitter.
        hadPrefilledPrompt: !!options.initialDraft,
      });

      if (result.success && result.id) {
        set(addSessionFullAtom, {
          id: result.id,
          title,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          provider,
          model,
          sessionType: 'session',
          messageCount: 0,
          workspaceId: workspacePath,
          isArchived: false,
          isPinned: false,
          parentSessionId,
          worktreeId: null,
          childCount: 0,
          uncommittedCount: 0,
        });

        if (options.initialDraft) {
          set(setSessionDraftInputAtom, {
            sessionId: result.id,
            draftInput: options.initialDraft,
            workspacePath,
            persist: true,
          });
        }

        if (options.selectSession !== false) {
          if (parentSessionId) await openUnderRoot(set, workspacePath, result.id, parentSessionId);
          else set(setSelectedWorkstreamAtom, {
            workspacePath,
            selection: { type: 'session', id: result.id },
          });
        }

        return result.id;
      }
    } catch (error) {
      console.error('[sessionHistoryActions] Failed to create session:', error);
    }
    return undefined;
  },
);

/** Projects this renderer has already opened a first session for. */
const firstSessionOpenedFor = new Set<string>();

/**
 * Agent mode in a project with no sessions opens a new session, so the first
 * thing a new user sees is the ordinary session view with its composer and
 * tips, not a separate screen. Once per project per window: after the user
 * archives or deletes that session, Agent mode shows its "no session selected"
 * state instead of making another.
 *
 * Does nothing until this project's list has loaded, so a project whose
 * sessions have not arrived yet (or failed to load) never gets a stray one.
 * Returns the new session id, or undefined when nothing was created.
 */
export const openFirstSessionInEmptyProjectActionAtom = atom(
  null,
  async (get, set, workspacePath: string): Promise<string | undefined> => {
    if (getWorkspacePath(get) !== workspacePath) return undefined;
    if (get(sessionListWorkspaceAtom) !== workspacePath) return undefined;
    if (get(sessionListLoadedWorkspaceAtom) !== workspacePath) return undefined;
    if (get(sessionRegistryAtom).size > 0) return undefined;
    if (get(selectedWorkstreamAtom(workspacePath))) return undefined;
    if (firstSessionOpenedFor.has(workspacePath)) return undefined;
    firstSessionOpenedFor.add(workspacePath);
    // The app opened it, not the user: `app_startup` reports initiator `app`,
    // which is what separates this from a session someone asked for.
    return set(createNewSessionActionAtom, { launchSource: 'app_startup' });
  },
);

/**
 * Create a new worktree + session. Gated by `worktreesFeatureAvailableAtom`
 * and the per-workspace `isGitRepoAtom`.
 */
export const createNewWorktreeSessionActionAtom = atom(
  null,
  async (
    get,
    set,
    options?: CreateNewWorktreeSessionOptions,
  ): Promise<string | undefined> => {
    const workspacePath = getWorkspacePath(get);
    if (!workspacePath || typeof window === 'undefined' || !window.electronAPI) return undefined;

    if (get(selectedMachineAtom(workspacePath))) {
      errorNotificationService.showError("Remote worktree unavailable", "Worktrees are not supported by this remote host yet.");
      return undefined;
    }
    if (!get(worktreesFeatureAvailableAtom)) return undefined;
    if (get(isGitRepoAtom(workspacePath)) === false) return undefined;

    const defaultModel = get(defaultAgentModelAtom);

    try {
      // Which root the worktree is branched from. Follows the active file's
      // repo, so a workspace spanning two repos branches the one being worked
      // in; a single-folder project resolves to the workspace itself.
      const sourceFolderPath = get(activeFileRepoPathAtom) ?? undefined;
      const ipcOptions = options?.baseBranch || options?.name || sourceFolderPath
        ? { baseBranch: options?.baseBranch, name: options?.name, nameSource: options?.nameSource, sourceFolderPath }
        : undefined;
      const worktreeResult: WorktreeCreateResult = await window.electronAPI.invoke(
        'worktree:create',
        workspacePath,
        ipcOptions,
      );
      if (!worktreeResult.success || !worktreeResult.worktree) {
        throw new Error(worktreeResult.error || 'Failed to create worktree');
      }

      const worktree = worktreeResult.worktree;
      const sessionId = crypto.randomUUID();
      const provider = resolveProviderFromModel(defaultModel);
      const result: SessionCreateResult = await window.electronAPI.invoke('sessions:create', {
        session: {
          id: sessionId,
          provider,
          model: defaultModel,
          title: `Worktree: ${worktree.name}`,
          worktreeId: worktree.id,
        },
        workspaceId: workspacePath,
        launchSource: 'worktree' satisfies SessionLaunchSource,
      });

      if (result.success && result.id) {
        set(addSessionFullAtom, {
          id: result.id,
          title: `Worktree: ${worktree.name}`,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          provider,
          model: defaultModel,
          sessionType: 'session',
          messageCount: 0,
          workspaceId: workspacePath,
          isArchived: false,
          isPinned: false,
          parentSessionId: null,
          worktreeId: worktree.id,
          childCount: 0,
          uncommittedCount: 0,
        });
        set(workstreamStateAtom(result.id), {
          type: 'worktree',
          worktreeId: worktree.id,
        });
        if (options?.initialDraft) {
          set(setSessionDraftInputAtom, {
            sessionId: result.id,
            draftInput: options.initialDraft,
            workspacePath,
            persist: true,
          });
        }
        set(setSelectedWorkstreamAtom, {
          workspacePath,
          selection: { type: 'worktree', id: result.id },
        });
        return result.id;
      }
    } catch (error) {
      console.error('[sessionHistoryActions] Failed to create worktree session:', error);
      throw error;
    }
    return undefined;
  },
);

/**
 * Internal: create a session inside an existing worktree. Returns the new
 * session id, throws on failure. Used by `addSessionToWorktreeActionAtom`
 * and by AgentMode's plan-mode integration (which still needs a typed
 * return value).
 */
export const createWorktreeSessionCoreActionAtom = atom(
  null,
  async (get, set, worktreeId: string): Promise<string | null> => {
    const workspacePath = getWorkspacePath(get);
    if (!workspacePath || typeof window === 'undefined' || !window.electronAPI) return null;

    const defaultModel = get(defaultAgentModelAtom);
    const worktreeResult = await window.electronAPI.invoke('worktree:get', worktreeId);
    if (!worktreeResult?.worktree) throw new Error('Worktree not found');

    const worktree = worktreeResult.worktree;
    const sessionId = crypto.randomUUID();
    const provider = resolveProviderFromModel(defaultModel);
    const result = await window.electronAPI.invoke('sessions:create', {
      session: {
        id: sessionId,
        provider,
        model: defaultModel,
        title: 'New Session',
        worktreeId: worktree.id,
      },
      workspaceId: workspacePath,
      launchSource: 'worktree' satisfies SessionLaunchSource,
    });

    if (result.success && result.id) {
      set(addSessionFullAtom, {
        id: result.id,
        title: 'New Session',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        provider,
        model: defaultModel,
        sessionType: 'session',
        messageCount: 0,
        workspaceId: workspacePath,
        isArchived: false,
        isPinned: false,
        parentSessionId: null,
        worktreeId: worktree.id,
        childCount: 0,
        uncommittedCount: 0,
      });
      set(workstreamStateAtom(result.id), {
        type: 'worktree',
        worktreeId: worktree.id,
      });
      set(setSelectedWorkstreamAtom, {
        workspacePath,
        selection: { type: 'worktree', id: result.id },
      });
      return result.id;
    }

    throw new Error(result.error || 'Failed to create session');
  },
);

/**
 * Public: add a session to an existing worktree. Swallows errors into a
 * user-visible notification (the SessionHistory kebab menu can't handle
 * thrown promises).
 */
export const addSessionToWorktreeActionAtom = atom(null, async (_get, set, worktreeId: string) => {
  try {
    await set(createWorktreeSessionCoreActionAtom, worktreeId);
  } catch (error) {
    errorNotificationService.showError(
      'Failed to Create Session',
      error instanceof Error ? error.message : 'An unexpected error occurred while adding a session to the worktree.',
      { duration: 5000 },
    );
  }
});

/**
 * Select an existing worktree's session, or create one when the worktree has
 * none yet, then return the selected session id. Used by the PR review
 * "Open in Worktree" flow: opening a PR worktree must land the user on a live
 * session, not the empty agent state. Idempotent — repeated
 * opens of the same worktree reuse its earliest session instead of piling up.
 */
export const openWorktreeSessionActionAtom = atom(
  null,
  async (get, set, worktreeId: string): Promise<string | null> => {
    const workspacePath = getWorkspacePath(get);
    if (!workspacePath) return null;

    const registry = get(sessionRegistryAtom);
    const existing = Array.from(registry.values())
      .filter((s) => s.worktreeId === worktreeId && !s.isArchived)
      .sort((a, b) => a.createdAt - b.createdAt)[0];

    if (existing) {
      set(setSelectedWorkstreamAtom, {
        workspacePath,
        selection: { type: 'worktree', id: existing.id },
      });
      return existing.id;
    }

    return await set(createWorktreeSessionCoreActionAtom, worktreeId);
  },
);

/**
 * Open the New Blitz dialog. Gated by the blitz alpha feature and the
 * per-workspace git-repo flag.
 */
export const openNewBlitzDialogActionAtom = atom(null, (get, set) => {
  const workspacePath = getWorkspacePath(get);
  if (!workspacePath) return;
  if (!get(alphaFeatureEnabledAtom('blitz'))) return;
  if (get(isGitRepoAtom(workspacePath)) === false) return;
  set(blitzDialogOpenAtom, true);
});

/**
 * Request that the session quick-open dialog be opened. Owner: App.tsx,
 * which subscribes to `sessionQuickOpenRequestedAtom` and opens the
 * underlying dialog via its dialog ref. Used in place of an
 * `onOpenQuickSearch` callback chain.
 */
export const requestSessionQuickOpenActionAtom = atom(null, (get, set) => {
  set(sessionQuickOpenRequestedAtom, get(sessionQuickOpenRequestedAtom) + 1);
});

// ============================================================
// Direct store helpers
//
// A few callers (the imperative AgentMode ref API, listener effects in
// AgentMode for tray/tip/deep-link triggers) want to invoke these actions
// outside of a component render. The helpers below let them dispatch via
// the module-level `store` without grabbing a setter inside a hook.
// ============================================================

export function dispatchCreateNewSession(
  input?: string | CreateNewSessionOptions,
): Promise<string | undefined> {
  return store.set(createNewSessionActionAtom, input) as Promise<string | undefined>;
}

export function dispatchCreateNewWorktreeSession(
  options?: CreateNewWorktreeSessionOptions,
): Promise<void> {
  return (store.set(createNewWorktreeSessionActionAtom, options) as Promise<string | undefined>)
    .then(() => undefined);
}

export function dispatchOpenSessionInTab(sessionId: string): Promise<void> {
  return store.set(openSessionInTabActionAtom, sessionId) as Promise<void>;
}

export function dispatchCreateWorktreeSessionCore(worktreeId: string): Promise<string | null> {
  return store.set(createWorktreeSessionCoreActionAtom, worktreeId) as Promise<string | null>;
}

export function dispatchOpenWorktreeSession(worktreeId: string): Promise<string | null> {
  return store.set(openWorktreeSessionActionAtom, worktreeId) as Promise<string | null>;
}
