/**
 * Sends an OpenCode text part to the phone as one row instead of one row per
 * streamed delta.
 *
 * OpenCode streams assistant text as `message.part.delta` events, a few
 * characters each, and the desktop persists every one. Each used to become a
 * stored transcript row on the server (three billed rows apiece), so a single
 * reply cost hundreds of writes. A part is bracketed by `message.part.updated`
 * snapshots: one with empty text when it starts, and one carrying the whole
 * text and `time.end` when it finishes.
 *
 * The phone's parser renders text only from `message.part.delta` and ignores
 * text snapshots, and it must keep working unchanged. So the completed text
 * goes out as a single synthetic `message.part.delta` holding all of it, which
 * that parser renders exactly as it rendered the run of small ones. The phone
 * sees the text when the part completes rather than as it streams, the same as
 * a Claude Code reply.
 *
 * Rules, identical for the live path and for rows read back from the database:
 *
 *  - A text delta is held, not sent.
 *  - The finishing snapshot sends the part's full text and drops what was held.
 *  - A part that never finishes (an interrupted reply) is sent from its held
 *    deltas when the turn ends, so partial text still reaches the phone. Stop
 *    cancels the provider without logging a turn-end event, so the host also
 *    flushes when the session stops, and remembers which sessions hold text
 *    (`OpenCodeHeldTextRecord`) so a quit or crash is recovered from the
 *    stored rows on the next start.
 *  - Every row for a part carries the id `opencode-part:<partID>`, so a resend
 *    lands on the stored row instead of adding a second copy of the text.
 *  - Rows logged before `since` pass through untouched. Their deltas may
 *    already be stored one by one, and a full-text row beside them would show
 *    the text twice.
 *
 * Reasoning parts stream through the same `text` field and the parser renders
 * them the same way, so they are treated the same here.
 */

import type { AgentMessage } from '../ai/server/types';

/** Largest text slice per row; a longer part continues in `:1`, `:2`, ... rows. */
const MAX_TEXT_CHARS_PER_ROW = 32_000;
const TURN_END_EVENTS = new Set(['session.idle', 'session.error']);

type Row = AgentMessage & { providerMessageId?: string };

interface PendingPart {
  messageID: string;
  sessionID: unknown;
  texts: string[];
  /** The start snapshot was seen, so `texts` holds the part from its first delta. */
  fromStart: boolean;
  /** When the first row of the part was logged. */
  since: number;
  last: AgentMessage;
}

/**
 * Durable note of the sessions whose text is being held, kept by the host.
 * Held deltas live only in memory; a quit or crash before the part completes
 * would otherwise leave its text on this machine for good, because the index
 * has usually moved past those rows by the time anything reconciles.
 */
export interface OpenCodeHeldTextRecord {
  /** Text is held for the session, in rows logged after `since`. Keeps the earliest. */
  mark(sessionId: string, since: number): void;
  clear(sessionId: string): void;
  pending(): ReadonlyMap<string, number>;
  /** The session's stored rows logged after `since`, oldest first. */
  loadSince(sessionId: string, since: number): Promise<AgentMessage[]>;
}

let heldTextRecord: OpenCodeHeldTextRecord | undefined;

export function setOpenCodeHeldTextRecord(record: OpenCodeHeldTextRecord | undefined): void {
  heldTextRecord = record;
}

export function getOpenCodeHeldTextRecord(): OpenCodeHeldTextRecord | undefined {
  return heldTextRecord;
}

let coalesceSince = Number.POSITIVE_INFINITY;

/**
 * Rows created at or after this time are coalesced. Hosts set it once, to the
 * moment they first ran with coalescing, and persist it. Unset means off.
 */
export function setOpenCodeTextCoalescingSince(since: number): void {
  coalesceSince = since;
}

export function getOpenCodeTextCoalescingSince(): number {
  return coalesceSince;
}

export function createdAtMs(message: AgentMessage): number {
  return message.createdAt instanceof Date ? message.createdAt.getTime() : Number(message.createdAt) || 0;
}

/** SQLite hands a row's metadata back as a JSON string. */
function metadataOf(message: AgentMessage): Record<string, unknown> {
  const raw: unknown = message.metadata;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; }
  }
  return raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
}

function eventTypeOf(message: AgentMessage): string {
  const eventType = metadataOf(message).eventType;
  return typeof eventType === 'string' ? eventType : '';
}

function textRows(partID: string, part: Pick<PendingPart, 'messageID' | 'sessionID'>, text: string, from: AgentMessage): Row[] {
  const rows: Row[] = [];
  for (let start = 0, index = 0; start < text.length; index++) {
    let end = Math.min(text.length, start + MAX_TEXT_CHARS_PER_ROW);
    // Never split a surrogate pair across rows.
    if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
    rows.push({
      ...from,
      id: 0,
      content: JSON.stringify({
        type: 'message.part.delta',
        properties: { sessionID: part.sessionID, messageID: part.messageID, partID, field: 'text', delta: text.slice(start, end) },
      }),
      metadata: { ...metadataOf(from), eventType: 'message.part.delta' },
      providerMessageId: index === 0 ? `opencode-part:${partID}` : `opencode-part:${partID}:${index}`,
    });
    start = end;
  }
  return rows;
}

export interface OpenCodeTextCoalescer {
  /** The rows to send now in place of `message`: none while a part is still streaming. */
  accept(message: AgentMessage): AgentMessage[];
  /** Unfinished parts whose whole text is held, as rows; clears them. */
  flush(sessionId?: string): AgentMessage[];
  /** When the earliest part still held for the session began, if any is held. */
  heldSince(sessionId: string): number | undefined;
  /** Whether a held part is missing its head, so `flush` cannot send it whole. */
  heldWithoutStart(sessionId: string): boolean;
}

/** The synthetic row id of a text part; `:1`, `:2`, ... for its continuation rows. */
export function isOpenCodeTextPartRow(message: AgentMessage): boolean {
  return (message as Row).providerMessageId?.startsWith('opencode-part:') === true;
}

export function createOpenCodeTextCoalescer(options: {
  since?: number;
  /**
   * Send an unfinished part only when its start snapshot was seen. For rows
   * read back from the database, whose window may begin mid-part. The live
   * path has held every delta since the part began and does not need it.
   */
  requireStart?: boolean;
} = {}): OpenCodeTextCoalescer {
  const pending = new Map<string, Map<string, PendingPart>>();
  /** Parts already sent whole this turn; a stray late delta must not start a tail-only row. */
  const finished = new Map<string, Set<string>>();
  const since = () => options.since ?? coalesceSince;

  function flush(sessionId?: string): AgentMessage[] {
    const rows: AgentMessage[] = [];
    for (const [id, parts] of pending) {
      if (sessionId !== undefined && id !== sessionId) continue;
      const sent = finished.get(id) ?? new Set<string>();
      for (const [partID, part] of parts) {
        const text = part.texts.join('');
        // Without the start snapshot the head of the part may not be here; a
        // row built from the tail would replace the full text already sent.
        if (text && (part.fromStart || !options.requireStart)) rows.push(...textRows(partID, part, text, part.last));
        // A flush can come before the stream has drained (Stop). A delta that
        // arrives after it must not begin the part again from its tail.
        sent.add(partID);
      }
      finished.set(id, sent);
      pending.delete(id);
    }
    return rows;
  }

  /** A turn boundary: nothing more arrives for the parts seen so far. */
  function endTurn(message: AgentMessage): AgentMessage[] {
    const rows = flush(message.sessionId);
    finished.delete(message.sessionId);
    return [...rows, message];
  }

  function accept(message: AgentMessage): AgentMessage[] {
    if (!message.source.startsWith('opencode') || createdAtMs(message) < since()) return [message];
    // The next prompt ends whatever the previous turn left unfinished.
    if (message.direction !== 'output') return endTurn(message);
    const eventType = eventTypeOf(message);
    if (TURN_END_EVENTS.has(eventType)) return endTurn(message);
    if (eventType !== 'message.part.delta' && eventType !== 'message.part.updated') return [message];

    let properties: Record<string, unknown> | undefined;
    try {
      properties = (JSON.parse(message.content) as { properties?: Record<string, unknown> }).properties;
    } catch {
      return [message];
    }
    if (!properties) return [message];
    const parts = pending.get(message.sessionId) ?? new Map<string, PendingPart>();

    if (eventType === 'message.part.delta') {
      const { partID, messageID, field, delta } = properties;
      if (field !== 'text' || typeof delta !== 'string' || !delta || typeof partID !== 'string' || typeof messageID !== 'string') return [message];
      if (finished.get(message.sessionId)?.has(partID)) return [];
      const part = parts.get(partID) ?? { messageID, sessionID: properties.sessionID, texts: [], fromStart: false, since: createdAtMs(message), last: message };
      part.texts.push(delta);
      part.last = message;
      parts.set(partID, part);
      pending.set(message.sessionId, parts);
      return [];
    }

    const part = properties.part as Record<string, unknown> | undefined;
    if (!part || (part.type !== 'text' && part.type !== 'reasoning') || typeof part.id !== 'string' || typeof part.messageID !== 'string') return [message];
    const ended = typeof (part.time as { end?: unknown } | undefined)?.end === 'number';
    if (!ended) {
      // A start snapshot. A later one mid-stream must not discard held deltas.
      const held = parts.get(part.id);
      if (held) held.fromStart ||= part.text === '';
      else if (part.text === '') {
        parts.set(part.id, { messageID: part.messageID, sessionID: part.sessionID ?? properties.sessionID, texts: [], fromStart: true, since: createdAtMs(message), last: message });
        pending.set(message.sessionId, parts);
      }
      return [message];
    }
    parts.delete(part.id);
    if (parts.size === 0) pending.delete(message.sessionId);
    finished.set(message.sessionId, (finished.get(message.sessionId) ?? new Set()).add(part.id));
    const text = typeof part.text === 'string' ? part.text : '';
    return text
      ? textRows(part.id, { messageID: part.messageID, sessionID: part.sessionID ?? properties.sessionID }, text, message)
      : [];
  }

  function heldSince(sessionId: string): number | undefined {
    const parts = pending.get(sessionId);
    return parts?.size ? Math.min(...[...parts.values()].map(part => part.since)) : undefined;
  }

  function heldWithoutStart(sessionId: string): boolean {
    return [...(pending.get(sessionId)?.values() ?? [])].some(part => part.texts.length > 0 && !part.fromStart);
  }

  return { accept, flush, heldSince, heldWithoutStart };
}

/** A row that ends a turn for the coalescer: the next prompt, or the provider's idle or error event. */
export function isOpenCodeTurnBoundary(message: AgentMessage): boolean {
  return message.source.startsWith('opencode') && (message.direction !== 'output' || TURN_END_EVENTS.has(eventTypeOf(message)));
}

/**
 * The same projection over rows read back from the database, in order. A part
 * still unfinished at the end of the window is sent only when the window holds
 * it from its start.
 */
export function coalesceOpenCodeTextForSync(messages: AgentMessage[], since?: number): AgentMessage[] {
  const coalescer = createOpenCodeTextCoalescer({ since, requireStart: true });
  const rows = messages.flatMap(message => coalescer.accept(message));
  return [...rows, ...coalescer.flush()];
}
