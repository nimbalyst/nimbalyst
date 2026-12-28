import type {
  IndexPageRequestMessage,
  IndexPageResponseMessage,
  IndexChangesAvailableMessage,
  PersonalStatePageRequestMessage,
  PersonalStatePageResponseMessage,
} from './indexReplication.js';
/**
 * PersonalSessionRoom + PersonalIndexRoom wire protocol.
 *
 * Session sync, session index, device presence, mobile push, settings sync.
 * All three concerns share one WebSocket message router on the client side
 * and one `ClientMessage` / `ServerMessage` union here.
 */

// ============================================================================
// Client -> Server Messages
// ============================================================================

export type ClientMessage =
  | { type: 'beginSessionReplay'; activityAt: number }
  | IndexPageRequestMessage
  | PersonalStatePageRequestMessage
  | SyncRequestMessage
  | AppendMessageMessage
  | UpdateMetadataMessage
  | DeleteSessionMessage
  | IndexSyncRequestMessage
  | IndexUpdateMessage
  | IndexClientMetadataPatchMessage
  | IndexBatchUpdateMessage
  | IndexTranscriptSyncBatchMessage
  | IndexDeleteMessage
  | FileIndexUpdateMessage
  | FileIndexDeleteMessage
  | DeviceAnnounceMessage
  | CreateSessionRequestMessage
  | CreateSessionResponseMessage
  | CreateWorktreeRequestMessage
  | CreateWorktreeResponseMessage
  | VoiceToolRequestMessage
  | VoiceToolResponseMessage
  | SessionControlCommandMessage
  | SessionContextUpdateMessage
  | RegisterPushTokenMessage
  | UnregisterPushTokenMessage
  | RegisterLiveActivityTokenMessage
  | UnregisterLiveActivityTokenMessage
  | FleetActivityUpdateMessage
  | RequestMobilePushMessage
  | ProjectConfigUpdateMessage
  | SettingsSyncMessage
  | ReadReceiptSyncMessage
  | TrackerPersonalStateSyncMessage
  | PingMessage;

/** Keep-alive ping message */
export interface PingMessage {
  type: 'ping';
}

/** Request messages since a cursor */
export interface SyncRequestMessage {
  type: 'syncRequest';
  sinceId?: string;
  sinceSeq?: number;
}

/** Append a new message to the session */
export interface AppendMessageMessage {
  type: 'appendMessage';
  message: EncryptedMessage;
}

/** Update session metadata */
export interface UpdateMetadataMessage {
  type: 'updateMetadata';
  metadata: Partial<SessionMetadata>;
}

/** Delete a session */
export interface DeleteSessionMessage {
  type: 'deleteSession';
}

/** Request index sync. If `since` is provided, only returns entries updated after that timestamp. */
export interface IndexSyncRequestMessage {
  type: 'indexSyncRequest';
  projectId?: string;
  /** Unix ms timestamp. When set, server returns only sessions/projects updated after this time. */
  since?: number;
}

/** Update session in index (from desktop after local change) */
export interface IndexUpdateMessage {
  type: 'indexUpdate';
  session: SessionIndexEntry;
}

/**
 * Patch metadata-only session index fields without touching updated_at or
 * forcing a project stats recalculation.
 */
export interface IndexClientMetadataPatchMessage {
  type: 'indexClientMetadataPatch';
  patch: IndexClientMetadataPatch;
}

export interface IndexClientMetadataPatch {
  sessionId: string;
  /** Encrypted client metadata blob (base64) - opaque to server */
  encryptedClientMetadata?: string;
  /** IV for client metadata decryption (base64) */
  clientMetadataIv?: string;
  /** Whether the session is currently executing (processing AI request) */
  isExecuting?: boolean;
  /** Unix timestamp ms when this session was last read by any device */
  lastReadAt?: number;
  /** Host-owned "transcript not synced" mark; omitted keeps the stored value. */
  transcriptSyncDisabled?: boolean;
}

/** Batch update sessions in index (for efficient bulk sync) */
export interface IndexBatchUpdateMessage {
  type: 'indexBatchUpdate';
  sessions: SessionIndexEntry[];
}

/** Most rows one indexTranscriptSyncBatch frame may carry. */
export const MAX_TRANSCRIPT_SYNC_BATCH = 500;

/**
 * Desktop to server only. Sets the plaintext transcript_sync_disabled column on
 * existing rows that differ; never creates a row and never touches the encrypted
 * client metadata. Counted as one socket write. Always answered with
 * indexTranscriptSyncAck. Sent only when the server advertised
 * supportsTranscriptSyncBatch on an indexPageResponse.
 */
export interface IndexTranscriptSyncBatchMessage {
  type: 'indexTranscriptSyncBatch';
  requestId: string;
  updates: IndexTranscriptSyncUpdate[];
}

export interface IndexTranscriptSyncUpdate {
  sessionId: string;
  transcriptSyncDisabled: boolean;
}

/** Server to the sending desktop only. updatedCount counts rows whose column changed. */
export interface IndexTranscriptSyncAckMessage {
  type: 'indexTranscriptSyncAck';
  requestId: string;
  updatedCount: number;
}

/** Delete session from index */
export interface IndexDeleteMessage {
  type: 'indexDelete';
  sessionId: string;
}

/** Update or insert a file in the file index */
export interface FileIndexUpdateMessage {
  type: 'fileIndexUpdate';
  file: FileIndexEntry;
}

/** Delete a file from the file index */
export interface FileIndexDeleteMessage {
  type: 'fileIndexDelete';
  docId: string;
}

/** Announce device presence and info */
export interface DeviceAnnounceMessage {
  type: 'deviceAnnounce';
  device: DeviceInfo;
}

/** Request session creation from mobile to desktop */
export interface CreateSessionRequestMessage {
  type: 'createSessionRequest';
  request: EncryptedCreateSessionRequest;
  /** Execute on this host only. Absent preserves legacy untargeted routing. */
  targetDeviceId?: string;
}

/** Response to session creation request from desktop */
export interface CreateSessionResponseMessage {
  type: 'createSessionResponse';
  response: EncryptedCreateSessionResponse;
}

/** Encrypted session creation request (sent over wire) */
export interface EncryptedCreateSessionRequest {
  requestId: string;
  /** Encrypted project ID (base64) - required for wire protocol */
  encryptedProjectId: string;
  /** IV for project_id decryption (base64) */
  projectIdIv: string;
  /** Base64 encoded encrypted initial prompt (optional) */
  encryptedInitialPrompt?: string;
  /** Base64 encoded IV for initial prompt decryption */
  initialPromptIv?: string;
  /** Session type: "session" (default), "workstream" (parent container) */
  sessionType?: string;
  /** Parent session ID for creating child sessions within a workstream */
  parentSessionId?: string;
  /** Provider ID selected by mobile (e.g., "claude-code") */
  provider?: string;
  /** Model ID selected by mobile (e.g., "claude-code:opus") */
  model?: string;
  /** Agent role (e.g., "meta-agent", "standard"). Plaintext - no encryption needed. */
  agentRole?: string;
  timestamp: number;
}

/** Encrypted session creation response (sent over wire) */
export interface EncryptedCreateSessionResponse {
  requestId: string;
  success: boolean;
  sessionId?: string;
  error?: string;
}

/** Request worktree creation from mobile to desktop */
export interface CreateWorktreeRequestMessage {
  type: 'createWorktreeRequest';
  request: EncryptedCreateWorktreeRequest;
  /** Execute on this host only. Absent preserves legacy untargeted routing. */
  targetDeviceId?: string;
}

/** Response to worktree creation request from desktop */
export interface CreateWorktreeResponseMessage {
  type: 'createWorktreeResponse';
  response: EncryptedCreateWorktreeResponse;
}

/** Encrypted worktree creation request (sent over wire) */
export interface EncryptedCreateWorktreeRequest {
  requestId: string;
  encryptedProjectId: string;
  projectIdIv: string;
  timestamp: number;
}

/** Encrypted worktree creation response (sent over wire) */
export interface EncryptedCreateWorktreeResponse {
  requestId: string;
  success: boolean;
  error?: string;
}

/** Request a desktop-hosted voice tool from mobile (e.g. project memory) */
export interface VoiceToolRequestMessage {
  type: 'voiceToolRequest';
  request: EncryptedVoiceToolRequest;
}

/** Response to a voice-tool request from desktop */
export interface VoiceToolResponseMessage {
  type: 'voiceToolResponse';
  response: EncryptedVoiceToolResponse;
}

/** Encrypted voice-tool request (toolName/args carry project knowledge). */
export interface EncryptedVoiceToolRequest {
  requestId: string;
  encryptedProjectId: string;
  projectIdIv: string;
  encryptedToolName: string;
  toolNameIv: string;
  encryptedArgs: string;
  argsIv: string;
  timestamp: number;
}

/** Encrypted voice-tool response. */
export interface EncryptedVoiceToolResponse {
  requestId: string;
  success: boolean;
  encryptedResult?: string;
  resultIv?: string;
  encryptedError?: string;
  errorIv?: string;
}

/** Generic session control command - the sync layer just passes these through */
export interface SessionControlCommandMessage {
  type: 'sessionControl';
  message: SessionControlMessage;
}

/** Generic session control message payload */
export interface SessionControlMessage {
  sessionId: string;
  /** Message type - receiver decides how to handle */
  messageType: string;
  /** Arbitrary payload - receiver interprets based on messageType */
  payload?: Record<string, unknown>;
  timestamp: number;
  sentBy: 'desktop' | 'mobile';
  /** Stable ID of the sending device. Absent on legacy clients. */
  sentByDeviceId?: string;
  /** Deliver to this device only. Absent preserves legacy broadcast routing. */
  targetDeviceId?: string;
}

/**
 * A session's live context-window usage, relayed to the user's other devices
 * and never stored. Every assistant step changes it; persisting each value
 * cost an index row rewrite plus a replication journal entry. The stored
 * index row still gets the last value at the turn boundary.
 *
 * `encryptedContext` decrypts to client-metadata JSON holding only
 * `currentContext: { tokens, contextWindow }`. `at` orders updates.
 */
export interface LiveSessionContext {
  sessionId: string;
  encryptedContext: string;
  contextIv: string;
  at: number;
}

export interface SessionContextUpdateMessage {
  type: 'sessionContextUpdate';
  update: LiveSessionContext;
}

/** Register a push notification token for this device */
export interface RegisterPushTokenMessage {
  type: 'registerPushToken';
  token: string;
  platform: 'ios' | 'android';
  deviceId: string;
}

/** Remove the registered push notification token for this device */
export interface UnregisterPushTokenMessage {
  type: 'unregisterPushToken';
  deviceId: string;
}

/**
 * Which ActivityKit token this is.
 *
 * They are not interchangeable and they are not the device token either. A
 * push-to-start token belongs to the app and lets the server create an activity
 * on a phone whose owner has not opened the app; an update token belongs to one
 * live activity and dies with it. Sending a content-state update to a
 * push-to-start token, or a start payload to an update token, fails at APNs with
 * an error that reads like a bad token — so the kinds are stored separately and
 * never merged.
 */
export type LiveActivityTokenKind = 'pushToStart' | 'update';

/**
 * Register an ActivityKit push token for the Live Activity lane.
 *
 * Deliberately a different message from `registerPushToken`: the alert lane and
 * the Live Activity lane use different APNs topics and different payload shapes,
 * and conflating the two kinds of token server-side would send fleet updates to
 * the alert channel or vice versa.
 */
export interface RegisterLiveActivityTokenMessage {
  type: 'registerLiveActivityToken';
  token: string;
  kind: LiveActivityTokenKind;
  deviceId: string;
  /** Only iOS has Live Activities today; carried so the server never has to guess. */
  platform: 'ios';
  /** `development` uses the APNs sandbox host. Absent means production. */
  environment?: 'development' | 'production';
}

/**
 * Drop a Live Activity token.
 *
 * Sent when the activity ends, when the user turns the feature off, and when the
 * phone notices its own activity is gone. Omitting `kind` drops both kinds for
 * the device, which is what turning the feature off means.
 */
export interface UnregisterLiveActivityTokenMessage {
  type: 'unregisterLiveActivityToken';
  deviceId: string;
  kind?: LiveActivityTokenKind;
  /** Optional identity prevents an old activity from unregistering a newer token. */
  token?: string;
}

/**
 * One row on the Live Activity card.
 *
 * Plaintext, like the existing push titles: the plan settled that lock-screen
 * exposure of session names rather than coarsening to counts-plus-project.
 */
export interface FleetActivityRow {
  sessionId: string;
  title: string;
  /** Workspace basename. The card has no room for a path. */
  project: string;
  state: 'approval' | 'decision' | 'failed' | 'stalled' | 'running' | 'completed';
  /** Epoch ms this session entered `state`; the phone ticks the elapsed time itself. */
  since: number;
}

/**
 * The whole ambient fleet, as the phone renders it.
 *
 * The same derived value the macOS menu bar strip renders, so the two surfaces
 * cannot disagree. `revision` is monotonic per desktop process and lets the
 * server (and the phone) drop an update that arrives out of order.
 */
export interface FleetActivitySnapshot {
  running: number;
  needsApproval: number;
  needsDecision: number;
  failed: number;
  stalled: number;
  unread: number;
  /** Ranked, at most three: waiting/failed/stalled first, then running, then recently finished. */
  rows: FleetActivityRow[];
  /** Active sessions that did not fit in `rows`. */
  overflow: number;
  revision: number;
  /** Epoch ms the desktop generated this. */
  updatedAt: number;
  /** How long after `updatedAt` the card should dim itself. */
  staleAfterMs: number;
}

/**
 * Desktop -> server: the fleet changed, update the Live Activity.
 *
 * Coalesced on the desktop — this arrives on transitions, not on streaming
 * ticks. The server decides between starting, updating and ending an activity
 * from the payload and the tokens it holds.
 */
export interface FleetActivityUpdateMessage {
  type: 'fleetActivityUpdate';
  activity: FleetActivitySnapshot;
  /**
   * Whether this desktop is itself displaying the fleet right now.
   *
   * Deliberately on the message rather than on the snapshot: it is routing
   * metadata, not card content, and the snapshot is sent verbatim to the phone
   * as `content-state`. The server pairs this with its own presence check
   * before suppressing the card — a Mac that says it is showing the strip but
   * that nobody is sitting at should not silence the phone. Absent from older
   * desktops, and absent means "not showing", which preserves the previous
   * always-publish behaviour.
   */
  shownOnDesktop?: boolean;
}

/** Request to send a push notification to mobile devices */
export interface RequestMobilePushMessage {
  type: 'requestMobilePush';
  sessionId: string;
  title: string;
  body: string;
  /** Device ID of the requesting device, used for active-device routing */
  requestingDeviceId?: string;
  /**
   * Correlates the `mobilePushResult` frame with this request. Absent on older
   * clients, and the server only acknowledges when it is present — an unknown
   * discriminator is a decoding risk for clients that predate the result frame.
   */
  requestId?: string;
  /**
   * Explicit user-authorized attention request. Bypasses presence suppression:
   * the notification is delivered even when the user is demonstrably at another
   * device. Subject to a server-side rate limit.
   */
  force?: boolean;
  /** Short machine-readable cause, for rate limiting and audit. */
  reason?: string;
}

/** Update project config (encrypted blob with commands, etc.) */
export interface ProjectConfigUpdateMessage {
  type: 'projectConfigUpdate';
  /** Encrypted project ID (must match existing project_index entry) */
  encryptedProjectId: string;
  projectIdIv: string;
  /** Encrypted project config blob (base64 AES-GCM). Optional when only updating gitRemoteHash. */
  encryptedConfig?: string;
  /** IV for config decryption (base64) */
  configIv?: string;
  /** SHA-256 hash of the git remote URL (plaintext, used for ProjectSyncRoom routing) */
  gitRemoteHash?: string;
}

/** Sync encrypted settings to other devices */
export interface SettingsSyncMessage {
  type: 'settingsSync';
  settings: EncryptedSettingsPayload;
}

/**
 * Sync a personal read receipt (unread-indicator state for a tracker/doc) to
 * the user's other devices. Personal channel ONLY — read receipts are personal
 * per-user state ABOUT team objects and must never travel on team rooms.
 */
export interface ReadReceiptSyncMessage {
  type: 'readReceipt';
  receipt: EncryptedReadReceiptPayload;
}

/**
 * Encrypted read-receipt payload. The `receiptKey` (a hash of
 * entityKind|entityId|scope) is plaintext so the server can last-writer-wins
 * dedup per entity without learning the id/scope; `version` (the receipt's
 * epoch-ms watermark) drives that LWW. The entity id/scope + watermark values
 * live inside the encrypted blob.
 */
export interface EncryptedReadReceiptPayload {
  /** Opaque per-entity routing/LWW key: hex(sha256(entityKind|entityId|scope)). */
  receiptKey: string;
  /** Encrypted JSON { entityKind, entityId, scope, lastViewedAt, lastSeenVersion } (base64). */
  encryptedReceipt: string;
  /** IV for receipt decryption (base64). */
  receiptIv: string;
  /** Device id of sender. */
  deviceId: string;
  /** Advance-only LWW version — the receipt's `lastViewedAt` (epoch ms). */
  version: number;
  /** Timestamp of the sync (epoch ms). */
  timestamp: number;
}

/** Sync an opaque tracker favorite/open mutation over the personal lane. */
export interface TrackerPersonalStateSyncMessage {
  type: 'trackerPersonalState';
  state: EncryptedTrackerPersonalStatePayload;
}

/** Server-visible envelope; scope, item id, and value remain encrypted. */
export interface EncryptedTrackerPersonalStatePayload {
  /** Hash of scope|itemId|field-kind, enabling independent LWW merges. */
  stateKey: string;
  encryptedState: string;
  stateIv: string;
  deviceId: string;
  version: number;
  timestamp: number;
}

/** Encrypted settings payload for wire transmission */
export interface EncryptedSettingsPayload {
  /** Encrypted JSON blob containing settings (base64) */
  encryptedSettings: string;
  /** IV for settings decryption (base64) */
  settingsIv: string;
  /** Device ID of sender */
  deviceId: string;
  /** Timestamp of settings sync */
  timestamp: number;
  /** Version for handling upgrades */
  version: number;
}

// ============================================================================
// Server -> Client Messages
// ============================================================================

export type ServerMessage =
  | { type: 'indexSessionExpired'; sessionId: string; activityAt: number }
  | IndexChangesAvailableMessage
  | IndexPageResponseMessage
  | PersonalStatePageResponseMessage
  | SyncResponseMessage
  | MessageBroadcastMessage
  | MetadataBroadcastMessage
  | IndexSyncResponseMessage
  | IndexBroadcastMessage
  | IndexDeleteBroadcastMessage
  | IndexTranscriptSyncAckMessage
  | ProjectBroadcastMessage
  | FileIndexBroadcastMessage
  | FileIndexDeleteBroadcastMessage
  | DevicesListMessage
  | DeviceJoinedMessage
  | DeviceLeftMessage
  | CreateSessionRequestBroadcastMessage
  | CreateSessionResponseBroadcastMessage
  | CreateWorktreeRequestBroadcastMessage
  | CreateWorktreeResponseBroadcastMessage
  | VoiceToolRequestBroadcastMessage
  | VoiceToolResponseBroadcastMessage
  | SessionControlBroadcastMessage
  | SessionContextBroadcastMessage
  | SettingsSyncBroadcastMessage
  | ReadReceiptSyncBroadcastMessage
  | TrackerPersonalStateSyncBroadcastMessage
  | MobilePushResultMessage
  | ErrorMessage;

/** Response to syncRequest */
export interface SyncResponseMessage {
  type: 'syncResponse';
  messages: EncryptedMessage[];
  metadata: SessionMetadata | null;
  hasMore: boolean;
  cursor: string | null;
}

/** Broadcast new message to other devices */
export interface MessageBroadcastMessage {
  type: 'messageBroadcast';
  message: EncryptedMessage;
  fromConnectionId?: string;
}

/** Broadcast metadata change to other devices */
export interface MetadataBroadcastMessage {
  type: 'metadataBroadcast';
  metadata: Partial<SessionMetadata>;
  fromConnectionId?: string;
}

/** Response to indexSyncRequest */
export interface IndexSyncResponseMessage {
  type: 'indexSyncResponse';
  sessions: SessionIndexEntry[];
  projects: ProjectIndexEntry[];
  files?: FileIndexEntry[];
  /** Total session count from COUNT(*) - used to detect if toArray() truncated results */
  totalSessionCount?: number;
  /** Echo of the `since` value from the request. Present only for incremental responses. */
  since?: number;
}

/** Broadcast index update to other devices */
export interface IndexBroadcastMessage {
  type: 'indexBroadcast';
  session: SessionIndexEntry;
  fromConnectionId?: string;
}

/** Broadcast session deletion to other devices */
export interface IndexDeleteBroadcastMessage {
  type: 'indexDeleteBroadcast';
  sessionId: string;
  fromConnectionId?: string;
}

/** Broadcast project update (new or updated) to other devices */
export interface ProjectBroadcastMessage {
  type: 'projectBroadcast';
  project: ProjectIndexEntry;
  fromConnectionId?: string;
}

/** Broadcast file index update to other devices */
export interface FileIndexBroadcastMessage {
  type: 'fileIndexBroadcast';
  file: FileIndexEntry;
  fromConnectionId?: string;
}

/** Broadcast file index deletion to other devices */
export interface FileIndexDeleteBroadcastMessage {
  type: 'fileIndexDeleteBroadcast';
  docId: string;
  fromConnectionId?: string;
}

/** List of currently connected devices (sent on connect and device changes) */
export interface DevicesListMessage {
  type: 'devicesList';
  devices: DeviceInfo[];
}

/** Broadcast when a device joins */
export interface DeviceJoinedMessage {
  type: 'deviceJoined';
  device: DeviceInfo;
}

/** Broadcast when a device leaves */
export interface DeviceLeftMessage {
  type: 'deviceLeft';
  deviceId: string;
}

/** Broadcast session creation request to other devices (desktop receives this) */
export interface CreateSessionRequestBroadcastMessage {
  type: 'createSessionRequestBroadcast';
  request: EncryptedCreateSessionRequest;
  /** Host selected to execute this request. */
  targetDeviceId?: string;
  fromConnectionId?: string;
}

/** Broadcast session creation response to other devices (mobile receives this) */
export interface CreateSessionResponseBroadcastMessage {
  type: 'createSessionResponseBroadcast';
  response: EncryptedCreateSessionResponse;
  fromConnectionId?: string;
}

/** Broadcast worktree creation request to other devices (desktop receives this) */
export interface CreateWorktreeRequestBroadcastMessage {
  type: 'createWorktreeRequestBroadcast';
  request: EncryptedCreateWorktreeRequest;
  /** Host selected to execute this request. */
  targetDeviceId?: string;
  fromConnectionId?: string;
}

/** Broadcast voice-tool request to other devices (desktop receives this) */
export interface VoiceToolRequestBroadcastMessage {
  type: 'voiceToolRequestBroadcast';
  request: EncryptedVoiceToolRequest;
  fromConnectionId?: string;
}

/** Broadcast voice-tool response to other devices (mobile receives this) */
export interface VoiceToolResponseBroadcastMessage {
  type: 'voiceToolResponseBroadcast';
  response: EncryptedVoiceToolResponse;
  fromConnectionId?: string;
}

/** Broadcast worktree creation response to other devices (mobile receives this) */
export interface CreateWorktreeResponseBroadcastMessage {
  type: 'createWorktreeResponseBroadcast';
  response: EncryptedCreateWorktreeResponse;
  fromConnectionId?: string;
}

/** Broadcast generic session control message to other devices */
export interface SessionControlBroadcastMessage {
  type: 'sessionControlBroadcast';
  message: SessionControlMessage;
  fromConnectionId?: string;
}

/** Relay of a `sessionContextUpdate` to the user's other devices. */
export interface SessionContextBroadcastMessage {
  type: 'sessionContextBroadcast';
  update: LiveSessionContext;
  fromConnectionId?: string;
}

/** Broadcast encrypted settings to other devices (mobile receives this) */
export interface SettingsSyncBroadcastMessage {
  type: 'settingsSyncBroadcast';
  settings: EncryptedSettingsPayload;
  fromConnectionId?: string;
}

/** Broadcast a read receipt to the user's other devices (or replay on connect). */
export interface ReadReceiptSyncBroadcastMessage {
  type: 'readReceiptBroadcast';
  receipt: EncryptedReadReceiptPayload;
  fromConnectionId?: string;
}

/** Broadcast/replay of an encrypted tracker personal-state mutation. */
export interface TrackerPersonalStateSyncBroadcastMessage {
  type: 'trackerPersonalStateBroadcast';
  state: EncryptedTrackerPersonalStatePayload;
  fromConnectionId?: string;
}

/** Why a reachable device was not sent a given push. */
export type SkipReason =
  /** The device that asked for the push. */
  | 'requesting_device'
  /** Connected, foreground, and recently used — the user is already looking at it. */
  | 'device_present'
  /** APNs/FCM rejected the token; the server drops it. */
  | 'bad_token'
  /** The push provider failed for this token. */
  | 'send_failed';

/** Why a push request produced no delivery at all. */
export type PushRejectionCause =
  | 'no_registered_tokens'
  | 'rate_limited'
  | 'suppressed_active_device'
  | 'unknown_session'
  | 'provider_error'
  /** Client-side only: no result frame arrived before the timeout. */
  | 'no_ack';

/**
 * Acknowledgement for a `requestMobilePush`. Sent only when the request carried
 * a `requestId`, so it is strictly opt-in for older clients.
 */
export interface MobilePushResultMessage {
  type: 'mobilePushResult';
  requestId: string;
  sessionId: string;
  accepted: boolean;
  attemptedCount: number;
  deliveredCount: number;
  skipped: Array<{ deviceId: string; reason: SkipReason }>;
  rejection?: PushRejectionCause;
}

/** Error response */
export interface ErrorMessage {
  type: 'error';
  code: string;
  message: string;
  requestId?: string;
}

// ============================================================================
// Data Types
// ============================================================================

/**
 * Information about a connected device.
 * Used for device awareness/presence in the PersonalIndexRoom.
 */
export interface DeviceInfo {
  /** Unique device ID (stable across sessions, generated per device) */
  deviceId: string;
  /** Server-owned inventory visibility; never affects session ownership. */
  inventoryHidden?: boolean;
  /** Human-readable device name (e.g., "MacBook Pro", "iPhone 15") */
  name: string;
  /** Device type for icon display */
  type: 'desktop' | 'mobile' | 'tablet' | 'headless' | 'unknown';
  /** Platform (e.g., "macos", "ios", "windows", "android", "web") */
  platform: string;
  /** App version */
  appVersion?: string;
  /** When this device connected (Unix timestamp ms) */
  connectedAt: number;
  /** Last activity timestamp (Unix timestamp ms) - updated on user interaction */
  lastActiveAt: number;
  /** Whether the app window is currently focused (optional for backwards compatibility) */
  isFocused?: boolean;
  /** Derived status for presence display (optional for backwards compatibility) */
  status?: 'active' | 'idle' | 'away';
  /** Whether the device is currently connected (set by server, not by client) */
  isOnline?: boolean;
  /** When this device was last seen online (Unix timestamp ms, set by server on disconnect) */
  lastSeenAt?: number;
}

/**
 * Encrypted message as stored on server.
 * Content is E2E encrypted - server only sees ciphertext.
 */
export interface EncryptedMessage {
  /** ULID for global ordering */
  id: string;
  /** Monotonic sequence within session */
  sequence: number;
  /** Unix timestamp ms */
  createdAt: number;
  /** Message source */
  source: 'user' | 'assistant' | 'tool' | 'system';
  /** Direction of message */
  direction: 'input' | 'output';
  /** Base64 encoded encrypted content */
  encryptedContent: string;
  /** Base64 encoded IV for decryption */
  iv: string;
  /** Empty metadata object (all sensitive data is in encrypted_content) */
  metadata: Record<string, never>;
}

/**
 * Session metadata (stored alongside messages in PersonalSessionRoom).
 *
 * Titles are E2E encrypted: clients send `encryptedTitle` + `titleIv`, the
 * server stores ciphertext only, and clients decrypt for display. There is
 * no plaintext `title` on this interface by design -- a plaintext title
 * would leak into DO SQLite where the server (and anyone with admin access
 * to the DO) could read it.
 */
export interface SessionMetadata {
  /** Encrypted title (base64, AES-GCM) */
  encryptedTitle?: string;
  /** IV for title decryption (base64) */
  titleIv?: string;
  provider: string;
  model?: string;
  mode?: 'agent' | 'planning';
  /** Encrypted project ID (base64) - required for wire protocol */
  encryptedProjectId: string;
  /** IV for project_id decryption (base64) */
  projectIdIv: string;
  createdAt: number;
  updatedAt: number;
  /** Whether the session is currently executing (processing AI request) */
  isExecuting?: boolean;
}

/** Encrypted queued-prompt preview retained in the personal session index. */
export interface IndexEncryptedQueuedPrompt {
  options?: { mode?: "agent" | "planning"; model?: string; effortLevel?: string };
  id: string;
  encryptedPrompt: string;
  iv: string;
  timestamp: number;
  source?: string;
  encryptedAttachments?: Array<{
    id: string;
    filename: string;
    mimeType: string;
    encryptedData: string;
    iv: string;
    size: number;
    width?: number;
    height?: number;
    /** "deflate" when the plaintext bytes are raw DEFLATE. Absent otherwise. */
    compression?: 'deflate';
  }>;
}

/** Session entry in the PersonalIndexRoom */
export interface SessionIndexEntry {
  sessionId: string;
  /** Encrypted project ID (base64) - required for wire protocol */
  encryptedProjectId: string;
  /** IV for project_id decryption (base64) */
  projectIdIv: string;
  /** Encrypted title (base64) */
  encryptedTitle?: string;
  /** IV for title decryption (base64) */
  titleIv?: string;
  provider: string;
  model?: string;
  mode?: 'agent' | 'planning';
  /** Omit when a metadata-only publisher has no authoritative count. */
  messageCount?: number;
  lastMessageAt: number;
  createdAt: number;
  updatedAt: number;
  /** Whether the session is currently executing (processing AI request) */
  isExecuting?: boolean;
  /** Omitted preserves the stored queue; zero is an explicit empty queue. */
  queuedPromptCount?: number;
  /** Omitted preserves the stored preview; an empty array clears it. */
  encryptedQueuedPrompts?: IndexEncryptedQueuedPrompt[];
  /** Parent session ID (plaintext UUID); omitted preserves, null clears. */
  parentSessionId?: string | null;
  /** Structural type: 'session' (normal), 'workstream' (parent container), 'blitz' (quick task) */
  sessionType?: string;
  /** Worktree ID for git worktree association (plaintext UUID) */
  worktreeId?: string;
  /** Device that owns execution for this session (plaintext stable device ID). */
  hostDeviceId?: string;
  /** Agent role marker (e.g. 'meta-agent', 'standard'). Plaintext - drives mobile meta-agent grouping. */
  agentRole?: string;
  /** Manager session ID (plaintext UUID); omitted preserves, null clears. */
  createdBySessionId?: string | null;
  /** Whether the session is archived */
  isArchived?: boolean;
  /** Whether the session is pinned */
  isPinned?: boolean;
  /** Session ID this was branched/forked from */
  branchedFromSessionId?: string;
  /** Message ID at the branch point */
  branchPointMessageId?: number;
  /** When this session was branched (unix ms) */
  branchedAt?: number;
  /** Encrypted client metadata blob (base64) - opaque to server, decrypted by clients */
  encryptedClientMetadata?: string;
  /** IV for client metadata decryption (base64) */
  clientMetadataIv?: string;
  /** Unix timestamp ms when this session was last read by any device */
  lastReadAt?: number;
  /**
   * Host-owned "transcript not synced" mark (plaintext column transcript_sync_disabled).
   * Present is authoritative; absent means fall back to the blob's legacy key.
   * Writers omit it to keep the stored value.
   */
  transcriptSyncDisabled?: boolean;
}

/** Project entry in the PersonalIndexRoom */
export interface ProjectIndexEntry {
  /** Encrypted project ID (base64) - required for wire protocol */
  encryptedProjectId: string;
  /** IV for project_id decryption (base64) */
  projectIdIv: string;
  /** Encrypted project name (base64) - required for wire protocol */
  encryptedName: string;
  /** IV for name decryption (base64) */
  nameIv: string;
  /** Encrypted project path (base64) - optional */
  encryptedPath?: string;
  /** IV for path decryption (base64) */
  pathIv?: string;
  sessionCount: number;
  lastActivityAt: number;
  syncEnabled: boolean;
  /** Encrypted project config blob (base64) - contains commands, settings, etc. */
  encryptedConfig?: string;
  /** IV for config decryption (base64) */
  configIv?: string;
  /** SHA-256 hash of the git remote URL (plaintext, used for ProjectSyncRoom routing) */
  gitRemoteHash?: string;
}

/** File index entry for mobile markdown sync */
export interface FileIndexEntry {
  /** Document sync ID from frontmatter (plaintext, used as document room key) */
  docId: string;
  /** Encrypted project ID (base64) */
  encryptedProjectId: string;
  /** IV for project_id decryption (base64) */
  projectIdIv: string;
  /** Encrypted relative path (base64) e.g. "notes/meeting.md" */
  encryptedRelativePath: string;
  /** IV for relative_path decryption (base64) */
  relativePathIv: string;
  /** Encrypted title/filename (base64) */
  encryptedTitle: string;
  /** IV for title decryption (base64) */
  titleIv: string;
  /** Last modified timestamp (ms) */
  lastModifiedAt: number;
  /** Last time desktop pushed Yjs state (ms) */
  syncedAt: number;
}
