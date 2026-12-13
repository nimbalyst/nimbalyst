import type { ClientMetadata, SessionIndexEntry } from './collabV3WireTypes';
import type { CachedSessionIndex } from './sessionIndexMetadata';
import type { SessionIndexData } from './types';

/**
 * The cache entry a bulk publish records for one row, with DECRYPTED values
 * for local use. Execution, prompt and read state come from the existing
 * cache or pending updates (`carried`), never from the database row.
 */
export function bulkIndexCacheEntry(input: {
  session: SessionIndexData;
  projectId: string;
  entry: SessionIndexEntry;
  existing: CachedSessionIndex | undefined;
  clientMeta: ClientMetadata | undefined;
  carried: Pick<CachedSessionIndex, 'isExecuting' | 'queuedPrompts' | 'queuedPromptCount' | 'hasPendingPrompt' | 'lastReadAt'>;
  transcriptSyncDisabled: boolean | undefined;
}): CachedSessionIndex {
  const { session, entry, existing, clientMeta } = input;
  return {
    sessionId: session.id,
    projectId: input.projectId,
    title: session.title,
    provider: session.provider,
    model: session.model,
    mode: session.mode as CachedSessionIndex['mode'],
    sessionType: session.sessionType,
    parentSessionId: session.parentSessionId,
    worktreeId: session.worktreeId,
    hostDeviceId: entry.hostDeviceId,
    agentRole: session.agentRole,
    createdBySessionId: session.createdBySessionId,
    isArchived: session.isArchived,
    isPinned: session.isPinned,
    branchedFromSessionId: session.branchedFromSessionId,
    branchPointMessageId: session.branchPointMessageId,
    branchedAt: session.branchedAt,
    messageCount: session.messageCountKnown === false
      ? existing?.messageCount ?? session.messageCount
      : session.messageCount,
    lastMessageAt: session.updatedAt,
    createdAt: session.createdAt,
    // Mirror the value actually sent, not the local one -- otherwise the
    // next sync pass reads a drifted "cached" timestamp and the mid-turn
    // hold in resolveIndexSortTimestamp leaks. (NIM-2167)
    updatedAt: entry.updatedAt,
    currentContext: clientMeta?.currentContext,
    ...input.carried,
    phase: clientMeta?.phase,
    tags: clientMeta?.tags,
    draftInput: clientMeta?.draftInput,
    draftUpdatedAt: clientMeta?.draftUpdatedAt,
    hasBeenNamed: clientMeta?.hasBeenNamed,
    transcriptSyncDisabled: input.transcriptSyncDisabled,
  };
}

const CLIENT_METADATA_FIELDS = ['currentContext', 'hasPendingPrompt', 'phase', 'tags', 'draftInput', 'draftUpdatedAt', 'hasBeenNamed', 'transcriptSyncDisabled'] as const;

/**
 * The client-metadata fields a bulk row actually read from the database, as
 * the cache records them (NIM-7951 T1). The sync load
 * (`getAllSessionsForSync`) always projects `phase`, `tags` and `tokenUsage`
 * into an object, so a row with a `metadata` object read them, and an absent
 * value means the database holds none (a cleared phase is stored as null and
 * projected away; cleared tags are `[]`). `hasBeenNamed` is read only when the
 * row carries it. Not read: the draft (it lives in the `draft_input` column,
 * which the load does not select; the projected `metadata.draftInput` keys are
 * written by nothing current), `hasPendingPrompt`, and the mark.
 */
export function databaseReadFields(session: SessionIndexData, databaseMeta: ClientMetadata | undefined): Partial<CachedSessionIndex> {
  return {
    ...(session.metadata ? { phase: databaseMeta?.phase, tags: databaseMeta?.tags, currentContext: databaseMeta?.currentContext } : {}),
    ...(session.hasBeenNamed != null ? { hasBeenNamed: databaseMeta?.hasBeenNamed } : {}),
  };
}

/**
 * What the cache records for a row once a bulk publish is on the wire. Row
 * fields move only with a row message (`rowSent`; a mark-only publish sends
 * none). The client-metadata fields move with a blob the server stores for this
 * row (`blobStored`): the row's own blob on a single `indexUpdate`, or an
 * admitted mark patch (whose blob `built` already holds). A row message whose
 * own blob was not stored (a batch member, whose blob the server discards; a
 * lone survivor; a row whose mark goes, or waits, as a patch) records the
 * fields the database load read (`databaseFields`), as a batch always did, so
 * an edit made while no provider ran rides out on the next live publish; every
 * other field keeps what the cache had, so a live draft is not erased by a
 * batch built from a load that cannot see it (NIM-7951 S1, T1). The mark stays
 * the server's when its change went unsent.
 */
export function recordedBulkCacheEntry(input: {
  built: CachedSessionIndex;
  current: CachedSessionIndex | undefined;
  rowSent: boolean;
  blobStored: boolean;
  databaseFields?: Partial<CachedSessionIndex>;
  unsentMark?: { serverMark: boolean | undefined };
}): CachedSessionIndex {
  const { built, current } = input;
  const entry: CachedSessionIndex = { ...(input.rowSent || !current ? built : current) };
  const blobFields = input.blobStored || !current ? built : current;
  for (const field of CLIENT_METADATA_FIELDS) (entry as unknown as Record<string, unknown>)[field] = blobFields[field];
  if (current && input.databaseFields) Object.assign(entry, input.databaseFields);
  if (input.unsentMark) entry.transcriptSyncDisabled = input.unsentMark.serverMark;
  return entry;
}

/** `entry` with its client-metadata fields taken from `source` (absent when there is no source). */
export function withClientMetadataOf(entry: CachedSessionIndex, source: CachedSessionIndex | undefined): CachedSessionIndex {
  const out: CachedSessionIndex = { ...entry };
  for (const field of CLIENT_METADATA_FIELDS) (out as unknown as Record<string, unknown>)[field] = source?.[field];
  return out;
}
