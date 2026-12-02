import type { AgentMessage } from '../ai/server/types';
import type { EncryptedMessage } from './collabV3WireTypes';
import { utf8ByteLen } from '../utils/contentBytes';
import { MAX_SYNC_ROW_PLAINTEXT_BYTES, truncateContentForSync, wholeRowElisionMarker } from './syncContentTruncator';
import { inlineDisplayImagesForSync } from './syncDisplayImages';
import { encrypt } from './collabV3Crypto';
import { encryptDeterministic } from './deterministicIv';

/**
 * One row has to serialize the same way however it reached this function, or
 * a resend can never match what the server stored. The live path holds the
 * provider's own object; a row read back from the database has its keys
 * reordered by JSONB, or on SQLite arrives as a JSON string, and a row logged
 * without metadata comes back as null.
 */
function canonicalMetadata(metadata: unknown): unknown {
  // Only the column itself is decoded. A string value inside the metadata is
  // the provider's string, even when it reads as JSON ("123", "true", "{...}").
  if (typeof metadata === 'string') {
    try {
      const column: unknown = JSON.parse(metadata);
      if (column !== null && typeof column === 'object') return sortedKeys(column);
    } catch { /* Not a serialized column; send it as it is. */ }
    return metadata;
  }
  return metadata === null || metadata === undefined ? undefined : sortedKeys(metadata);
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => (item === undefined ? null : sortedKeys(item)));
  if (value === null || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  // A nested null is a value the provider wrote; only undefined is absent.
  for (const key of Object.keys(source).sort()) {
    if (source[key] !== undefined) sorted[key] = sortedKeys(source[key]);
  }
  return sorted;
}

export async function encryptSessionMessage(
    message: AgentMessage,
    key: CryptoKey
  ): Promise<EncryptedMessage> {
    // Trim large tool_result payloads before encryption so the SessionRoom
    // doesn't store full Bash/Read/Grep output for every step. Local raw log
    // keeps the unmodified content -- this only changes what crosses the wire.
    const { content: truncatedContent } = truncateContentForSync(
      message.content,
      message.source,
    );
    const rowMetadata = canonicalMetadata(message.metadata);
    // Include hidden flag in encrypted content so it syncs to mobile. SQLite
    // returns it as 0/1.
    const hidden = Boolean(message.hidden);
    const envelope = (body: string, metadata: unknown) =>
      JSON.stringify({ content: body, metadata, hidden });
    // What the envelope leaves for the escaped content, after metadata and keys.
    const contentRoom = MAX_SYNC_ROW_PLAINTEXT_BYTES - (utf8ByteLen(envelope('', rowMetadata)) - 2);
    // display_to_user images are desktop paths; the phone needs the bytes.
    const syncContent = await inlineDisplayImagesForSync(truncatedContent, contentRoom);

    // Every send path encrypts here, so this is the bound the server enforces:
    // a row over it is refused as message_too_large and never reaches the phone.
    let content = envelope(syncContent, rowMetadata);
    if (utf8ByteLen(content) > MAX_SYNC_ROW_PLAINTEXT_BYTES) {
      const marker = wholeRowElisionMarker(message.source, utf8ByteLen(message.content));
      content = envelope(marker, rowMetadata);
      // Metadata alone past the limit is pathological; the row still reaches the phone.
      if (utf8ByteLen(content) > MAX_SYNC_ROW_PLAINTEXT_BYTES) content = envelope(marker, undefined);
    }


    // Use provider-assigned message ID if available (e.g., SDK uuid)
    // This is the most reliable deduplication method as the provider guarantees uniqueness
    // Fall back to hash-based ID for older messages or non-SDK providers
    let syncId: string;
    if (message.providerMessageId) {
      syncId = message.providerMessageId;
    } else {
      // Generate a STABLE sync ID from message content + timestamp
      // This prevents duplicate messages when the same message is synced multiple times
      // We hash: sessionId + timestamp + first 100 chars of content + direction
      const timestamp = message.createdAt instanceof Date
        ? message.createdAt.getTime()
        : typeof message.createdAt === 'number'
          ? message.createdAt
          : Date.now();
      const contentPreview = message.content.substring(0, 100);
      const hashInput = `${message.sessionId}:${timestamp}:${message.direction}:${contentPreview}`;

      // Use SubtleCrypto to generate a stable hash
      const encoder = new TextEncoder();
      const hashBuffer = await crypto.subtle.digest('SHA-256', encoder.encode(hashInput));
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      syncId = hashArray.slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    // A row is sent again by the reconcile, a transcript backfill and the
    // outbox's retries. With a random IV every one of those was a billed
    // rewrite of a row the server already held; the same bytes are skipped.
    const { encrypted, iv } = await encryptDeterministic(`message:${message.sessionId}:${syncId}`, content, key)
      ?? await encrypt(content, key);
    return {
      id: syncId,
      sequence: 0, // Server assigns sequence
      createdAt: message.createdAt instanceof Date
        ? message.createdAt.getTime()
        : typeof message.createdAt === 'number'
          ? message.createdAt
          : Date.now(),
      source: message.source as EncryptedMessage['source'],
      direction: message.direction as EncryptedMessage['direction'],
      encryptedContent: encrypted,
      iv,
      metadata: {},
    };
  }

