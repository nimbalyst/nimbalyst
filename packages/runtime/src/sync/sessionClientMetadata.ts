import { decrypt } from './collabV3Crypto';
import type { ClientMetadata, SessionIndexEntry } from './collabV3WireTypes';
import { IndexEntryDecryptionError } from './indexEntryDecryptionError';
import { indexPatchSignature } from './indexPublication';
import type { CachedSessionIndex } from './sessionIndexMetadata';
import { encryptStable } from './stableCiphertext';
import type { SyncedSessionMetadata } from './types';

/**
 * Everything that goes into a session's encrypted client-metadata blob, from
 * each of the places that build one: the bulk publish (database row + pending
 * intent), the cache-driven index update and patch, and the session-room
 * write. The blob is replaced whole on the server, so a field any one path
 * forgets is a field the phone loses -- which is why they share this module.
 */

/**
 * Extract ClientMetadata from raw PGLite metadata.
 * This is the single place that maps database schema -> encrypted client metadata.
 */
export function buildClientMetadataFromRaw(
  metadata?: Record<string, any>,
  options: { hasBeenNamed?: boolean } = {}
): ClientMetadata | undefined {
  const tokenUsage = metadata?.tokenUsage;
  const phase = metadata?.phase as string | undefined;
  const tags = metadata?.tags as string[] | undefined;
  const draftInput = metadata?.draftInput as string | undefined;
  const draftUpdatedAt = metadata?.draftUpdatedAt as number | undefined;
  // SQLite stores the flag as 0/1. iOS decodes it strictly as Bool and skips
  // the whole session when it is a number, so normalize at the wire boundary.
  const hasBeenNamed = options.hasBeenNamed === undefined || options.hasBeenNamed === null
    ? undefined
    : !!options.hasBeenNamed;
  const hasTokenUsage = tokenUsage?.totalTokens && tokenUsage?.contextWindow;
  const hasPhaseOrTags = phase || (tags && tags.length > 0);
  // draftInput can be "" (explicit clear) - treat as meaningful
  const hasDraftField = draftInput !== undefined;
  const hasNamingMarker = hasBeenNamed !== undefined;

  if (!hasTokenUsage && !hasPhaseOrTags && !hasDraftField && !hasNamingMarker) return undefined;

  const result: ClientMetadata = {};
  if (hasTokenUsage) {
    result.currentContext = {
      tokens: tokenUsage.totalTokens,
      contextWindow: tokenUsage.contextWindow,
    };
  }
  if (phase) result.phase = phase;
  if (tags && tags.length > 0) result.tags = tags;
  if (hasDraftField) result.draftInput = draftInput;
  if (draftUpdatedAt) result.draftUpdatedAt = draftUpdatedAt;
  if (hasNamingMarker) result.hasBeenNamed = hasBeenNamed;
  return result;
}

export function buildClientMetadataFromCacheEntry(entry: Pick<
  CachedSessionIndex,
  'currentContext' | 'hasPendingPrompt' | 'phase' | 'tags' | 'draftInput' | 'draftUpdatedAt' | 'hasBeenNamed' | 'transcriptSyncDisabled'
>): ClientMetadata | undefined {
  if (
    !entry.currentContext &&
    entry.hasPendingPrompt === undefined &&
    !entry.phase &&
    !entry.tags &&
    entry.draftInput === undefined &&
    entry.hasBeenNamed === undefined
  ) {
    // The mark alone never sends a blob: it travels as the top-level
    // `transcriptSyncDisabled` field (its own server column).
    return undefined;
  }

  return {
    currentContext: entry.currentContext,
    hasPendingPrompt: entry.hasPendingPrompt,
    phase: entry.phase,
    tags: entry.tags,
    draftInput: entry.draftInput,
    draftUpdatedAt: entry.draftUpdatedAt,
    hasBeenNamed: entry.hasBeenNamed,
    // Kept in a blob that is sent anyway, for phone builds that read only the
    // blob. Absent, not false, when the transcript syncs.
    transcriptSyncDisabled: entry.transcriptSyncDisabled || undefined,
  };
}

/**
 * Signature of what an `indexClientMetadataPatch` for this entry has to say,
 * computed from plaintext before encryption. The publication gate sends a
 * patch only when this differs from what the server is believed to hold. See
 * `indexPublication.ts`.
 *
 * Context usage is left out while the session is executing. During a turn the
 * value changes on every assistant step and reaches the phone as a relayed
 * frame with no stored write (liveSessionContext.ts); the turn-end index
 * update stores the last one. Counting it here made the next per-message
 * `{ updatedAt }` push look like a changed row, so each step was stored after
 * all: one billed index write per step for a display-only number. A patch sent
 * for any other reason still carries the current value.
 */
export function indexPatchSignatureForEntry(entry: CachedSessionIndex): string {
  // The mark is signed once, top-level, with absent and false equal: a server
  // row that predates the column (NULL) must not look different from 0.
  return indexPatchSignature({
    isExecuting: entry.isExecuting,
    lastReadAt: entry.lastReadAt,
    clientMetadata: buildClientMetadataFromCacheEntry({
      ...entry,
      transcriptSyncDisabled: undefined,
      ...(entry.isExecuting ? { currentContext: undefined } : {}),
    }) as Record<string, unknown> | undefined,
    transcriptSyncDisabled: entry.transcriptSyncDisabled === true,
  });
}

/**
 * The bulk publish's blob: the database row's values, with transient intent
 * (pending updates queued before the row was cached) taking precedence. The
 * bulk load does not read the draft or the naming flag, so with a cache row
 * those come from it, not from the load (R1). Undefined -- no blob, the server
 * keeps its own -- when nothing but the mark differs from the cache row's blob.
 */
export function mergeBulkClientMetadata(
  raw: ClientMetadata | undefined,
  pending: Partial<SyncedSessionMetadata> | undefined,
  hasPendingPrompt: boolean | undefined,
  transcriptSyncDisabled: boolean | undefined,
  cached?: CachedSessionIndex,
): ClientMetadata | undefined {
  const p = pending as (Partial<SyncedSessionMetadata> & ClientMetadata) | undefined;
  const unread = cached ?? raw;
  const merged = {
    currentContext: p?.currentContext ?? raw?.currentContext,
    hasPendingPrompt,
    phase: p?.phase ?? raw?.phase,
    tags: p?.tags ?? raw?.tags,
    draftInput: p?.draftInput ?? unread?.draftInput,
    draftUpdatedAt: p?.draftUpdatedAt ?? unread?.draftUpdatedAt,
    hasBeenNamed: p?.hasBeenNamed ?? raw?.hasBeenNamed ?? cached?.hasBeenNamed,
  };
  // The mark alone never sends a blob; see buildClientMetadataFromCacheEntry.
  const blob = buildClientMetadataFromCacheEntry(merged);
  if (!blob) return undefined;
  if (cached && JSON.stringify(blob) === JSON.stringify(buildClientMetadataFromCacheEntry({ ...cached, transcriptSyncDisabled: undefined }))) {
    return undefined;
  }
  return { ...blob, transcriptSyncDisabled: transcriptSyncDisabled || undefined };
}

/** Whether a `metadata_updated` change carries a field that lives in the client-metadata blob. */
export function changeCarriesClientMetadata(metadata: Partial<SyncedSessionMetadata>): boolean {
  return Boolean(('currentContext' in metadata && metadata.currentContext) ||
    ('hasPendingPrompt' in metadata) ||
    ('phase' in metadata) ||
    ('tags' in metadata) ||
    ('draftInput' in metadata) ||
    ('hasBeenNamed' in metadata));
}

/** The session-room blob: the change's fields over the last cached values. */
export function buildSessionRoomClientMetadata(
  change: Partial<SyncedSessionMetadata>,
  cached: CachedSessionIndex | undefined,
): ClientMetadata {
  const meta = change as Partial<SyncedSessionMetadata> & ClientMetadata;
  return {
    currentContext: ('currentContext' in meta ? meta.currentContext : cached?.currentContext) || undefined,
    hasPendingPrompt: 'hasPendingPrompt' in meta ? meta.hasPendingPrompt : cached?.hasPendingPrompt,
    phase: 'phase' in meta ? meta.phase : cached?.phase,
    tags: 'tags' in meta ? meta.tags : cached?.tags,
    draftInput: 'draftInput' in meta ? meta.draftInput : cached?.draftInput,
    draftUpdatedAt: 'draftUpdatedAt' in meta ? meta.draftUpdatedAt : cached?.draftUpdatedAt,
    hasBeenNamed: 'hasBeenNamed' in meta ? meta.hasBeenNamed : cached?.hasBeenNamed,
    transcriptSyncDisabled: cached?.transcriptSyncDisabled || undefined,
  };
}

/**
 * Keys a deferred `metadata_updated` keeps until it can be published: every
 * field `mergeSessionIndexMetadata` applies, so a change made while the
 * session was uncached or the index was down is never partially lost. Copied
 * by presence, so an explicit null (a cleared manager or parent) survives.
 */
const PENDING_METADATA_KEYS = [
  'title', 'provider', 'model', 'mode', 'workspaceId', 'sessionType', 'parentSessionId', 'worktreeId',
  'hostDeviceId', 'agentRole', 'createdBySessionId', 'isArchived', 'isPinned', 'updatedAt',
  'pendingExecution', 'isExecuting', 'queuedPrompts', 'currentContext', 'hasPendingPrompt', 'phase', 'tags',
  'lastReadAt', 'draftInput', 'draftUpdatedAt', 'hasBeenNamed',
] as const;

/**
 * Fold a change into the session's pending intent. Later values win. Returns
 * undefined when the change carries nothing worth keeping, so the caller does
 * not create an empty entry.
 */
export function mergePendingMetadataUpdate(
  existing: Partial<SyncedSessionMetadata> | undefined,
  meta: Partial<SyncedSessionMetadata>,
): Partial<SyncedSessionMetadata> | undefined {
  const source = meta as Record<string, unknown>;
  if (!PENDING_METADATA_KEYS.some(key => key in source)) return undefined;
  const next = { ...existing } as Record<string, unknown>;
  for (const key of PENDING_METADATA_KEYS) {
    if (key in source) next[key] = source[key];
  }
  return next as Partial<SyncedSessionMetadata>;
}

/**
 * The top-level `transcriptSyncDisabled` this device puts on the wire for a
 * session: an explicit boolean when it hosts the row (no host id, or its own),
 * so a clear is stated rather than implied. `undefined` -- omit the field, the
 * server keeps its value -- for a row another desktop hosts, whose mark this
 * device's selection says nothing about, and for hosts without a predicate
 * (phones, tests). Callers that keep a cache fall back to the cached value.
 */
export function resolveTranscriptSyncFlag(input: {
  isTranscriptSyncDisabled?: (projectId: string, sessionId: string) => boolean;
  projectId: string;
  sessionId: string;
  hostDeviceId?: string;
  localDeviceId?: string;
}): boolean | undefined {
  if (!input.isTranscriptSyncDisabled) return undefined;
  if (input.hostDeviceId && input.localDeviceId && input.hostDeviceId !== input.localDeviceId) return undefined;
  return input.isTranscriptSyncDisabled(input.projectId, input.sessionId);
}

/**
 * The mark a reader takes from a wire row: the top-level field when present
 * (the server column), else the blob's legacy key, which is how rows written
 * by desktops that predate the column say it, else (no blob) `stored` (R4).
 */
export function transcriptMarkFromWire(field: boolean | undefined, blob: ClientMetadata | undefined, stored?: boolean): boolean | undefined {
  if (field !== undefined) return field;
  // A row with no blob says nothing about the mark: keep what is stored. A blob without the key says false.
  return blob ? blob.transcriptSyncDisabled === true : stored;
}

/** The blob off a wire row, or {} when it carries none. A blob this key cannot read is an IndexEntryDecryptionError. */
export async function readIndexEntryClientMetadata(
  entry: Pick<SessionIndexEntry, 'sessionId' | 'encryptedClientMetadata' | 'clientMetadataIv'>,
  key: CryptoKey | undefined,
): Promise<ClientMetadata> {
  if (!entry.encryptedClientMetadata || !entry.clientMetadataIv || !key) return {};
  try {
    return await decryptClientMetadata(entry.encryptedClientMetadata, entry.clientMetadataIv, key);
  } catch {
    throw new IndexEntryDecryptionError(`Cannot decrypt client metadata for session ${entry.sessionId}`);
  }
}

/** The blob fields a cache row keeps, from a blob or from another cache row. */
export function clientMetadataCacheFields(meta: Pick<ClientMetadata, 'currentContext' | 'phase' | 'tags' | 'draftInput' | 'draftUpdatedAt' | 'hasBeenNamed'> | undefined) {
  return { currentContext: meta?.currentContext, phase: meta?.phase, tags: meta?.tags, draftInput: meta?.draftInput, draftUpdatedAt: meta?.draftUpdatedAt, hasBeenNamed: meta?.hasBeenNamed };
}

/**
 * Encrypt client metadata for wire transmission.
 */
export async function encryptClientMetadata(metadata: ClientMetadata, key: CryptoKey, sessionId: string): Promise<{ encryptedClientMetadata: string; clientMetadataIv: string }> {
  const { encrypted, iv } = await encryptStable(`clientMeta:${sessionId}`, JSON.stringify(metadata), key);
  return { encryptedClientMetadata: encrypted, clientMetadataIv: iv };
}

/**
 * Decrypt client metadata received from wire.
 */
export async function decryptClientMetadata(
  encryptedClientMetadata: string,
  clientMetadataIv: string,
  key: CryptoKey
): Promise<ClientMetadata> {
  const json = await decrypt(encryptedClientMetadata, clientMetadataIv, key);
  return JSON.parse(json);
}
