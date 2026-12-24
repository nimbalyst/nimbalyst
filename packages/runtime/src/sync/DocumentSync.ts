/**
 * DocumentSyncProvider
 *
 * Client-side Yjs document sync over WebSocket. Connects to a DocumentRoom
 * Durable Object, sends/receives Yjs updates, and manages awareness state.
 *
 * Custody is server-managed: team documents are PLAINTEXT over TLS, the
 * server holds the team DEK and encrypts at rest, and the client holds no
 * team key. `encodeForWire` is a base64 pass-through. The wire field is
 * still named `encrypted` and the local replica on disk IS genuinely
 * encrypted -- wire and at-rest are different axes. Before changing
 * anything named `encrypt*` here, read the lane table in
 * docs/IDENTITY_AUTH_AND_ROOMS.md section 6.
 *
 * The provider:
 * - Attaches to a LocalDocumentReplica/Y.Doc (or creates one for back-compat)
 * - Encodes outgoing Yjs updates for the wire and applies inbound ones
 * - Handles sync (initial load), realtime broadcasts, and awareness
 *
 * Remote updates merge and land like any other CRDT update -- a shared room is
 * shared, so there is no per-collaborator accept/reject step. Recovering an
 * earlier state is an explicit user action (resync / restore), not a gate on
 * every inbound edit.
 */

import * as Y from 'yjs';
import { DocumentDecisionClient } from './DocumentDecisionClient';
import type { DocumentDecisionCommand, DocumentDecisionDeliveryState, DocumentDecisionAuthority, DocumentDecisionResult } from '@nimbalyst/collab-protocol';
import type {
  DocumentSyncConfig,
  DocumentSyncMemberId,
  DocumentSyncStatus,
  AwarenessState,
  DocClientMessage,
  DocServerMessage,
  DocSyncResponseMessage,
  DocUpdateBroadcastMessage,
  DocAwarenessBroadcastMessage,
  DocUpdateAckMessage,
} from './documentSyncTypes';
import { documentSyncMemberId } from './documentSyncTypes';
import { appendSyncClientParams, redactSyncUrl } from './syncClientInfo';
import { encodeDocumentRoomId, isValidCollabDocumentId } from './collabDocumentId';
import { isConfirmedOutboxRevocationCode } from './OutboxDrainer';
import {
  COLLAB_CONNECTION_DIAGNOSTICS_COMPILED,
  emitCollabConnectionEvent,
  setCollabConnectionDiagnosticContext,
} from './collabConnectionDiagnostics';

// ============================================================================
// Base64 / Encryption Utilities
// ============================================================================

import { uint8ArrayToBase64, base64ToUint8Array } from './documentSyncBase64';

// ============================================================================
// DocumentSyncProvider
// ============================================================================

/** Origin string used for remote Yjs transactions */
const REMOTE_ORIGIN = 'remote';

/** Origin string used for snapshot Yjs transactions */
const SNAPSHOT_ORIGIN = 'snapshot';

/** Origin string used when restoring persisted local pending updates. */
const PERSISTED_PENDING_ORIGIN = 'persistedPending';

/** Awareness throttle interval: ~2Hz */
const AWARENESS_THROTTLE_MS = 500;

/** Remove awareness state for users who haven't sent an update in this many ms */
const AWARENESS_STALE_TIMEOUT_MS = 30_000;

/**
 * Compaction thresholds.
 *
 * The server stores every Yjs update forever unless a client sends
 * `docCompact`. Without compaction, initial sync downloads the full update
 * history every time, so heavy docs (and any non-markdown collab doc that
 * generates many small ops, e.g. Excalidraw drags) become slow to open.
 *
 * Triggers (whichever fires first while we are the elector):
 *   1. >= COMPACTION_UPDATE_THRESHOLD updates since last snapshot
 *   2. >= COMPACTION_TIME_MIN_UPDATES updates AND
 *      >= COMPACTION_TIME_THRESHOLD_MS since last attempt
 *
 * Election: lowest scoped member id (string compare) among the local member and all remote
 * users we currently see in awareness. If a remote client hasn't broadcast
 * awareness yet, we may briefly think we are elector when we aren't -- the
 * server accepts the second snapshot harmlessly (older snapshot row is
 * dropped by `DELETE FROM snapshots WHERE replaces_up_to < ?`).
 */
const COMPACTION_UPDATE_THRESHOLD = 200;
const COMPACTION_TIME_THRESHOLD_MS = 5 * 60 * 1000;
const COMPACTION_TIME_MIN_UPDATES = 20;
const COMPACTION_CHECK_INTERVAL_MS = 60 * 1000;

/**
 * The room's refusal of a commenter update that changed more than the comment
 * threads. Mirrors collabv3 `documentBody/commentOnlyUpdate.ts`.
 */
export const COMMENT_UPDATE_REFUSED_CODE = 'document_comment_update_refused';
export const COMMENT_UPDATE_REFUSED_CLOSE = 4009;
/**
 * Sent on an open socket when its user is demoted from editor to commenter.
 * Mirrors collabv3 `COMMENT_ONLY_VERDICT_CODE`.
 */
export const COMMENT_ONLY_VERDICT_CODE = 'document_comment_only';
/**
 * Sent on an open socket when its user gains body write (a commenter granted
 * project-editor). May be resent after hibernation to a socket that already
 * writes.
 */
export const WRITABLE_VERDICT_CODE = 'document_writable';

/** The room's per-connection verdict from `docSyncResponse`. */
export interface DocumentAccessVerdict {
  canWrite: boolean;
  /** Null from a server that predates the comment tier. */
  canComment: boolean | null;
}

export class DocumentSyncProvider {
  private ydoc: Y.Doc;
  private readonly ownsYDoc: boolean;
  private ws: WebSocket | null = null;
  private config: DocumentSyncConfig;
  private readonly memberId: DocumentSyncMemberId;
  private status: DocumentSyncStatus = 'disconnected';
  private lastSeq = 0;
  private lastSyncRequestSeq = 0;
  private serverCapability: 'unknown' | 'explicit-head' | 'legacy' = 'unknown';
  private cursorLagRecordedForConnection = false;
  private synced = false;
  // Last-writer attribution from the server (who/when last edited the content).
  // Populated from docSyncResponse; used by the overwrite confirm before a push.
  private lastWriterUserId: string | null = null;
  /**
   * The room's write verdict from the latest sync response; null until one
   * arrives or from a server that predates it. False for read-only viewers and
   * commenters, whose `docCompact` the room refuses (a commenter's with
   * `document_comment_forbidden`; the socket stays open, but the compaction
   * is wasted).
   */
  private serverCanWrite: boolean | null = null;
  /** The room's comment verdict from the latest sync response; null when absent. */
  private serverCanComment: boolean | null = null;
  private accessVerdictListeners: Set<(verdict: DocumentAccessVerdict) => void> = new Set();
  /**
   * Set when the room refused a commenter's update for changing more than the
   * comment threads (`document_comment_update_refused`, close 4009). Terminal
   * for this provider: Yjs updates from one clientID are clock-sequential, so
   * every later update from this Y.Doc depends on the refused structs and the
   * room can never integrate it. The provider stops and never reconnects or
   * resends; the host discards the local copy and reopens with a fresh Y.Doc.
   */
  private commentUpdateRefused = false;
  private commentRefusalListeners: Set<() => void> = new Set();
  private commentRefusalSettling: Promise<void> | null = null;
  private lastUpdatedAt: number | null = null;
  private updateObserverDispose: (() => void) | null = null;
  private awarenessStates: Map<string, AwarenessState> = new Map();
  private awarenessTimestamps: Map<string, number> = new Map();
  private awarenessListeners: Set<(states: Map<string, AwarenessState>) => void> = new Set();
  private statusListeners: Set<(status: DocumentSyncStatus) => void> = new Set();
  private destroyed = false;

  // Throttled awareness state
  private pendingAwareness: AwarenessState | null = null;
  private awarenessThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAwarenessSendTime = 0;
  private awarenessCleanupTimer: ReturnType<typeof setInterval> | null = null;

  // Reconnect state
  private reconnectAttempt = 0;
  private consecutiveMissingRooms = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressReconnect = false;
  /**
   * NIM-949: set when the server rejected the ws upgrade with an auth-style
   * status (proxy forwards a close reason of `auth-rejected:<status>`). The next
   * connect() then requests a freshly-exchanged JWT instead of replaying the
   * cached (wrong-org / expired) token that just got rejected.
   */
  private forceJwtRefreshNextConnect = false;
  /**
   * Upgrade-rejection status from the most recent close, or null if the last
   * close wasn't an auth rejection.
   *
   * Lets a caller that connects for one bounded operation (the headless seed)
   * distinguish "the server refused this room" from "still connecting" instead
   * of polling `getStatus()` until its timeout expires. A 404 here means the
   * document id is not in the org's index yet (NIM-2472).
   */
  private lastAuthRejectionStatus: number | null = null;
  private queuedPendingUpdate: Uint8Array | null = null;
  private inflightPendingUpdate: Uint8Array | null = null;
  private pendingPersistTimer: ReturnType<typeof setTimeout> | null = null;
  private replayAckTimer: ReturnType<typeof setTimeout> | null = null;
  private replayingClientUpdateId: string | null = null;
  private replayingReplicaOutboxIds: string[] = [];
  private replayStartedAt: number | null = null;
  private replayAttemptCount = 0;
  private surfaceReplayStatus = false;
  private pendingWriteWaiters: Set<() => void> = new Set();
  private static readonly RECONNECT_BASE_MS = 1000;
  private static readonly RECONNECT_MAX_MS = 30_000;
  private static readonly REPLAY_ACK_TIMEOUT_MS = 10_000;

  // Compaction state
  /**
   * Server sequence covered by the latest snapshot we know about. Updated
   * when (a) we apply a server snapshot during sync, and (b) the server
   * acknowledges our own `docCompact`. Used to compute how many updates have
   * accumulated.
   */
  private lastSnapshotSeq = 0;
  private pendingCompactionId: string | null = null;
  private compactionAckTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly COMPACTION_ACK_TIMEOUT_MS = 10_000;
  /**
   * Resolver for an in-flight `forceReplaceServerState` awaiting its
   * `docCompactAck`. Distinct from routine compaction (which is fire-and-forget)
   * because the recovery caller must know whether the server accepted the
   * replacement snapshot.
   */
  private forceReplaceWaiter: { clientCompactId: string; resolve: (accepted: boolean) => void } | null = null;
  private forceReplaceCounter = 0;

  /**
   * True once ANY snapshot/update/broadcast failed to decode and was skipped
   * (the NIM-878 tolerant-skip). `lastSeq` still advances past skipped rows, so
   * this doc is missing server content it can never re-fetch on this provider
   * (resync resumes from `lastSeq`). While set, this client must NEVER win
   * compaction: a `docCompact` of an incomplete doc buries the unread rows
   * behind `replacesUpTo` for every client and prune later deletes them
   * (NIM-1519). Deliberately never reset for the provider's lifetime.
   *
   * The trigger is "content we do not hold", NOT "something threw while
   * applying". A Y.Doc listener that throws AFTER `Y.applyUpdate` integrated
   * the update (an editor binding hitting an unregistered node type, say) does
   * not set this flag: yjs commits the transaction and then calls observers via
   * `lib0/function.callAll`, which runs every listener and rethrows at the end,
   * so the CRDT already holds the full update. Vetoing compaction there would
   * degrade a whole room's sync on the strength of a client-side rendering bug.
   * See `applyDecodedUpdate` for how the two are told apart.
   */
  private skippedUndecodablePayload = false;
  private lastCompactionAttemptAt = 0;
  private compactionTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: DocumentSyncConfig) {
    this.config = config;
    this.memberId = documentSyncMemberId(config);
    if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
      setCollabConnectionDiagnosticContext(this, {
        documentId: config.documentId,
        shared: false,
      });
      emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'construct', {
        orgId: config.orgId,
        hasReplica: Boolean(config.replica),
        ownsConfiguredYDoc: !config.replica && !config.ydoc,
      });
    }
    this.ydoc = config.replica?.getYDoc() ?? config.ydoc ?? new Y.Doc();
    this.ownsYDoc = !config.replica && !config.ydoc;
    this.setupUpdateObserver();

    if (config.initialPendingUpdateBase64) {
      try {
        this.queuedPendingUpdate = base64ToUint8Array(config.initialPendingUpdateBase64);
        Y.applyUpdate(
          this.ydoc,
          this.queuedPendingUpdate,
          PERSISTED_PENDING_ORIGIN
        );
        this.setStatus('offline-unsynced');
      } catch (err) {
        console.error('[DocumentSync] Failed to restore pending local update:', err);
        this.queuedPendingUpdate = null;
      }
    }

    if (config.replica) {
      void config.replica.whenReady.then(() => {
        if (this.destroyed) return;
        const durablePending = config.replica?.getPendingOutboxUpdate();
        if (durablePending) {
          this.queuedPendingUpdate = this.queuedPendingUpdate
            ? Y.mergeUpdates([this.queuedPendingUpdate, durablePending])
            : durablePending;
          this.setStatus('offline-unsynced');
        }
      });
    }
  }

  // --------------------------------------------------------------------------
  // Lifecycle
  // --------------------------------------------------------------------------

  /**
   * Connect to the DocumentRoom and begin syncing.
   */
  private connecting = false;

  async connect(): Promise<void> {
    // A refused commenter update is terminal for this Y.Doc; reconnecting
    // would resend state the room can never integrate.
    if (this.commentUpdateRefused) return;
    if (this.destroyed) {
      if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
        emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'connect-skipped', {
          reason: 'destroyed',
        });
      }
      return;
    }
    if (this.ws || this.connecting) {
      if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
        emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'connect-skipped', {
          reason: this.ws ? 'socket-present' : 'already-connecting',
        });
      }
      return;
    }

    if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
      emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'connect', {
        reconnectAttempt: this.reconnectAttempt,
      });
    }

    this.suppressReconnect = false;
    this.connecting = true;
    this.setStatus('connecting');

    if (this.config.replica) {
      await this.config.replica.whenReady;
      if (this.destroyed) {
        this.connecting = false;
        return;
      }
      if (this.config.replica.needsCleanServerHydration()) {
        try {
          await this.config.replica.beginCleanServerHydration();
          // This connection is a new, full repair attempt. A skip from the
          // previous connection must not permanently veto a later clean pass.
          this.skippedUndecodablePayload = false;
        } catch (error) {
          console.warn('[DocumentSync] Failed to prepare damaged replica for clean hydration:', error);
        }
      }
      this.lastSeq = this.config.replica.getLastServerSeq();
      this.queuedPendingUpdate =
        this.config.replica.getPendingOutboxUpdate() ??
        this.queuedPendingUpdate;
    }

    const { serverUrl, orgId, documentId } = this.config;

    // The documentId goes into the URL path. UUID/hex ids are already URL-safe;
    // legacy filename-shaped ids (spaces, '%', '.') are not, so we URL-encode
    // the segment -- the server decodes it back before addressing the DO. Warn
    // once so legacy ids stay visible without blocking the connection.
    if (!/^(?:home:|tracker-content\/)[a-zA-Z0-9_-]+$/.test(documentId) && !isValidCollabDocumentId(documentId)) {
      console.warn(
        `[DocumentSync] documentId ${JSON.stringify(documentId)} is not a plain ` +
          'URL-safe id (likely a legacy filename); connecting with it URL-encoded.'
      );
    }
    const roomId = encodeDocumentRoomId(orgId, documentId);

    let url: string;
    try {
      if (this.config.buildUrl) {
        url = this.config.buildUrl(roomId);
      } else {
        const forceRefresh = this.forceJwtRefreshNextConnect;
        this.forceJwtRefreshNextConnect = false;
        const jwt = await this.config.getJwt(forceRefresh ? { forceRefresh: true } : undefined);
        url = appendSyncClientParams(`${serverUrl}/sync/${roomId}?token=${encodeURIComponent(jwt)}`);
      }
    } catch (err) {
      console.error('[DocumentSync] Failed to build URL:', err);
      this.connecting = false;
      this.setStatus(this.hasPendingLocalUpdates() ? 'offline-unsynced' : 'disconnected');
      // No socket was created, so no 'close' event will ever arrive to drive
      // handleDisconnect() -- this is the one failure path that has to schedule
      // its own retry. Without it a single transient token-exchange failure
      // (network blip, 5xx from the session service) strands the provider at
      // 'disconnected' forever, and hosts that present "never live" as
      // "Connecting" show a spinner that will never resolve.
      this.scheduleReconnect();
      return;
    }

    // Check again after async gap
    if (this.destroyed || this.ws) {
      this.connecting = false;
      return;
    }

    console.log('[DocumentSync] Connecting to:', redactSyncUrl(url));
    const ws = this.config.createWebSocket
      ? this.config.createWebSocket(url)
      : new WebSocket(url);
    this.ws = ws;
    this.connecting = false;
    if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
      emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'socket-create', {
        reconnectAttempt: this.reconnectAttempt,
      });
    }

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      console.log('[DocumentSync] WebSocket open');
      if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
        emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'socket-open', {
          reconnectAttempt: this.reconnectAttempt,
        });
      }
      this.suppressReconnect = false;
      this.reconnectAttempt = 0;
      this.consecutiveMissingRooms = 0;
      this.lastAuthRejectionStatus = null;
      this.setStatus('syncing');
      this.startAwarenessCleanup();
      this.requestSync();
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      this.handleMessage(event);
    });

    ws.addEventListener('close', (event) => {
      // Stale close from a socket we already replaced (e.g. via reconnectNow)
      // must not call handleDisconnect() -- that would null out `this.ws` and
      // clobber the new socket.
      if (this.ws !== ws) return;
      console.log('[DocumentSync] WebSocket closed, code:', event.code, 'reason:', event.reason);
      if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
        emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'socket-close', {
          code: event.code,
          reason: event.reason,
        });
      }
      // NIM-949: the proxy encodes an auth-style upgrade rejection as
      // `auth-rejected:<status>`. Force a fresh JWT exchange on the next attempt
      // so we don't re-present the same rejected (wrong-org / expired) token.
      if (typeof event.reason === 'string' && event.reason.startsWith('auth-rejected')) {
        const status = Number.parseInt(event.reason.split(':')[1] ?? '', 10);
        this.lastAuthRejectionStatus = Number.isFinite(status) ? status : 0;
        this.forceJwtRefreshNextConnect = status !== 404;
      } else {
        this.lastAuthRejectionStatus = null;
      }
      this.consecutiveMissingRooms = this.lastAuthRejectionStatus === 404 ? this.consecutiveMissingRooms + 1 : 0;
      if (event.code === COMMENT_UPDATE_REFUSED_CLOSE) {
        // Never handleDisconnect(): that would schedule a reconnect that
        // resends the refused update.
        this.suppressReconnect = true;
        void (this.commentRefusalSettling ?? Promise.resolve()).then(() => this.markCommentUpdateRefused());
        return;
      }
      this.handleDisconnect();
    });

    ws.addEventListener('error', (event) => {
      if (this.ws !== ws) return;
      console.error('[DocumentSync] WebSocket error:', event);
      if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
        emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'socket-error');
      }
      this.handleDisconnect();
    });
  }

  /**
   * Disconnect from the DocumentRoom.
   */
  disconnect(): void {
    this.decisionClient.disconnect();
    if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
      emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'disconnect', {
        hadSocket: Boolean(this.ws),
        wasConnecting: this.connecting,
      });
    }
    this.cancelReconnect();
    this.clearReplayAckTimer();
    this.clearCompactionAckTimer();
    this.pendingCompactionId = null;
    if (this.forceReplaceWaiter) {
      const waiter = this.forceReplaceWaiter;
      this.forceReplaceWaiter = null;
      waiter.resolve(false);
    }
    this.connecting = false;
    this.suppressReconnect = true;
    this.requeueInflightPendingUpdate();
    this.stopAwarenessCleanup();
    this.clearAwarenessThrottle();
    this.stopCompactionTimer();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.synced = false;
    this.setStatus(
      this.hasPendingLocalUpdates() ? 'offline-unsynced' : 'disconnected'
    );
  }

  /** Destroy this network attachment. Externally supplied Y.Docs survive. */
  destroy(): void {
    if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
      emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'destroy', {
        status: this.status,
      });
    }
    this.destroyed = true;
    this.disconnect();
    this.teardownUpdateObserver();
    this.flushPendingPersistImmediately();
    if (this.ownsYDoc) this.ydoc.destroy();
    this.awarenessListeners.clear();
    this.awarenessStates.clear();
    this.statusListeners.clear();
    this.accessVerdictListeners.clear();
    this.commentRefusalListeners.clear();
  }

  // --------------------------------------------------------------------------
  // Public API
  // --------------------------------------------------------------------------

  /** Get the Y.Doc managed by this provider. */
  getYDoc(): Y.Doc {
    return this.ydoc;
  }

  /**
   * The room-authenticated member id of whoever last applied a content update, or null if
   * the doc has no updates yet / the server hasn't reported it. Populated from
   * the server's docSyncResponse. Reflects the last *content* edit.
   */
  getLastWriterUserId(): string | null {
    return this.lastWriterUserId;
  }

  /** When the last content update was applied (server clock, ms), or null. */
  getLastUpdatedAt(): number | null {
    return this.lastUpdatedAt;
  }

  /** Check if connected and synced. */
  isConnected(): boolean {
    return this.status === 'connected';
  }

  /** Check if initial sync is complete. */
  isSynced(): boolean {
    return this.synced;
  }

  /** Get current connection status. */
  getStatus(): DocumentSyncStatus {
    return this.status;
  }

  /**
   * HTTP status of the most recent upgrade rejection, or null when the last
   * close wasn't one. 404 means the server does not consider this document to
   * exist for this user -- for a freshly created document, that its index row
   * has not landed yet (NIM-2472).
   */
  getLastAuthRejectionStatus(): number | null {
    return this.lastAuthRejectionStatus;
  }

  /** Get the last known server sequence number. */
  getLastSeq(): number {
    return this.lastSeq;
  }

  /**
   * True when any snapshot/update/broadcast was skipped as undecodable this
   * provider's lifetime. While true, the Y.Doc looking "empty" does NOT mean
   * the room is empty — server content exists that this client cannot read.
   * Hosts must gate first-open seeding on this (seeding a default document
   * over unreadable-but-real content clobbers it for every client) and this
   * provider will never compact (NIM-1519).
   */
  hasUndecodedContent(): boolean {
    return this.skippedUndecodablePayload;
  }

  /**
   * Wait until all local writes have either been acknowledged or timed out.
   * Returns false when the timeout elapses first.
   */
  async waitForPendingWrites(timeoutMs = 5_000): Promise<boolean> {
    if (!this.hasUnsettledPendingWrites()) {
      return true;
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;

      const cleanup = () => {
        this.pendingWriteWaiters.delete(waiter);
        clearTimeout(timeout);
      };

      const waiter = () => {
        if (settled || this.hasUnsettledPendingWrites()) return;
        settled = true;
        cleanup();
        resolve(true);
      };

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
      }, timeoutMs);

      this.pendingWriteWaiters.add(waiter);
      waiter();
    });
  }

  /** Synchronous close guard; only a server acknowledgement clears unsettled writes. */
  hasPendingWrites(): boolean { return this.hasUnsettledPendingWrites() || this.decisionClient.hasPendingMutations(); }

  /**
   * Set room-level metadata on the server (e.g., custom TTL).
   * Only allowlisted keys are accepted server-side.
   */
  setRoomMetadata(entries: Record<string, string>): void {
    this.send({ type: 'docSetMetadata', entries });
  }

  /**
   * Encode bytes for the wire: pass-through (base64 raw bytes, empty-string iv
   * sentinel). The server encrypts at rest with the team DEK; the client holds
   * no team key.
   */
  private async encodeForWire(data: Uint8Array): Promise<{ encrypted: string; iv: string }> {
    return { encrypted: uint8ArrayToBase64(data), iv: '' };
  }

  /**
   * Decode bytes from the wire.
   *
   * The server decrypts rows it owns and sends them as PLAINTEXT with the
   * empty-iv sentinel (''). A NON-EMPTY iv means the row is pre-cutover
   * ciphertext from the retired client-managed lane: no supported client holds
   * the key for it, so throw rather than hand Yjs bytes that decode to garbage.
   * The per-payload catch skips just that row instead of blanking the document.
   */
  private async decodeFromWire(encrypted: string, iv: string): Promise<Uint8Array> {
    if (iv) {
      throw new Error(
        'Document row is pre-cutover client-encrypted content and can no longer be read',
      );
    }
    return base64ToUint8Array(encrypted);
  }

  private sendAwarenessImmediately(state: AwarenessState): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const jsonBytes = new TextEncoder().encode(JSON.stringify(state));
    this.send({
      type: 'docAwareness',
      encryptedState: uint8ArrayToBase64(jsonBytes),
      iv: '',
    });
    return true;
  }

  /**
   * Send awareness state to other connected clients. Awareness is plaintext
   * over TLS now that team custody is server-managed; the empty-iv sentinel
   * keeps the wire shape unchanged.
   * Sends immediately (no throttling). Use setLocalAwareness() for throttled updates.
   */
  async sendAwareness(state: AwarenessState): Promise<void> {
    this.sendAwarenessImmediately(state);
  }

  /**
   * Synchronously put an additive departure marker on the open socket.
   *
   * This deliberately bypasses both the 500ms awareness throttle and the
   * async encodeForWire seam: awareness is already plaintext-over-TLS with
   * an empty IV. Teardown can therefore send this frame before closing the
   * socket, including from pagehide where awaiting is unreliable.
   */
  sendAwarenessDeparture(user: AwarenessState['user']): boolean {
    this.clearAwarenessThrottle();
    return this.sendAwarenessImmediately({
      user: { ...user },
      nimbalystDeparture: { version: 1 },
    });
  }

  /**
   * Set local awareness state with throttling (~2Hz).
   * Coalesces rapid updates (e.g., cursor movements while typing) and sends
   * at most once per AWARENESS_THROTTLE_MS.
   */
  setLocalAwareness(state: AwarenessState): void {
    this.pendingAwareness = state;

    const now = Date.now();
    const elapsed = now - this.lastAwarenessSendTime;

    if (elapsed >= AWARENESS_THROTTLE_MS) {
      // Enough time has passed, send immediately
      this.flushAwareness();
    } else if (!this.awarenessThrottleTimer) {
      // Schedule a send after the throttle interval
      const delay = AWARENESS_THROTTLE_MS - elapsed;
      this.awarenessThrottleTimer = setTimeout(() => {
        this.awarenessThrottleTimer = null;
        this.flushAwareness();
      }, delay);
    }
    // If timer already scheduled, the pending state will be sent when it fires
  }

  private flushAwareness(): void {
    if (!this.pendingAwareness) return;
    const state = this.pendingAwareness;
    this.pendingAwareness = null;
    // Set timestamp synchronously before the async send, so rapid
    // calls to setLocalAwareness see the updated time immediately
    this.lastAwarenessSendTime = Date.now();
    this.sendAwareness(state);
  }

  private clearAwarenessThrottle(): void {
    if (this.awarenessThrottleTimer) {
      clearTimeout(this.awarenessThrottleTimer);
      this.awarenessThrottleTimer = null;
    }
    this.pendingAwareness = null;
  }

  /**
   * Subscribe to awareness state changes from remote users.
   * Returns an unsubscribe function.
   */
  onAwarenessChange(
    callback: (states: Map<string, AwarenessState>) => void
  ): () => void {
    this.awarenessListeners.add(callback);
    return () => this.awarenessListeners.delete(callback);
  }

  /**
   * Get current awareness states for all remote users.
   */
  getAwarenessStates(): Map<string, AwarenessState> {
    return new Map(this.awarenessStates);
  }

  /**
   * Subscribe to transport status changes. Returns an unsubscribe function.
   *
   * `DocumentSyncConfig.onStatusChange` is a single slot owned by whichever
   * host constructed the provider. This is the multi-listener seam for things
   * that attach to an already-built provider -- the extension awareness bridge
   * needs it to re-announce presence when a reconnect completes.
   */
  onStatusChange(listener: (status: DocumentSyncStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /**
   * The room's latest write/comment verdict for this connection, or null until
   * a sync response carries one (or from a server that predates it).
   */
  getServerAccessVerdict(): DocumentAccessVerdict | null {
    if (this.serverCanWrite === null) return null;
    return { canWrite: this.serverCanWrite, canComment: this.serverCanComment };
  }

  /**
   * Called with every verdict a sync response carries, and immediately with
   * the current one if already known. The room is the authority: a host's own
   * role projection can be stale.
   */
  onAccessVerdict(listener: (verdict: DocumentAccessVerdict) => void): () => void {
    this.accessVerdictListeners.add(listener);
    const current = this.getServerAccessVerdict();
    if (current) listener(current);
    return () => this.accessVerdictListeners.delete(listener);
  }

  /** True once the room refused a commenter update; see `commentUpdateRefused`. */
  isCommentUpdateRefused(): boolean {
    return this.commentUpdateRefused;
  }

  /**
   * Called once when the room refuses a commenter update (immediately if it
   * already has). The provider has stopped; the host should discard the local
   * copy and reopen the document with a fresh provider and Y.Doc.
   */
  onCommentUpdateRefused(listener: () => void): () => void {
    this.commentRefusalListeners.add(listener);
    if (this.commentUpdateRefused) listener();
    return () => this.commentRefusalListeners.delete(listener);
  }

  /**
   * Force the provider to treat the current Y.Doc as local state that should
   * be persisted upstream.
   *
   * Used by custom-editor collaboration bootstrap after a first-open seed from
   * in-memory share payloads. This avoids depending on observer/replay timing
   * when the seed happens after the initial empty sync completes.
   *
   * @deprecated Fire-and-forget: this resolves after the socket write, NOT
   * after the server confirms persistence, so a teardown immediately after can
   * lose the seed (the mindmap seed data-loss race). Prefer {@link flushWithAck},
   * which awaits a server-persisted `docUpdateAck`.
   */
  async flushLocalState(): Promise<void> {
    const update = Y.encodeStateAsUpdate(this.ydoc);
    if (update.length <= 2) return;
    this.enqueuePendingLocalUpdate(update);
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.synced) {
      await this.replayPendingUpdate();
    }
  }

  /**
   * Flush the current Y.Doc state upstream and resolve ONLY after the server
   * acknowledges persistence (`docUpdateAck`), not merely after the socket
   * write. This is the durability guarantee for first-open seeds and headless
   * re-uploads: content the user sees locally must reach the server before the
   * provider tears down.
   *
   * Returns `true` when the server ack'd within `timeoutMs`, `false` on timeout
   * or when not connected/synced — the caller decides whether to warn / retry
   * rather than silently discarding the seed. An empty doc (encoded state
   * <= 2 bytes) resolves `true` immediately (nothing to persist).
   *
   * The server-ack semantics come from `waitForPendingWrites`, which settles
   * only once the inflight `docUpdate` is cleared by a matching `docUpdateAck`
   * (the DocumentRoom persists synchronously to DO storage before acking).
   */
  async flushWithAck(timeoutMs = 5_000): Promise<boolean> {
    const update = Y.encodeStateAsUpdate(this.ydoc);
    if (update.length <= 2) return true;
    this.enqueuePendingLocalUpdate(update);
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.synced) {
      await this.replayPendingUpdate();
    }
    return this.waitForPendingWrites(timeoutMs);
  }

  // --------------------------------------------------------------------------
  // Sync Protocol
  // --------------------------------------------------------------------------

  private readonly decisionClient = new DocumentDecisionClient(
    (message) => this.send(message), () => this.isSynced(), () => this.flushWithAck(8000),
  );
  requestDecision(command: DocumentDecisionCommand): Promise<DocumentDecisionResult> {
    return this.decisionClient.request(command);
  }
  getDecisionState = (): DocumentDecisionDeliveryState[] => this.decisionClient.getState();
  onDecisionState = (listener: (state: DocumentDecisionDeliveryState[], authority: DocumentDecisionAuthority) => void): (() => void) => this.decisionClient.subscribe(listener);

  private requestSync(): void {
    this.lastSyncRequestSeq = this.lastSeq;
    this.send({ type: 'docSyncRequest', sinceSeq: this.lastSeq });
  }

  private async handleMessage(event: MessageEvent): Promise<void> {
    try {
      const data =
        typeof event.data === 'string'
          ? event.data
          : new TextDecoder().decode(event.data as ArrayBuffer);
      const msg: DocServerMessage = JSON.parse(data);

      switch (msg.type) {
        case 'docDecisionChanged':
          this.decisionClient.invalidate();
          break;
        case 'docDecisionState':
          this.decisionClient.receive(msg);
          break;
        case 'docSyncResponse':
          await this.handleSyncResponse(msg);
          if (!msg.hasMore) this.decisionClient.refreshSubscribers();
          break;
        case 'docUpdateBroadcast':
          await this.handleUpdateBroadcast(msg);
          break;
        case 'docUpdateAck':
          await this.handleUpdateAck(msg);
          break;
        case 'docCompactAck':
          this.handleCompactionAck(msg);
          break;
        case 'docAwarenessBroadcast':
          await this.handleAwarenessBroadcast(msg);
          break;
        case 'docRoomMoved':
          // Epic H3 P1: the room was relocated to another org. Stop (the old
          // room is frozen) and let the host re-resolve + reconnect.
          this.disconnect();
          this.config.onRoomMoved?.({ destOrgId: msg.destOrgId });
          break;
        case 'error':
          console.error('[DocumentSync] Server error:', msg.code, msg.message);
          if (msg.code === COMMENT_UPDATE_REFUSED_CODE) {
            // Settle the outbox (rejected, so the host may discard it) before
            // the 4009 close that follows can announce the refusal.
            const settled = this.handleWriteRejection(msg.code, msg.clientUpdateId);
            this.commentRefusalSettling = settled.catch(() => {});
            await settled;
            this.markCommentUpdateRefused();
          } else {
            // A mid-session demotion arrives as an error on the open socket.
            // `document_comment_only` (editor -> commenter) is the same verdict
            // as a sync response with canWrite false, canComment true;
            // `document_read_only` means no writes and no comments.
            // `document_writable` is a promotion (commenter -> editor); it may
            // be resent after the room hibernates to a socket that already
            // writes, which the verdict dedupe makes a no-op. Not a rejection.
            if (msg.code === WRITABLE_VERDICT_CODE) {
              this.setServerAccessVerdict(true, true);
              break;
            }
            if (msg.code === COMMENT_ONLY_VERDICT_CODE) this.setServerAccessVerdict(false, true);
            else if (msg.code === 'document_read_only') this.setServerAccessVerdict(false, false);
            await this.handleWriteRejection(msg.code, msg.clientUpdateId);
          }
          break;
      }
    } catch (err) {
      console.error('[DocumentSync] Error handling message:', err);

      // Decryption failures are now handled per-payload inside each sub-
      // handler (handleSyncResponse, handleUpdateBroadcast, handleAwareness-
      // Broadcast). Any OperationError that reaches here is an unexpected
      // escape; log it but never set suppressReconnect. A single bad payload
      // must not permanently kill a room.
      if (err instanceof DOMException && err.name === 'OperationError') {
        console.warn('[DocumentSync] Uncaught OperationError at handleMessage scope -- dropping message.');
        return;
      }
    }
  }

  /**
   * Apply already-decrypted bytes to the Y.Doc, separating the two very
   * different ways `Y.applyUpdate` can throw:
   *
   *  - `integrated: false` -- the bytes could not be read/integrated. The
   *    payload is bad and the Y.Doc may hold only part of it.
   *  - `integrated: true` -- the update was fully integrated into the CRDT and
   *    then a Y.Doc *listener* threw (e.g. an editor binding hitting an
   *    unregistered node type). The document content is complete; the failure
   *    is downstream of sync.
   *
   * The discriminator is exact rather than heuristic. `Y.applyUpdate` opens its
   * own transaction; nesting it inside one of ours makes the inner call a no-op
   * nest (yjs reuses the open transaction), so observers fire only when the
   * OUTER transaction unwinds. `integrated` is therefore set if and only if
   * `readUpdate` completed, before any observer has run. `local: false` matches
   * what `applyUpdate` sets on the transaction itself.
   */
  private applyDecodedUpdate(
    bytes: Uint8Array,
    origin: string,
  ): { ok: true } | { ok: false; integrated: boolean; error: unknown } {
    let integrated = false;
    try {
      Y.transact(
        this.ydoc,
        () => {
          Y.applyUpdate(this.ydoc, bytes, origin);
          integrated = true;
        },
        origin,
        false,
      );
      return { ok: true };
    } catch (error) {
      return { ok: false, integrated, error };
    }
  }

  /** Matches the shape the existing skip logs pass as their second argument. */
  private static logDetail(err: unknown): unknown {
    return err instanceof Error ? err.message : err;
  }

  private async handleSyncResponse(msg: DocSyncResponseMessage): Promise<void> {
    const hasExplicitHead =
      typeof msg.serverHead === 'number' &&
      typeof msg.serverHasState === 'boolean';
    if (hasExplicitHead) {
      this.serverCapability = 'explicit-head';
      if (!this.cursorLagRecordedForConnection) {
        this.cursorLagRecordedForConnection = true;
        this.config.onOfflineMetric?.({
          metric: 'cursor_lag_at_reconnect',
          cursorLag: Math.max(0, msg.serverHead! - this.lastSyncRequestSeq),
        });
      }
    } else if (this.serverCapability !== 'legacy') {
      this.serverCapability = 'legacy';
      if (this.lastSyncRequestSeq !== 0) {
        // An older server cannot safely answer a durable-cursor reconnect: an
        // empty-at-head response is indistinguishable from an empty room. Fall
        // back once to a complete replay and never infer bootstrap eligibility.
        this.lastSeq = 0;
        this.requestSync();
        return;
      }
    }
    // Capture last-writer attribution (sent on every sync response; the value
    // reflects the latest content update, so it's stable across pagination).
    if (msg.lastWriterUserId !== undefined) {
      this.lastWriterUserId = msg.lastWriterUserId;
    }
    if (msg.lastUpdatedAt !== undefined) {
      this.lastUpdatedAt = msg.lastUpdatedAt;
    }
    if (typeof msg.canWrite === 'boolean') {
      this.setServerAccessVerdict(
        msg.canWrite,
        typeof msg.canComment === 'boolean' ? msg.canComment : null,
      );
    }

    // Apply snapshot if present (covers the entire doc state up to replacesUpTo).
    // If the snapshot can't be decrypted (stale key epoch, corruption), skip it
    // and continue with the incremental updates -- a single broken payload
    // must not kill the whole sync. Explicit serverHasState remains the only
    // bootstrap authority even when nothing decrypts locally.
    const replicaUpdates: Array<{
      update: Uint8Array;
      source: 'remote' | 'server-snapshot';
      serverSequence: number | null;
    }> = [];
    let decodedCompleteBatch = true;

    if (msg.snapshot) {
      let stateBytes: Uint8Array | null = null;
      try {
        stateBytes = await this.decodeFromWire(
          msg.snapshot.encryptedState,
          msg.snapshot.iv,
        );
      } catch (err) {
        // The payload is unreadable -- a pre-cutover client-encrypted row, or
        // corrupt ciphertext. Skip only THIS payload, never abort the whole
        // sync: one bad row must not blank the entire document body. The doc
        // is now missing server content it can never re-fetch. See NIM-878.
        console.warn('[DocumentSync] Skipping undecodable snapshot; sync will continue:', DocumentSyncProvider.logDetail(err));
        this.skippedUndecodablePayload = true;
        decodedCompleteBatch = false;
      }

      if (stateBytes !== null) {
        if (this.config.replica) {
          replicaUpdates.push({
            update: stateBytes,
            source: 'server-snapshot',
            // Snapshots cover a sequence but are not themselves an update at
            // that sequence. Keeping this null avoids collision-drops against
            // an already persisted broadcast row.
            serverSequence: null,
          });
        } else {
          const outcome = this.applyDecodedUpdate(stateBytes, SNAPSHOT_ORIGIN);
          if (!outcome.ok && !outcome.integrated) {
            // Decrypted fine but the bytes are not valid Yjs -- same standing
            // as an undecodable row: content we hold only partially and can
            // never re-fetch, so the skip flag applies. See NIM-878.
            console.warn('[DocumentSync] Skipping snapshot that decrypted but could not be integrated; sync will continue:', DocumentSyncProvider.logDetail(outcome.error));
            this.skippedUndecodablePayload = true;
            decodedCompleteBatch = false;
          } else if (!outcome.ok) {
            // The snapshot IS in the Y.Doc; a listener threw afterwards. Not a
            // payload problem, so deliberately no skip flag -- see the note on
            // `skippedUndecodablePayload`.
            console.error('[DocumentSync] Snapshot applied, but a Y.Doc listener threw while handling it (editor/binding failure, not a bad payload):', outcome.error);
            this.config.onEditorBindingError?.(outcome.error);
          }
        }
      }
      this.lastSeq = Math.max(this.lastSeq, msg.snapshot.replacesUpTo);
      this.lastSnapshotSeq = Math.max(this.lastSnapshotSeq, msg.snapshot.replacesUpTo);
    }

    // Apply incremental updates, per-update tolerant of decryption failures.
    for (const update of msg.updates) {
      let updateBytes: Uint8Array | null = null;
      try {
        updateBytes = await this.decodeFromWire(
          update.encryptedUpdate,
          update.iv,
        );
      } catch (err) {
        // Skip only this update (a pre-cutover client-encrypted row, or
        // corrupt ciphertext); never abort the whole sync. See NIM-878.
        console.warn(`[DocumentSync] Skipping undecodable update at seq ${update.sequence}:`, DocumentSyncProvider.logDetail(err));
        this.skippedUndecodablePayload = true;
        decodedCompleteBatch = false;
      }

      if (updateBytes !== null) {
        if (this.config.replica) {
          replicaUpdates.push({
            update: updateBytes,
            source: 'remote',
            serverSequence: update.sequence,
          });
        } else {
          const outcome = this.applyDecodedUpdate(updateBytes, REMOTE_ORIGIN);
          if (!outcome.ok && !outcome.integrated) {
            console.warn(`[DocumentSync] Skipping update at seq ${update.sequence} that decrypted but could not be integrated:`, DocumentSyncProvider.logDetail(outcome.error));
            this.skippedUndecodablePayload = true;
            decodedCompleteBatch = false;
          } else if (!outcome.ok) {
            console.error(`[DocumentSync] Update at seq ${update.sequence} applied, but a Y.Doc listener threw while handling it (editor/binding failure, not a bad payload):`, outcome.error);
            this.config.onEditorBindingError?.(outcome.error);
          }
        }
      }
      this.lastSeq = Math.max(this.lastSeq, update.sequence);
    }

    if (this.config.replica) {
      try {
        const durablePageCursor =
          decodedCompleteBatch &&
          !msg.hasMore &&
          this.serverCapability === 'explicit-head'
            ? msg.serverHead!
            : msg.cursor;
        const appliedCompleteBatch = await this.config.replica.applyRemoteUpdates(
          replicaUpdates,
          decodedCompleteBatch
            ? durablePageCursor
            : this.config.replica.getLastServerSeq(),
        );
        if (!appliedCompleteBatch) {
          decodedCompleteBatch = false;
          this.skippedUndecodablePayload = true;
        }
        if (!decodedCompleteBatch && this.config.replica.isComplete()) {
          await this.config.replica.markIncomplete();
        }
      } catch (err) {
        console.warn('[DocumentSync] Failed to apply/persist validated remote batch:', err);
        this.skippedUndecodablePayload = true;
        await this.config.replica.markIncomplete();
      }
    }

    // If there are more updates, fetch the next page
    if (msg.hasMore) {
      this.lastSeq = msg.cursor;
      this.requestSync();
      return;
    }

    // Sync complete -- set the initial reviewed state vector.
    // Initial sync data is considered "accepted" because it represents
    // the document state the user chose to open. The review gate only
    // applies to new realtime updates from collaborators.
    if (!this.synced) {
      await this.config.replica?.completeCleanServerHydration(
        !this.skippedUndecodablePayload,
      );
      this.synced = true;
      if (this.serverCapability === 'explicit-head') {
        this.lastSeq = Math.max(this.lastSeq, msg.serverHead!);
      }

      // Bootstrap is allowed only from the server's explicit room-state bit.
      // Legacy servers deliberately report non-empty to callers so no local
      // state is pushed from message shape or merged-document inference.
      this.config.onFirstSyncComplete?.(msg.serverHasState === false);
      this.notifyContentChanged();

      if (this.hasPendingLocalUpdates()) {
        await this.replayPendingUpdate();
      } else {
        this.setStatus('connected');

        // After initial sync, push any local state the server is missing.
        // This handles the case where content was bootstrapped into the Y.Doc
        // locally (e.g., initial share) but the WebSocket was not yet open or
        // a previous connection failed before the update could be sent.
        await this.pushLocalState(msg);
      }

      this.startCompactionTimer();
    }

  }

  private async handleUpdateBroadcast(
    msg: DocUpdateBroadcastMessage
  ): Promise<void> {
    // Every broadcast is applied, including ones this user's other clients
    // sent. `senderId` names the PERSON (the room stamps it from the JWT sub),
    // not the connection, so filtering on it discarded the desktop edits of
    // whoever was also reading the document in a browser -- the same human
    // signed in twice is the ordinary case, not an echo.
    //
    // There is nothing left to guard against: DocumentRoom excludes the
    // originating socket from its broadcast, applying an update a Y.Doc
    // already holds emits no events, and the bytes land under REMOTE_ORIGIN,
    // which the local-update observer skips -- so no re-send loop is possible.
    // Reconnect replay (docSyncResponse) has always applied this user's own
    // rows with no such filter.
    let updateBytes: Uint8Array;
    // Inbound delivery diagnostics. The handoffs between "bytes on the socket"
    // and "text in the editor" were unobservable, so an update that went
    // missing left no trace at all: both logged failure branches below can be
    // negative on a receiving machine while the update still never paints.
    // `ivLength` is recorded because a non-empty iv is the single bit
    // `decodeFromWire` uses to reject a row as pre-cutover.
    if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
      emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'inbound-broadcast', {
        sequence: msg.sequence,
        ivLength: msg.iv?.length ?? 0,
        wireLength: msg.encryptedUpdate?.length ?? 0,
        viaReplica: Boolean(this.config.replica),
      });
    }
    const stateBefore = COLLAB_CONNECTION_DIAGNOSTICS_COMPILED
      ? Y.encodeStateVector(this.ydoc)
      : null;
    try {
      updateBytes = await this.decodeFromWire(
        msg.encryptedUpdate,
        msg.iv,
      );
      if (this.config.replica) {
        const applied = await this.config.replica.applyRemoteUpdates(
          [{ update: updateBytes, source: 'remote', serverSequence: msg.sequence }],
          // A broadcast sequence does not prove contiguous coverage below it.
          // The next sync response persists an authoritative page cursor.
          this.config.replica.getLastServerSeq(),
          { coalescePersistence: true },
        );
        if (!applied) {
          this.skippedUndecodablePayload = true;
          if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close();
          return;
        }
      } else {
        const outcome = this.applyDecodedUpdate(updateBytes, REMOTE_ORIGIN);
        if (!outcome.ok && !outcome.integrated) {
          // Decrypted, but the bytes are not valid Yjs -- rethrow into the skip
          // handler below so the "one bad row" path is unchanged. See NIM-878.
          throw outcome.error;
        }
        if (!outcome.ok) {
          // The update IS in the Y.Doc; a listener threw afterwards. Do NOT
          // treat it as a bad payload: no skip flag, no forced reconnect (which
          // would only replay the same update into the same broken listener).
          // Fall through to the normal post-apply bookkeeping.
          console.error(`[DocumentSync] Broadcast at seq ${msg.sequence} applied, but a Y.Doc listener threw while handling it (editor/binding failure, not a bad payload):`, outcome.error);
          this.config.onEditorBindingError?.(outcome.error);
        }
      }
      // Proves handoff 2: the bytes decrypted AND the shared Y.Doc actually
      // moved. `docChanged: false` means the update was a no-op here, which
      // points downstream at the editor-doc bridge rather than at transport.
      if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED && stateBefore) {
        const stateAfter = Y.encodeStateVector(this.ydoc);
        emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'inbound-applied', {
          sequence: msg.sequence,
          decodedBytes: updateBytes.length,
          docChanged: stateBefore.length !== stateAfter.length
            || stateAfter.some((byte, index) => byte !== stateBefore[index]),
        });
      }
    } catch (err) {
      if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
        emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'inbound-skipped', {
          sequence: msg.sequence,
          ivLength: msg.iv?.length ?? 0,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      // Skip only this broadcast (a pre-cutover client-encrypted row, corrupt
      // bytes, or a replica persistence failure); never abort sync. Apply-time
      // listener failures are handled above and never reach here. See NIM-878.
      console.warn(`[DocumentSync] Skipping undecodable or unpersisted broadcast at seq ${msg.sequence}:`, DocumentSyncProvider.logDetail(err));
      this.skippedUndecodablePayload = true;
      if (this.config.replica) {
        try {
          await this.config.replica.markIncomplete();
        } catch {
          // The persistence failure that brought us here may also prevent the
          // marker write. Provider-level compaction remains disabled below.
        }
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close();
      this.lastSeq = Math.max(this.lastSeq, msg.sequence);
      return;
    }
    this.lastSeq = Math.max(this.lastSeq, msg.sequence);

    this.config.onRemoteUpdate?.(REMOTE_ORIGIN);
    this.notifyContentChanged();
  }

  private async handleAwarenessBroadcast(
    msg: DocAwarenessBroadcastMessage
  ): Promise<void> {
    if (msg.fromUserId === this.memberId) return;

    try {
      const stateBytes = await this.decodeFromWire(
        msg.encryptedState,
        msg.iv,
      );
      const state: AwarenessState = JSON.parse(
        new TextDecoder().decode(stateBytes)
      );
      if (state.nimbalystDeparture?.version === 1) {
        this.awarenessStates.delete(msg.fromUserId);
        this.awarenessTimestamps.delete(msg.fromUserId);
      } else {
        this.awarenessStates.set(msg.fromUserId, state);
        this.awarenessTimestamps.set(msg.fromUserId, Date.now());
      }
      this.notifyAwarenessListeners();
    } catch (err) {
      console.error('[DocumentSync] Failed to decrypt awareness:', err);
    }
  }

  // --------------------------------------------------------------------------
  // Local Update Observation
  // --------------------------------------------------------------------------

  /**
   * Watch the Y.Doc for local updates and send them to the server.
   */
  private setupUpdateObserver(): void {
    if (this.updateObserverDispose) return;

    const handler = async (update: Uint8Array, origin: unknown) => {
      // Only send updates that originated locally (not remote/snapshot)
      if (
        this.config.replica?.isInternalOrigin(origin) ||
        origin === REMOTE_ORIGIN ||
        origin === SNAPSHOT_ORIGIN ||
        origin === PERSISTED_PENDING_ORIGIN
      ) {
        return;
      }
      try {
        this.config.onLocalUpdate?.();
      } catch (error) {
        console.warn('[DocumentSync] onLocalUpdate callback failed:', error);
      }
      this.notifyContentChanged();
      this.enqueuePendingLocalUpdate(update);
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.synced) {
        await this.replayPendingUpdate();
      }
    };

    this.ydoc.on('update', handler);
    this.updateObserverDispose = () => this.ydoc.off('update', handler);
  }

  private teardownUpdateObserver(): void {
    this.updateObserverDispose?.();
    this.updateObserverDispose = null;
  }

  private notifyContentChanged(): void {
    // Never persist a state assembled after any undecodable server payload;
    // it is necessarily incomplete and must not become a recovery source.
    if (this.skippedUndecodablePayload) return;
    try {
      this.config.onContentChanged?.(this.ydoc);
    } catch (err) {
      console.warn('[DocumentSync] Content-change callback failed:', err);
    }
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  private send(msg: DocClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private getRoomId(): string {
    return `org:${this.config.orgId}:doc:${this.config.documentId}`;
  }

  private enqueuePendingLocalUpdate(update: Uint8Array): void {
    this.queuedPendingUpdate = this.queuedPendingUpdate
      ? Y.mergeUpdates([this.queuedPendingUpdate, update])
      : update.slice();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.synced) {
      this.setStatus('offline-unsynced');
    } else if (this.replayingClientUpdateId && this.surfaceReplayStatus) {
      this.setStatus('replaying');
    }
    this.schedulePendingPersist();
  }

  private setStatus(status: DocumentSyncStatus): void {
    if (this.status === status) return;
    const previousStatus = this.status;
    this.status = status;
    if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
      emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'status', {
        from: previousStatus,
        to: status,
      });
    }
    this.config.onStatusChange?.(status);
    for (const listener of this.statusListeners) listener(status);
  }

  /**
   * After initial sync, check if the local Y.Doc has content that the
   * server doesn't know about. This happens when content was bootstrapped
   * locally (e.g., initial share seeding) before the WebSocket connected,
   * or when a previous connection failed after bootstrap but before the
   * update could be sent.
   *
   * We compute the diff between what the server sent us and our local state
   * and send it as an update.
   */
  private async pushLocalState(syncMsg: DocSyncResponseMessage): Promise<void> {
    if (syncMsg.serverHasState !== false) return;

    // Check if our local Y.Doc has any content worth sending
    const diff = Y.encodeStateAsUpdate(this.ydoc);

    // A minimal empty Y.Doc encodes to a very small update (~2 bytes).
    // Only send if there's meaningful content.
    if (diff.length <= 2) return;

    console.log('[DocumentSync] Pushing local state to server after sync, update size:', diff.length);
    this.enqueuePendingLocalUpdate(diff);
    await this.replayPendingUpdate();
  }

  private async replayPendingUpdate(): Promise<void> {
    if (this.replayingClientUpdateId) {
      return;
    }

    if (!this.queuedPendingUpdate && this.config.replica) {
      this.queuedPendingUpdate = this.config.replica.getPendingOutboxUpdate();
    }
    if (!this.queuedPendingUpdate) {
      this.setStatus('connected');
      return;
    }

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.synced) {
      this.setStatus('offline-unsynced');
      return;
    }

    try {
      // beginOutboxReplay snapshots durable IDs synchronously before its first
      // await. Swap the matching in-memory bytes immediately so edits arriving
      // during the durable flush remain queued for the next replay.
      const replicaReplay =
        this.config.replica && this.config.replica.getState() !== 'unavailable'
        ? this.config.replica.beginOutboxReplay()
        : Promise.resolve(null);
      const pendingUpdate = this.queuedPendingUpdate;
      this.inflightPendingUpdate = pendingUpdate;
      this.queuedPendingUpdate = null;
      this.surfaceReplayStatus = this.status !== 'connected';
      let durableBatch = await replicaReplay;
      if (this.config.replica && !durableBatch) {
        const durablePending = this.config.replica.getPendingOutboxUpdate();
        if (durablePending) {
          this.inflightPendingUpdate = null;
          this.queuedPendingUpdate = durablePending;
          this.surfaceReplayStatus = false;
          this.setStatus('offline-unsynced');
          return;
        }
        if (this.config.replica.getState() === 'ready') {
          await this.config.replica.persistPendingOutboxUpdate(pendingUpdate);
          durableBatch = await this.config.replica.beginOutboxReplay();
        }
        if (!durableBatch && this.config.replica.getState() !== 'unavailable') {
          this.inflightPendingUpdate = null;
          this.queuedPendingUpdate = this.config.replica.getPendingOutboxUpdate();
          this.surfaceReplayStatus = false;
          this.setStatus(this.queuedPendingUpdate ? 'offline-unsynced' : 'connected');
          return;
        }
      }
      const updateToSend = durableBatch?.update ?? pendingUpdate;
      const clientUpdateId = durableBatch?.batchId ??
        (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      this.inflightPendingUpdate = updateToSend;
      this.replayingClientUpdateId = clientUpdateId;
      this.replayingReplicaOutboxIds = durableBatch ? durableBatch.batchIds : [];
      this.replayStartedAt ??= Date.now();
      this.replayAttemptCount += 1;
      const { encrypted, iv } = await this.encodeForWire(updateToSend);
      if (this.surfaceReplayStatus) {
        this.setStatus('replaying');
      } else {
        this.setStatus('connected');
      }
      // console.log(
      //   '[DocumentSync] Replaying pending update for room:',
      //   this.getRoomId(),
      //   'clientUpdateId:',
      //   clientUpdateId,
      //   'bytes:',
      //   pendingUpdate.length
      // );
      this.send({
        type: 'docUpdate',
        encryptedUpdate: encrypted,
        iv,
        clientUpdateId,
      });
      this.scheduleReplayAckTimeout(clientUpdateId);
    } catch (err) {
      this.clearReplayAckTimer();
      console.error('[DocumentSync] Failed to replay pending local update:', err);
      if (this.inflightPendingUpdate) {
        this.queuedPendingUpdate = this.config.replica
          ? this.config.replica.getPendingOutboxUpdate()
          : this.queuedPendingUpdate
            ? Y.mergeUpdates([this.inflightPendingUpdate, this.queuedPendingUpdate])
            : this.inflightPendingUpdate;
        this.inflightPendingUpdate = null;
      }
      this.replayingClientUpdateId = null;
      this.replayingReplicaOutboxIds = [];
      this.surfaceReplayStatus = false;
      this.schedulePendingPersist();
      this.setStatus('offline-unsynced');
    }
  }

  private async handleUpdateAck(msg: DocUpdateAckMessage): Promise<void> {
    this.lastSeq = Math.max(this.lastSeq, msg.sequence);
    if (msg.clientUpdateId !== this.replayingClientUpdateId) {
      return;
    }

    // console.log(
    //   '[DocumentSync] Received docUpdateAck for room:',
    //   this.getRoomId(),
    //   'clientUpdateId:',
    //   msg.clientUpdateId,
    //   'sequence:',
    //   msg.sequence
    // );
    this.clearReplayAckTimer();
    if (this.config.replica && this.replayingReplicaOutboxIds.length > 0) {
      try {
        await this.config.replica.acknowledgeOutbox(
          this.replayingReplicaOutboxIds,
          msg.sequence,
        );
      } catch (error) {
        console.warn('[DocumentSync] Failed to persist outbox acknowledgement:', error);
        this.requeueInflightPendingUpdate();
        this.setStatus('offline-unsynced');
        return;
      }
    }
    this.config.onOfflineMetric?.({
      metric: 'outbox_replay',
      durationMs: this.replayStartedAt === null ? 0 : Date.now() - this.replayStartedAt,
      retryCount: Math.max(0, this.replayAttemptCount - 1),
      rejectionCode: null,
    });
    this.replayStartedAt = null;
    this.replayAttemptCount = 0;
    this.replayingReplicaOutboxIds = [];
    this.finishReplayingPendingUpdate();
  }

  private async handleWriteRejection(
    errorCode: string,
    clientUpdateId: string | undefined,
  ): Promise<void> {
    if (!clientUpdateId || clientUpdateId !== this.replayingClientUpdateId) {
      return;
    }
    // A replica-backed client replays durable outbox rows and needs their ids
    // to settle them. A replica-less client (the browser console) has only the
    // inflight update, and must still handle the rejection -- returning early
    // here left the update inflight forever, so the replay-ack timer fired, the
    // socket was force-closed, and the same refused update replayed on every
    // reconnect with nothing ever surfacing the refusal.
    const replica = this.config.replica;
    const rejectedIds = [...this.replayingReplicaOutboxIds];
    if (replica && rejectedIds.length === 0) {
      return;
    }
    this.clearReplayAckTimer();
    this.config.onOfflineMetric?.({
      metric: 'outbox_replay',
      durationMs: this.replayStartedAt === null ? 0 : Date.now() - this.replayStartedAt,
      retryCount: Math.max(0, this.replayAttemptCount - 1),
      rejectionCode: errorCode,
    });
    if (!isConfirmedOutboxRevocationCode(errorCode)) {
      if (replica) {
        try {
          await replica.recordOutboxError(rejectedIds, errorCode);
        } catch (error) {
          console.warn('[DocumentSync] Failed to persist retryable outbox error:', error);
        }
      }
      this.requeueInflightPendingUpdate();
      this.setStatus('offline-unsynced');
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close();
      return;
    }
    if (replica) await replica.rejectOutbox(rejectedIds, errorCode);
    this.inflightPendingUpdate = null;
    this.replayingClientUpdateId = null;
    this.replayingReplicaOutboxIds = [];
    this.queuedPendingUpdate = replica ? replica.getPendingOutboxUpdate() : null;
    this.surfaceReplayStatus = false;
    this.replayStartedAt = null;
    this.replayAttemptCount = 0;
    this.setStatus('error');
    this.notifyPendingWriteWaiters();
  }

  private schedulePendingPersist(): void {
    if (!this.config.onPendingUpdateChange) return;
    if (this.pendingPersistTimer) {
      clearTimeout(this.pendingPersistTimer);
    }
    this.pendingPersistTimer = setTimeout(() => {
      this.pendingPersistTimer = null;
      void this.persistLegacyPendingUpdate();
    }, 250);
  }

  private flushPendingPersistImmediately(): void {
    if (!this.config.onPendingUpdateChange) return;
    if (this.pendingPersistTimer) {
      clearTimeout(this.pendingPersistTimer);
      this.pendingPersistTimer = null;
    }
    void this.persistLegacyPendingUpdate();
  }

  private async persistLegacyPendingUpdate(): Promise<void> {
    if (!this.config.onPendingUpdateChange) return;
    if (this.config.replica) {
      // Wait for the durable append outcome. The plaintext workspace-settings
      // writer is only a fallback when encrypted replica persistence failed.
      await this.config.replica.flush();
      if (this.config.replica.getState() !== 'unavailable') return;
    }
    const mergedPendingUpdate = this.getMergedPendingUpdate();
    await this.config.onPendingUpdateChange(
      mergedPendingUpdate ? uint8ArrayToBase64(mergedPendingUpdate) : null,
    );
  }

  private setServerAccessVerdict(canWrite: boolean, canComment: boolean | null): void {
    // Listeners hear changes only: a sync response or a resent signal that
    // repeats the current verdict is not news.
    if (this.serverCanWrite === canWrite && this.serverCanComment === canComment) return;
    this.serverCanWrite = canWrite;
    this.serverCanComment = canComment;
    const verdict: DocumentAccessVerdict = { canWrite, canComment };
    for (const listener of this.accessVerdictListeners) {
      try {
        listener(verdict);
      } catch (error) {
        console.error('[DocumentSync] Access verdict listener failed:', error);
      }
    }
  }

  private markCommentUpdateRefused(): void {
    if (this.commentUpdateRefused || this.destroyed) return;
    this.commentUpdateRefused = true;
    console.warn('[DocumentSync] Room refused a commenter update; stopping this provider for', this.getRoomId());
    // Drop, never requeue: the refused update and everything queued after it
    // depend on structs the room will never accept.
    this.clearReplayAckTimer();
    this.inflightPendingUpdate = null;
    this.queuedPendingUpdate = null;
    this.replayingClientUpdateId = null;
    this.replayingReplicaOutboxIds = [];
    this.surfaceReplayStatus = false;
    this.replayStartedAt = null;
    this.replayAttemptCount = 0;
    this.disconnect();
    this.inflightPendingUpdate = null;
    this.queuedPendingUpdate = null;
    this.setStatus('error');
    this.notifyPendingWriteWaiters();
    for (const listener of this.commentRefusalListeners) {
      try {
        listener();
      } catch (error) {
        console.error('[DocumentSync] Comment refusal listener failed:', error);
      }
    }
  }

  private handleDisconnect(): void {
    this.decisionClient.disconnect();
    const shouldReconnect = !this.suppressReconnect;
    if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
      emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'socket-detach', {
        shouldReconnect,
      });
    }
    this.suppressReconnect = false;
    this.clearReplayAckTimer();
    this.ws = null;
    this.synced = false;
    this.connecting = false;
    this.cursorLagRecordedForConnection = false;
    this.requeueInflightPendingUpdate();
    this.stopAwarenessCleanup();
    this.clearAwarenessThrottle();
    this.stopCompactionTimer();
    // Clear awareness states on disconnect
    this.awarenessStates.clear();
    this.awarenessTimestamps.clear();
    this.notifyAwarenessListeners();
    this.setStatus(
      this.hasPendingLocalUpdates() ? 'offline-unsynced' : 'disconnected'
    );
    if (shouldReconnect) {
      this.scheduleReconnect();
    }
  }

  private hasPendingLocalUpdates(): boolean {
    return !!(this.queuedPendingUpdate || this.inflightPendingUpdate);
  }

  private hasUnsettledPendingWrites(): boolean {
    return !!(
      this.queuedPendingUpdate ||
      this.inflightPendingUpdate ||
      this.replayingClientUpdateId
    );
  }

  private notifyPendingWriteWaiters(): void {
    for (const waiter of Array.from(this.pendingWriteWaiters)) {
      waiter();
    }
  }

  private getMergedPendingUpdate(): Uint8Array | null {
    if (this.queuedPendingUpdate && this.inflightPendingUpdate) {
      return Y.mergeUpdates([
        this.inflightPendingUpdate,
        this.queuedPendingUpdate,
      ]);
    }
    return this.queuedPendingUpdate ?? this.inflightPendingUpdate;
  }

  private requeueInflightPendingUpdate(): void {
    this.clearReplayAckTimer();
    if (!this.inflightPendingUpdate) {
      this.replayingReplicaOutboxIds = [];
      this.surfaceReplayStatus = false;
      this.notifyPendingWriteWaiters();
      return;
    }
    this.queuedPendingUpdate = this.config.replica
      ? this.config.replica.getPendingOutboxUpdate()
      : this.queuedPendingUpdate
        ? Y.mergeUpdates([this.inflightPendingUpdate, this.queuedPendingUpdate])
        : this.inflightPendingUpdate;
    this.inflightPendingUpdate = null;
    this.replayingClientUpdateId = null;
    this.replayingReplicaOutboxIds = [];
    this.surfaceReplayStatus = false;
    this.schedulePendingPersist();
    this.notifyPendingWriteWaiters();
  }

  private finishReplayingPendingUpdate(): void {
    this.clearReplayAckTimer();
    this.inflightPendingUpdate = null;
    this.replayingClientUpdateId = null;
    if (this.config.replica) {
      this.queuedPendingUpdate = this.config.replica.getPendingOutboxUpdate();
    }
    this.surfaceReplayStatus = false;
    this.schedulePendingPersist();
    this.notifyPendingWriteWaiters();
    if (this.synced && this.queuedPendingUpdate) {
      void this.replayPendingUpdate();
      return;
    }
    if (this.synced) {
      this.setStatus('connected');
    }
  }

  private scheduleReconnect(): void {
    if (this.commentUpdateRefused) return;
    if (this.destroyed || this.reconnectTimer) {
      if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
        emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'reconnect-skipped', {
          reason: this.destroyed ? 'destroyed' : 'timer-present',
        });
      }
      return;
    }

    // An index registration can race the first opens. After three 404s,
    // keep probing for recovery without polling a missing room twice a minute.
    const delay = this.consecutiveMissingRooms >= 3 ? 5 * 60_000 : Math.min(
      DocumentSyncProvider.RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempt),
      DocumentSyncProvider.RECONNECT_MAX_MS
    );
    // Add jitter: 0.5x to 1.5x
    const jittered = delay * (0.5 + Math.random());
    this.reconnectAttempt++;

    if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
      emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'reconnect-scheduled', {
        attempt: this.reconnectAttempt,
        delayMs: Math.round(jittered),
      });
    }

    console.log(`[DocumentSync] Reconnecting in ${Math.round(jittered / 1000)}s (attempt ${this.reconnectAttempt})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.destroyed) {
        if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
          emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'reconnect-fired', {
            attempt: this.reconnectAttempt,
          });
        }
        this.connect().catch(err => {
          console.error('[DocumentSync] Reconnect failed:', err);
        });
      }
    }, jittered);
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) {
      if (COLLAB_CONNECTION_DIAGNOSTICS_COMPILED) {
        emitCollabConnectionEvent(this, 'DocumentSyncProvider', 'reconnect-cancelled', {
          attempt: this.reconnectAttempt,
        });
      }
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /**
   * Immediately reconnect, cancelling any pending backoff and resetting attempts.
   * Called externally when the network has been confirmed available (e.g. after
   * the CollabV3 index has reached `synced`). This intentionally tears down any
   * existing socket first: after sleep/wake a WebSocket can remain "open" while
   * the underlying transport is dead, and a forced reconnect is cheaper than
   * waiting for that zombie socket to notice.
   *
   * Falls back to normal backoff on failure.
   */
  reconnectNow(): void {
    if (this.destroyed || this.commentUpdateRefused) return;

    // A previous reconnectNow() already started a fresh handshake that hasn't
    // resolved yet. Don't tear it down -- post-wake the broker fires several
    // network-available events in a ~20s burst and we'd otherwise churn through
    // half-finished sockets.
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) return;

    this.cancelReconnect();
    this.reconnectAttempt = 0;

    // Tear down any existing WS so connect() creates a fresh one.
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
      // The old socket's close event arrives after this point and is ignored as
      // stale, so handleDisconnect() never runs for it. Reset the per-connection
      // state here: the new socket must run its sync-complete step again, and an
      // update still waiting for an ack on the old socket must be sent again.
      this.synced = false;
      this.requeueInflightPendingUpdate();
    }
    this.connecting = false;

    console.log('[DocumentSync] Network available, attempting immediate reconnect');
    this.connect().catch(err => {
      console.error('[DocumentSync] reconnectNow failed:', err);
      this.scheduleReconnect();
    });
  }

  private scheduleReplayAckTimeout(clientUpdateId: string): void {
    this.clearReplayAckTimer();
    this.replayAckTimer = setTimeout(() => {
      this.replayAckTimer = null;

      if (this.replayingClientUpdateId !== clientUpdateId) {
        return;
      }

      console.warn(
        '[DocumentSync] Timed out waiting for docUpdateAck, forcing reconnect for pending replay',
        {
          roomId: this.getRoomId(),
          clientUpdateId,
          hasQueuedPendingUpdate: !!this.queuedPendingUpdate,
          hasInflightPendingUpdate: !!this.inflightPendingUpdate,
          lastSeq: this.lastSeq,
        }
      );
      this.setStatus('offline-unsynced');

      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.close();
        } catch (err) {
          console.error('[DocumentSync] Failed to close WebSocket after replay timeout:', err);
          this.requeueInflightPendingUpdate();
          this.synced = false;
          this.scheduleReconnect();
        }
        return;
      }

      this.requeueInflightPendingUpdate();
      this.synced = false;
      this.scheduleReconnect();
    }, DocumentSyncProvider.REPLAY_ACK_TIMEOUT_MS);
  }

  private clearReplayAckTimer(): void {
    if (this.replayAckTimer) {
      clearTimeout(this.replayAckTimer);
      this.replayAckTimer = null;
    }
  }

  /**
   * Start periodic cleanup of stale remote awareness states.
   * Removes entries from users who haven't sent an update recently.
   */
  private startAwarenessCleanup(): void {
    this.stopAwarenessCleanup();
    this.awarenessCleanupTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [userId, timestamp] of this.awarenessTimestamps) {
        if (now - timestamp > AWARENESS_STALE_TIMEOUT_MS) {
          this.awarenessStates.delete(userId);
          this.awarenessTimestamps.delete(userId);
          changed = true;
        }
      }
      if (changed) {
        this.notifyAwarenessListeners();
      }
    }, AWARENESS_STALE_TIMEOUT_MS / 2);
  }

  private stopAwarenessCleanup(): void {
    if (this.awarenessCleanupTimer) {
      clearInterval(this.awarenessCleanupTimer);
      this.awarenessCleanupTimer = null;
    }
  }

  private notifyAwarenessListeners(): void {
    const snapshot = this.getAwarenessStates();
    for (const listener of this.awarenessListeners) {
      listener(snapshot);
    }
  }

  // --------------------------------------------------------------------------
  // Compaction
  // --------------------------------------------------------------------------

  private startCompactionTimer(): void {
    if (this.compactionTimer) return;
    // First eligibility window doesn't fire immediately -- give awareness from
    // other clients time to flow so the election picks a stable elector.
    this.lastCompactionAttemptAt = Date.now();
    this.compactionTimer = setInterval(() => {
      void this.maybeCompact();
    }, COMPACTION_CHECK_INTERVAL_MS);
  }

  private stopCompactionTimer(): void {
    if (this.compactionTimer) {
      clearInterval(this.compactionTimer);
      this.compactionTimer = null;
    }
  }

  /**
   * Lowest scoped member id wins. Awareness misses (a connected member who hasn't sent
   * awareness yet) can briefly cause both candidates to elect themselves;
   * the server tolerates duplicate snapshots (older row is dropped by
   * `DELETE FROM snapshots WHERE replaces_up_to < ?`).
   */
  private amCompactionElector(): boolean {
    let lowest: string = this.memberId;
    for (const remoteUserId of this.awarenessStates.keys()) {
      if (remoteUserId < lowest) lowest = remoteUserId;
    }
    return lowest === this.memberId;
  }

  private async maybeCompact(): Promise<void> {
    if (this.destroyed) return;
    if (!this.synced) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.pendingCompactionId) return;
    // A connection the room says cannot write (viewer, commenter) never
    // compacts; the room would refuse the snapshot.
    if (this.serverCanWrite === false) return;
    // Skip while we have unacked local writes -- otherwise the snapshot would
    // include local state beyond `replacesUpTo`, and that state would also
    // appear in the subsequent update once acked, doubling the payload (benign
    // for CRDTs but wasteful).
    if (this.queuedPendingUpdate || this.inflightPendingUpdate) return;
    if (this.replayingClientUpdateId) return;
    if (this.config.replica?.hasPendingOutbox()) return;
    // NIM-1519: this doc is missing rows we could not decode; a snapshot from
    // us would bury them behind replacesUpTo for every other client.
    if (this.skippedUndecodablePayload) return;

    const updatesSinceSnapshot = this.lastSeq - this.lastSnapshotSeq;
    if (updatesSinceSnapshot <= 0) return;

    const now = Date.now();
    const timeSinceLastAttempt = now - this.lastCompactionAttemptAt;
    const updateThresholdReached =
      updatesSinceSnapshot >= COMPACTION_UPDATE_THRESHOLD;
    const timeThresholdReached =
      updatesSinceSnapshot >= COMPACTION_TIME_MIN_UPDATES &&
      timeSinceLastAttempt >= COMPACTION_TIME_THRESHOLD_MS;

    if (!updateThresholdReached && !timeThresholdReached) return;

    if (!this.amCompactionElector()) return;

    await this.sendCompactionSnapshot();
  }

  private async sendCompactionSnapshot(): Promise<void> {
    const currentSeq = this.lastSeq;
    const stateBytes = Y.encodeStateAsUpdate(this.ydoc);

    // NIM-1519: never replace server rows with an EMPTY snapshot. An empty doc
    // with a non-zero lastSeq means we hold none of the content those rows
    // carry (undecodable rows, or a doc we never applied) -- compacting would
    // hide it from every client and prune would delete it.
    if (stateBytes.byteLength <= 2) {
      console.warn(
        `[DocumentSync] Refusing empty-doc compaction (lastSeq=${currentSeq}); leaving server rows untouched`
      );
      return;
    }

    try {
      const { encrypted, iv } = await this.encodeForWire(stateBytes);
      const clientCompactId = `compact-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      this.send({
        type: 'docCompact',
        encryptedState: encrypted,
        iv,
        replacesUpTo: currentSeq,
        clientCompactId,
      });
      this.pendingCompactionId = clientCompactId;
      this.scheduleCompactionAckTimeout(clientCompactId);
      this.lastCompactionAttemptAt = Date.now();
      console.log(
        `[DocumentSync] Sent docCompact awaiting ack: replacesUpTo=${currentSeq}, snapshotBytes=${stateBytes.byteLength}`
      );
    } catch (err) {
      // Optimistic: leave lastSnapshotSeq untouched so the next check retries.
      console.warn('[DocumentSync] Failed to send compaction snapshot:', err);
    }
  }

  /**
   * Deliberately replace the server's authoritative state for this room with the
   * CURRENT local Y.Doc, dropping every prior server row -- including rows this
   * client could not decrypt. This is the recovery override for a room whose
   * server state became undecryptable (backup review HIGH finding 1): after a
   * plaintext backup is applied into the otherwise-empty Y.Doc, this promotes it
   * to the sole authoritative snapshot via `docCompact(replacesUpTo = lastSeq)`.
   *
   * Unlike routine compaction it bypasses the `hasUndecodedContent()` guard --
   * that guard protects against ACCIDENTALLY burying unreadable rows, but here
   * discarding them is the whole point. It still refuses an empty snapshot so a
   * blank Y.Doc can never wipe a room. Resolves true once the server acks.
   */
  async forceReplaceServerState(timeoutMs = 15_000): Promise<boolean> {
    return this.sendAuthoritativeSnapshot(timeoutMs, {
      allowEmpty: false,
      allowUndecoded: true,
      operation: 'force-replace',
    });
  }

  /**
   * Finalize a successfully decoded pre-migration room under server-managed
   * custody. Unlike the disaster-recovery override above, this refuses to bury
   * any payload the client could not decrypt. Empty Y.Docs are allowed because
   * a decoded-but-empty legacy room still needs a current DEK snapshot.
   */
  async finalizeServerManagedState(timeoutMs = 15_000): Promise<boolean> {
    return this.sendAuthoritativeSnapshot(timeoutMs, {
      allowEmpty: true,
      allowUndecoded: false,
      operation: 'migration-finalize',
    });
  }

  private async sendAuthoritativeSnapshot(
    timeoutMs: number,
    options: { allowEmpty: boolean; allowUndecoded: boolean; operation: string },
  ): Promise<boolean> {
    if (this.destroyed) throw new Error('Cannot force-replace a destroyed room provider');
    if (!this.synced) throw new Error('Cannot force-replace before the room has synced');
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Cannot force-replace while the room is disconnected');
    }
    if (this.serverCanWrite === false) {
      throw new Error('Cannot replace the state of a room this connection cannot write');
    }
    if (!options.allowUndecoded && this.hasUndecodedContent()) {
      throw new Error('Cannot finalize a room containing content this device could not decrypt');
    }

    // Let any just-applied local content reach the server first, so
    // `replacesUpTo` covers it and no racing incremental update re-introduces a
    // sequence above the replacement snapshot.
    await this.waitForPendingWrites(timeoutMs);

    const stateBytes = Y.encodeStateAsUpdate(this.ydoc);
    // An empty Y.Doc encodes to ~2 bytes; never let it wipe the room.
    if (!options.allowEmpty && stateBytes.byteLength <= 2) {
      throw new Error('Refusing to force-replace the room with an empty document');
    }

    const { encrypted, iv } = await this.encodeForWire(stateBytes);
    const clientCompactId = `${options.operation}-${this.lastSeq}-${this.memberId}-${this.forceReplaceCounter++}`;

    const acked = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.forceReplaceWaiter?.clientCompactId === clientCompactId) {
          this.forceReplaceWaiter = null;
          if (this.pendingCompactionId === clientCompactId) this.pendingCompactionId = null;
          resolve(false);
        }
      }, timeoutMs);
      this.forceReplaceWaiter = {
        clientCompactId,
        resolve: (accepted) => { clearTimeout(timer); resolve(accepted); },
      };
    });

    this.pendingCompactionId = clientCompactId;
    this.send({
      type: 'docCompact',
      encryptedState: encrypted,
      iv,
      replacesUpTo: this.lastSeq,
      clientCompactId,
    });

    return acked;
  }

  private handleCompactionAck(msg: Extract<DocServerMessage, { type: 'docCompactAck' }>): void {
    if (msg.clientCompactId && msg.clientCompactId !== this.pendingCompactionId) {
      return;
    }

    this.clearCompactionAckTimer();
    this.pendingCompactionId = null;
    this.lastCompactionAttemptAt = Date.now();

    const waiter = this.forceReplaceWaiter;
    if (waiter && (!msg.clientCompactId || waiter.clientCompactId === msg.clientCompactId)) {
      this.forceReplaceWaiter = null;
      waiter.resolve(!!msg.accepted);
    }

    if (!msg.accepted) {
      console.warn(
        `[DocumentSync] Compaction rejected: ${msg.error?.code ?? 'unknown'} ${msg.error?.message ?? ''}`.trim()
      );
      return;
    }

    this.lastSnapshotSeq = Math.max(this.lastSnapshotSeq, msg.replacesUpTo);
    console.log(
      `[DocumentSync] Compaction acknowledged: replacesUpTo=${msg.replacesUpTo}${msg.deduplicated ? ', deduplicated=true' : ''}`
    );
  }

  private scheduleCompactionAckTimeout(clientCompactId: string): void {
    this.clearCompactionAckTimer();
    this.compactionAckTimer = setTimeout(() => {
      this.compactionAckTimer = null;
      if (this.pendingCompactionId !== clientCompactId) return;
      this.pendingCompactionId = null;
      console.warn('[DocumentSync] Compaction acknowledgement timed out; will retry when eligible');
    }, DocumentSyncProvider.COMPACTION_ACK_TIMEOUT_MS);
  }

  private clearCompactionAckTimer(): void {
    if (!this.compactionAckTimer) return;
    clearTimeout(this.compactionAckTimer);
    this.compactionAckTimer = null;
  }
}

/**
 * Create a DocumentSyncProvider instance.
 */
export function createDocumentSyncProvider(
  config: DocumentSyncConfig
): DocumentSyncProvider {
  return new DocumentSyncProvider(config);
}
