/**
 * ProjectSyncProvider
 *
 * Client-side provider that connects to a ProjectSyncRoom Durable Object
 * for syncing .md file content. One WebSocket connection per project.
 *
 * Runs in the Electron main process. The desktop background sync service
 * (ProjectFileSyncService) uses this to push/receive file content.
 *
 * Architecture:
 *   - Single WebSocket per project: org:{orgId}:user:{personalMemberId}:project:{projectId}
 *   - Sends projectSyncRequest on connect with manifest of local file state
 *   - Receives projectSyncResponse with deltas (updated, new, deleted files)
 *   - Handles realtime broadcasts (fileContentBroadcast, fileDeleteBroadcast, etc.)
 *   - Queues outgoing messages when offline, replays on reconnect
 */

// Wire protocol types come from `@nimbalyst/collab-protocol`, which is the
// single source of truth shared with the sync server.
import type {
  ProjectSyncRequestMessage,
  FileContentPushMessage,
  FileContentBatchPushMessage,
  FileDeleteMessage,
  FileYjsInitMessage,
  FileYjsUpdateMessage,
  FileYjsCompactMessage,
  ProjectSyncFileEntry,
  ProjectSyncYjsUpdate,
  ProjectSyncResponseMessage,
  FileContentBroadcastMessage,
  FileDeleteBroadcastMessage,
  FileContentPushAckMessage,
  ProjectSyncFileRejection,
} from '@nimbalyst/collab-protocol';
import { appendSyncClientParams } from './syncClientInfo';
import { UnconfirmedPushes, type PushedFileRef } from './projectSyncPushConfirmations';
import { planProjectSyncPushBatches, projectSyncPushEntryBytes, type ProjectSyncPushFile } from './projectSyncPushBatches';
import type { PersonalJwt, PersonalMemberId } from '../auth/jwtScopes';
import { aesGcmDecrypt, aesGcmEncrypt } from './aesGcm';


export interface ProjectSyncConfig {
  serverUrl: string;
  getJwt: () => Promise<PersonalJwt>;
  orgId: string;
  personalMemberId: PersonalMemberId;
  encryptionKey: CryptoKey;
}

export interface ProjectSyncFileUpdate {
  syncId: string;
  relativePath: string;
  title: string;
  content: string;
  contentHash: string;
  lastModifiedAt: number;
  hasYjs: boolean;
}

export interface ProjectSyncManifestFile {
  syncId: string;
  contentHash: string;
  lastModifiedAt: number;
  hasYjs: boolean;
  yjsSeq: number;
}

/**
 * Builds the manifest from current disk. `fullRehash` asks the builder to
 * re-read every file instead of reusing hashes cached by size + mtime; only an
 * explicit resync passes it.
 */
export type ProjectSyncManifestBuilder = (opts: { fullRehash: boolean }) => Promise<ProjectSyncManifestFile[]>;

export interface ProjectSyncResponse {
  updatedFiles: ProjectSyncFileUpdate[];
  newFiles: ProjectSyncFileUpdate[];
  deletedSyncIds: string[];
  needFromClient: string[];
  yjsUpdates: ProjectSyncYjsUpdate[];
  /**
   * Earlier pushes that got no ack, which the server now says it holds. Comes
   * before anything else in the response, so a baseline can be settled first.
   */
  confirmedPushes?: PushedFileRef[];
}

/**
 * What the server did with a content push. A file is `rejected` only when the
 * server said so in an ack. `stored` also covers a push sent to a server that
 * predates the ack, which stores what it receives without answering.
 * `unconfirmed` is a push queued offline (the sync request that precedes the
 * replay re-requests it) or one an acking server never answered (dropped
 * socket, timeout); the latter is settled by the next sync response, which
 * reports it in `confirmedPushes` only if the server holds what was pushed.
 */
export interface ProjectFilePushOutcome {
  stored: string[];
  rejected: ProjectSyncFileRejection[];
  unconfirmed: string[];
  /** Not sent or queued: the caller's `stillValid` returned false once the doc was encrypted. */
  cancelled?: string[];
}

/** Options for a push whose docs may stop being worth sending while they are hashed and encrypted. */
export interface ProjectFilePushOptions {
  /**
   * Asked per doc after it is hashed and encrypted, immediately before it is
   * sent or queued. A doc it returns false for is not sent and is reported in
   * `cancelled`. A message already queued for an offline socket is not asked
   * again when the queue is replayed.
   */
  stillValid?: (syncId: string) => boolean;
}

const PUSH_ACK_TIMEOUT_MS = 30_000;

interface PendingPush {
  projectId: string;
  ws: WebSocket;
  files: PushedFileRef[];
  resolve: (outcome: ProjectFilePushOutcome) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

// ============================================================================
// Encryption helpers (matching CollabV3Sync patterns)
// ============================================================================

async function encrypt(
  plaintext: string,
  key: CryptoKey
): Promise<{ encrypted: string; iv: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const encrypted = await aesGcmEncrypt(key, iv, encoded);
  return {
    encrypted: Buffer.from(encrypted).toString('base64'),
    iv: Buffer.from(iv).toString('base64'),
  };
}

async function decrypt(
  encryptedBase64: string,
  ivBase64: string,
  key: CryptoKey
): Promise<string> {
  const encrypted = Buffer.from(encryptedBase64, 'base64');
  const iv = Buffer.from(ivBase64, 'base64');
  const decrypted = await aesGcmDecrypt(key, iv, encrypted);
  return new TextDecoder().decode(decrypted);
}

/** One decrypted field, or the name of the error that stopped it. */
type DecryptedField = { value: string } | { failed: string };

async function tryDecrypt(encryptedBase64: string, ivBase64: string, key: CryptoKey): Promise<DecryptedField> {
  try {
    return { value: await decrypt(encryptedBase64, ivBase64, key) };
  } catch (err) {
    // Not rethrown: the caller skips the doc and logs it (readOfferedDoc), the
    // rest of the message still applies, and the next sync offers the doc again.
    return { failed: errorName(err) };
  }
}

/** Only the error's name is logged: its message can quote the input. */
function errorName(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name !== '' ? name : typeof err;
}

/** A title from a path, as the desktop builds it: the file name without its extension. */
function fileNameTitle(relativePath: string): string {
  const name = relativePath.slice(Math.max(relativePath.lastIndexOf('/'), relativePath.lastIndexOf('\\')) + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** The fields a sync response entry and a content broadcast share. */
type OfferedDocEntry = Omit<ProjectSyncFileEntry, 'hasYjs'>;

/** An offered doc whose path or content could not be decrypted, with each failed field and its error name. */
interface UnreadableDoc {
  syncId: string;
  failures: Array<{ field: 'path' | 'title' | 'content'; error: string }>;
}

const isUnreadable = (doc: ProjectSyncFileUpdate | UnreadableDoc): doc is UnreadableDoc => 'failures' in doc;

/**
 * How many skipped docs a sync response lists one by one when none of its docs
 * could be decrypted (most likely the wrong key); one line sums up the rest.
 */
const UNREADABLE_DOCS_LISTED_PER_RESPONSE = 3;

// ============================================================================
// ProjectSyncProvider
// ============================================================================

export class ProjectSyncProvider {
  private config: ProjectSyncConfig;
  private connections = new Map<string, WebSocket>();
  private offlineQueues = new Map<string, string[]>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectAttempts = new Map<string, number>();
  // Per-project manifest builder. Called on every (re)connect so the server
  // always diffs against *current* disk state, never a stale startup snapshot
  // (NIM-853, Layer 1).
  private manifestProviders = new Map<string, { getManifest: ProjectSyncManifestBuilder }>();
  private pendingPushes = new Map<string, PendingPush>(); // requestId -> pending ack
  // Whether the server behind a socket acks pushes, learned from its first
  // projectSyncResponse. Absent until then.
  private pushAckSockets = new WeakMap<WebSocket, boolean>();
  private unconfirmedPushes = new UnconfirmedPushes();
  // Sockets whose sync response asked for files; only a push ack proves them healthy.
  private socketsOwingPushes = new WeakSet<WebSocket>();
  // Decrypt failures already logged, by project, syncId and kind, so each doc
  // is logged once while this provider lives (the app run, or until sync is
  // set up again, for example with another key). Only logging reads it: a doc
  // in it is still decrypted, and applied when readable, each time it is offered.
  private loggedDecryptFailures = new Set<string>();

  // Event callbacks
  private onFileUpdateCallbacks = new Set<(projectId: string, file: ProjectSyncFileUpdate) => void>();
  private onFileDeleteCallbacks = new Set<(projectId: string, syncId: string) => void>();
  private onUnreadableFileCallbacks = new Set<(projectId: string, syncId: string) => void>();
  private onSyncResponseCallbacks = new Set<(projectId: string, response: ProjectSyncResponse) => void>();
  private onStatusCallbacks = new Set<(projectId: string, connected: boolean) => void>();

  constructor(config: ProjectSyncConfig) {
    this.config = config;
  }

  // MARK: - Connection

  async connect(projectId: string, getManifest: ProjectSyncManifestBuilder): Promise<void> {
    if (this.connections.has(projectId)) return;

    // A fresh identity also distinguishes reconnects that reuse the same builder.
    const attempt = { getManifest };
    this.manifestProviders.set(projectId, attempt);
    const timer = this.reconnectTimers.get(projectId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.reconnectTimers.delete(projectId);
    }

    try {
      const jwt = await this.config.getJwt();
      if (this.manifestProviders.get(projectId) !== attempt) return;
      const roomId = `org:${this.config.orgId}:user:${this.config.personalMemberId}:project:${projectId}`;
      const wsBase = this.config.serverUrl
        .replace('https://', 'wss://')
        .replace('http://', 'ws://')
        .replace(/\/+$/, '');

      const encodedToken = encodeURIComponent(jwt);
      const url = appendSyncClientParams(`${wsBase}/sync/${roomId}?token=${encodedToken}`);

      const ws = new WebSocket(url);
      this.connections.set(projectId, ws);

      ws.onopen = () => {
        // Backoff is not reset here: a socket that opens and then dies during
        // the push would otherwise retry every 2s forever. See noteHealthy.
        this.notifyStatus(projectId, true);
        // Build the manifest from *current* disk, send it, then drain the queue.
        // Ordering preserved: sync request before replayed pushes.
        void (async () => {
          await this.sendFreshSyncRequest(projectId);
          if (this.connections.get(projectId) === ws) this.replayOfflineQueue(projectId);
        })();
      };

      ws.onmessage = (event) => {
        this.handleMessage(projectId, event.data as string);
      };

      ws.onclose = () => {
        this.connections.delete(projectId);
        this.settlePendingPushes(projectId);
        this.notifyStatus(projectId, false);
        if (this.manifestProviders.get(projectId) === attempt) this.scheduleReconnect(projectId);
      };

      ws.onerror = () => {
        // onclose will fire after onerror
      };
    } catch (err) {
      console.error(`[ProjectSync] Failed to connect project ${projectId}:`, err);
      // No socket was created, so no close event will start the next attempt.
      // Schedule it here, as DocumentSync does, unless the project was
      // disconnected while the token fetch was in flight.
      if (this.manifestProviders.get(projectId) === attempt && !this.reconnectTimers.has(projectId)) {
        this.scheduleReconnect(projectId);
      }
    }
  }

  disconnect(projectId: string): void {
    const timer = this.reconnectTimers.get(projectId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(projectId);
    }
    this.reconnectAttempts.delete(projectId);
    this.manifestProviders.delete(projectId);

    const ws = this.connections.get(projectId);
    if (ws) {
      ws.onclose = null; // Prevent reconnect
      ws.close();
      this.connections.delete(projectId);
    }
    this.settlePendingPushes(projectId);
    this.notifyStatus(projectId, false);
  }

  disconnectAll(): void {
    for (const projectId of [...this.connections.keys()]) {
      this.disconnect(projectId);
    }
    // Cancel any reconnects still pending for projects without a live socket.
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    this.reconnectAttempts.clear();
    this.manifestProviders.clear();
    this.offlineQueues.clear();
  }

  isConnected(projectId: string): boolean {
    const ws = this.connections.get(projectId);
    return ws?.readyState === WebSocket.OPEN;
  }

  // MARK: - Sync Request

  /**
   * Re-announce current disk state so the server re-offers what this client
   * lacks, through the normal receive path (timestamps, conflicts, deletes).
   * No-op when the project is not connected; the next connect does the same.
   * `fullRehash` re-reads every file rather than trusting cached hashes.
   */
  resync(projectId: string, opts: { fullRehash?: boolean } = {}): Promise<void> {
    return this.sendFreshSyncRequest(projectId, opts.fullRehash === true);
  }

  /** Rebuild the manifest from current disk state and send the sync request. */
  private async sendFreshSyncRequest(projectId: string, fullRehash = false): Promise<void> {
    const attempt = this.manifestProviders.get(projectId);
    if (!attempt) return;
    let manifest: ProjectSyncManifestFile[];
    try {
      manifest = await attempt.getManifest({ fullRehash });
    } catch (err) {
      console.error(`[ProjectSync] Failed to build manifest for ${projectId}:`, err);
      return;
    }
    // The connection may have dropped while building the manifest.
    if (this.manifestProviders.get(projectId) !== attempt || this.connections.get(projectId)?.readyState !== WebSocket.OPEN) return;
    this.sendSyncRequest(projectId, manifest);
  }

  private sendSyncRequest(projectId: string, manifest: ProjectSyncManifestFile[]): void {
    const msg: ProjectSyncRequestMessage = {
      type: 'projectSyncRequest',
      files: manifest.map(f => ({
        syncId: f.syncId,
        contentHash: f.contentHash,
        lastModifiedAt: f.lastModifiedAt,
        hasYjs: f.hasYjs,
        yjsSeq: f.yjsSeq,
      })),
    };
    const confirm = this.unconfirmedPushes.syncIds(projectId);
    if (confirm.length > 0) msg.confirm = confirm;
    this.sendJson(projectId, msg);
  }

  // MARK: - Message Handling

  private async handleMessage(projectId: string, raw: string): Promise<void> {
    let envelope: { type: string };
    try {
      envelope = JSON.parse(raw);
    } catch {
      return;
    }

    switch (envelope.type) {
      case 'projectSyncResponse': {
        const msg = envelope as ProjectSyncResponseMessage;
        this.notePushAckSupport(projectId, msg.pushAck === true);
        this.noteSyncResponseBatch(projectId, msg);
        // Settled before the await, so a later push of the same file supersedes it.
        const confirmedPushes = this.unconfirmedPushes.settle(projectId, msg);
        await this.handleSyncResponse(projectId, msg, confirmedPushes);
        break;
      }
      case 'fileContentBroadcast':
        await this.handleFileContentBroadcast(projectId, JSON.parse(raw) as FileContentBroadcastMessage);
        break;
      case 'fileDeleteBroadcast':
        this.handleFileDeleteBroadcast(projectId, JSON.parse(raw) as FileDeleteBroadcastMessage);
        break;
      case 'fileYjsInitBroadcast':
        // Future: handle Yjs init
        break;
      case 'fileYjsUpdateBroadcast':
        // Future: handle Yjs updates
        break;
      case 'fileContentPushAck':
        this.reconnectAttempts.set(projectId, 0);
        this.handlePushAck(JSON.parse(raw) as FileContentPushAckMessage);
        break;
      case 'error': {
        const err = JSON.parse(raw) as { message: string };
        console.error(`[ProjectSync] Server error for ${projectId}:`, err.message);
        break;
      }
    }
  }

  private async handleSyncResponse(projectId: string, msg: ProjectSyncResponseMessage, confirmedPushes: PushedFileRef[]): Promise<void> {
    const [updated, added] = await Promise.all([
      Promise.all(msg.updatedFiles.map((entry) => this.readOfferedDoc(projectId, entry, entry.hasYjs))),
      Promise.all(msg.newFiles.map((entry) => this.readOfferedDoc(projectId, entry, entry.hasYjs))),
    ]);
    this.skipUnreadable(projectId, [...updated, ...added].filter(isUnreadable), msg.updatedFiles.length + msg.newFiles.length);

    const response: ProjectSyncResponse = {
      updatedFiles: updated.filter((doc): doc is ProjectSyncFileUpdate => !isUnreadable(doc)),
      newFiles: added.filter((doc): doc is ProjectSyncFileUpdate => !isUnreadable(doc)),
      deletedSyncIds: msg.deletedSyncIds,
      needFromClient: msg.needFromClient,
      yjsUpdates: msg.yjsUpdates,
      ...(confirmedPushes.length > 0 ? { confirmedPushes } : {}),
    };

    // console.log(`[ProjectSync] Sync response for ${projectId}: ${updatedFiles.length} updated, ${newFiles.length} new, ${msg.deletedSyncIds.length} deleted, ${msg.needFromClient.length} needed`);

    for (const cb of this.onSyncResponseCallbacks) {
      cb(projectId, response);
    }
  }

  private async handleFileContentBroadcast(projectId: string, msg: FileContentBroadcastMessage): Promise<void> {
    const file = await this.readOfferedDoc(projectId, msg, false);
    if (isUnreadable(file)) {
      this.skipUnreadable(projectId, [file], 1);
      return;
    }

    for (const cb of this.onFileUpdateCallbacks) {
      cb(projectId, file);
    }
  }

  /**
   * Decrypt an offered doc. When its path or content cannot be decrypted (the
   * wrong key, a corrupt or malformed entry) the doc is unreadable: no stand-in
   * path or content is made up, because the service would write, delete or push
   * on it. A title that cannot be decrypted is replaced by the file name and
   * logged; the desktop builds titles from paths and does not read this one.
   */
  private async readOfferedDoc(projectId: string, entry: OfferedDocEntry, hasYjs: boolean): Promise<ProjectSyncFileUpdate | UnreadableDoc> {
    const key = this.config.encryptionKey;
    const [relativePath, title, content] = await Promise.all([
      tryDecrypt(entry.encryptedPath, entry.pathIv, key),
      tryDecrypt(entry.encryptedTitle, entry.titleIv, key),
      tryDecrypt(entry.encryptedContent, entry.contentIv, key),
    ]);
    if ('failed' in relativePath || 'failed' in content) {
      const fields = { path: relativePath, title, content };
      const failures = (Object.keys(fields) as Array<keyof typeof fields>).flatMap((field) => {
        const result = fields[field];
        return 'failed' in result ? [{ field, error: result.failed }] : [];
      });
      return { syncId: entry.syncId, failures };
    }
    if ('failed' in title) {
      this.logDecryptFailureOnce(projectId, entry.syncId, 'title',
        `[ProjectSync] Doc ${entry.syncId} in ${projectId}: could not decrypt title (${title.failed}); using its file name`);
    }
    return {
      syncId: entry.syncId,
      relativePath: relativePath.value,
      title: 'value' in title ? title.value : fileNameTitle(relativePath.value),
      content: content.value,
      contentHash: entry.contentHash,
      lastModifiedAt: entry.lastModifiedAt,
      hasYjs,
    };
  }

  /**
   * Skip docs that could not be decrypted. They are not handed on as updates, so
   * nothing is written, deleted or pushed for them and their baseline stays; the
   * next sync offers them again, since this device still announces its old copy.
   * onUnreadableFile listeners learn that a message about each doc arrived.
   * Each doc is logged once. When none of the `offered` docs of a sync response
   * could be decrypted, which is most likely the wrong key, a few are listed and
   * one line sums up the response.
   */
  private skipUnreadable(projectId: string, docs: UnreadableDoc[], offered: number): void {
    if (docs.length === 0) return;
    const noneReadable = offered > 1 && docs.length === offered;
    let listed = 0;
    for (const doc of docs) {
      if (noneReadable && listed >= UNREADABLE_DOCS_LISTED_PER_RESPONSE) break;
      const failures = doc.failures.map(({ field, error }) => `${field} (${error})`).join(', ');
      if (this.logDecryptFailureOnce(projectId, doc.syncId, 'skipped',
        `[ProjectSync] Skipped doc ${doc.syncId} in ${projectId}: could not decrypt ${failures}; the next sync offers it again`)) {
        listed++;
      }
    }
    if (noneReadable) {
      console.warn(`[ProjectSync] Skipped all ${offered} docs of a sync response for ${projectId}: none could be decrypted (likely the wrong key)`);
    }
    for (const doc of docs) {
      for (const cb of this.onUnreadableFileCallbacks) {
        cb(projectId, doc.syncId);
      }
    }
  }

  /** Log a decrypt failure unless this doc's failure of this kind was logged before; true when logged. */
  private logDecryptFailureOnce(projectId: string, syncId: string, kind: 'skipped' | 'title', line: string): boolean {
    const logKey = `${projectId}\0${syncId}\0${kind}`;
    if (this.loggedDecryptFailures.has(logKey)) return false;
    this.loggedDecryptFailures.add(logKey);
    console.warn(line);
    return true;
  }

  private handleFileDeleteBroadcast(projectId: string, msg: FileDeleteBroadcastMessage): void {
    for (const cb of this.onFileDeleteCallbacks) {
      cb(projectId, msg.syncId);
    }
  }

  // MARK: - Push Methods

  async pushFileContent(
    projectId: string,
    syncId: string,
    content: string,
    relativePath: string,
    title: string,
    lastModifiedAt: number,
    opts: ProjectFilePushOptions = {},
  ): Promise<ProjectFilePushOutcome> {
    const key = this.config.encryptionKey;
    const contentHash = await this.sha256(content);

    const [enc, encPath, encTitle] = await Promise.all([
      encrypt(content, key),
      encrypt(relativePath, key),
      encrypt(title, key),
    ]);

    const msg: FileContentPushMessage = {
      type: 'fileContentPush',
      syncId,
      encryptedContent: enc.encrypted,
      contentIv: enc.iv,
      contentHash,
      encryptedPath: encPath.encrypted,
      pathIv: encPath.iv,
      encryptedTitle: encTitle.encrypted,
      titleIv: encTitle.iv,
      lastModifiedAt,
      requestId: crypto.randomUUID(),
    };
    // No await between this check and the send (or queue).
    if (opts.stillValid && !opts.stillValid(syncId)) return { stored: [], rejected: [], unconfirmed: [], cancelled: [syncId] };
    return this.sendAwaitingAck(projectId, msg, [{ syncId, contentHash, lastModifiedAt }]);
  }

  /**
   * Push files in frames of bounded size, one at a time, each after the last
   * one's ack, so what is stored stops being re-requested even if a later frame
   * fails. When the socket that started the push is gone, the frames not yet
   * sent are reported unconfirmed and are not queued: the next sync request
   * asks for whatever the server still lacks.
   */
  async pushFileBatch(projectId: string, files: ProjectSyncPushFile[], opts: ProjectFilePushOptions = {}): Promise<ProjectFilePushOutcome> {
    const outcome: ProjectFilePushOutcome = { stored: [], rejected: [], unconfirmed: [] };
    const ws = this.connections.get(projectId);
    const stillOpen = () => ws !== undefined && this.connections.get(projectId) === ws && ws.readyState === WebSocket.OPEN;
    const batches = planProjectSyncPushBatches(files, projectSyncPushEntryBytes);
    for (let i = 0; i < batches.length; i++) {
      let msg = stillOpen() ? await this.encryptBatch(batches[i]) : undefined;
      if (!msg || !stillOpen()) {
        for (const rest of batches.slice(i)) outcome.unconfirmed.push(...rest.map(f => f.syncId));
        break;
      }
      // No await between this filter and the send.
      if (opts.stillValid) {
        const dropped = msg.files.filter(f => !opts.stillValid!(f.syncId));
        if (dropped.length > 0) {
          (outcome.cancelled ??= []).push(...dropped.map(f => f.syncId));
          msg = { ...msg, files: msg.files.filter(f => !dropped.includes(f)) };
          if (msg.files.length === 0) continue;
        }
      }
      const result = await this.sendAwaitingAck(projectId, msg, msg.files.map(({ syncId, contentHash, lastModifiedAt }) => ({ syncId, contentHash, lastModifiedAt })));
      outcome.stored.push(...result.stored);
      outcome.rejected.push(...result.rejected);
      outcome.unconfirmed.push(...result.unconfirmed);
    }
    return outcome;
  }

  private async encryptBatch(files: ProjectSyncPushFile[]): Promise<FileContentBatchPushMessage> {
    const key = this.config.encryptionKey;

    const entries = await Promise.all(
      files.map(async (f) => {
        const contentHash = await this.sha256(f.content);
        const [enc, encPath, encTitle] = await Promise.all([
          encrypt(f.content, key),
          encrypt(f.relativePath, key),
          encrypt(f.title, key),
        ]);
        return {
          syncId: f.syncId,
          encryptedContent: enc.encrypted,
          contentIv: enc.iv,
          contentHash,
          encryptedPath: encPath.encrypted,
          pathIv: encPath.iv,
          encryptedTitle: encTitle.encrypted,
          titleIv: encTitle.iv,
          lastModifiedAt: f.lastModifiedAt,
        };
      })
    );

    return { type: 'fileContentBatchPush', files: entries, requestId: crypto.randomUUID() };
  }

  deleteFile(projectId: string, syncId: string): void {
    const msg: FileDeleteMessage = { type: 'fileDelete', syncId };
    this.sendOrQueue(projectId, msg);
  }

  async initYjs(projectId: string, syncId: string, snapshot: Uint8Array): Promise<void> {
    const key = this.config.encryptionKey;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await aesGcmEncrypt(key, iv, snapshot);

    const msg: FileYjsInitMessage = {
      type: 'fileYjsInit',
      syncId,
      encryptedSnapshot: Buffer.from(encrypted).toString('base64'),
      iv: Buffer.from(iv).toString('base64'),
    };
    this.sendOrQueue(projectId, msg);
  }

  async pushYjsUpdate(projectId: string, syncId: string, update: Uint8Array): Promise<void> {
    const key = this.config.encryptionKey;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await aesGcmEncrypt(key, iv, update);

    const msg: FileYjsUpdateMessage = {
      type: 'fileYjsUpdate',
      syncId,
      encryptedUpdate: Buffer.from(encrypted).toString('base64'),
      iv: Buffer.from(iv).toString('base64'),
    };
    this.sendOrQueue(projectId, msg);
  }

  async compactYjs(projectId: string, syncId: string, snapshot: Uint8Array, replacesUpTo: number): Promise<void> {
    const key = this.config.encryptionKey;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await aesGcmEncrypt(key, iv, snapshot);

    const msg: FileYjsCompactMessage = {
      type: 'fileYjsCompact',
      syncId,
      encryptedSnapshot: Buffer.from(encrypted).toString('base64'),
      iv: Buffer.from(iv).toString('base64'),
      replacesUpTo,
    };
    this.sendOrQueue(projectId, msg);
  }

  // MARK: - Event Subscriptions

  onFileUpdate(callback: (projectId: string, file: ProjectSyncFileUpdate) => void): () => void {
    this.onFileUpdateCallbacks.add(callback);
    return () => this.onFileUpdateCallbacks.delete(callback);
  }

  onFileDelete(callback: (projectId: string, syncId: string) => void): () => void {
    this.onFileDeleteCallbacks.add(callback);
    return () => this.onFileDeleteCallbacks.delete(callback);
  }

  /**
   * A message about a doc arrived that could not be decrypted, so it was not
   * handed on as an update or in a sync response. Nothing about the doc is
   * known but that a newer message about it exists.
   */
  onUnreadableFile(callback: (projectId: string, syncId: string) => void): () => void {
    this.onUnreadableFileCallbacks.add(callback);
    return () => this.onUnreadableFileCallbacks.delete(callback);
  }

  onSyncResponse(callback: (projectId: string, response: ProjectSyncResponse) => void): () => void {
    this.onSyncResponseCallbacks.add(callback);
    return () => this.onSyncResponseCallbacks.delete(callback);
  }

  onStatusChange(callback: (projectId: string, connected: boolean) => void): () => void {
    this.onStatusCallbacks.add(callback);
    return () => this.onStatusCallbacks.delete(callback);
  }

  // MARK: - Internal

  private sendJson(projectId: string, msg: unknown): void {
    const ws = this.connections.get(projectId);
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private sendOrQueue(projectId: string, msg: unknown): void {
    const json = JSON.stringify(msg);
    const ws = this.connections.get(projectId);
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(json);
    } else {
      const queue = this.offlineQueues.get(projectId) ?? [];
      queue.push(json);
      this.offlineQueues.set(projectId, queue);
    }
  }

  /**
   * Send a push and resolve with what the server did with it. A push that
   * cannot go out now is queued for replay and reported unconfirmed at once:
   * its eventual ack has no waiter, and the sync request that precedes the
   * replay re-requests anything the server lacks. A server that does not ack
   * stores what it receives, so its pushes resolve stored once sent.
   */
  private sendAwaitingAck(
    projectId: string,
    msg: FileContentPushMessage | FileContentBatchPushMessage,
    files: PushedFileRef[],
  ): Promise<ProjectFilePushOutcome> {
    const requestId = msg.requestId!;
    const syncIds = files.map(f => f.syncId);
    this.unconfirmedPushes.supersede(projectId, syncIds);
    const ws = this.connections.get(projectId);
    if (ws?.readyState !== WebSocket.OPEN) {
      this.sendOrQueue(projectId, msg);
      return Promise.resolve({ stored: [], rejected: [], unconfirmed: syncIds });
    }
    const pushAck = this.pushAckSockets.get(ws);
    if (pushAck === false) {
      ws.send(JSON.stringify(msg));
      return Promise.resolve({ stored: syncIds, rejected: [], unconfirmed: [] });
    }
    // Not known yet: notePushAckSupport settles it, or arms the timeout.
    return new Promise((resolve) => {
      const pending: PendingPush = { projectId, ws, files, resolve, timer: undefined };
      this.pendingPushes.set(requestId, pending);
      if (pushAck) this.armAckTimeout(requestId, pending);
      ws.send(JSON.stringify(msg));
    });
  }

  private armAckTimeout(requestId: string, pending: PendingPush): void {
    pending.timer = setTimeout(() => this.settleUnanswered(requestId), PUSH_ACK_TIMEOUT_MS);
  }

  private handlePushAck(ack: FileContentPushAckMessage): void {
    const pending = ack.requestId ? this.pendingPushes.get(ack.requestId) : undefined;
    if (!pending) return; // Replayed from the offline queue, or already timed out.
    this.pendingPushes.delete(ack.requestId!);
    clearTimeout(pending.timer);
    // A file is rejected only when the server says so.
    const rejectedIds = new Set(ack.rejected.map(r => r.syncId));
    pending.resolve({
      stored: pending.files.map(f => f.syncId).filter(id => !rejectedIds.has(id)),
      rejected: ack.rejected,
      unconfirmed: [],
    });
  }

  /**
   * Record whether this socket's server acks pushes. A pre-ack server's
   * pending pushes are stored; an acking server's now wait a bounded time.
   */
  private notePushAckSupport(projectId: string, pushAck: boolean): void {
    const ws = this.connections.get(projectId);
    if (!ws || this.pushAckSockets.has(ws)) return;
    this.pushAckSockets.set(ws, pushAck);
    for (const [requestId, pending] of this.pendingPushes) {
      if (pending.ws !== ws) continue;
      if (pushAck) this.armAckTimeout(requestId, pending);
      else this.settleUnanswered(requestId);
    }
  }

  /**
   * A sent push that will get no ack. On a pre-ack server that means stored.
   * Anywhere else it may or may not have landed, so it stays unconfirmed until
   * the next sync response says what the server holds.
   */
  private settleUnanswered(requestId: string): void {
    const pending = this.pendingPushes.get(requestId);
    if (!pending) return;
    this.pendingPushes.delete(requestId);
    clearTimeout(pending.timer);
    const syncIds = pending.files.map(f => f.syncId);
    if (this.pushAckSockets.get(pending.ws) === false) {
      pending.resolve({ stored: syncIds, rejected: [], unconfirmed: [] });
      return;
    }
    this.unconfirmedPushes.add(pending.projectId, pending.files);
    pending.resolve({ stored: [], rejected: [], unconfirmed: syncIds });
  }

  /**
   * A socket proves healthy, and resets the reconnect backoff, when a push on
   * it is acked or when its sync response asks for nothing. A response that
   * asks for files waits for the ack instead.
   */
  private noteSyncResponseBatch(projectId: string, msg: ProjectSyncResponseMessage): void {
    const ws = this.connections.get(projectId);
    if (!ws) return;
    if (msg.needFromClient.length > 0) this.socketsOwingPushes.add(ws);
    if (msg.isLastBatch !== false && !this.socketsOwingPushes.has(ws)) this.reconnectAttempts.set(projectId, 0);
  }

  /** A closed socket will never deliver the acks it owed. */
  private settlePendingPushes(projectId: string): void {
    for (const [requestId, pending] of this.pendingPushes) {
      if (pending.projectId === projectId) this.settleUnanswered(requestId);
    }
  }

  private replayOfflineQueue(projectId: string): void {
    const queue = this.offlineQueues.get(projectId);
    if (!queue?.length) return;

    const ws = this.connections.get(projectId);
    if (ws?.readyState !== WebSocket.OPEN) return;

    // console.log(`[ProjectSync] Replaying ${queue.length} queued messages for ${projectId}`);
    for (const json of queue) {
      ws.send(json);
    }
    this.offlineQueues.delete(projectId);
  }

  private scheduleReconnect(projectId: string): void {
    const attempts = this.reconnectAttempts.get(projectId) ?? 0;
    const delay = Math.min(2000 * Math.pow(2, attempts), 30000);
    this.reconnectAttempts.set(projectId, attempts + 1);
    if (attempts > 0) {
      console.warn(`[ProjectSync] ${projectId} closed before proving healthy ${attempts + 1} times in a row; reconnecting in ${delay}ms`);
    }

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(projectId);
      const getManifest = this.manifestProviders.get(projectId)?.getManifest;
      if (getManifest) {
        this.connect(projectId, getManifest);
      }
    }, delay);
    this.reconnectTimers.set(projectId, timer);
  }

  private notifyStatus(projectId: string, connected: boolean): void {
    for (const cb of this.onStatusCallbacks) {
      cb(projectId, connected);
    }
  }

  private async sha256(text: string): Promise<string> {
    const data = new TextEncoder().encode(text);
    const hash = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
}
