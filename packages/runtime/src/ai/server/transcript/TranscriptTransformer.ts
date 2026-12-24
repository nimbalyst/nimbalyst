  /**
 * TranscriptTransformer -- the single path from raw ai_agent_messages to
 * canonical ai_transcript_events.
 *
 * Supports two modes:
 * 1. Batch: ensureUpToDate() for lazy migration on session load
 * 2. Incremental: processNewMessages() for real-time processing during streaming
 *
 * The raw ai_agent_messages log is the sole source of truth. This transformer
 * reads it and writes derived canonical events via TranscriptWriter.
 *
 * Parsing logic is delegated to per-provider parsers (ClaudeCodeRawParser,
 * CodexRawParser). The transformer owns the write path: it processes
 * CanonicalEventDescriptors returned by parsers, calls TranscriptWriter,
 * and manages the tool/subagent ID tracking maps.
 */

import { TranscriptWriter } from './TranscriptWriter';
import { InMemoryTranscriptEventStore } from './InMemoryTranscriptEventStore';
import type { ITranscriptEventStore, TranscriptEvent } from './types';
import { ClaudeCodeRawParser } from './parsers/ClaudeCodeRawParser';
import { CodexRawParser } from './parsers/CodexRawParser';
import { CodexRawParserDispatcher } from './parsers/CodexRawParserDispatcher';
import { CodexACPRawParser } from './parsers/CodexACPRawParser';
import { CopilotRawParser } from './parsers/CopilotRawParser';
import { OpenCodeRawParser } from './parsers/OpenCodeRawParser';
import { HeadlessAgentRawParser } from './parsers/HeadlessAgentRawParser';
import { GeminiAntigravityRawParser } from './parsers/GeminiAntigravityRawParser';
import { VoiceRawParser } from './parsers/VoiceRawParser';
import { parseRawMessage } from './parsers/interactivePromptRows';
import type {
  IRawMessageParser,
  ParseContext,
  CanonicalEventDescriptor,
} from './parsers/IRawMessageParser';
import { processDescriptor as processDescriptorShared, stampDescriptorSources } from './processDescriptor';

// ---------------------------------------------------------------------------
// Dependencies (injected via interfaces)
// ---------------------------------------------------------------------------

export interface RawMessage {
  id: number;
  sessionId: string;
  source: string;
  direction: 'input' | 'output';
  content: string;
  createdAt: Date;
  metadata?: Record<string, unknown>;
  hidden?: boolean;
}

export interface IRawMessageStore {
  /**
   * Get raw messages for a session, ordered by id, optionally starting after a
   * given id. When `limit` is set, return at most that many rows.
   */
  getMessages(sessionId: string, afterId?: number, limit?: number): Promise<RawMessage[]>;
}

/**
 * Rows per raw-log read. A session's raw log has no size bound (one real
 * session reached 57k rows / ~170 MB of content), and the SQLite worker
 * rejects any single response over 256 MB, so reading it in one query made
 * the session impossible to open. The transformer reads every session one
 * page at a time instead.
 */
export const RAW_MESSAGE_PAGE_SIZE = 500;

export interface ISessionMetadataStore {
  getTransformStatus(sessionId: string): Promise<{
    transformVersion: number | null;
    lastRawMessageId: number | null;
    lastTransformedAt: Date | null;
    transformStatus: 'pending' | 'complete' | 'error' | null;
  }>;
  updateTransformStatus(
    sessionId: string,
    update: {
      transformVersion: number;
      lastRawMessageId: number;
      lastTransformedAt: Date;
      transformStatus: 'pending' | 'complete' | 'error';
    },
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// Callback type for real-time event notification
// ---------------------------------------------------------------------------

export type OnCanonicalEventWritten = (event: TranscriptEvent) => void;

/**
 * Most events one pass sends to the UI one by one. A pass that writes more is
 * rebuilding a session rather than streaming a turn: the first new row after
 * the session's cached events were evicted replays its whole raw log, and
 * each replayed event was sent to every window (#2063: 6,502 sends per window
 * for one new row in a 4,500-row session). Such a pass sends none of them and
 * viewers reload the session once instead.
 */
export const LIVE_EVENT_NOTIFY_LIMIT = 200;

/**
 * Fired once when a pass wrote more than LIVE_EVENT_NOTIFY_LIMIT events and
 * so sent none of them. Viewers of the session must reload it.
 */
export type OnSessionRebuilt = (sessionId: string, transcriptGeneration: number | undefined) => void;

/**
 * The events one pass wrote, held until the pass ends because only then is it
 * known whether to send them. Keyed by id: an event updated later in the pass
 * (a tool call that started and completed) is sent once, as it ended up.
 */
class PassEvents {
  private held: Map<number, TranscriptEvent> | null = new Map();
  /** Generation of the pass, for the rebuild announcement. */
  generation: number | undefined;

  add(event: TranscriptEvent): void {
    this.generation = event.transcriptGeneration;
    if (!this.held) return;
    this.held.set(event.id, event);
    if (this.held.size > LIVE_EVENT_NOTIFY_LIMIT) this.held = null;
  }

  /** The events to send one by one, or null when the pass was a bulk rebuild. */
  take(): TranscriptEvent[] | null {
    return this.held ? [...this.held.values()] : null;
  }
}

// ---------------------------------------------------------------------------
// Transformer
// ---------------------------------------------------------------------------

export class TranscriptTransformer {
  /**
   * Version for transformer-managed sessions.
   *
   * DO NOT BUMP THIS to "fix" a parser bug or refresh a single session's
   * transcript. Bumping this number forces a full re-transform of EVERY
   * historical session for EVERY provider on the user's machine -- including
   * sessions that have nothing to do with the change. That's an enormous,
   * irreversible blast radius for a one-off fix.
   *
   * This number is reserved for incompatible changes to the canonical event
   * shape itself. If you're tempted to bump it because new sessions look
   * wrong with an old parser, ship the parser fix instead and accept that
   * already-broken sessions stay broken until the user starts a new one.
   * Tell the user that explicitly -- don't paper over it with a re-transform.
   */
  static readonly CURRENT_VERSION = 4;

  /**
   * @deprecated Kept for backwards compatibility with existing session metadata.
   * Sessions with this version are now processed normally via the transformer.
   * Will be removed once all sessions have been re-transformed.
   */
  static readonly LIVE_WRITE_VERSION = 1000;

  /**
   * Callback fired after each canonical event is written.
   * Used to notify the renderer in real-time during streaming.
   */
  private onEventWritten: OnCanonicalEventWritten | null = null;
  private onSessionRebuilt: OnSessionRebuilt | null = null;

  /**
   * Per-session lock to prevent concurrent ensureUpToDate/processNewMessages
   * calls from reading the same watermark and writing duplicate canonical events.
   * Each entry is a promise that resolves when the current processing completes.
   */
  private sessionLocks = new Map<string, Promise<unknown>>();

  /**
   * Last Claude Code thinking-block message id per session, carried across
   * batches so a progress update arriving in a later batch than its empty
   * sibling thinking block is still recognized (#1801).
   */
  private lastThinkingMessageIds = new Map<string, string>();

  constructor(
    private rawStore: IRawMessageStore,
    private transcriptStore: ITranscriptEventStore,
    private metadataStore: ISessionMetadataStore,
  ) {}

  /** Set callback fired after each canonical event write (for UI notification) */
  setOnEventWritten(cb: OnCanonicalEventWritten): void {
    this.onEventWritten = cb;
  }

  /** Set callback fired in place of the per-event ones when a pass is a bulk rebuild. */
  setOnSessionRebuilt(cb: OnSessionRebuilt): void {
    this.onSessionRebuilt = cb;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Ensure a session's canonical events are up to date. Call before reading
   * canonical transcript. Returns true if new events were written.
   *
   * This is the lazy migration entry point: on session load, it processes
   * any raw messages that haven't been transformed yet.
   */
  async ensureUpToDate(sessionId: string, provider: string): Promise<boolean> {
    return this.withSessionLock(sessionId, () => this.ensureUpToDateLocked(sessionId, provider));
  }

  private async ensureUpToDateLocked(sessionId: string, provider: string): Promise<boolean> {
    const status = await this.metadataStore.getTransformStatus(sessionId);

    // Complete at current version -- resume to pick up any new raw messages
    // written since the last transform. resumeTransformation is a no-op
    // when there are no new messages (one DB query, no writes).
    if (
      status.transformStatus === 'complete' &&
      status.transformVersion != null &&
      (status.transformVersion === TranscriptTransformer.CURRENT_VERSION ||
       status.transformVersion >= TranscriptTransformer.LIVE_WRITE_VERSION)
    ) {
      return this.resumeTransformation(sessionId, provider, status.lastRawMessageId ?? undefined, true);
    }

    // Version mismatch (old transformer version, not live) -- re-transform from scratch
    if (
      status.transformVersion != null &&
      status.transformVersion !== TranscriptTransformer.CURRENT_VERSION &&
      status.transformVersion < TranscriptTransformer.LIVE_WRITE_VERSION
    ) {
      await this.transcriptStore.deleteSessionEvents(sessionId);
      return this.transformFromBeginning(sessionId, provider);
    }

    // Never transformed (null status) -- transform from beginning
    if (status.transformStatus == null) {
      return this.transformFromBeginning(sessionId, provider);
    }

    // Pending -- resume from last raw message id
    if (status.transformStatus === 'pending') {
      return this.resumeTransformation(sessionId, provider, status.lastRawMessageId ?? undefined);
    }

    // Error status -- try again from where we left off
    if (status.transformStatus === 'error') {
      return this.resumeTransformation(sessionId, provider, status.lastRawMessageId ?? undefined);
    }

    return false;
  }

  /**
   * @deprecated Use ensureUpToDate instead. Kept for backwards compatibility.
   */
  async ensureTransformed(sessionId: string, provider: string): Promise<boolean> {
    return this.ensureUpToDate(sessionId, provider);
  }

  /**
   * DEV/TESTING: Force a full reparse of one session's canonical events.
   *
   * Wipes existing canonical events for the session and re-runs the parser
   * from scratch on the raw message log. Use this when iterating on parser
   * changes locally to verify the fix against an existing session WITHOUT
   * bumping CURRENT_VERSION (which would reparse every session).
   *
   * Not safe to wire up as a user-facing action -- it's destructive (drops
   * canonical events and rewrites them) and exists only for parser
   * development. Gate any IPC that exposes it on dev mode.
   */
  async forceReparseSession(sessionId: string, provider: string): Promise<boolean> {
    return this.withSessionLock(sessionId, async () => {
      await this.transcriptStore.deleteSessionEvents(sessionId);
      return this.transformFromBeginning(sessionId, provider);
    });
  }

  /**
   * Process new raw messages for a session incrementally.
   * Call after writing raw messages to ai_agent_messages.
   *
   * This reads messages with id > lastRawMessageId (watermark), parses them,
   * writes canonical events, updates the watermark, and fires onEventWritten
   * for each event so the renderer can update in real-time.
   *
   * Returns the canonical events that were written.
   */
  async processNewMessages(
    sessionId: string,
    provider: string,
  ): Promise<TranscriptEvent[]> {
    return this.withSessionLock(sessionId, () => this.processNewMessagesLocked(sessionId, provider));
  }

  private async processNewMessagesLocked(
    sessionId: string,
    provider: string,
  ): Promise<TranscriptEvent[]> {
    const status = await this.metadataStore.getTransformStatus(sessionId);
    const afterId = status.lastRawMessageId ?? 0;

    // If session has never been initialized, set up watermark
    if (status.transformStatus == null) {
      await this.metadataStore.updateTransformStatus(sessionId, {
        transformVersion: TranscriptTransformer.CURRENT_VERSION,
        lastRawMessageId: 0,
        lastTransformedAt: new Date(),
        transformStatus: 'complete',
      });
    }

    const firstPage = await this.readRawPage(sessionId, afterId);
    if (firstPage.length === 0) return [];

    const writer = new TranscriptWriter(this.transcriptStore, provider);
    const parser = this.createParser(provider);

    // Incremental processing always resumes from a prior watermark, so
    // suppress result chunk text to prevent duplicating assistant text
    // that was processed in a previous batch.
    if (afterId > 0 && parser instanceof ClaudeCodeRawParser) {
      parser.setSuppressResultChunkText(true);
      parser.setLastThinkingMessageId(this.lastThinkingMessageIds.get(sessionId));
    }

    const startSequence = await this.transcriptStore.getNextSequence(sessionId);
    writer.seedSequence(startSequence);

    const writtenEvents: TranscriptEvent[] = [];

    // For incremental processing, use DB lookups for tool ID resolution
    // instead of in-memory maps (no batch state to carry over)
    const toolEventIds = new Map<string, number>();
    const subagentEventIds = new Map<string, number>();
    // A late sidecar arrives after its Agent/Task spawn's batch. Restore the
    // canonical subagent identities before the parser makes synchronous routing
    // decisions; an empty map would send child tools to the top-level transcript.
    if (afterId > 0) {
      await this.restoreSubagents(this.transcriptStore, sessionId, toolEventIds, subagentEventIds);
    }

    const context: ParseContext = {
      sessionId,
      hasToolCall: (id: string) => {
        if (toolEventIds.has(id)) return true;
        // No synchronous DB check; the parser should use findByProviderToolCallId for async
        return false;
      },
      hasSubagent: (id: string) => subagentEventIds.has(id),
      findByProviderToolCallId: (id, order) =>
        this.transcriptStore.findByProviderToolCallId(id, sessionId, order),
      findActiveToolCallByRawProviderId: (rawId: string) =>
        this.transcriptStore.findActiveToolCallByRawProviderId(rawId, sessionId),
    };

    let lastRawMessageId = afterId;
    const pass = new PassEvents();

    try {
      for await (const page of this.rawPagesFrom(sessionId, firstPage)) {
        for (const msg of page) {
          try {
            const descriptors = await parseRawMessage(parser, msg, context);
            stampDescriptorSources(descriptors, msg);
            for (const desc of descriptors) {
              const event = await this.processDescriptor(
                writer,
                sessionId,
                desc,
                toolEventIds,
                subagentEventIds,
              );
              if (event) {
                writtenEvents.push(event);
                pass.add(event);
              }
            }
          } catch {
            // Skip unparseable messages -- the raw log is preserved
          }
          lastRawMessageId = msg.id;
        }
        this.rememberLastThinkingMessageId(sessionId, parser);

        // Advance the watermark per page: this page's events are already
        // written, so a failed read of the next page must not replay them.
        await this.metadataStore.updateTransformStatus(sessionId, {
          transformVersion: TranscriptTransformer.CURRENT_VERSION,
          lastRawMessageId,
          lastTransformedAt: new Date(),
          transformStatus: 'complete',
        });
      }
    } finally {
      // Also after a failed page read: the earlier pages' events are written.
      this.notifyPass(sessionId, pass, true);
    }

    return writtenEvents;
  }

  // ---------------------------------------------------------------------------
  // Internal: batch transformation
  // ---------------------------------------------------------------------------

  private async transformFromBeginning(sessionId: string, provider: string): Promise<boolean> {
    // Only advanced when events go straight to the real store; staged events
    // are all discarded if the batch fails.
    let watermark = 0;
    try {
      await this.metadataStore.updateTransformStatus(sessionId, {
        transformVersion: TranscriptTransformer.CURRENT_VERSION,
        lastRawMessageId: 0,
        lastTransformedAt: new Date(),
        transformStatus: 'pending',
      });

      const firstPage = await this.readRawPage(sessionId);
      if (firstPage.length === 0) {
        await this.metadataStore.updateTransformStatus(sessionId, {
          transformVersion: TranscriptTransformer.CURRENT_VERSION,
          lastRawMessageId: 0,
          lastTransformedAt: new Date(),
          transformStatus: 'complete',
        });
        return true;
      }

      // Fast path: when the real store supports a batch insert, stage every
      // canonical event in an in-memory store, then flush in one IPC round
      // trip. Without staging the transformer issues N writer calls × ~1ms
      // postMessage round-trip each through SQLiteDatabaseProxy, which makes
      // the lazy-migration first-open of any large session feel hung
      // (observed ~14s for ~3k events). Real-store lookups (e.g.
      // `findByProviderToolCallId`) safely return null on the fresh path
      // because `transformFromBeginning` only runs when no canonical events
      // exist for this session yet.
      let result: { lastRawMessageId: number; eventsWritten: number };
      const realInsertEvents = this.transcriptStore.insertEvents?.bind(this.transcriptStore);
      if (realInsertEvents) {
        const staging = new InMemoryTranscriptEventStore();
        result = await this.transformMessages(sessionId, this.rawPagesFrom(sessionId, firstPage), provider, false, staging);
        const staged = staging.getAllEvents();
        if (staged.length > 0) {
          // Split into "simple" events (no parentEventId) and "derived"
          // events (parentEventId points at another event in the same
          // batch). Simple events go through one bulk insert. Derived
          // events — currently just `tool_progress` — are rare and need
          // the parent's real id, so we insert them one-at-a-time after
          // building the staging→real id map.
          const simple = staged.filter((e) => e.parentEventId == null);
          const derived = staged.filter((e) => e.parentEventId != null);

          const flushedSimple = await realInsertEvents(
            simple.map((e) => {
              const { id: _stagingId, ...rest } = e;
              return rest;
            }),
          );

          const stagingIdToReal = new Map<number, number>();
          for (let i = 0; i < simple.length; i++) {
            stagingIdToReal.set(simple[i].id, flushedSimple[i].id);
          }

          const flushedDerived: TranscriptEvent[] = [];
          for (const child of derived) {
            const realParentId = child.parentEventId != null
              ? stagingIdToReal.get(child.parentEventId) ?? null
              : null;
            const { id: _stagingId, ...rest } = child;
            const inserted = await this.transcriptStore.insertEvent({
              ...rest,
              parentEventId: realParentId,
            });
            stagingIdToReal.set(child.id, inserted.id);
            flushedDerived.push(inserted);
          }

          const pass = new PassEvents();
          for (const ev of flushedSimple) pass.add(ev);
          for (const ev of flushedDerived) pass.add(ev);
          this.notifyPass(sessionId, pass, false);
        }
      } else {
        const pass = new PassEvents();
        try {
          result = await this.transformMessages(
            sessionId,
            this.rawPagesFrom(sessionId, firstPage),
            provider,
            false,
            undefined,
            (lastRawMessageId) => { watermark = lastRawMessageId; },
            pass,
          );
        } finally {
          this.notifyPass(sessionId, pass, false);
        }
      }

      await this.metadataStore.updateTransformStatus(sessionId, {
        transformVersion: TranscriptTransformer.CURRENT_VERSION,
        lastRawMessageId: result.lastRawMessageId,
        lastTransformedAt: new Date(),
        transformStatus: 'complete',
      });

      return true;
    } catch (err) {
      await this.metadataStore.updateTransformStatus(sessionId, {
        transformVersion: TranscriptTransformer.CURRENT_VERSION,
        lastRawMessageId: watermark,
        lastTransformedAt: new Date(),
        transformStatus: 'error',
      });
      throw err;
    }
  }

  private async resumeTransformation(
    sessionId: string,
    provider: string,
    afterId?: number,
    alreadyComplete = false,
  ): Promise<boolean> {
    let watermark = afterId ?? 0;
    try {
      const firstPage = await this.readRawPage(sessionId, afterId);
      if (firstPage.length === 0) {
        if (!alreadyComplete) {
          await this.metadataStore.updateTransformStatus(sessionId, {
            transformVersion: TranscriptTransformer.CURRENT_VERSION,
            lastRawMessageId: afterId ?? 0,
            lastTransformedAt: new Date(),
            transformStatus: 'complete',
          });
        }
        return false;
      }

      // These rows are new to every viewer, so a bulk pass is announced.
      const pass = new PassEvents();
      let result: { lastRawMessageId: number; eventsWritten: number };
      try {
        result = await this.transformMessages(
          sessionId,
          this.rawPagesFrom(sessionId, firstPage),
          provider,
          true,
          undefined,
          (lastRawMessageId) => { watermark = lastRawMessageId; },
          pass,
        );
      } finally {
        this.notifyPass(sessionId, pass, true);
      }

      await this.metadataStore.updateTransformStatus(sessionId, {
        transformVersion: TranscriptTransformer.CURRENT_VERSION,
        lastRawMessageId: result.lastRawMessageId,
        lastTransformedAt: new Date(),
        transformStatus: 'complete',
      });

      return true;
    } catch (err) {
      await this.metadataStore.updateTransformStatus(sessionId, {
        transformVersion: TranscriptTransformer.CURRENT_VERSION,
        lastRawMessageId: watermark,
        lastTransformedAt: new Date(),
        transformStatus: 'error',
      });
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Paged raw-log reads
  // ---------------------------------------------------------------------------

  private readRawPage(sessionId: string, afterId?: number): Promise<RawMessage[]> {
    return this.rawStore.getMessages(sessionId, afterId, RAW_MESSAGE_PAGE_SIZE);
  }

  /**
   * Yield `firstPage`, then each following page until a short one. A store
   * that ignores `limit` returns everything at once, and the loop ends on the
   * empty read after it.
   */
  private async *rawPagesFrom(sessionId: string, firstPage: RawMessage[]): AsyncGenerator<RawMessage[]> {
    let page = firstPage;
    while (page.length > 0) {
      yield page;
      if (page.length < RAW_MESSAGE_PAGE_SIZE) return;
      page = await this.readRawPage(sessionId, page[page.length - 1].id);
    }
  }

  // ---------------------------------------------------------------------------
  // Parser creation
  // ---------------------------------------------------------------------------

  private createParser(provider: string): IRawMessageParser {
    if (provider === 'copilot-cli') {
      return new CopilotRawParser();
    }
    if (provider === 'openai-codex') {
      // Dispatches per-message between the SDK parser (legacy default) and
      // the app-server parser based on `metadata.transport`. Old sessions
      // with no transport tag stay on the SDK parser; new app-server sessions
      // route to the new parser. No CURRENT_VERSION bump required.
      return new CodexRawParserDispatcher();
    }
    if (provider === 'openai-codex-acp') {
      return new CodexACPRawParser();
    }
    if (provider === 'opencode') {
      return new OpenCodeRawParser();
    }
    if (provider === 'grok-build' || provider === 'cursor-agent') {
      return new HeadlessAgentRawParser(provider);
    }
    if (provider === 'antigravity-gemini-agent') {
      return new GeminiAntigravityRawParser();
    }

    if (provider === 'openai-realtime') {
      return new VoiceRawParser();
    }
    return new ClaudeCodeRawParser();
  }

  // ---------------------------------------------------------------------------
  // Core transformation: parse messages -> process descriptors -> write events
  // ---------------------------------------------------------------------------

  private async transformMessages(
    sessionId: string,
    pages: AsyncIterable<RawMessage[]>,
    provider: string,
    isResume = false,
    writeStore?: ITranscriptEventStore,
    onPageTransformed?: (lastRawMessageId: number) => void,
    pass?: PassEvents,
  ): Promise<{ lastRawMessageId: number; eventsWritten: number }> {
    // `writeStore` lets `transformFromBeginning` stage events into an
    // in-memory store so the entire batch can be flushed in one
    // round-trip. When omitted we write straight to the real store.
    // A staging caller passes no `pass`: staged ids are not the persisted
    // ones, so it collects the events itself after the flush.
    const targetStore = writeStore ?? this.transcriptStore;
    const writer = new TranscriptWriter(targetStore, provider);
    const parser = this.createParser(provider);

    // When resuming from a prior batch, suppress result chunk text emission.
    // The result chunk always echoes the assistant text. If the assistant chunk
    // was processed in a prior batch, this fresh parser instance doesn't know
    // and would emit a duplicate assistant_message. Only slash-command-only
    // turns need result text, and those are always in the first batch.
    if (isResume && parser instanceof ClaudeCodeRawParser) {
      parser.setSuppressResultChunkText(true);
      parser.setLastThinkingMessageId(this.lastThinkingMessageIds.get(sessionId));
    }

    const startSequence = await targetStore.getNextSequence(sessionId);
    writer.seedSequence(startSequence);

    const toolEventIds = new Map<string, number>();
    const subagentEventIds = new Map<string, number>();
    let eventsWritten = 0;
    let lastRawMessageId = 0;
    if (isResume) {
      await this.restoreSubagents(targetStore, sessionId, toolEventIds, subagentEventIds);
    }

    const context: ParseContext = {
      sessionId,
      hasToolCall: (id: string) => toolEventIds.has(id),
      hasSubagent: (id: string) => subagentEventIds.has(id),
      findByProviderToolCallId: (id, order) =>
        targetStore.findByProviderToolCallId(id, sessionId, order),
      findActiveToolCallByRawProviderId: (rawId: string) =>
        targetStore.findActiveToolCallByRawProviderId(rawId, sessionId),
    };

    // One parser instance spans every page, so pagination never changes how
    // messages parse.
    for await (const page of pages) {
      for (const msg of page) {
        try {
          const descriptors = await parseRawMessage(parser, msg, context);
          stampDescriptorSources(descriptors, msg);
          for (const desc of descriptors) {
            const event = await this.processDescriptor(writer, sessionId, desc, toolEventIds, subagentEventIds, targetStore);
            if (event) {
              eventsWritten++;
              pass?.add(event);
            }
          }
        } catch {
          // Skip unparseable messages -- the raw log is preserved
        }

        lastRawMessageId = msg.id;
      }
      onPageTransformed?.(lastRawMessageId);
    }
    this.rememberLastThinkingMessageId(sessionId, parser);

    return { lastRawMessageId, eventsWritten };
  }

  private async restoreSubagents(
    store: ITranscriptEventStore, sessionId: string,
    toolEventIds: Map<string, number>, subagentEventIds: Map<string, number>,
  ): Promise<void> {
    for (const event of await store.getSessionEvents(sessionId, { eventTypes: ['subagent'] })) {
      if (event.subagentId) {
        subagentEventIds.set(event.subagentId, event.id);
        toolEventIds.set(event.subagentId, event.id);
      }
    }
  }

  private rememberLastThinkingMessageId(sessionId: string, parser: IRawMessageParser): void {
    if (!(parser instanceof ClaudeCodeRawParser)) return;
    const messageId = parser.getLastThinkingMessageId();
    if (messageId) this.lastThinkingMessageIds.set(sessionId, messageId);
    else this.lastThinkingMessageIds.delete(sessionId);
  }

  // ---------------------------------------------------------------------------
  // Descriptor processing: maps descriptors to TranscriptWriter calls
  // ---------------------------------------------------------------------------

  /**
   * Tell the UI what a finished pass wrote: each event, or nothing when the
   * pass was a bulk rebuild (see LIVE_EVENT_NOTIFY_LIMIT). `announceRebuild`
   * is false for a first read of a session, whose caller is handed the result
   * and whose events no other viewer lacks.
   */
  private notifyPass(sessionId: string, pass: PassEvents, announceRebuild: boolean): void {
    const events = pass.take();
    if (events) {
      if (this.onEventWritten) for (const event of events) this.onEventWritten(event);
    } else if (announceRebuild) {
      this.onSessionRebuilt?.(sessionId, pass.generation);
    }
  }

  /**
   * Process a descriptor, write the canonical event and update tracking maps.
   * Returns the written event (or null for updates that don't produce a new
   * row).
   */
  private processDescriptor(
    writer: TranscriptWriter,
    sessionId: string,
    desc: CanonicalEventDescriptor,
    toolEventIds: Map<string, number>,
    subagentEventIds: Map<string, number>,
    storeOverride?: ITranscriptEventStore,
  ): Promise<TranscriptEvent | null> {
    return processDescriptorShared(
      writer,
      storeOverride ?? this.transcriptStore,
      sessionId,
      desc,
      toolEventIds,
      subagentEventIds,
    );
  }

  // ---------------------------------------------------------------------------
  // Per-session concurrency control
  // ---------------------------------------------------------------------------

  private async withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.sessionLocks.get(sessionId);
    const ticket = (existing ?? Promise.resolve())
      .catch(() => {})
      .then(() => fn());
    this.sessionLocks.set(sessionId, ticket);
    try {
      return await ticket;
    } finally {
      if (this.sessionLocks.get(sessionId) === ticket) {
        this.sessionLocks.delete(sessionId);
      }
    }
  }
}
