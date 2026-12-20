/**
 * Central repository manager for the Electron app
 * Provides concrete implementations of all runtime interfaces
 */

import type {
  SessionStore,
  SessionFileStore,
  DocumentsRepository
} from '@nimbalyst/runtime';
import type { WorkspaceRepository } from '../types/workspace';
import type { AgentMessagesStore } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { SessionFilesRepository } from '@nimbalyst/runtime/storage/repositories/SessionFilesRepository';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { TranscriptRuntime } from '@nimbalyst/runtime/ai/server/transcript/TranscriptRuntime';
import { createRawMessageStoreAdapter } from './TranscriptMigrationAdapters';
import { readClaudeInstructionPreferences } from './ai/claudeInstructionSettings';
import { createPGLiteSessionStore } from './PGLiteSessionStore';
import { createPGLiteSessionFileStore } from './PGLiteSessionFileStore';
import { createPGLiteAgentMessagesStore } from './PGLiteAgentMessagesStore';
import { createSyncedAgentMessagesStore } from './SyncedAgentMessagesStore';
import { createPGLiteWorkspaceRepository } from './PGLiteWorkspaceRepository';
import { createPGLiteDocumentsRepository } from './PGLiteDocumentsRepository';
import { createPGLiteQueuedPromptsStore, type QueuedPromptsStore } from './PGLiteQueuedPromptsStore';
import { getSettingsService } from './SettingsService';
import { createPGLiteSessionWakeupsStore, type SessionWakeupsStore } from './PGLiteSessionWakeupsStore';
import { createPendingSubmissionStore, type PendingSubmissionStore } from './ai/pendingSubmissions';
import { runAgentMessagesBackfill } from './AgentMessagesBackfill';
import { healArchivedWorkstreamChildren } from './healArchivedWorkstreamChildren';
import { migrateSessionTrees } from './sessionTreeMigration';
import { trimSessionCurrentTasks } from './sessionCurrentTasksTrim';
import { AnalyticsService } from './analytics/AnalyticsService';
import { app } from 'electron';
import * as path from 'path';
import { runWhenFirstUsable } from './startupMaintenanceGate';
import { database } from '../database/PGLiteDatabaseWorker';
import { createSQLiteStoreAdapter } from '../database/sqlite/SQLiteStoreAdapter';
import { logger } from '../utils/logger';
import { pruneWorkstreamStates } from '../utils/store';
import { drainAllLegacyPendingUpdates } from './LegacyPendingUpdateDrainService';
import { initializeSync, shutdownSync, isSyncEnabled, reinitializeSync, getSyncProvider } from './SyncManager';
import { shutdownTrackerSync, initializeTrackerSync } from './TrackerSyncManager';
import { ensureWorkspaceLocalNumbersInBackground } from './tracker/ensureWorkspaceLocalNumbers';
import { onAuthStateChange } from './StytchAuthService';
import { windows } from '../window/WindowManager';
import { listOpenWorkspacePaths } from '../window/windowState';

class RepositoryManager {
  private sessionStore: SessionStore | null = null;
  private baseSessionStore: SessionStore | null = null; // Unwrapped store for sync reinitialization
  private sessionFileStore: SessionFileStore | null = null;
  private agentMessagesStore: AgentMessagesStore | null = null;
  private baseAgentMessagesStore: AgentMessagesStore | null = null; // Unwrapped store for sync reinitialization
  private workspaceRepository: WorkspaceRepository | null = null;
  private documentsRepository: DocumentsRepository | null = null;
  private queuedPromptsStore: QueuedPromptsStore | null = null;
  private sessionWakeupsStore: SessionWakeupsStore | null = null;
  private pendingSubmissionStore: PendingSubmissionStore | null = null;
  private initialized = false;
  private authListenerUnsubscribe: (() => void) | null = null;
  private wasAuthenticated = false; // Track auth state to detect transitions

  /**
   * Initialize all repositories with PGLite database
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    try {
      logger.main.info('[RepositoryManager] Initializing repositories...');

      // Ensure database is ready
      if (!database.isInitialized()) {
        await database.initialize();
      }

      // Create database adapter
      const sqliteDatabase = database.getActiveSQLiteDatabase();
      const dbAdapter = sqliteDatabase
        ? createSQLiteStoreAdapter(sqliteDatabase)
        : { query: database.query.bind(database), runTransaction: database.runTransaction.bind(database) };

      // Create base session store
      this.baseSessionStore = createPGLiteSessionStore(
        dbAdapter,
        async () => {
          if (!database.isInitialized()) {
            await database.initialize();
          }
        },
        readClaudeInstructionPreferences,
      );

      // Wrap with sync if configured (returns base store if sync not enabled)
      this.sessionStore = await initializeSync(this.baseSessionStore);

      // Register session store with runtime's AISessionsRepository
      AISessionsRepository.setStore(this.sessionStore);

      // Create session file store
      this.sessionFileStore = createPGLiteSessionFileStore(
        dbAdapter,
        async () => {
          if (!database.isInitialized()) {
            await database.initialize();
          }
        }
      );

      // Register session file store with runtime's SessionFilesRepository
      SessionFilesRepository.setStore(this.sessionFileStore);

      // Create base agent messages store
      this.baseAgentMessagesStore = createPGLiteAgentMessagesStore(
        dbAdapter,
        async () => {
          if (!database.isInitialized()) {
            await database.initialize();
          }
        }
      );

      // Wrap with sync if enabled (must happen after initializeSync)
      this.agentMessagesStore = isSyncEnabled()
        ? createSyncedAgentMessagesStore(this.baseAgentMessagesStore)
        : this.baseAgentMessagesStore;

      // Register agent messages store with runtime's AgentMessagesRepository
      AgentMessagesRepository.setStore(this.agentMessagesStore);

      // Create workspace repository
      this.workspaceRepository = createPGLiteWorkspaceRepository(dbAdapter);

      // Create documents repository
      this.documentsRepository = createPGLiteDocumentsRepository(dbAdapter);

      // Create queued prompts store
      this.queuedPromptsStore = createPGLiteQueuedPromptsStore(
        dbAdapter,
        async () => {
          if (!database.isInitialized()) {
            await database.initialize();
          }
        },
        () => getSettingsService().get('ai.childReportingMode') === 'automatic',
      );

      // Composer prompts between send and turn end. Writes through the base
      // store so the record is never published to mobile sync.
      const baseSessionStore = this.baseSessionStore!;
      this.pendingSubmissionStore = createPendingSubmissionStore(
        dbAdapter,
        (sessionId, update) => baseSessionStore.updateMetadata(sessionId, update),
      );

      // Create session wakeups store (scheduled re-invocations)
      this.sessionWakeupsStore = createPGLiteSessionWakeupsStore(
        dbAdapter,
        async () => {
          if (!database.isInitialized()) {
            await database.initialize();
          }
        }
      );

      // Phase 4 of canonical-transcript-deprecation: canonical events live
      // in TranscriptRuntime's in-memory per-session MRU cache. There is no
      // persisted store to register, and no metadata adapter is needed.
      const rawMessageStore = createRawMessageStoreAdapter();
      const migrationService = new TranscriptRuntime(rawMessageStore, {
        onEvict: (sessionId, cacheSize, held, reason) => {
          const message = `[TranscriptRuntime] evicted sessionId=${sessionId} cacheSize=${cacheSize} held=${held} reason=${reason}`;
          if (held || reason === 'reparse') logger.main.info(message);
          else logger.main.debug(message);
        },
      });
      TranscriptMigrationRepository.setService(migrationService);

      // Wire up real-time canonical event notification to renderer windows.
      // The TranscriptTransformer fires this callback after writing each canonical event
      // (both during batch migration and incremental processNewMessages).
      migrationService.setOnEventWritten((event) => {
        for (const win of windows.values()) {
          try {
            win.webContents.send('transcript:event', event);
          } catch {
            // Window may be destroyed
          }
        }
      });
      // A pass that rebuilt a session in bulk sends none of its events
      // (#2063: the first new row after a cache eviction replayed the whole
      // session to every window). Windows holding the session reload it.
      migrationService.setOnSessionRebuilt((sessionId, transcriptGeneration) => {
        for (const win of windows.values()) {
          try {
            win.webContents.send('transcript:session-reparsed', { sessionId, transcriptGeneration });
          } catch {
            // Window may be destroyed
          }
        }
      });

      this.initialized = true;
      logger.main.info('[RepositoryManager] All repositories initialized successfully');

      // Phase 1C/5 of canonical-transcript-deprecation: backfill
      // searchable_text/message_kind on existing rows and delete transient
      // claude-code chunks. Idempotent. Deferred until the app is first-usable
      // (first window painted + idle) so it never competes with the queries
      // that load the first window -- the shared SQLite worker is FIFO and a
      // long maintenance query head-of-line-blocks everything queued behind it.
      // NIM-899.
      runWhenFirstUsable('agent-messages-backfill', () => runAgentMessagesBackfill(dbAdapter));

      // GitHub #925 / NIM-1831: heal pre-existing orphans -- active child
      // sessions left under an already-archived workstream parent before the
      // archive-cascade fix landed. Idempotent; issues no write once clean.
      // Deferred like the backfill above so it never head-of-line-blocks the
      // shared SQLite worker while the first window loads.
      runWhenFirstUsable('archive-orphan-heal', async () => {
        const { moved } = await migrateSessionTrees(dbAdapter);
        if (moved) {
          const provider = getSyncProvider();
          if (provider) {
            const { rows } = await dbAdapter.query<{ id: string; parent_session_id: string | null; created_by_session_id: string | null }>(
              "SELECT id, parent_session_id, created_by_session_id FROM ai_sessions WHERE CAST(metadata->>'sessionTreeMigrationVersion' AS TEXT) = '1'");
            for (let offset = 0; offset < rows.length; offset += 100) {
              await Promise.allSettled(rows.slice(offset, offset + 100).map(row => provider.pushChange(row.id, {
                type: 'metadata_updated', metadata: { parentSessionId: row.parent_session_id ?? null, createdBySessionId: row.created_by_session_id ?? null },
              })));
            }
          }
          for (const window of windows.values()) {
            if (!window.isDestroyed()) window.webContents.send('sessions:refresh-list', {});
          }
        }
        const { healed } = await healArchivedWorkstreamChildren(dbAdapter);
        if (healed > 0) {
          logger.main.info(`[RepositoryManager] Archived ${healed} orphaned workstream child session(s) whose parent was archived (NIM-1831)`);
        }
      });

      // Per-workstream UI state accumulated one entry per workstream and was
      // never evicted -- thousands of entries against a few hundred live
      // sessions. The settings store rewrites the whole file on every set, so
      // the dead entries were paid for on each persist. Deferred like the tasks
      // above so the session query never head-of-line-blocks the first window.
      runWhenFirstUsable('workstream-state-prune', async () => {
        // `NOT is_archived` reads the same on PGLite (boolean) and SQLite (0/1).
        const result = await database.query('SELECT id FROM ai_sessions WHERE NOT is_archived');
        const liveSessionIds = new Set<string>(
          (result?.rows ?? []).map((r: { id: string }) => r.id)
        );
        const { workspacesTouched, entriesRemoved } = pruneWorkstreamStates(liveSessionIds);
        if (entriesRemoved > 0) {
          logger.main.info(
            `[RepositoryManager] Pruned ${entriesRemoved} stale workstream UI state entr(ies) across ${workspacesTouched} workspace(s)`
          );
        }
      });

      // Legacy offline collab edits parked in workspace settings. Attempt here
      // in case sign-in already completed; the auth hook below retries when it
      // has not, since the replica identity needs an account id.
      runWhenFirstUsable('legacy-pending-update-drain', () => drainAllLegacyPendingUpdates());

      // Bring task lists written before the provider bounded them down to the
      // same bound, after exporting everything removed. Runs once.
      runWhenFirstUsable('session-task-history-trim', async () => {
        const result = await trimSessionCurrentTasks(dbAdapter, {
          exportDir: path.join(app.getPath('userData'), 'session-task-history-exports'),
          onBeforeTrim: summary => AnalyticsService.getInstance().sendEvent('session_task_history_trimmed', {
            sessions: summary.sessions, entries: summary.entries, agentReports: summary.agentReports,
          }),
          log: message => logger.main.info(message),
        });
        if (result.status === 'export-unverified') logger.main.error(`[RepositoryManager] Session task history export did not verify; nothing trimmed: ${result.exportPath}`);
      });

      // Subscribe to auth state changes to reinitialize sync when user authenticates
      // This handles the case where Stytch is lazy-initialized after repositories are ready
      this.authListenerUnsubscribe = onAuthStateChange((authState) => {
        const isNowAuthenticated = authState.isAuthenticated && !!authState.user?.user_id;

        // Only reinitialize sync when transitioning from not-authenticated to authenticated
        // and sync is not already enabled
        if (isNowAuthenticated && !this.wasAuthenticated && !isSyncEnabled()) {
          logger.main.info('[RepositoryManager] Auth state changed to authenticated, reinitializing sync...');
          this.reinitializeSyncWithNewConfig().catch(err => {
            logger.main.error('[RepositoryManager] Failed to reinitialize sync after auth:', err);
          });
        }

        // Startup maintenance releases before sign-in completes, so the drain
        // above usually has no account id to key replica identities against.
        // This is the retry that actually clears it on a normal launch.
        if (isNowAuthenticated && !this.wasAuthenticated) {
          drainAllLegacyPendingUpdates().catch(err => {
            logger.main.error('[RepositoryManager] Legacy pending-update drain failed after auth:', err);
          });
        }

        this.wasAuthenticated = isNowAuthenticated;
      });
    } catch (error) {
      logger.main.error('[RepositoryManager] Failed to initialize repositories:', error);
      throw error;
    }
  }

  /**
   * Get the session store instance (potentially wrapped with sync)
   */
  getSessionStore(): SessionStore {
    if (!this.sessionStore) {
      throw new Error('RepositoryManager not initialized. Call initialize() first.');
    }
    return this.sessionStore;
  }

  /**
   * Get the base session store (without sync wrapper)
   * Used for methods like claimQueuedPrompt that are specific to PGLite
   */
  getBaseSessionStore(): SessionStore {
    if (!this.baseSessionStore) {
      throw new Error('RepositoryManager not initialized. Call initialize() first.');
    }
    return this.baseSessionStore;
  }

  /**
   * Get the workspace repository instance
   */
  getWorkspaceRepository(): WorkspaceRepository {
    if (!this.workspaceRepository) {
      throw new Error('RepositoryManager not initialized. Call initialize() first.');
    }
    return this.workspaceRepository;
  }

  /**
   * Get the documents repository instance
   */
  getDocumentsRepository(): DocumentsRepository {
    if (!this.documentsRepository) {
      throw new Error('RepositoryManager not initialized. Call initialize() first.');
    }
    return this.documentsRepository;
  }

  /**
   * Check if repositories are initialized
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Get the session file store instance
   */
  getSessionFileStore(): SessionFileStore {
    if (!this.sessionFileStore) {
      throw new Error('RepositoryManager not initialized. Call initialize() first.');
    }
    return this.sessionFileStore;
  }

  /**
   * Get the agent messages store instance
   */
  getAgentMessagesStore(): AgentMessagesStore {
    if (!this.agentMessagesStore) {
      throw new Error('RepositoryManager not initialized. Call initialize() first.');
    }
    return this.agentMessagesStore;
  }

  /**
   * Get the base (unwrapped) agent messages store.
   * Use this when saving messages from sync to avoid feedback loops.
   */
  getBaseAgentMessagesStore(): AgentMessagesStore {
    if (!this.baseAgentMessagesStore) {
      throw new Error('RepositoryManager not initialized. Call initialize() first.');
    }
    return this.baseAgentMessagesStore;
  }

  getPendingSubmissionStore(): PendingSubmissionStore {
    if (!this.pendingSubmissionStore) {
      throw new Error('RepositoryManager not initialized. Call initialize() first.');
    }
    return this.pendingSubmissionStore;
  }

  /**
   * Get the queued prompts store instance.
   * Used for atomic prompt claiming and queue management.
   */
  getQueuedPromptsStore(): QueuedPromptsStore {
    if (!this.queuedPromptsStore) {
      throw new Error('RepositoryManager not initialized. Call initialize() first.');
    }
    return this.queuedPromptsStore;
  }

  /**
   * Get the session wakeups store instance.
   * Used by SessionWakeupScheduler and IPC handlers.
   */
  getSessionWakeupsStore(): SessionWakeupsStore {
    if (!this.sessionWakeupsStore) {
      throw new Error('RepositoryManager not initialized. Call initialize() first.');
    }
    return this.sessionWakeupsStore;
  }

  /**
   * Reinitialize sync with new configuration.
   * Called when sync settings are changed at runtime.
   */
  async reinitializeSyncWithNewConfig(): Promise<void> {
    logger.main.info('[RepositoryManager] reinitializeSyncWithNewConfig called', {
      initialized: this.initialized,
      hasBaseSessionStore: !!this.baseSessionStore,
      hasBaseAgentMessagesStore: !!this.baseAgentMessagesStore,
    });

    if (!this.initialized || !this.baseSessionStore || !this.baseAgentMessagesStore) {
      logger.main.warn('[RepositoryManager] Cannot reinitialize sync - not initialized yet');
      return;
    }

    logger.main.info('[RepositoryManager] Reinitializing sync with new configuration...');

    // Reinitialize sync (this shuts down existing sync and starts new one if enabled)
    this.sessionStore = await reinitializeSync(this.baseSessionStore);
    AISessionsRepository.setStore(this.sessionStore);

    // Rewrap agent messages store with sync if enabled
    this.agentMessagesStore = isSyncEnabled()
      ? createSyncedAgentMessagesStore(this.baseAgentMessagesStore)
      : this.baseAgentMessagesStore;
    AgentMessagesRepository.setStore(this.agentMessagesStore);

    logger.main.info('[RepositoryManager] Sync reinitialization complete, sync enabled:', isSyncEnabled());

    // Also reinitialize tracker sync for all open workspaces
    // Tracker sync requires a workspace path (for project identity via git remote)
    // Every rail project of every window, not only each window's first one.
    for (const workspacePath of listOpenWorkspacePaths()) {
      initializeTrackerSync(workspacePath).catch(err => {
        logger.main.error('[RepositoryManager] Failed to initialize tracker sync for workspace:', err);
      });
      // Usually a no-op -- the window already swept on open. It matters when
      // that sweep failed because the database was not up yet: this is the
      // only later trigger a single-window workspace gets.
      ensureWorkspaceLocalNumbersInBackground(workspacePath);
    }
  }

  /**
   * Clean up resources
   */
  async cleanup(): Promise<void> {
    // Unsubscribe from auth state changes
    if (this.authListenerUnsubscribe) {
      this.authListenerUnsubscribe();
      this.authListenerUnsubscribe = null;
    }

    // Shutdown sync first
    shutdownTrackerSync();
    shutdownSync();

    if (this.sessionStore) {
      AISessionsRepository.clearStore();
    }
    if (this.sessionFileStore) {
      SessionFilesRepository.clearStore();
    }
    if (this.agentMessagesStore) {
      AgentMessagesRepository.clearStore();
    }
    TranscriptMigrationRepository.clearService();
    this.sessionStore = null;
    this.sessionFileStore = null;
    this.agentMessagesStore = null;
    this.workspaceRepository = null;
    this.documentsRepository = null;
    this.queuedPromptsStore = null;
    this.sessionWakeupsStore = null;
    this.initialized = false;
    this.wasAuthenticated = false;
  }
}

// Export singleton instance
export const repositoryManager = new RepositoryManager();

// Export convenience getters
export function getSessionStore(): SessionStore {
  return repositoryManager.getSessionStore();
}

export function getBaseSessionStore(): SessionStore {
  return repositoryManager.getBaseSessionStore();
}

export function getWorkspaceRepository(): WorkspaceRepository {
  return repositoryManager.getWorkspaceRepository();
}

export function getDocumentsRepository(): DocumentsRepository {
  return repositoryManager.getDocumentsRepository();
}

export function getSessionFileStore(): SessionFileStore {
  return repositoryManager.getSessionFileStore();
}

export function getAgentMessagesStore(): AgentMessagesStore {
  return repositoryManager.getAgentMessagesStore();
}

export function getBaseAgentMessagesStore(): AgentMessagesStore {
  return repositoryManager.getBaseAgentMessagesStore();
}

export function getQueuedPromptsStore(): QueuedPromptsStore {
  return repositoryManager.getQueuedPromptsStore();
}

export function getPendingSubmissionStore(): PendingSubmissionStore {
  return repositoryManager.getPendingSubmissionStore();
}

export function getSessionWakeupsStore(): SessionWakeupsStore {
  return repositoryManager.getSessionWakeupsStore();
}
