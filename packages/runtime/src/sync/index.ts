/**
 * Session Sync Module
 *
 * Provides optional real-time sync of AI sessions across devices using CollabV3.
 *
 * Usage:
 *
 * ```typescript
 * import { createCollabV3Sync, createSyncedSessionStore } from '@nimbalyst/runtime/sync';
 *
 * // 1. Create sync provider with JWT auth
 * const syncProvider = createCollabV3Sync({
 *   serverUrl: 'wss://sync.nimbalyst.com',
 *   jwt: stytchSessionJwt, // User ID extracted from 'sub' claim
 *   encryptionKey: derivedKey, // Required for E2E encryption
 * });
 *
 * // 2. Wrap your existing session store
 * const baseStore = createPGLiteSessionStore(...);
 * const syncedStore = createSyncedSessionStore(baseStore, syncProvider);
 *
 * // 3. Use the synced store
 * AISessionsRepository.setStore(syncedStore);
 *
 * // 4. Optionally set up message sync
 * const messageSyncHandler = createMessageSyncHandler(syncProvider);
 * // Call messageSyncHandler.onMessageCreated() after each message
 * ```
 *
 * The sync layer is completely optional. If not configured, the app works
 * exactly as before with local-only storage.
 */

export type {
  SyncConfig,
  SyncStatus,
  SyncProvider,
  SessionChange,
  SyncedSessionMetadata,
  SyncedQueuedPrompt,
  SessionIndexEntry,
  ProjectIndexEntry,
  ProjectConfig,
  SyncedSlashCommand,
  EncryptedAttachment,
  DeviceInfo,
  CreateSessionRequest,
  CreateSessionResponse,
  VoiceToolRequest,
  VoiceToolResponse,
  SessionControlMessage,
  SyncedSettings,
  SyncedAvailableModel,
  SyncedProviderInfo,
  SyncedTrackerPersonalStateChange,
  EncryptedTrackerPersonalStatePayload,
  SessionIndexData,
  PushChangeOutcome,
  IndexPublishOutcome,
} from './types';
export {
  filterSessionsForPersonalSync,
  isSessionEligibleForPersonalSync,
} from './types';

export { createCollabV3Sync } from './CollabV3Sync';
export { createPersonalSyncWriteGate, describePersonalSyncWriteGate } from './personalSyncWriteGate';
export type { PersonalSyncWriteGateSnapshot, PersonalSyncWriteGateState, PersonalSyncBlockReason } from './personalSyncWriteGate';
export { IndexEntryDecryptionError, isIndexEntryDecryptionError } from './indexEntryDecryptionError';
export { createExtensionAwarenessBridge } from './extensionAwarenessBridge';
export type {
  ExtensionAwarenessBridge,
  ExtensionAwarenessTransport,
  ExtensionAwarenessUser,
} from './extensionAwarenessBridge';
export { deriveTrackerPersonalStateKey } from './trackerPersonalStateKey';
export { deriveEncryptionKey, personalSyncEncryptionSalt } from './encryptionKey';
export { setSyncImageCompressor } from './syncContentTruncator';
export type { SyncImageCompressor } from './syncContentTruncator';
export { setSyncLocalImageLoader } from './syncDisplayImages';
export type { SyncLocalImageLoader } from './syncDisplayImages';

export {
  setSyncClientInfo,
  getSyncClientInfo,
  appendSyncClientParams,
  type SyncClientInfo,
} from './syncClientInfo';

export {
  DEFAULT_TEAM_INBOX_CONNECT_CONCURRENCY,
  TeamInboxFanIn,
  TeamInboxOrgClient,
  isActivityRef,
} from './TeamInboxSync';
export type {
  TeamInboxFanInConfig,
  TeamInboxMaterializedDelivery,
  TeamInboxOrgClientConfig,
  TeamInboxOrgClientLike,
  TeamInboxOrgConnectionStatus,
  TeamInboxOrgDescriptor,
  TeamInboxOrgEvent,
  TeamInboxOrganizationState,
  TeamInboxSnapshot,
  TeamInboxUnavailableDelivery,
  TeamInboxWatermark,
  TeamInboxWireDelivery,
  TeamPresenceMember,
  PresenceDesiredStatus,
} from './TeamInboxSync';

export {
  ConversationSync,
  ConversationSyncError,
} from './ConversationSync';
export type {
  ConversationAppendInput,
  ConversationHistoryPage,
  ConversationSyncConfig,
  ConversationSyncEvent,
  ConversationTarget,
} from './ConversationSync';

export {
  FeedbackRequestSync,
  FeedbackRequestSyncError,
} from './FeedbackRequestSync';
export type {
  FeedbackRequestNudgeReceipt,
  FeedbackRequestSyncConfig,
  FeedbackRequestSyncEvent,
  FeedbackRequestSyncState,
  FeedbackRequestTarget,
} from './FeedbackRequestSync';

export {
  createSyncedSessionStore,
  createMessageSyncHandler,
  type SyncedSessionStoreOptions,
} from './SyncedSessionStore';

export {
  DocumentSyncProvider,
  createDocumentSyncProvider,
} from './DocumentSync';

export { LocalDocumentReplica } from './LocalDocumentReplica';
export {
  OutboxDrainer,
  OutboxWriteRejectedError,
  isConfirmedOutboxRevocationCode,
  outboxRetryDelayMs,
  OUTBOX_RETRY_BASE_MS,
  OUTBOX_RETRY_MAX_MS,
  OUTBOX_STUCK_ATTEMPTS,
} from './OutboxDrainer';
export {
  COLLAB_CLOSE_ACCESS_REVOKED,
  COLLAB_CLOSE_REMOVED_FROM_TEAM,
  collabAccessRevokedMessage,
  isCollabAccessRevokedCloseCode,
} from './collabCloseCodes';
export type {
  OutboxDrainBatch,
  OutboxDrainSendResult,
  OutboxDrainTransport,
  OutboxDrainerOptions,
  OutboxDrainResult,
  StuckOutboxDocument,
  UnreadableOutboxDocument,
} from './OutboxDrainer';
export type {
  LocalDocumentReplicaOptions,
  LocalReplicaCompactionOptions,
  LocalDocumentReplicaState,
  ApplyRemoteReplicaUpdate,
  LocalReplicaReplayBatch,
} from './LocalDocumentReplica';
export { DEFAULT_LOCAL_REPLICA_COMPACTION } from './LocalDocumentReplica';
export type {
  LocalReplicaIdentity,
  LocalReplicaCompleteness,
  LocalReplicaUpdateSource,
  LocalReplicaOutboxState,
  LocalDocumentReplicaOutboxState,
  LocalReplicaUpdate,
  LocalReplicaOutboxEntry,
  LocalReplicaPendingOutbox,
  LoadedLocalReplica,
  AppendLocalReplicaUpdateInput,
  AppendRemoteReplicaUpdatesInput,
  ReplaceLocalReplicaSnapshotInput,
  LocalReplicaStorageUsage,
  LocalReplicaStore,
} from './LocalReplicaStore';

export {
  isValidCollabDocumentId,
  encodeDocumentRoomId,
} from './collabDocumentId';

export {
  CollabHistoryClient,
  CollabHistoryError,
} from './collabHistoryClient';

export type {
  CollabHistoryClientConfig,
  CreateRevisionInput,
  LoadedRevision,
} from './collabHistoryClient';

export type {
  DocumentSyncConfig,
  DocumentSyncStatus,
  AwarenessState,
  SerializedRelativePosition,
  DocClientMessage,
  DocServerMessage,
} from './documentSyncTypes';


// ============================================================================
// Tracker sync (rewrite in progress)
// ============================================================================
//
// The TrackerSyncProvider / trackerSyncTypes module has been removed as part
// of the tracker sync rewrite (see design/Collaboration/tracker-sync-redesign.md
// and the phase-1 deletion described there).
//
// Phase 1 exports the metadata-layer wire protocol as type-only declarations
// from `./trackerProtocol`. The phase-3 client engine
// (`TrackerSyncEngine`, replaces `TrackerSyncProvider`) will be added when
// phase 3 lands.

export type {
  TeamProjectId,
  TrackerRoomId,
  SyncId,
  TrackerItemEnvelope,
  TrackerNavigationEnvelope,
  TrackerItemPayload,
  TrackerCommentEntry,
  TrackerIdentity,
  TrackerPayloadSystem,
  LabelEntry,
  TrackerClientMessage,
  TrackerServerMessage,
  TrackerSyncRequestMessage,
  TrackerMutationRequestMessage,
  TrackerNavigationSyncRequestMessage,
  TrackerNavigationMutationRequestMessage,
  TrackerSetConfigMessage,
  TrackerPingMessage,
  TrackerPresenceMessage,
  TrackerSyncResponseMessage,
  TrackerDeltaMessage,
  TrackerMutationAckMessage,
  TrackerNavigationSyncResponseMessage,
  TrackerNavigationDeltaMessage,
  TrackerNavigationMutationAckMessage,
  TrackerMutationRejectCode,
  TrackerConfigBroadcastMessage,
  TrackerPongMessage,
  TrackerPresenceRosterMessage,
  TrackerPresenceDeltaMessage,
  TrackerPresenceMember,
  TrackerErrorMessage,
  TrackerRoomConfig,
  TrackerTransactionState,
  TrackerTransactionRow,
  TrackerItemRow,
  TrackerBodyCacheRow,
} from '@nimbalyst/tracker-engine';

export {
  buildTrackerRoomId,
  stripLocalOnlyFields,
  LOCAL_ONLY_PAYLOAD_FIELDS,
  SYNC_ID_INITIAL,
} from '@nimbalyst/tracker-engine';

export {
  decodeTrackerSavedViewEnvelopePlaintext,
} from '@nimbalyst/tracker-engine';

export {
  IndexedDbTrackerPersistence,
  InMemoryTrackerPersistence,
} from '@nimbalyst/tracker-engine';

export type {
  IndexedDbTrackerSavedViewRow,
  StoredTrackerItem,
  TrackerPersistence,
  TrackerRowSnapshot,
} from '@nimbalyst/tracker-engine';

export {
  applyLabelDiff,
  mergeLabelMaps,
  normalizeLegacyLabelValues,
  projectLabelsToValues,
} from '@nimbalyst/tracker-engine';

export type {
  LabelsMap,
} from '@nimbalyst/tracker-engine';

// `CollabLexicalProvider`, `HeadlessLexicalYDoc`, and
// `MarkdownCollabContentAdapter` are deliberately NOT re-exported here -- they
// pull the Lexical editor graph, and this barrel is imported by the Electron
// main process. Import them from `@nimbalyst/runtime/collab-lexical`.
export {
  createRevisionAdapterFromCollabContent,
  previewRevisionSnapshot,
  type CollabAdapterRevisionBridgeOptions,
} from './revisionSnapshotBridge';

export {
  TrackerSyncEngine,
} from '@nimbalyst/tracker-engine';

export type {
  TrackerSyncEngineConfig,
  TrackerSyncStatus,
  TrackerPresenceIdentity,
  TrackerPresenceParticipant,
  AppliedTrackerItem,
  RejectedTrackerMutation,
  TrackerNavigationSyncHooks,
  TrackerSchemaSyncHooks,
} from '@nimbalyst/tracker-engine';

export {
  isTrackerNavigationEntry,
  compareTrackerNavigationEntries,
} from './trackerNavigation';

export type {
  TrackerNavigationEntry,
  TrackerNavigationFolder,
  TrackerNavigationOwnership,
  TrackerTypePlacement,
} from './trackerNavigation';

export {
  TeamSyncProvider,
} from './TeamSync';

export type {
  TeamSyncConfig,
  TeamSyncStatus,
  TeamState,
  MemberInfo as TeamMemberInfo,
  DocIndexEntry as TeamDocIndexEntry,
  DocumentPlacementOptions as TeamDocumentPlacementOptions,
  FolderNode,
} from './teamSyncTypes';

export {
  ProjectSyncProvider,
} from './ProjectSyncProvider';

export type {
  ProjectSyncConfig,
  ProjectSyncFileUpdate,
  ProjectSyncManifestFile,
  ProjectSyncResponse,
  ProjectFilePushOutcome,
} from './ProjectSyncProvider';
