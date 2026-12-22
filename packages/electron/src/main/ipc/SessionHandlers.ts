import { registerSessionPromptResponseHandler } from './sessionPromptResponseHandler';
import { remoteSessions } from '../services/ai/remoteSessions';
import { database } from '../database/PGLiteDatabaseWorker';
import { projectSessionList, readSessionLaunchCounts } from './sessionListProjection';
import { SessionManager, ProviderFactory } from '@nimbalyst/runtime/ai/server';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { TranscriptProjector } from '@nimbalyst/runtime/ai/server/transcript';
import {
    ModelIdentifier,
    shouldBlockStartedSessionProviderSwitch,
    type AIProviderType,
} from '@nimbalyst/runtime/ai/server/types';
import type { UpdateSessionMetadataPayload } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import path from "path";
import { BrowserWindow } from 'electron';
import { safeHandle, safeOn } from '../utils/ipcRegistry';
import { getWorkspaceUncommittedFiles } from '../utils/workspaceUncommittedFiles';
import { parseJsonObjectColumn } from '../utils/jsonColumn';
import type { SessionCreateResult } from '../../shared/ipc/types';
import { AnalyticsService } from '../services/analytics/AnalyticsService';
import { trackCreateAiSession } from '../services/analytics/sessionLaunchAnalytics';
import { FEATURES, FeatureUsageService } from '../services/FeatureUsageService';
import { SessionCommitService } from '../services/SessionCommitService';
import { getSessionsForFile } from '../services/fileSessionLookup';
import { normalizeSessionPhaseMetadataUpdate } from '../services/session/sessionPhaseTransition';
import { destroyProviderForArchivedSession } from '../services/ai/archiveSessionProviderLifecycle';
import { resolveSessionModelSelection } from '../services/ai/sessionModelSelection';
import { inheritedOwnership, stripOwnerControlledMetadata } from '../services/extensionSessions/sessionOwnership';
import { readSessionSubtree } from '../services/sessionHierarchy';
import { recordDeletedExternalSession } from '../services/externalSessions/deletedExternalSessions';
import { externalIdentityForSession } from '../services/externalSessions/ExternalSessionPersistence';
import { isLocalWikiItemId } from '../services/localWiki/localWikiItemIds';
import { createTrailingSingleFlight } from '../utils/asyncCache';
import { createUncommittedSessionLookup } from './uncommittedSessionLookup';
import { TrayManager } from '../tray/TrayManager';
import { forkClaudeProviderSession, forkSessionFromMessage } from '../services/ai/forkFromMessage';

// Several listeners refresh the list on one event; eight identical calls in the
// same millisecond each materialized every session row before the OOM abort.
const sessionListFlight = createTrailingSingleFlight<string, unknown>();

// Initialize session manager
const sessionManager = new SessionManager();
const analyticsService = AnalyticsService.getInstance();

// Track if handlers are registered to prevent double registration
let handlersRegistered = false;

// Uncommitted-file -> last-editing-session lookup, capped for huge workspaces
// (#1936). See uncommittedSessionLookup.ts.
const uncommittedSessionLookup = createUncommittedSessionLookup(
    (sql, params) => database.query<{ session_id: string; file_path: string }>(sql, params)
);
const getSessionsForUncommittedFiles = uncommittedSessionLookup.lookup;

const SESSION_FILES_CACHE_TTL_MS = 5000; // 5 second cache

// Sessions that have ever edited any file in a workspace -- bounded by session
// count (much smaller than per-file edit history). Used to seed zero counts
// so previously-touched sessions reset to 0 when their files get committed.
const sessionEditorsCache = new Map<string, { ids: Set<string>; timestamp: number }>();
const sessionEditorsInFlight = new Map<string, Promise<Set<string>>>();

function trackCreateAISession(provider: AIProviderType, options?: {
    worktreeId?: string | null;
    parentSessionId?: string | null;
    agentRole?: string | null;
    launchSource?: string | null;
    hadPrefilledPrompt?: boolean;
}): void {
    trackCreateAiSession({ provider, ...options });
}

/**
 * Get the set of session IDs that have ever edited any file in a workspace.
 *
 * Used by sessions:get-uncommitted-counts to seed zero counts so a session
 * whose files have all just been committed correctly drops to 0 in the UI
 * (rather than retaining a stale count). Bounded by session count, much
 * smaller than the per-file edit history.
 */
async function getSessionIdsWithEdits(workspacePath: string): Promise<Set<string>> {
    const cached = sessionEditorsCache.get(workspacePath);
    if (cached && Date.now() - cached.timestamp < SESSION_FILES_CACHE_TTL_MS) {
        return cached.ids;
    }

    const inFlight = sessionEditorsInFlight.get(workspacePath);
    if (inFlight) return inFlight;

    const queryPromise = (async () => {
        const { database } = await import('../database/PGLiteDatabaseWorker');
        const { rows } = await database.query<{ session_id: string }>(
            `SELECT DISTINCT session_id
             FROM session_files
             WHERE workspace_id = $1 AND link_type = 'edited'`,
            [workspacePath]
        );
        const ids = new Set(rows.map(r => r.session_id));
        sessionEditorsCache.set(workspacePath, { ids, timestamp: Date.now() });
        return ids;
    })();

    sessionEditorsInFlight.set(workspacePath, queryPromise);
    try {
        return await queryPromise;
    } finally {
        sessionEditorsInFlight.delete(workspacePath);
    }
}

/**
 * Invalidate session files caches for a workspace.
 * Call this when files are edited to ensure fresh data on next query.
 */
export function invalidateSessionFilesCache(workspacePath: string): void {
    uncommittedSessionLookup.invalidate(workspacePath);
    sessionEditorsCache.delete(workspacePath);
}

export async function registerSessionHandlers() {
    if (handlersRegistered) {
        console.log('[SessionHandlers] Handlers already registered, skipping');
        return;
    }

    // Initialize session manager
    await sessionManager.initialize();

    // Create session
    safeHandle('session:create', async (event, filePath: string, type: string, source?: any) => {
        const documentContext = filePath ? { content: '', filePath } : undefined;
        return await sessionManager.createSession(type as any, documentContext, source);
    });

    // Create session (new format for agentic coding)
    safeHandle('sessions:create', async (event, payload: {
        session: any;
        workspaceId: string;
        // Optional so an un-updated caller degrades to `unknown` rather than
        // failing to create a session. Every renderer path that knows its
        // surface passes it; the ones that cannot are honestly uncounted.
        launchSource?: string;
        /** A boolean, deliberately never the draft text itself. */
        hadPrefilledPrompt?: boolean;
    }): Promise<SessionCreateResult> => {
        try {
            const { session, workspaceId, launchSource, hadPrefilledPrompt } = payload;

            const requestedProvider = session.provider as AIProviderType;
            const { provider, model } = resolveSessionModelSelection(requestedProvider, session.model);
            if (!session.model) {
                console.log(`[SessionHandlers] No model provided, using default: ${model}`);
            }

            const createPayload = {
                id: session.id,
                provider,
                model,
                title: session.title || 'Untitled',
                mode: session.mode || 'agent',
                workspaceId: workspaceId,
                providerConfig: session.providerConfig,
                providerSessionId: session.providerSessionId,
                worktreeId: session.worktreeId || null,
                parentSessionId: session.parentSessionId ?? null,
                // Only the user-created grouping container is typed here; the
                // store rejects it in a worktree or under a parent. Blitz and
                // other typed rows have their own creation paths.
                ...(session.sessionType === 'workstream' ? { sessionType: 'workstream' as const } : {}),
                agentRole: session.agentRole || 'standard',
                createdBySessionId: session.createdBySessionId || null,
                // Written with the row, so a directive or notifyParent is never
                // missing when the first turn reads it. Ownership is assigned
                // only by the host (extension session broker, spawn inheritance).
                ...(session.metadata && typeof session.metadata === 'object'
                    ? { metadata: normalizeSessionPhaseMetadataUpdate(stripOwnerControlledMetadata(session.metadata)) }
                    : {}),
            };
            // console.log('[SessionHandlers] Creating session with payload:', JSON.stringify(createPayload));

            await AISessionsRepository.create(createPayload);
            // Tips gate on how many sessions the user has started. A workstream
            // row is a grouping container, not a session the user worked in.
            if (session.sessionType !== 'workstream') {
                FeatureUsageService.getInstance().recordUsage(FEATURES.SESSION_CREATED);
            }
            trackCreateAISession(provider, {
                worktreeId: createPayload.worktreeId,
                parentSessionId: (session.parentSessionId as string | null | undefined) ?? null,
                agentRole: createPayload.agentRole,
                launchSource,
                hadPrefilledPrompt,
            });

            return { success: true, id: session.id };
        } catch (error) {
            console.error('[SessionHandlers] Error creating session:', error);
            return { success: false, error: String(error) };
        }
    });

    handlersRegistered = true;

    // Load session
    safeHandle('session:load', async (event, sessionId: string) => {
        return await sessionManager.loadSession(sessionId);
    });

    // Save session - maps to updateSessionMessages
    safeHandle('session:save', async (event, session: any) => {
        if (session?.id && session?.messages) {
            await sessionManager.updateSessionMessages(session.id, session.messages);
        }
    });

    // Delete session
    safeHandle('session:delete', async (event, sessionId: string) => {
        ProviderFactory.destroyProvider(sessionId);
        await sessionManager.deleteSession(sessionId);
    });

    // Update session title
    safeHandle('sessions:update-title', async (event, sessionId: string, title: string) => {
        await sessionManager.updateSessionTitle(sessionId, title, {
            force: true,
            markAsNamed: true,
        });
        TrayManager.getInstance().onSessionTitleChanged(sessionId, title);
    });

    // Update session model
    safeHandle('sessions:update-model', async (event, sessionId: string, model: string) => {
        await sessionManager.updateSessionModel(sessionId, model);
    });

    // Update session provider and model (when switching between providers)
    safeHandle('sessions:update-provider-and-model', async (event, sessionId: string, provider: string, model: string) => {
        await sessionManager.updateSessionProviderAndModel(sessionId, provider, model);
    });

    // Update session draft input
    safeHandle('sessions:update-draft-input', async (event, sessionId: string, draftInput: string) => {
        await sessionManager.updateSessionDraftInput(sessionId, draftInput);
    });

    // Update session metadata (including mode, isArchived, etc.)
    safeHandle('sessions:update-metadata', async (event, sessionId: string, updates: UpdateSessionMetadataPayload) => {
        try {
            const currentSession = await AISessionsRepository.get(sessionId);
            if (!currentSession) {
                throw new Error('Session not found');
            }

            // When model is updated, extract and sync the provider from the model ID
            // Model IDs follow the format "provider:model-name" (e.g., "claude-code:opus", "openai:gpt-4o")
            let providerType: AIProviderType | undefined;
            if (updates.model) {
                const modelId = ModelIdentifier.tryParse(updates.model);
                if (modelId) {
                    updates.provider = modelId.provider;
                    providerType = modelId.provider;
                }
            }

            if (
                updates.provider &&
                shouldBlockStartedSessionProviderSwitch(
                    currentSession.provider,
                    updates.provider,
                    currentSession.messages.length > 0
                )
            ) {
                throw new Error(
                    `Cannot switch started session from ${currentSession.provider} to ${updates.provider}. Start a new session instead.`
                );
            }

            if (updates.model) {
                // Invalidate the cached provider so it gets re-created with the new model
                // on the next message. This ensures model changes take effect immediately.
                if (providerType) {
                    console.log(`[SessionHandlers] Model changed to ${updates.model}, invalidating provider for session ${sessionId}`);
                    ProviderFactory.destroyProvider(sessionId, providerType);
                } else {
                    // If we couldn't parse the provider, destroy all providers for this session
                    console.log(`[SessionHandlers] Model changed to ${updates.model}, invalidating all providers for session ${sessionId}`);
                    ProviderFactory.destroyProvider(sessionId);
                }
            }

            if (updates.metadata) {
                updates.metadata = stripOwnerControlledMetadata(updates.metadata);
            }
            await AISessionsRepository.updateMetadata(sessionId, updates);

            if (updates.isArchived === true) {
                const subtree = currentSession.workspacePath
                    ? await readSessionSubtree(database, sessionId, currentSession.workspacePath)
                    : [{ id: sessionId }];
                for (const row of subtree) destroyProviderForArchivedSession(
                    row.id,
                    (id) => ProviderFactory.destroyProvider(id),
                    (id, cleanupError) => {
                        console.error(`[SessionHandlers] Failed to destroy provider for archived session ${id}:`, cleanupError);
                    }
                );
            }

            // Notify renderer windows so session list state stays in sync without waiting for full refresh.
            // This covers model/provider/title updates from SessionTranscript and similar paths.
            const rendererUpdate: Record<string, unknown> = {};
            if (updates.title !== undefined) rendererUpdate.title = updates.title;
            if (updates.provider !== undefined) rendererUpdate.provider = updates.provider;
            if (updates.model !== undefined) rendererUpdate.model = updates.model;
            if (updates.sessionType !== undefined) rendererUpdate.sessionType = updates.sessionType;
            if (updates.parentSessionId !== undefined) rendererUpdate.parentSessionId = updates.parentSessionId;
            if (updates.worktreeId !== undefined) rendererUpdate.worktreeId = updates.worktreeId;
            if (updates.agentRole !== undefined) rendererUpdate.agentRole = updates.agentRole;
            if (updates.createdBySessionId !== undefined) rendererUpdate.createdBySessionId = updates.createdBySessionId;
            if ((updates as any).isPinned !== undefined) rendererUpdate.isPinned = (updates as any).isPinned;
            if (updates.isArchived !== undefined) rendererUpdate.isArchived = updates.isArchived;

            if (Object.keys(rendererUpdate).length > 0) {
                for (const window of BrowserWindow.getAllWindows()) {
                    if (!window.isDestroyed()) {
                        window.webContents.send('sessions:session-updated', sessionId, rendererUpdate);
                    }
                }
            }
            return { success: true };
        } catch (error) {
            console.error('[SessionHandlers] Failed to update session metadata:', error);
            return { success: false, error: String(error) };
        }
    });

    // Update session metadata with extended fields
    safeHandle('sessions:update-session-metadata', async (event, sessionId: string, updates: any) => {
        try {
            // Extract sessionType and metadata from updates
            const { sessionType, ...rawMetadataFields } = updates;
            const metadataFields = normalizeSessionPhaseMetadataUpdate(stripOwnerControlledMetadata(rawMetadataFields));

            // Build update payload
            const updatePayload: any = {};
            if (sessionType !== undefined) {
                updatePayload.sessionType = sessionType;
            }
            if (Object.keys(metadataFields).length > 0) {
                updatePayload.metadata = metadataFields;
            }

            await AISessionsRepository.updateMetadata(sessionId, updatePayload);

            // Notify all windows about the update
            const { BrowserWindow } = await import('electron');
            BrowserWindow.getAllWindows().forEach(window => {
                if (!window.isDestroyed()) {
                    window.webContents.send('sessions:session-updated', sessionId, metadataFields);
                }
            });

            return { success: true };
        } catch (error) {
            console.error('[SessionHandlers] Failed to update session metadata:', error);
            return { success: false, error: String(error) };
        }
    });

    // Branch a session
    safeHandle('sessions:branch', async (event, payload: {
        parentSessionId: string;
        branchPointMessageId?: number;
        workspacePath?: string;
    }) => {
        try {
            const { parentSessionId, branchPointMessageId, workspacePath } = payload;
            // With a branch point this is "Fork from here" on a message (#2117):
            // the provider conversation is forked now, at the clicked message.
            const branchedSession = branchPointMessageId != null
                ? await forkSessionFromMessage({
                    db: database,
                    getSession: (id) => AISessionsRepository.get(id),
                    forkProviderSession: forkClaudeProviderSession,
                    branchSession: (parentId, pointId, workspace, options) =>
                        sessionManager.branchSession(parentId, pointId, workspace, options),
                }, { parentSessionId, branchPointMessageId, workspacePath })
                : await sessionManager.branchSession(
                    parentSessionId,
                    undefined,
                    workspacePath
                );

            // Notify all windows about the new branch
            const { BrowserWindow } = await import('electron');
            BrowserWindow.getAllWindows().forEach(window => {
                if (!window.isDestroyed()) {
                    window.webContents.send('sessions:session-created', branchedSession);
                }
            });

            return { success: true, session: branchedSession };
        } catch (error) {
            console.error('[SessionHandlers] Failed to branch session:', error);
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });

    // Get branches for a session
    safeHandle('sessions:get-branches', async (event, sessionId: string) => {
        try {
            const branches = await AISessionsRepository.getBranches(sessionId);
            return { success: true, branches };
        } catch (error) {
            console.error('[SessionHandlers] Failed to get session branches:', error);
            return { success: false, error: String(error) };
        }
    });

    // Get a single session by id (lightweight — does not load the message log).
    // Used by GitOperationsPanel to read a session's provider (smart-commit
    // routing) and parentSessionId (post-merge blitz detection).
    safeHandle('sessions:get', async (event, sessionId: string) => {
        try {
            const session = await AISessionsRepository.get(sessionId);
            return { success: true, session };
        } catch (error) {
            console.error('[SessionHandlers] Failed to get session:', error);
            return { success: false, error: String(error), session: null };
        }
    });

    // List sessions for workspace
    type ListOptions = { includeArchived?: boolean; includeUncommittedCounts?: boolean };
    safeHandle('sessions:list', (event, workspacePath: string, options?: ListOptions) =>
        sessionListFlight(`${workspacePath}\u0000${options?.includeArchived ? 1 : 0}\u0000${options?.includeUncommittedCounts !== false}`, () => listSessions(workspacePath, options)));

    async function listSessions(workspacePath: string, options?: ListOptions) {
        try {
            const startTime = performance.now();
            const entries = await AISessionsRepository.list(workspacePath, options);
            const listTime = performance.now() - startTime;
            // console.log(`[SessionHandlers] sessions:list query took ${listTime.toFixed(1)}ms for ${entries.length} sessions`);

            // Get uncommitted file counts for all sessions
            // Count files edited by each session that are currently uncommitted in git
            // Uses cached git status and a query bounded to currently-uncommitted paths
            const uncommittedMap = new Map<string, number>();
            try {
                const uncommittedFiles = options?.includeUncommittedCounts === false
                    ? undefined : await getWorkspaceUncommittedFiles(workspacePath);

                if (uncommittedFiles?.size) {
                    const fileToSession = await getSessionsForUncommittedFiles(workspacePath, uncommittedFiles);
                    // Every entry is, by construction, a currently-uncommitted file
                    fileToSession.forEach((sessionId) => {
                        uncommittedMap.set(sessionId, (uncommittedMap.get(sessionId) || 0) + 1);
                    });
                }
            } catch (error) {
                console.error('[SessionHandlers] Failed to get uncommitted counts:', error);
            }

            const launchedSessionCounts = await readSessionLaunchCounts(database, workspacePath);
            const sessions = await remoteSessions.list(workspacePath, projectSessionList(entries, uncommittedMap).map(session => ({ ...session, workspaceId: workspacePath })));
            return { success: true, sessions: options?.includeArchived ? sessions : sessions.filter(session => !session.isArchived), launchedSessionCounts };
        } catch (error) {
            console.error('[SessionHandlers] Failed to list sessions:', error);
            return { success: false, error: String(error), sessions: [] };
        }
    }

    // List child sessions for a parent session
    safeHandle('sessions:list-children', async (
        event,
        parentSessionId: string,
        workspacePath: string,
        options?: ListOptions
    ) => {
        try {
            if (await remoteSessions.get(parentSessionId, workspacePath)) {
                const sessions = await remoteSessions.list(workspacePath, []);
                const children: typeof sessions = [];
                const queue = [{ id: parentSessionId, depth: 0 }];
                const seen = new Set([parentSessionId]);
                while (queue.length) {
                    const parent = queue.shift()!;
                    if (parent.depth >= 8) continue;
                    for (const session of sessions) {
                        if (session.parentSessionId !== parent.id || seen.has(session.id)) continue;
                        seen.add(session.id);
                        queue.push({ id: session.id, depth: parent.depth + 1 });
                        if (options?.includeArchived || !session.isArchived) children.push({ ...session, depth: parent.depth + 1 });
                    }
                }
                return {success: true, children};
            }
            const includeArchived = options?.includeArchived === true;
            const rows = (await readSessionSubtree(database, parentSessionId, workspacePath))
                .filter(row => row.id !== parentSessionId && (includeArchived || !row.is_archived));

            // Calculate uncommitted file counts per session
            // Uses cached git status and a query bounded to currently-uncommitted paths
            const uncommittedMap = new Map<string, number>();
            try {
                const uncommittedFiles = options?.includeUncommittedCounts === false
                    ? undefined : await getWorkspaceUncommittedFiles(workspacePath);

                if (uncommittedFiles?.size) {
                    // Get the session IDs we care about (children of this parent)
                    const childSessionIds = new Set(rows.map((r: any) => r.id));

                    const fileToSession = await getSessionsForUncommittedFiles(workspacePath, uncommittedFiles);
                    fileToSession.forEach((sessionId) => {
                        if (childSessionIds.has(sessionId)) {
                            uncommittedMap.set(sessionId, (uncommittedMap.get(sessionId) || 0) + 1);
                        }
                    });
                }
            } catch (error) {
                console.error('[SessionHandlers] Failed to get uncommitted counts for children:', error);
            }

            const children = rows.map((row: any) => {
                // SQLite returns TEXT columns as raw strings; PGLite returns
                // JSONB columns already parsed. Without this, phase/tags/
                // linkedTrackerItemIds silently disappear from the sidebar.
                const metadata = parseJsonObjectColumn(row.metadata);
                return {
                    id: row.id,
                    title: row.title || 'Untitled Session',
                    provider: row.provider,
                    model: row.model,
                    sessionType: row.session_type || 'session',
                    mode: row.mode || null,
                    agentRole: row.agent_role || 'standard',
                    createdBySessionId: row.created_by_session_id || null,
                    createdAt: row.created_at instanceof Date ? row.created_at.getTime() : new Date(row.created_at).getTime(),
                    updatedAt: row.updated_at instanceof Date ? row.updated_at.getTime() : new Date(row.updated_at).getTime(),
                    workspaceId: row.workspace_id,
                    worktreeId: row.worktree_id || null,
                    parentSessionId: row.parent_session_id,
                    depth: Number(row.depth),
                    descendantCount: Number(row.descendant_count) || 0,
                    isArchived: !!row.is_archived,
                    isPinned: !!row.is_pinned,
                    hasUnread: !!metadata.hasUnread,
                    hasPendingInteractivePrompt: !!metadata.hasPendingPrompt,
                    messageCount: typeof row.message_count === 'string'
                        ? parseInt(row.message_count, 10) || 0
                        : (row.message_count || 0),
                    childCount: typeof row.child_count === 'string'
                        ? parseInt(row.child_count, 10) || 0
                        : (row.child_count || 0),
                    uncommittedCount: uncommittedMap.get(row.id) || 0,
                    // Metadata fields needed by TrackerPanel, kanban, etc.
                    phase: metadata.phase || undefined,
                    tags: Array.isArray(metadata.tags) ? metadata.tags : undefined,
                    linkedTrackerItemIds: Array.isArray(metadata.linkedTrackerItemIds) ? metadata.linkedTrackerItemIds : undefined,
                };
            });

            return { success: true, children };
        } catch (error) {
            console.error('[SessionHandlers] Failed to list child sessions:', error);
            return { success: false, error: String(error), children: [] };
        }
    });

    // Create a child session under a parent
    safeHandle('sessions:create-child', async (event, payload: {
        parentSessionId: string;
        workspacePath: string;
        worktreeId?: string;
        provider?: string;
        model?: string;
    }) => {
        console.log('[SessionHandlers] sessions:create-child called with:', JSON.stringify(payload));
        try {
            const { parentSessionId, workspacePath, worktreeId, provider: rawProvider = 'claude-code', model: providedModel } = payload;
            const remoteParent = await remoteSessions.get(parentSessionId, workspacePath);
            if (remoteParent) {
                const host = remoteParent.metadata?.remoteHostDeviceId as string;
                const sessionId = await remoteSessions.create(workspacePath, host, {parentSessionId, model: providedModel, worktree: !!worktreeId});
                return {success: true, sessionId, remoteHostDeviceId: host};
            }

            // Use crypto.randomUUID() instead of dynamic import to avoid bundling issues
            const sessionId = crypto.randomUUID();
            console.log(`[SessionHandlers] Creating child session ${sessionId} for parent ${parentSessionId}`);

            const { provider, model } = resolveSessionModelSelection(
                rawProvider as AIProviderType,
                providedModel,
            );

            // A child made under an extension-owned session stays owned by that
            // extension (never inheriting its directive), written at creation.
            const parentRow = await AISessionsRepository.get(parentSessionId);
            if (!parentRow || parentRow.workspacePath !== workspacePath) throw new Error('Parent session not found in this workspace');
            if (worktreeId && worktreeId !== parentRow.worktreeId) throw new Error('Parent session is in a different worktree');
            const createPayload = {
                id: sessionId,
                provider,
                model,  // Include proper model ID
                title: 'New Session',
                workspaceId: workspacePath,
                parentSessionId,  // Link to parent
                createdBySessionId: parentSessionId,
                worktreeId: parentRow.worktreeId || null,
                metadata: inheritedOwnership(parentRow?.metadata),
            };

            await AISessionsRepository.create(createPayload as any);
            FeatureUsageService.getInstance().recordUsage(FEATURES.SESSION_CREATED);
            // Always `workstream_child`: this handler exists only to parent a
            // session under another one, so the surface is knowable here and
            // does not need to be passed in.
            trackCreateAISession(provider as AIProviderType, {
                worktreeId: createPayload.worktreeId,
                parentSessionId,
                launchSource: 'workstream_child',
            });
            console.log(`[SessionHandlers] Child session ${sessionId} created successfully with model: ${model}`);

            return { success: true, sessionId };
        } catch (error) {
            console.error('[SessionHandlers] Failed to create child session:', error);
            return { success: false, error: String(error) };
        }
    });

    // Set parent for a session (reparent operation for drag-drop)
    safeHandle('sessions:set-parent', async (event, payload: {
        sessionId: string;
        newParentId: string | null;
        workspacePath: string;
        restoreManagerId?: string | null;
    }) => {
        try {
            const { sessionId, newParentId, workspacePath } = payload;

            // Validate session exists
            const session = await AISessionsRepository.get(sessionId);
            if (!session) {
                return { success: false, error: 'Session not found' };
            }

            // Validate session belongs to the workspace
            if (session.workspacePath !== workspacePath) {
                return { success: false, error: 'Session does not belong to this workspace' };
            }

            // If setting a parent, validate the parent exists and is in same workspace
            if (newParentId) {
                const parent = await AISessionsRepository.get(newParentId);
                if (!parent) {
                    return { success: false, error: 'Parent session not found' };
                }
                if (parent.workspacePath !== workspacePath) {
                    return { success: false, error: 'Parent session is in a different workspace' };
                }

            }
            // A move is organizational (#1858): the store keeps the manager only
            // while it stays an ancestor. Only an undo names a manager explicitly.
            const managerId = payload.restoreManagerId;
            if (managerId) {
                const manager = await AISessionsRepository.get(managerId);
                if (managerId === sessionId || !manager || manager.workspacePath !== workspacePath) throw new Error('Invalid session manager');
            }
            await AISessionsRepository.updateMetadata(sessionId, { parentSessionId: newParentId,
                ...(managerId !== undefined ? { createdBySessionId: managerId } : {}),
                expectedParentSessionId: session.parentSessionId ?? null, expectedCreatedBySessionId: session.createdBySessionId ?? null });
            for (const window of BrowserWindow.getAllWindows()) {
                if (!window.isDestroyed()) window.webContents.send('sessions:refresh-list', { workspacePath, sessionId });
            }
            return { success: true, previousParentId: session.parentSessionId ?? null, previousManagerId: session.createdBySessionId ?? null };
        } catch (error) {
            console.error('[SessionHandlers] Failed to set session parent:', error);
            return { success: false, error: String(error) };
        }
    });

    // Search sessions for workspace (full content search)
    safeHandle('sessions:search', async (event, workspacePath: string, query: string, options?: {
        includeArchived?: boolean;
        timeRange?: '7d' | '30d' | '90d' | 'all';
        direction?: 'all' | 'input' | 'output';
    }) => {
        try {
            const entries = await AISessionsRepository.search(workspacePath, query, options);

            // Use batch query instead of N individual get() calls
            const sessionIds = entries.map(e => e.id);
            const sessionsData = await AISessionsRepository.getMany(sessionIds);

            // Create a map for O(1) lookups to merge with entry data
            const sessionMap = new Map(sessionsData.map(s => [s.id, s]));

            const sessions = entries
                .map(entry => {
                    const session = sessionMap.get(entry.id);
                    if (!session) return null;
                    return {
                        id: session.id,
                        createdAt: session.createdAt,
                        updatedAt: session.updatedAt,
                        name: session.title,
                        title: session.title,
                        provider: session.provider,
                        model: session.model,
                        sessionType: session.sessionType || 'session',
                        messageCount: entry.messageCount || 0,
                        isArchived: entry.isArchived || false,
                        worktreeId: session.worktreeId,
                        metadata: session.metadata || {}
                    };
                })
                .filter((s): s is NonNullable<typeof s> => s !== null);

            return { success: true, sessions };
        } catch (error) {
            console.error('[SessionHandlers] Failed to search sessions:', error);
            return { success: false, error: String(error), sessions: [] };
        }
    });

    // Delete session
    safeHandle('sessions:delete', async (event, sessionId: string) => {
        try {
            // Destroy any active provider (aborts lead query and kills all teammates)
            ProviderFactory.destroyProvider(sessionId);

            const session = await AISessionsRepository.get(sessionId);
            // GitHub #1825: record before removing the row, so the external-session
            // follower never sees the log without a session and without the record.
            const external = await externalIdentityForSession(database, sessionId);
            if (external) recordDeletedExternalSession(external.providerId, external.externalId);
            await AISessionsRepository.delete(sessionId);
            if (session?.workspacePath) {
                for (const window of BrowserWindow.getAllWindows()) {
                    if (!window.isDestroyed()) window.webContents.send('sessions:refresh-list', { workspacePath: session.workspacePath });
                }
            }
            return { success: true };
        } catch (error) {
            console.error('[SessionHandlers] Failed to delete session:', error);
            return { success: false, error: String(error) };
        }
    });

    // Update session pinned status
    safeHandle('sessions:update-pinned', async (_event, sessionId: string, isPinned: boolean) => {
        try {
            await AISessionsRepository.updateMetadata(sessionId, { isPinned } as any);
            return { success: true };
        } catch (error) {
            console.error('[SessionHandlers] Failed to update session pinned status:', error);
            return { success: false, error: String(error) };
        }
    });

    // Migrate unassigned sessions to a workspace
    safeHandle('sessions:migrate-unassigned', async (event, workspacePath: string) => {
        try {
            const { migrateUnassignedSessions, countUnassignedSessions } = await import('../services/migrateUnassignedSessions');
            const { getDatabase } = await import('../services/PGLiteSessionStore');
            const db = getDatabase();

            if (!db) {
                return { success: false, error: 'Database not initialized' };
            }

            const countBefore = await countUnassignedSessions(db);
            const result = await migrateUnassignedSessions(db, workspacePath);

            console.log(`[SessionHandlers] Migrated ${result.migrated} sessions to workspace: ${workspacePath}`);

            return {
                success: true,
                migrated: result.migrated,
                countBefore
            };
        } catch (error) {
            console.error('[SessionHandlers] Failed to migrate sessions:', error);
            return { success: false, error: String(error) };
        }
    });

    // Mark session as read (update read state)
    safeHandle('sessions:mark-read', async (event, sessionId: string, lastMessageTimestamp: number | null) => {
        try {
            const { database } = await import('../database/PGLiteDatabaseWorker');
            // Store timestamp using to_timestamp() to avoid timezone issues
            if (lastMessageTimestamp) {
                await database.query(
                    `UPDATE ai_sessions
                     SET last_read_timestamp = to_timestamp($1 / 1000.0), last_read_message_id = NULL
                     WHERE id = $2`,
                    [lastMessageTimestamp, sessionId]
                );
            } else {
                await database.query(
                    `UPDATE ai_sessions
                     SET last_read_timestamp = NULL, last_read_message_id = NULL
                     WHERE id = $1`,
                    [sessionId]
                );
            }
            return { success: true };
        } catch (error) {
            console.error('[SessionHandlers] Error marking session as read:', error);
            return { success: false, error: String(error) };
        }
    });

    // Get active session - not implemented, returns null
    safeHandle('session:get-active', async (event, filePath: string) => {
        // This API doesn't exist in current SessionManager
        // Would need to track active sessions per file separately
        return null;
    });

    // Set active session - not implemented, no-op
    safeHandle('session:set-active', async (event, filePath: string, sessionId: string, type: string) => {
        // This API doesn't exist in current SessionManager
        // Would need to track active sessions per file separately
    });

    // Check conflicts - not implemented, returns no conflicts
    safeHandle('session:check-conflicts', async (event, session: any, currentMarkdownHash: string) => {
        // Conflict checking isn't implemented in current system
        return { hasConflicts: false };
    });

    // Resolve conflict - not implemented, no-op
    safeHandle('session:resolve-conflict', async (event, session: any, resolution: string, newBaseHash?: string) => {
        // Conflict resolution isn't implemented in current system
    });

    // Create checkpoint - not implemented, no-op
    safeHandle('session:create-checkpoint', async (event, sessionId: string, state: string) => {
        // Checkpoints aren't implemented in current system
    });

    // Get sessions by file path (cross-worktree aware)
    safeHandle('sessions:get-by-file', async (event, workspaceId: string, filePath: string) => {
        try {
            return await getSessionsForFile(database, AISessionsRepository, workspaceId, filePath);
        } catch (error) {
            console.error('[SessionHandlers] Error getting sessions by file:', error);
            return [];
        }
    });

    // Test-only: Query database directly (for e2e tests and debugging)
    // This handler is safe to leave registered as it's read-only
    safeHandle('test:query-db', async (event, sql: string, params?: any[]) => {
        try {
            const { database } = await import('../database/PGLiteDatabaseWorker');
            const result = await database.query(sql, params);
            return result;
        } catch (error) {
            console.error('[SessionHandlers] Test query error:', error);
            return { error: String(error) };
        }
    });

    // ============================================================
    // Test-only handlers for E2E testing without AI agent
    // These allow inserting mock sessions and messages for testing
    // interactive prompt widgets in isolation.
    // SECURITY: Only registered in development/test environments.
    // ============================================================

    const isTestEnv = process.env.NODE_ENV === 'development' ||
                      process.env.NODE_ENV === 'test' ||
                      process.env.PLAYWRIGHT === '1' ||
                      process.env.PLAYWRIGHT_TEST === 'true';

    if (!isTestEnv) {
        console.log('[SessionHandlers] Skipping test handlers in production');
    }

    /**
     * Test-only: Create a test session directly in the database.
     * Used for E2E testing interactive prompts without invoking the AI agent.
     */
    if (isTestEnv) safeHandle('test:insert-session', async (event, payload: {
        id: string;
        workspaceId: string;
        provider?: string;
        model?: string;
        title?: string;
        agentRole?: 'standard' | 'meta-agent';
        createdBySessionId?: string | null;
        status?: 'idle' | 'running' | 'waiting_for_input' | 'error' | 'interrupted';
        createdAt?: number;
        updatedAt?: number;
        lastActivity?: number;
    }) => {
        try {
            const { database } = await import('../database/PGLiteDatabaseWorker');
            const {
                id,
                workspaceId,
                provider = 'claude-code',
                model = 'opus',
                title = 'Test Session',
                agentRole = 'standard',
                createdBySessionId = null,
                status = 'idle',
                createdAt,
                updatedAt,
                lastActivity,
            } = payload;

            const createdAtDate = createdAt ? new Date(createdAt) : new Date();
            const updatedAtDate = updatedAt ? new Date(updatedAt) : createdAtDate;
            const lastActivityDate = lastActivity ? new Date(lastActivity) : updatedAtDate;

            await database.query(
                `INSERT INTO ai_sessions (
                    id, workspace_id, provider, model, title, session_type, agent_role, created_by_session_id, status, created_at, updated_at, last_activity
                 ) VALUES ($1, $2, $3, $4, $5, 'session', $6, $7, $8, $9, $10, $11)`,
                [id, workspaceId, provider, model, title, agentRole, createdBySessionId, status, createdAtDate, updatedAtDate, lastActivityDate]
            );

            // Notify renderer to refresh session list
            event.sender.send('sessions:refresh-list', {
                workspacePath: workspaceId,
                sessionId: id
            });

            return { success: true, id };
        } catch (error) {
            console.error('[SessionHandlers] test:insert-session error:', error);
            return { success: false, error: String(error) };
        }
    });

    /**
     * Test-only: Insert a message directly into ai_agent_messages.
     * Used for E2E testing interactive prompts without invoking the AI agent.
     */
    if (isTestEnv) safeHandle('test:insert-message', async (event, payload: {
        sessionId: string;
        direction: 'input' | 'output';
        content: string;
        source?: string;
        metadata?: any;
    }) => {
        try {
            const { database } = await import('../database/PGLiteDatabaseWorker');
            const { sessionId, direction, content, source = 'nimbalyst', metadata } = payload;

            const { rows } = await database.query<{ id: string }>(
                `INSERT INTO ai_agent_messages (session_id, source, direction, content, metadata, created_at, hidden)
                 VALUES ($1, $2, $3, $4, $5, NOW(), false)
                 RETURNING id`,
                [sessionId, source, direction, content, metadata ? JSON.stringify(metadata) : null]
            );
            return { success: true, id: rows[0].id };
        } catch (error) {
            console.error('[SessionHandlers] test:insert-message error:', error);
            return { success: false, error: String(error) };
        }
    });

    /**
     * Test-only: Clean up test sessions for a workspace.
     * Removes sessions with titles starting with 'Test Session'.
     */
    if (isTestEnv) safeHandle('test:clear-test-sessions', async (event, workspaceId: string) => {
        try {
            const { database } = await import('../database/PGLiteDatabaseWorker');

            // Delete messages first (foreign key constraint)
            await database.query(
                `DELETE FROM ai_agent_messages WHERE session_id IN (
                   SELECT id FROM ai_sessions WHERE workspace_id = $1 AND title LIKE 'Test Session%'
                 )`,
                [workspaceId]
            );

            // Then delete sessions
            await database.query(
                `DELETE FROM ai_sessions WHERE workspace_id = $1 AND title LIKE 'Test Session%'`,
                [workspaceId]
            );

            return { success: true };
        } catch (error) {
            console.error('[SessionHandlers] test:clear-test-sessions error:', error);
            return { success: false, error: String(error) };
        }
    });



    // Get uncommitted file counts per session (lightweight, for updating after git commits)
    // Returns counts for ALL sessions that have edited files, including 0 for fully
    // committed sessions -- the caller relies on the explicit 0 to reset stale UI badges.
    safeHandle('sessions:get-uncommitted-counts', async (event, workspacePath: string) => {
        try {
            const uncommittedFiles = await getWorkspaceUncommittedFiles(workspacePath);

            // Seed every session that has ever edited a file with 0 so callers
            // reset previously-non-zero badges to 0 when files get committed.
            const editorIds = await getSessionIdsWithEdits(workspacePath);
            const counts: Record<string, number> = {};
            editorIds.forEach(sessionId => {
                counts[sessionId] = 0;
            });

            if (uncommittedFiles.size > 0) {
                const fileToSession = await getSessionsForUncommittedFiles(workspacePath, uncommittedFiles);
                fileToSession.forEach((sessionId) => {
                    counts[sessionId] = (counts[sessionId] || 0) + 1;
                });
            }

            return { success: true, counts };
        } catch (error) {
            console.error('[SessionHandlers] Failed to get uncommitted counts:', error);
            return { success: false, error: String(error), counts: {} };
        }
    });

    // Batch lookup of the session that produced each commit, for the Git Log
    // panel's Session column. One call per page of the log, never per row.
    //
    // Keyed on sha alone -- do NOT add a workspacePath filter here. A session
    // running in a worktree commits under the worktree path while the user
    // browses the log from the main checkout; scoping by workspace would drop
    // exactly the parallel-agent commits this column exists to show.
    safeHandle('sessions:get-by-commits', async (event, shas: string[]) => {
        try {
            const service = SessionCommitService.getInstance();

            // First read kicks off the historical backfill. Fire-and-forget so
            // the log renders immediately with whatever is already recorded;
            // the panel fills in on its next fetch.
            void service.backfillFromRawMessages().catch((error) => {
                console.error('[SessionHandlers] Session commit backfill failed:', error);
            });

            const links = await service.getSessionsForCommits(shas || []);
            // The caller polls on this: on a first-ever open the scan is still
            // running and `links` is empty, so the panel needs to ask again.
            const backfillPending = !(await service.isBackfillComplete());
            return { success: true, links, backfillPending };
        } catch (error) {
            console.error('[SessionHandlers] Failed to get sessions by commits:', error);
            return { success: false, error: String(error), links: {}, backfillPending: false };
        }
    });

    // ============================================================
    // Interactive Prompts - Durable AI-to-User Interactions
    // These handlers support the durable interactive prompts architecture
    // where the database is the source of truth for pending prompts.
    // ============================================================


    registerSessionPromptResponseHandler();
    // Link a tracker item or file to a session
    // trackerId can be a DB tracker item ID or "file:path/to/file.md" for file-based items
    safeHandle('tracker:link-session', async (_event, payload: { trackerId: string; sessionId: string }) => {
        // A Local wiki item is a file in the wiki folder, not a tracker row.
        if (isLocalWikiItemId(payload?.trackerId)) {
            return { success: false, error: 'Local wiki pages cannot be linked to sessions yet' };
        }
        try {
            const { createBidirectionalLink, broadcastSessionLinkedTrackers } = await import('../mcp/tools/trackerToolHandlers');
            if (payload.trackerId.startsWith('file:')) {
                // File-based link: only write to session metadata (no tracker_items row to update)
                const { getDatabase } = await import('../database/initialize');
                const db = getDatabase();
                const fileRef = payload.trackerId;
                const sessionResult = await db.query<any>(
                    `SELECT metadata FROM ai_sessions WHERE id = $1`,
                    [payload.sessionId]
                );
                if (sessionResult.rows.length > 0) {
                    // SQLite returns metadata as a raw JSON string (NIM-829);
                    // an unparsed read starts from [] and clobbers prior links.
                    const metadata = parseJsonObjectColumn(sessionResult.rows[0].metadata);
                    const linkedTrackerItemIds: string[] = Array.isArray(metadata.linkedTrackerItemIds)
                        ? metadata.linkedTrackerItemIds
                        : [];
                    if (!linkedTrackerItemIds.includes(fileRef)) {
                        linkedTrackerItemIds.push(fileRef);
                        await db.query(
                            `UPDATE ai_sessions SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb WHERE id = $2`,
                            [JSON.stringify({ linkedTrackerItemIds }), payload.sessionId]
                        );
                    }
                }
            } else {
                // DB tracker item: bidirectional link
                await createBidirectionalLink(payload.trackerId, payload.sessionId);
            }
            // The renderer's session registry only learns about the link
            // from this broadcast; the PR and issue panels resolve sessions
            // from it.
            await broadcastSessionLinkedTrackers(payload.sessionId);
            return { success: true };
        } catch (error) {
            console.error('[SessionHandlers] Failed to link tracker item to session:', error);
            return { success: false, error: String(error) };
        }
    });

    // ============================================================
    // Canonical transcript queries
    // ============================================================

    // One hold per window/session, even if several panes show it. Reloads
    // replace the document but reuse its WebContents and these listeners.
    const transcriptHolds = new WeakMap<Electron.WebContents, Map<string, () => void>>();
    safeOn('transcript:set-held', ({ sender }, workspacePath: string, sessionId: string, held: boolean) => {
        if (typeof workspacePath !== 'string' || !workspacePath || typeof sessionId !== 'string' || !sessionId || typeof held !== 'boolean') {
            throw new Error('transcript:set-held requires workspacePath, sessionId and held');
        }
        if (sender.isDestroyed()) return;
        const existing = transcriptHolds.get(sender);
        if (!held) {
            existing?.get(sessionId)?.();
            existing?.delete(sessionId);
            return;
        }
        const holds = existing ?? new Map<string, () => void>();
        if (!existing) {
            transcriptHolds.set(sender, holds);
            const releaseAll = () => {
                for (const release of holds.values()) release();
                holds.clear();
            };
            sender.once('destroyed', releaseAll);
            sender.on('render-process-gone', releaseAll);
            sender.on('did-navigate', releaseAll);
        }
        if (!holds.has(sessionId)) {
            holds.set(sessionId, TranscriptMigrationRepository.getService().holdSession(sessionId));
        }
    });

    safeHandle('transcript:list-user-prompts', async (_event, workspacePath: string, limit: number = 2000) => {
        // Phase 3 of canonical-transcript-deprecation: ai_transcript_events is
        // going away. The cross-session "list all user prompts" query now reads
        // ai_agent_messages directly, filtering on the message_kind column
        // populated by the searchable-text extractor.
        const { database } = await import('../database/PGLiteDatabaseWorker');
        const { rows } = await database.query(`
            SELECT t.id, t.session_id, t.searchable_text, t.metadata, t.created_at,
                   s.title, s.provider, s.parent_session_id
            FROM ai_agent_messages t
            JOIN ai_sessions s ON t.session_id = s.id
            WHERE t.message_kind = 'user'
              AND t.searchable_text IS NOT NULL
              AND s.workspace_id = $1
            ORDER BY t.created_at DESC
            LIMIT $2
        `, [workspacePath, limit]);
        return {
            success: true,
            prompts: rows.map((row: any) => {
                const metadata = parseJsonObjectColumn(row.metadata);
                const promptProvenance = metadata.promptProvenance;
                const promptActor =
                    promptProvenance?.actor === 'human' || promptProvenance?.actor === 'agent'
                        ? promptProvenance.actor
                        : undefined;
                return {
                    id: String(row.id),
                    sessionId: row.session_id,
                    content: row.searchable_text || '',
                    createdAt: row.created_at instanceof Date ? row.created_at.getTime() : new Date(row.created_at).getTime(),
                    sessionTitle: row.title || 'Untitled Session',
                    provider: row.provider,
                    parentSessionId: row.parent_session_id,
                    promptActor,
                };
            }),
        };
    });

    safeHandle('transcript:get-tail-messages', async (_event, sessionId: string, count: number = 10) => {
        if (!TranscriptMigrationRepository.hasService()) return [];

        const session = await AISessionsRepository.get(sessionId);
        if (!session) return [];

        // Use efficient tail query instead of loading all events
        const migrationService = TranscriptMigrationRepository.getService();
        const tailEvents = await migrationService.getTailEvents(
            sessionId,
            session.provider ?? 'unknown',
            count,
            { excludeEventTypes: ['tool_progress'] },
        );

        const viewModel = TranscriptProjector.project(tailEvents);
        return viewModel.messages;
    });

    // DEV/TESTING ONLY: Force a single session's canonical events to be
    // dropped and reparsed from raw messages. Used when iterating on parser
    // fixes to verify against an existing session WITHOUT bumping
    // TranscriptTransformer.CURRENT_VERSION (which would reparse every
    // session in the database).
    //
    // Destructive (drops and rewrites canonical events) -- gated on dev mode
    // so it cannot be invoked from a packaged build.
    safeHandle('transcript:force-reparse-session', async (_event, sessionId: string) => {
        if (process.env.NODE_ENV === 'production') {
            throw new Error('transcript:force-reparse-session is dev-only');
        }
        if (!sessionId) {
            throw new Error('sessionId is required');
        }
        if (!TranscriptMigrationRepository.hasService()) {
            throw new Error('TranscriptMigrationService not initialized');
        }

        const session = await AISessionsRepository.get(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId} not found`);
        }

        const provider = session.provider ?? 'unknown';
        const migrationService = TranscriptMigrationRepository.getService();
        await migrationService.forceReparseSession(sessionId, provider);

        // Nudge any open renderer view of this session to reload from DB so the
        // user sees the reparse result without manually switching sessions.
        // Use a transcript-specific signal rather than faking ai:message-logged,
        // which would incorrectly mutate unread/activity UI.
        for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) {
                window.webContents.send('transcript:session-reparsed', {
                    sessionId,
                    workspacePath: session.workspacePath,
                });
            }
        }

        return { success: true, sessionId, provider };
    });
}

export { sessionManager };
