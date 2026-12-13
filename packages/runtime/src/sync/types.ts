/**
 * Types for the optional Y.js sync layer.
 *
 * This module provides device sync for AI sessions using Y.js CRDTs.
 * It's designed to be completely optional - the app works without it.
 */

import type { FleetActivitySnapshot, PushRejectionCause, SkipReason } from '@nimbalyst/collab-protocol';

import type { AgentMessage } from '../ai/server/types';
import type { PersonalJwt, PersonalMemberId } from '../auth/jwtScopes';
import type { SyncedReadReceipt } from '../readReceipts/readReceipts';
import type { PersonalSyncWriteGateSnapshot } from './personalSyncWriteGate';
import type { PendingSessionDeleteStorage } from './pendingSessionDeletes';

/** Caller-side knobs for {@link SyncProvider.requestMobilePush}. */
export interface MobilePushOptions {
  /**
   * Explicit user-authorized attention request. Bypasses the server's presence
   * suppression so the notification lands even when the user is at a desktop.
   */
  force?: boolean;
  /** Short machine-readable cause, e.g. 'agent_error'. Recorded server-side. */
  reason?: string;
}

/** The server's acknowledgement of a push request. */
export interface MobilePushResult {
  accepted: boolean;
  attemptedCount: number;
  deliveredCount: number;
  skipped: Array<{ deviceId: string; reason: SkipReason }>;
  rejection?: PushRejectionCause;
}

export interface SyncConfig {
  /** WebSocket server URL (e.g., ws://localhost:8787 or wss://sync.nimbalyst.com) */
  serverUrl: string;

  /**
   * Function to get a fresh JWT for authentication.
   * Called before each WebSocket connection to ensure the JWT isn't expired.
   * JWTs typically expire in ~5 minutes, so this must return a fresh one.
   */
  getJwt: () => Promise<PersonalJwt>;

  /** B2B organization ID for org-scoped room IDs. */
  orgId: string;

  /**
   * Stable user ID for room ID construction.
   * In Stytch B2B, the JWT 'sub' claim is the member ID which differs per org.
   * After a team session exchange, the JWT sub becomes the team org member ID,
   * but sync room IDs must use the personal org member ID to stay consistent
   * across devices. If provided, this takes precedence over extracting from JWT.
   */
  personalMemberId: PersonalMemberId;

  /** Optional encryption key for E2E encryption */
  encryptionKey?: CryptoKey;

  /** Device info for presence awareness (static - set once at init) */
  deviceInfo?: DeviceInfo;

  /**
   * Function to get current device info for presence updates.
   * Called periodically (every 30s) to get up-to-date presence info.
   * If provided, takes precedence over static deviceInfo.
   */
  getDeviceInfo?: () => DeviceInfo;

  /**
   * Factory for every WebSocket this provider opens (the index room and each
   * session room). Defaults to the global `WebSocket` constructor.
   *
   * Hosts that cannot use the global supply their own: the desktop renderer
   * needs sockets proxied through the main process (a browser `Origin` header
   * is rejected by the collab server), and a headless host may want to inject
   * one rather than mutate `globalThis`. The returned object only has to
   * satisfy the standard `WebSocket` interface this module uses --
   * `readyState`, `send`, `close`, and the four `on*` handlers.
   */
  createWebSocket?: (url: string) => WebSocket;

  /**
   * Whether this host withholds, or still owes, the transcript of a session:
   * its project is not enabled for sync, or was enabled and the earlier
   * transcript is not delivered yet. Read on every index publish so a change
   * applies without reconnecting; such sessions stay listed with
   * `transcriptSyncDisabled` in their client metadata (NIM-7545).
   * Omitted by hosts that never withhold transcripts.
   */
  isTranscriptSyncDisabled?: (projectId: string, sessionId: string) => boolean;

  /**
   * Where to save session deletes the server has not heard about yet, so a
   * delete made while sync was down is still sent after an app restart
   * (GitHub #1901). Omitted by hosts that do not restart in between: the
   * list then lives in memory only.
   */
  pendingSessionDeletes?: PendingSessionDeleteStorage;
}

/**
 * Information about a connected device.
 * Used for device awareness/presence in the IndexRoom.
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

export interface SyncStatus {
  connected: boolean;
  syncing: boolean;
  lastSyncedAt: number | null;
  error: string | null;
}

/**
 * What became of a `pushChange`.
 *
 * Providers report failures by RETURNING this rather than throwing, so the
 * fire-and-forget callers that have always ignored the result keep behaving
 * exactly as they did -- no new rejection paths, no timing change. A caller that
 * needs to know (the headless node, which must retain an unpublished transcript
 * row and retry it) reads the outcome.
 */
/** Local guards never cross the wire; they are checked at the actual send boundary. */
export interface PushChangeOptions { isCurrent?: () => boolean }
export interface HierarchyIndexRow {
  sessionId: string;
  parentSessionId?: string | null;
  createdBySessionId?: string | null;
  hostDeviceId?: string;
}
export type HierarchySnapshotListener = (rows: readonly HierarchyIndexRow[], isCurrent: () => boolean) => void | Promise<void>;

export interface PushChangeOutcome {
  /** True when the change was handed to the transport. */
  published: boolean;
  /** Why not. Present only when `published` is false. */
  reason?: string;
  /**
   * False when the change was deliberately not sent -- filtered content, sync
   * disabled for the session -- and re-sending it later would be wrong. Absent
   * or true means the attempt failed and may be worth another.
   *
   * For a retryable `metadata_updated` the CollabV3 provider has already kept
   * the change and resends it when the index is usable again; callers need
   * not retry it themselves. Changes pushed with `isCurrent` are not kept.
   */
  retryable?: boolean;
  /**
   * True when the change was not published yet but is held in the message
   * outbox, which will send it and then publish its index timestamp.
   */
  queued?: boolean;
}

/** Options for a bulk index publish (`syncSessionsToIndex`). */
export interface IndexPublishOptions {
  syncMessages?: boolean;
  /** Per-session sinceTimestamp for lazy message loading. Provider loads messages
   *  in small batches using getMessagesForSync instead of pre-loading all at once. */
  messageSyncRequests?: Array<{ sessionId: string; sinceTimestamp: number }>;
  /** Callback to load messages for a batch of sessions. Called lazily by the provider
   *  so PGLite isn't blocked loading all messages upfront. */
  getMessagesForSync?: (requests: Array<{ sessionId: string; sinceTimestamp: number }>) => Promise<Map<string, any[]>>;
  /**
   * Called once per requested session when its transcript upload settles:
   * delivered (`published`), never deliverable (`retryable: false`), or
   * failed and worth another try. Not called if the pass never ran.
   */
  onTranscriptSynced?: (sessionId: string, outcome: PushChangeOutcome) => void;
  /**
   * Only move the withheld-transcript mark of rows the server already lists:
   * no row message, only a paced blob-only patch where the mark differs, and
   * nothing for any other row (NIM-7951). For callers whose sole purpose is
   * the mark, so a large settlement does not cost one row write per session.
   */
  markOnly?: boolean;
}

/**
 * What became of a bulk index publish (`syncSessionsToIndex`).
 *
 * Separate from `PushChangeOutcome` because a bulk publish covers a batch: it
 * reports which session rows actually reached the transport, so a caller that
 * acknowledges a single session (the mobile create-session/create-worktree
 * responses) can tell "your row is on the wire" from "it is queued for a
 * reconnect that may never come".
 */
export interface IndexPublishOutcome {
  /**
   * True when every eligible session in the batch was handed to the transport.
   * For a `markOnly` publish: true when no mark change it found was left
   * unsent. Rows whose mark already matches, or that the server does not list
   * readably, need nothing, send nothing, and are absent from
   * `publishedSessionIds`.
   */
  published: boolean;
  /** Why not. Present only when `published` is false. */
  reason?: string;
  /**
   * False when the batch was deliberately not sent -- filtered out of personal
   * sync, outside index retention -- and re-sending it later would be wrong.
   */
  retryable?: boolean;
  /** Session ids that reached the transport. Empty when nothing was sent. */
  publishedSessionIds: string[];
  /**
   * Withheld-transcript mark changes (NIM-7951): patches sent (unconfirmed
   * until a later read) and changes left unsent. When present, the host runs
   * one more reconcile pass at `retryAt`; the provider schedules nothing.
   */
  markRepair?: { sent: number; deferred: number; retryAt: number };
}

export interface SyncProvider {
  /** Connect to sync server for a session */
  connect(sessionId: string): Promise<void>;

  /** Disconnect from sync server */
  disconnect(sessionId: string): void;

  /** Disconnect all sessions */
  disconnectAll(): void;

  /** Check if a session is connected */
  isConnected(sessionId: string): boolean;

  /**
   * Returns true when the provider has latched a JWT/personal-member mismatch
   * (server-rejected, locally refused). Callers in hot paths (e.g.
   * MessageSyncHandler running on every agent message) should consult
   * this before attempting connect() to avoid log floods and CPU spin.
   * Optional so non-Stytch-backed providers don't have to implement it.
   */
  isAuthMismatched?(): boolean;

  /** Get sync status for a session */
  getStatus(sessionId: string): SyncStatus;

  /** Subscribe to sync status changes */
  onStatusChange(
    sessionId: string,
    callback: (status: SyncStatus) => void
  ): () => void;

  /** Subscribe to remote changes */
  onRemoteChange(
    sessionId: string,
    callback: (change: SessionChange) => void
  ): () => void;

  /**
   * Push local changes to sync.
   *
   * Implementations that encrypt or send asynchronously return a promise that
   * settles when the change has actually been handed to the transport, and may
   * resolve with a `PushChangeOutcome` describing what happened. Callers that
   * only fire-and-forget may ignore both; a caller that has to know the row
   * reached the wire before it disconnects (the headless node's shutdown flush)
   * awaits it and inspects the outcome.
   */
  pushChange(
    sessionId: string,
    change: SessionChange,
    options?: PushChangeOptions,
  ): void | Promise<void | PushChangeOutcome>;

  /** Live context usage, relayed to other devices without a stored write (see liveSessionContext.ts). */
  publishLiveContext?(sessionId: string, currentContext: { tokens: number; contextWindow: number }): Promise<PushChangeOutcome>;

  /**
   * Append transcript rows over a socket opened for this write alone, for a
   * session that has no permanent room socket. Refuses (non-retryable) after
   * `disconnectAll` until the provider is reconnected.
   */
  sendSessionMessages?(sessionId: string, messages: AgentMessage[]): Promise<PushChangeOutcome>;

  /**
   * Bulk update the sessions index with existing sessions.
   *
   * Resolves with an `IndexPublishOutcome` once the batch has been handed to
   * the transport (or refused). The `void` arm keeps the fire-and-forget
   * callers -- and any provider that does not report -- source-compatible; a
   * caller that acknowledges the publish to another device awaits it and reads
   * the outcome instead of acking a row that never left the machine.
   */
  syncSessionsToIndex?(sessions: SessionIndexData[], options?: IndexPublishOptions): void | Promise<IndexPublishOutcome>;

  /** Sync projects to the ProjectsIndex (tells mobile which projects exist and are enabled) */
  syncProjectsToIndex?(projects: ProjectIndexEntry[]): void;

  /** Sync project config (commands, settings) to the index room for mobile access */
  syncProjectConfig?(projectId: string, config: ProjectConfig): void;

  /** Fetch the current server index to compare with local state */
  fetchIndex?(): Promise<{
    /** Absent on older providers. Partial coverage never permits absence-based reconciliation. */
    complete?: boolean;
    indexProtocolVersion?: 1 | 2;
    /** Explicit server tombstones, including those retained across a full bootstrap. */
    deletedSessionIds?: string[];
    sessions: Array<{
      sessionId: string;
      projectId: string;
      title: string;
      provider: string;
      model?: string;
      mode?: 'agent' | 'planning';
      sessionType?: string;
      parentSessionId?: string | null;
      createdBySessionId?: string | null;
      worktreeId?: string;
      hostDeviceId?: string;
      isArchived?: boolean;
      isPinned?: boolean;
      messageCount: number;
      lastMessageAt: number;
      createdAt: number;
      updatedAt: number;
      pendingExecution?: {
        messageId: string;
        sentAt: number;
        sentBy: 'mobile' | 'desktop';
      };
      isExecuting?: boolean;
      /** Number of prompts queued from mobile, including explicit zero. */
      queuedPromptCount?: number;
      /** Decrypted queued prompts when the payload is present. */
      queuedPrompts?: SyncedQueuedPrompt[];
      /** The host listed this session but withheld its transcript (NIM-7545). */
      transcriptSyncDisabled?: boolean;
    }>;
    projects: Array<{
      projectId: string;
      name: string;
      sessionCount: number;
      lastActivityAt: number;
      syncEnabled: boolean;
      gitRemoteHash?: string;
    }>;
  }>;

  /** Verified server rows only, grouped into a complete proposed graph. */
  onHierarchySnapshot?(callback: HierarchySnapshotListener): () => void;

  /** Live changes and queue recovery; replayHierarchy opts into verified bootstrap hierarchy reconciliation. */
  onIndexChange?(callback: (sessionId: string, entry: {
    sessionId: string;
    /** Hierarchy placement in a complete index row; undefined means omitted. */
    parentSessionId?: string | null;
    createdBySessionId?: string | null;
    /** Stable device ID of the host that owns this session. */
    hostDeviceId?: string;
    title?: string;
    provider?: string;
    model?: string;
    mode?: 'agent' | 'planning';
    messageCount?: number;
    updatedAt?: number;
    lastMessageAt?: number;
    pendingExecution?: {
      messageId: string;
      sentAt: number;
      sentBy: 'mobile' | 'desktop';
    };
    isExecuting?: boolean;
    /** Unix timestamp ms when this session was last read by any device */
    lastReadAt?: number;
    /** Number of prompts queued from mobile, waiting for desktop to process */
    queuedPromptCount?: number;
    /** Full queue of prompts (sent via indexUpdate for desktop to process) */
    queuedPrompts?: Array<{ id: string; prompt: string; timestamp: number; attachments?: EncryptedAttachment[] }>;
    /** Draft input text (unsent message) from another device */
    draftInput?: string;
    /** Epoch ms when draftInput was last updated by the sending device */
    draftUpdatedAt?: number;
  }) => void, options?: { replayHierarchy?: boolean }): () => void;

  /** Get cached metadata for a session (populated from syncResponse and metadataBroadcast) */
  getCachedMetadata?(sessionId: string): {
    queuedPrompts?: Array<{
      id: string;
      prompt: string;
      timestamp: number;
      attachments?: EncryptedAttachment[];
    }>;
    [key: string]: unknown;
  } | undefined;

  /** Get cached index entry for a session (populated from indexSyncResponse and indexBroadcast)
   * Note: Returns decrypted values - title is always present after decryption */
  getCachedIndexEntry?(sessionId: string): {
    sessionId: string;
    parentSessionId?: string | null;
    createdBySessionId?: string | null;
    /** Stable device ID of the host that owns this session. */
    hostDeviceId?: string;
    projectId: string;
    /** Decrypted title (always present in cache) */
    title: string;
    provider: string;
    model?: string;
    mode?: 'agent' | 'planning';
    messageCount: number;
    lastMessageAt: number;
    createdAt: number;
    updatedAt: number;
    pendingExecution?: {
      messageId: string;
      sentAt: number;
      sentBy: 'mobile' | 'desktop';
    };
    isExecuting?: boolean;
    /** Number of prompts queued from mobile, including explicit zero. */
    queuedPromptCount?: number;
    /** Decrypted queued prompts */
    queuedPrompts?: Array<{ id: string; prompt: string; timestamp: number }>;
  } | undefined;

  /** Clear isExecuting in all cached index entries (for startup cleanup) */
  clearAllExecutingState?(): void;

  /** Subscribe to session creation requests from other devices (e.g., mobile) */
  onCreateSessionRequest?(callback: (request: CreateSessionRequest) => void): () => void;

  /** Send a response to a session creation request */
  sendCreateSessionResponse?(response: CreateSessionResponse): Promise<void>;

  /** Send a session creation request (for mobile to request desktop to create a session) */
  sendCreateSessionRequest?(request: CreateSessionRequest): Promise<void>;

  /** Subscribe to session creation responses (for mobile to receive response from desktop) */
  onCreateSessionResponse?(callback: (response: CreateSessionResponse) => void): () => void;

  /** Subscribe to voice-tool requests from other devices (desktop runs the tool). */
  onVoiceToolRequest?(callback: (request: VoiceToolRequest) => void): () => void;

  /** Send a voice-tool result back to the requesting device (desktop -> mobile). */
  sendVoiceToolResponse?(response: VoiceToolResponse): Promise<void>;

  /** Send a voice-tool request (mobile -> desktop). */
  sendVoiceToolRequest?(request: VoiceToolRequest): Promise<void>;

  /** Subscribe to voice-tool responses (mobile receives the desktop result). */
  onVoiceToolResponse?(callback: (response: VoiceToolResponse) => void): () => void;

  /** Subscribe to worktree creation requests from other devices (e.g., mobile) */
  onCreateWorktreeRequest?(callback: (request: CreateWorktreeRequest) => void): () => void;

  /** Send a response to a worktree creation request */
  sendCreateWorktreeResponse?(response: CreateWorktreeResponse): Promise<void>;

  /** Send a generic session control message (cross-device via IndexRoom) */
  sendSessionControlMessage?(message: SessionControlMessage): Promise<void>;

  /** Subscribe to session control messages from other devices */
  onSessionControlMessage?(callback: (message: SessionControlMessage) => void): () => void;

  /**
   * Request the sync server to send a push notification to mobile devices.
   *
   * The server decides who to notify: routine requests are suppressed when the
   * user is demonstrably at a connected desktop, while `force` marks an explicit
   * attention alert that bypasses that suppression (subject to a server-side
   * rate limit). Do not gate a forced call site on local presence -- the whole
   * point of `force` is that the server makes the call.
   *
   * Resolves with the server's acknowledgement, or with `rejection: 'no_ack'`
   * if none arrives. Callers that don't care may ignore the result.
   */
  requestMobilePush?(
    sessionId: string,
    title: string,
    body: string,
    options?: MobilePushOptions
  ): Promise<MobilePushResult>;

  /**
   * Push the ambient fleet snapshot to the user's Live Activity.
   *
   * Fire-and-forget by design, and unlike `requestMobilePush` it is not
   * acknowledged: this lane is ambient, it carries no alert, and the phone's own
   * stale date is what covers a desktop that has stopped sending. Callers must
   * coalesce -- see `FleetActivityPublisher`. Sending one of these per streaming
   * tick would get the activity silently throttled by ActivityKit, which looks
   * identical to the feature being broken.
   *
   * Resolves `true` only when the frame was written to an open index socket.
   * `false` means it was dropped locally and the server never saw it.
   */
  sendFleetActivity?(activity: FleetActivitySnapshot, shownOnDesktop?: boolean): Promise<boolean>;

  /** Get list of currently connected devices */
  getConnectedDevices?(): DeviceInfo[];

  /** Get this provider's current device identity for routing and attribution. */
  getLocalDeviceInfo?(): DeviceInfo | undefined;

  /** Subscribe to device status changes (devices joining/leaving) */
  onDeviceStatusChange?(callback: (devices: DeviceInfo[]) => void): () => void;

  /**
   * Send encrypted settings to all connected mobile devices.
   * Used by desktop to share sensitive settings like API keys.
   */
  syncSettings?(settings: SyncedSettings): Promise<void>;

  /**
   * Subscribe to settings sync messages from other devices.
   * Used by mobile to receive settings from desktop.
   */
  onSettingsSync?(callback: (settings: SyncedSettings) => void): () => void;

  /**
   * Push a personal read receipt (unread-indicator state for a tracker/doc) to
   * the user's other devices over the personal channel. Personal data only —
   * never routed through team rooms.
   */
  syncReadReceipt?(receipt: SyncedReadReceipt): Promise<void>;

  /**
   * Subscribe to read receipts arriving from the user's other devices (and the
   * server replay on connect). Advance-only; callers merge into local state.
   */
  onReadReceipt?(callback: (receipt: SyncedReadReceipt) => void): () => void;

  /** Push a tracker favorite/open change over the personal sync channel. */
  syncTrackerPersonalState?(change: SyncedTrackerPersonalStateChange): Promise<void>;

  /** Subscribe to tracker favorite/open changes from the user's other devices. */
  onTrackerPersonalState?(callback: (change: SyncedTrackerPersonalStateChange) => void): () => void;

  /**
   * Attempt to reconnect the index connection.
   * Called when network connectivity is restored after being offline.
   * Safe to call even if already connected (will no-op).
   */
  reconnectIndex?(): Promise<void>;

  /**
   * Returns true if the index is currently past its post-open stability window
   * and considered usable for fan-out to other sync providers.
   */
  isIndexReady?(): boolean;

  /** Persistent transport readiness updates, including disconnects. */
  onIndexReadyChange?(callback: (ready: boolean) => void): () => void;

  /**
   * A counter that increases every time the index socket becomes usable again.
   *
   * The server binds a create-session claim to the SOCKET that received the
   * broadcast: a response sent on a later socket is rejected and the requester
   * is told the host vanished. Sampling `isIndexReady()` cannot detect that,
   * because a full down-and-up cycle between two samples reads as "still
   * ready". A caller that must not act on a claim it may no longer hold records
   * this value when the broadcast arrives and compares it before responding.
   *
   * Monotonic within a provider instance; never reset.
   */
  getConnectionGeneration?(): number;

  /**
   * Subscribe to "the index socket is usable again", with the generation then
   * in force. Returns an unsubscribe.
   *
   * Fires on every reconnect, including ones this process did not initiate --
   * which is the point. Work that could not be sent on the socket that went
   * away has to be retried when a socket comes back, not when the caller next
   * happens to do something.
   */
  onConnectionGenerationChange?(callback: (generation: number) => void): () => void;

  /**
   * Wait for the index to reach the `ready` state (open + stable). Resolves
   * immediately if already ready. Rejects after `timeoutMs` otherwise. Used by
   * the reconnect cascade to gate other providers on a verified-healthy index.
   */
  waitForIndexReady?(timeoutMs?: number): Promise<void>;

  /**
   * Whether this device may publish personal-sync ciphertext. Closed until a
   * complete index read, which may skip unreadable rows. A server update
   * requirement still blocks writes. See `personalSyncWriteGate.ts`.
   */
  getPersonalSyncWriteGate?(): PersonalSyncWriteGateSnapshot;

  /** Fires when the personal-sync write gate changes state. */
  onPersonalSyncWriteGateChange?(callback: (snapshot: PersonalSyncWriteGateSnapshot) => void): () => void;

  /** Push a file index entry to the IndexRoom (for mobile markdown sync) */
  syncFileToIndex?(file: FileIndexData): void;

  /** Remove a file from the IndexRoom file index */
  deleteFileFromIndex?(docId: string): void;
}

/** File data for file index sync (unencrypted - will be encrypted before sending) */
export interface FileIndexData {
  /** Document sync ID from frontmatter */
  docId: string;
  /** Workspace project ID */
  projectId: string;
  /** Relative path within the project e.g. "notes/meeting.md" */
  relativePath: string;
  /** Display title (filename without extension) */
  title: string;
  /** Last modified timestamp (ms) */
  lastModifiedAt: number;
}

/** Session data for bulk index sync */
export interface SessionIndexData {
  id: string;
  title: string;
  provider: string;
  model?: string;
  mode?: string;
  /** Structural type: 'session' (normal), 'workstream' (parent container), 'blitz' (quick task) */
  sessionType?: string;
  /** Parent session ID for workstream/worktree hierarchy */
  parentSessionId?: string | null;
  /** Worktree ID for git worktree association */
  worktreeId?: string;
  /** Stable device ID of the host that owns this session. */
  hostDeviceId?: string;
  /** Agent role marker (e.g. 'meta-agent', 'standard'); drives mobile meta-agent grouping. */
  agentRole?: string;
  /** Meta-agent parent session ID for spawned children; drives mobile meta-agent grouping. */
  createdBySessionId?: string | null;
  /** Whether the session is archived */
  isArchived?: boolean;
  /** Whether the session is pinned */
  isPinned?: boolean;
  /** Marker that the title was AI-chosen; prevents repeated rename attempts. */
  hasBeenNamed?: boolean;
  /** Session ID this was branched/forked from */
  branchedFromSessionId?: string;
  /** Message ID at the branch point */
  branchPointMessageId?: number;
  /** When this session was branched (unix ms) */
  branchedAt?: number;
  workspaceId?: string;
  workspacePath?: string;
  messageCount: number;
  /** False when a metadata-only query intentionally did not count messages. */
  messageCountKnown?: boolean;
  updatedAt: number;
  createdAt: number;
  /** Raw metadata from PGLite - CollabV3Sync extracts what it needs for encrypted client metadata */
  metadata?: Record<string, any>;
  /** Optional messages to sync to the session Y.Doc */
  messages?: AgentMessage[];
}

/**
 * Tutorial fixtures are local examples, not user conversations. Keep them out
 * of personal device sync even when a caller supplies an unfiltered session
 * list directly to a sync provider.
 */
export function isSessionEligibleForPersonalSync(
  session: Pick<SessionIndexData, 'metadata'>
): boolean {
  return session.metadata?.tutorial !== true;
}

export function filterSessionsForPersonalSync<T extends Pick<SessionIndexData, 'metadata'>>(
  sessions: T[]
): T[] {
  return sessions.filter(isSessionEligibleForPersonalSync);
}

/** Types of changes that can be synced */
export type SessionChange =
  | { type: 'message_added'; message: AgentMessage }
  | { type: 'metadata_updated'; metadata: Partial<SyncedSessionMetadata> }
  | { type: 'session_deleted' };

// AgentMessage is imported from ai/server/types.ts - the real database type
// We sync the raw database format; rendering uses canonical ai_transcript_events

/** Queued prompt for cross-device sync */
export interface RemoteTurnOptions {
  mode?: "agent" | "planning";
  model?: string;
  effortLevel?: import("../ai/server/effortLevels").EffortLevel;
}

export interface SyncedQueuedPrompt {
  options?: RemoteTurnOptions;
  id: string;           // Unique ID for this queued item
  prompt: string;       // The user's message
  timestamp: number;    // When queued
  // Note: documentContext is NOT synced - it's device-local
  /** Encrypted image attachments from mobile */
  attachments?: EncryptedAttachment[];
}

/**
 * Encrypted image attachment sent from mobile via queued prompts.
 * Desktop decrypts the data, writes to temp file, and creates a ChatAttachment.
 */
export interface EncryptedAttachment {
  id: string;
  filename: string;
  mimeType: string;
  /** Base64 AES-GCM ciphertext of the image data */
  encryptedData: string;
  /** Base64 IV for decryption */
  iv: string;
  /** Original size in bytes (before encryption) */
  size: number;
  /** Image width in pixels */
  width?: number;
  /** Image height in pixels */
  height?: number;
}

/** Session metadata that gets synced */
export interface SyncedSessionMetadata {
  title?: string;
  mode?: string;
  /** Structural type: 'session' | 'workstream' | 'blitz' */
  sessionType?: string;
  /** Parent session ID for workstream/worktree hierarchy */
  parentSessionId?: string | null;
  /** Worktree association (mirrored from ai_sessions.worktree_id). */
  worktreeId?: string;
  /** Stable device ID of the host that owns this session. */
  hostDeviceId?: string;
  /** Agent role marker (e.g. 'meta-agent', 'standard'); drives mobile meta-agent grouping. */
  agentRole?: string;
  /** Meta-agent parent session ID for spawned children; drives mobile meta-agent grouping. */
  createdBySessionId?: string | null;
  provider?: string;
  model?: string;
  workspaceId?: string;
  workspacePath?: string;
  isArchived?: boolean;
  /** Whether the session is pinned in the list on every device. */
  isPinned?: boolean;
  /** Marker that the title was AI-chosen; prevents repeated rename attempts. */
  hasBeenNamed?: boolean;
  draftInput?: string;
  /** Epoch ms when draftInput was last updated by the sending device */
  draftUpdatedAt?: number;
  /**
   * Set only when the change should bump session sort order on iOS (title,
   * mode, archive, provider, model). Pins, reparents, archive flips, draft
   * input, etc. deliberately push without updatedAt so the row keeps its
   * place.
   */
  updatedAt?: number;
  /** Queued prompts waiting to be processed by desktop */
  queuedPrompts?: SyncedQueuedPrompt[];
  /** Signals that a message is waiting for desktop to process it */
  pendingExecution?: {
    messageId: string;
    sentAt: number;
    sentBy: 'mobile' | 'desktop';
  };
  /** Whether the session is currently executing (processing AI request) */
  isExecuting?: boolean;
  /** Current context usage (from /context command for Claude Code) */
  currentContext?: {
    tokens: number;         // Current tokens in context window
    contextWindow: number;  // Max context window size
  };
  /** Whether there are pending interactive prompts (permissions, questions, plan approvals, git commits) */
  hasPendingPrompt?: boolean;
  /** Kanban phase: backlog, planning, implementing, validating, complete */
  phase?: string;
  /** Arbitrary tags for categorization */
  tags?: string[];
  /** Unix timestamp ms when this session was last read by any device */
  lastReadAt?: number;
}

/**
 * Session entry in the session index
 * Used for session list display on both desktop and mobile
 */
export interface SessionIndexEntry {
  id: string;
  title: string;
  provider: string;
  model?: string;
  mode?: 'agent' | 'planning';
  /** Parent session ID for workstream/worktree hierarchy */
  parentSessionId?: string | null;
  /** Worktree ID for git worktree association */
  worktreeId?: string;
  /** Stable device ID of the host that owns this session. */
  hostDeviceId?: string;
  /** Agent role marker (e.g. 'meta-agent', 'standard'); drives mobile meta-agent grouping. */
  agentRole?: string;
  /** Meta-agent parent session ID for spawned children; drives mobile meta-agent grouping. */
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
  workspaceId?: string;
  workspacePath?: string;
  lastMessageAt: number;
  lastMessagePreview?: string;
  messageCount: number;
  updatedAt: number;
  createdAt: number;
  /** Signals that a message is waiting for desktop to process it */
  pendingExecution?: {
    messageId: string;
    sentAt: number;
    sentBy: 'mobile' | 'desktop';
  };
  /** Whether the session is currently executing (processing AI request) */
  isExecuting?: boolean;
  /** Whether there are pending interactive prompts (permissions or questions) waiting for response */
  hasPendingPrompt?: boolean;
  /** Current context usage (from /context command for Claude Code) */
  currentContext?: {
    tokens: number;         // Current tokens in context window
    contextWindow: number;  // Max context window size
  };
  /** Unix timestamp ms when this session was last read by any device */
  lastReadAt?: number;
}

/**
 * Project/workspace entry in the ProjectsIndex Y.Doc
 * Lists all available projects so mobile knows what exists
 */
export interface ProjectIndexEntry {
  id: string; // workspace path
  name: string; // project name (extracted from path)
  path: string; // full workspace path
  sessionCount: number; // number of sessions in this project
  lastActivityAt: number; // timestamp of most recent session activity
  enabled: boolean; // whether this project is enabled for sync (user controlled)
  /** Project config (decrypted on client, encrypted on wire) */
  config?: ProjectConfig;
}

/**
 * Project-level config synced from desktop to mobile via the index room.
 * Encrypted as a blob in project_index.encrypted_config.
 * Extensible: add more project-level config here as needed.
 */
export interface ProjectConfig {
  /** Available slash commands for this project */
  commands: SyncedSlashCommand[];
  /** Timestamp of last commands update */
  lastCommandsUpdate: number;
  /** SHA-256 hash of the normalized git remote URL (for server-side project identity lookup) */
  gitRemoteHash?: string;
  /**
   * Action prompts from the workspace's ai-actions.md. Absent on desktops that
   * predate this field, so consumers must treat "missing" as "none".
   */
  actions?: SyncedActionPrompt[];
  /** Timestamp of last actions update */
  lastActionsUpdate?: number;
  /**
   * The project's Local wiki: its folder relative to the project root,
   * `/`-separated, no trailing slash. Present only when the project has a
   * Local wiki; absent on desktops that predate wiki sync. `types` carries the
   * wiki's type definitions (types that declare `storage:`), since their YAML
   * under `.nimbalyst/trackers` does not sync as files.
   */
  localWiki?: SyncedLocalWiki;
}

export interface SyncedLocalWiki {
  folder: string;
  types?: SyncedWikiType[];
}

export interface SyncedWikiType {
  typeId: string;
  displayName: string;
  displayNamePlural: string;
  storage: 'pages' | 'table';
  /** Field holding the item title. */
  titleField: string;
  fields: Array<{ name: string; type: string; itemType?: string; multiValue?: boolean }>;
}

/**
 * Lightweight slash command manifest for sync.
 * Name and description only -- content stays on desktop.
 */
export interface SyncedSlashCommand {
  name: string;
  description?: string;
  source: 'builtin' | 'project' | 'user' | 'plugin';
}

/**
 * An action prompt as mobile receives it.
 *
 * Unlike SyncedSlashCommand, this carries the prompt `body`. A slash command's
 * content is a desktop-side file the desktop executes, so mobile only needs its
 * name; an action prompt's body IS the artifact, and the desktop's own behavior
 * is to paste it into the composer for the user to edit before sending. Mobile
 * cannot reproduce that without the text. The blob is encrypted with the user's
 * key, so this is the same exposure class as synced session titles and drafts.
 *
 * `foreground` is deliberately absent -- it is a desktop window concept.
 */
export interface SyncedActionPrompt {
  /** kebab-case slug derived from the heading; stable across edits to the body */
  id: string;
  label: string;
  /** The prompt text, verbatim. May be truncated -- see `truncated`. */
  body: string;
  /** Set when `body` was cut to fit the payload budget. */
  truncated?: boolean;
  /** Only present for launcher actions; same-session actions omit it. */
  launch?: 'new-session';
  /** provider:variant the action pins, when it declares one. */
  model?: string;
  autoSubmit?: boolean;
  worktree?: boolean;
}

/**
 * Request to create a new AI session from mobile.
 * Sent via index WebSocket, processed by desktop.
 */
export interface CreateSessionRequest {
  /** Unique request ID for tracking */
  requestId: string;
  /** Project/workspace ID to create the session in */
  projectId: string;
  /** Optional initial prompt to send after session creation */
  initialPrompt?: string;
  /** Session type: "session" (default), "workstream" (parent container) */
  sessionType?: string;
  /** Parent session ID for creating child sessions within a workstream */
  parentSessionId?: string;
  /** Provider ID selected by mobile (e.g., "claude-code"). Falls back to desktop default if omitted. */
  provider?: string;
  /** Model ID selected by mobile (e.g., "claude-code:opus"). Falls back to desktop default if omitted. */
  model?: string;
  /** Agent role (e.g., "meta-agent", "standard"). Falls back to "standard" if omitted. */
  agentRole?: string;
  /** Execute on this host only. Absent preserves legacy untargeted routing. */
  targetDeviceId?: string;
  /** Timestamp when request was created */
  timestamp: number;
  /**
   * `getConnectionGeneration()` as it was when this broadcast ARRIVED, before
   * the provider decrypted it.
   *
   * The server binds the claim to the socket that received the broadcast, and
   * decryption is asynchronous -- so a disconnect during that await delivers a
   * request whose claim is already gone, and a listener that samples the
   * generation on delivery reads the NEW one and concludes it still holds the
   * claim. Compare against this instead. Absent from providers that do not
   * track a generation.
   */
  receiptGeneration?: number;
}

/**
 * Response to a create session request.
 * Sent by desktop after session is created.
 */
export interface CreateSessionResponse {
  /** Request ID this is responding to */
  requestId: string;
  /** Whether session creation succeeded */
  success: boolean;
  /** Session ID if created successfully */
  sessionId?: string;
  /** Error message if creation failed */
  error?: string;
}

/**
 * Generic voice-tool RPC: a mobile voice agent asks the desktop to run a
 * voice-enabled tool (e.g. the Nimbalyst Memory extension's
 * search_project_knowledge / recall / remember) and return the result.
 * Sent via index WebSocket, processed by desktop. The desktop gates execution
 * to tools flagged voiceAgent:true. toolName/args/result are E2E-encrypted on
 * the wire (they carry project knowledge).
 */
export interface VoiceToolRequest {
  /** Unique request ID for correlation */
  requestId: string;
  /** Project/workspace this call targets */
  projectId: string;
  /** Tool name (realtime-safe, e.g. "search_project_knowledge") */
  toolName: string;
  /** JSON-stringified tool arguments */
  argsJson: string;
  /** Timestamp when request was created */
  timestamp: number;
}

/**
 * Response to a voice-tool request. Sent by desktop after the tool runs.
 */
export interface VoiceToolResponse {
  /** Request ID this is responding to */
  requestId: string;
  /** Whether the tool ran successfully */
  success: boolean;
  /** JSON-stringified tool result (success message / data), if any */
  resultJson?: string;
  /** Error message if the tool failed or was not permitted */
  error?: string;
}

/**
 * Request to create a new git worktree from mobile.
 * Sent via index WebSocket, processed by desktop.
 */
export interface CreateWorktreeRequest {
  /** Unique request ID for tracking */
  requestId: string;
  /** Project/workspace ID to create the worktree in */
  projectId: string;
  /** Execute on this host only. Absent preserves legacy untargeted routing. */
  targetDeviceId?: string;
  /** Timestamp when request was created */
  timestamp: number;
}

/**
 * Response to a create worktree request.
 * Sent by desktop after worktree is created.
 */
export interface CreateWorktreeResponse {
  /** Request ID this is responding to */
  requestId: string;
  /** Whether worktree creation succeeded */
  success: boolean;
  /** Error message if creation failed */
  error?: string;
}

/**
 * Generic session control message.
 * The sync layer just passes these through - interpretation is up to the receiver.
 */
export interface SessionControlMessage {
  /** Session ID this message is for */
  sessionId: string;
  /** Message type - receiver decides how to handle */
  type: string;
  /** Arbitrary payload - receiver interprets based on type */
  payload?: Record<string, unknown>;
  /** Timestamp when message was sent */
  timestamp: number;
  /** Device that sent the message */
  sentBy: 'desktop' | 'mobile';
  /** Stable ID of the sending device. Absent on legacy clients. */
  sentByDeviceId?: string;
  /** Deliver to this device only. Absent preserves legacy broadcast routing. */
  targetDeviceId?: string;
}

/**
 * Voice mode settings synced from desktop.
 */
export interface SyncedVoiceModeSettings {
  engine?: string;
  liveVoice?: string;
  liveControllerModel?: string;
  /** Which voice to use (OpenAI Realtime API voices) */
  voice?: 'alloy' | 'ash' | 'ballad' | 'coral' | 'echo' | 'sage' | 'shimmer' | 'verse' | 'marin' | 'cedar';
  /** Delay before auto-submitting voice commands (ms) */
  submitDelayMs?: number;
}

/**
 * Settings that can be synced from desktop to mobile.
 * These are sensitive settings that should be encrypted in transit.
 */
export interface SyncedSettings {
  /** OpenAI API key for voice transcription */
  /** Omitted: unchanged. Empty string: delete the previously synced key. */
  openaiApiKey?: string;
  /** Voice mode settings */
  voiceMode?: SyncedVoiceModeSettings;
  /** Available AI models from desktop, for mobile model picker */
  availableModels?: SyncedAvailableModel[];
  /** Desktop's default model ID (e.g., "claude-code:opus") */
  defaultModel?: string;
  /** Whether the desktop "meta-agent" alpha feature is enabled (gates the mobile Meta Agent UI) */
  metaAgentEnabled?: boolean;
  /**
   * Desktop's preferred agent language (BCP-47 or common language name). The
   * voice agent pins its spoken language to this so mobile never starts up in a
   * different language than the desktop is configured for. Empty/omitted means
   * no preference -> the voice agent falls back to English.
   */
  preferredAgentLanguage?: string;
  /**
   * Every provider the desktop picker offers, with its display label, picker
   * group and badge accent, so the phone needs no hardcoded provider table.
   */
  providers?: SyncedProviderInfo[];
  /**
   * Model id ("provider:model") to short badge label, for ids NOT in
   * availableModels: hidden models, pinned older versions, and the static
   * tables of enabled providers. Built from static tables only.
   */
  modelLabels?: Record<string, string>;
  /** Version for handling future upgrades */
  version: number;
}

/**
 * A provider the desktop offers, synced so the phone can label and group it.
 */
export interface SyncedProviderInfo {
  /** Provider identifier (e.g., "claude-code") */
  id: string;
  /** Display label (e.g., "Claude Agent") */
  label: string;
  /** Picker grouping: agent/CLI providers vs API chat providers */
  kind: 'agent' | 'chat';
  /** Semantic badge colour token; the phone maps it to its own palette */
  accent?: 'primary' | 'green' | 'purple' | 'neutral';
}

/**
 * An AI model available on the desktop, synced to mobile for the model picker.
 */
export interface SyncedAvailableModel {
  /** Full model ID (e.g., "claude-code:opus", "claude:claude-sonnet-4-20250514") */
  id: string;
  /** Display name (e.g., "Claude Opus 4.6", "Claude Sonnet 4") */
  name: string;
  /** Provider identifier (e.g., "claude-code", "claude", "openai") */
  provider: string;
  /** Short badge label carrying the version (e.g., "Opus 5.5") */
  shortName?: string;
}

/**
 * Encrypted settings payload for wire transmission.
 */
export interface EncryptedSettingsPayload {
  /** Encrypted JSON blob containing SyncedSettings (base64) */
  encryptedSettings: string;
  /** IV for settings decryption (base64) */
  settingsIv: string;
  /** Device ID of sender */
  deviceId: string;
  /** Timestamp of settings change */
  timestamp: number;
  /** Version to handle upgrades */
  version: number;
}

/**
 * Encrypted read-receipt payload for the personal sync channel. The
 * `receiptKey` (hash of entityKind|entityId|scope) is plaintext so the server
 * can last-writer-wins dedup per entity without learning the id/scope; the
 * entity id/scope + watermark live inside the encrypted blob.
 */
export interface EncryptedReadReceiptPayload {
  /** Opaque per-entity routing/LWW key: hex(sha256(entityKind|entityId|scope)). */
  receiptKey: string;
  /** Encrypted JSON SyncedReadReceipt (base64). */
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

/** One independently mergeable field change from tracker_personal_state. */
export type SyncedTrackerPersonalStateChange =
  | {
      kind: 'favorite';
      scope: string;
      itemId: string;
      isFavorite: boolean;
      favoriteUpdatedAt: number;
      updatedAt: number;
    }
  | {
      kind: 'opened';
      scope: string;
      itemId: string;
      lastOpenedAt: number;
      updatedAt: number;
    };

/** Opaque E2E-encrypted tracker personal-state mutation for the index room. */
export interface EncryptedTrackerPersonalStatePayload {
  stateKey: string;
  encryptedState: string;
  stateIv: string;
  deviceId: string;
  version: number;
  timestamp: number;
}
