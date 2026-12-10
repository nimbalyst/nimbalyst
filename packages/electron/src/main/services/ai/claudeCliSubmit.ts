/**
 * Consolidated `claude-code-cli` prompt submission (NIM-806 — input integration).
 *
 * A single place that turns a {prompt, attachments} into a genuine-CLI turn:
 *   1. compose the PTY line (prompt + inline attachment paths) — `claudeCliPromptComposer`
 *   2. write it to the terminal PTY (text, then a separate Enter, mirroring the
 *      terminal key path — a single `text + \r` write can leave the Claude TUI
 *      showing the text without consuming Enter)
 *   3. persist the CLEAN typed prompt (+ attachment chips) as the transcript user row
 *   4. fire `ai_message_sent` analytics with real attachment flags
 *
 * Used by BOTH the immediate-send IPC (`claude-cli:submit-prompt`) and the
 * main-process queue flusher (`claudeCliQueueFlush`), so a queued prompt's
 * attachments flush identically to an immediate one. Pure core + injected deps
 * so it unit-tests without a PTY / DB / analytics; the production wrapper wires
 * the real terminal manager, prompt-log, and analytics.
 */

import type { ChatAttachment, PromptProvenance } from '@nimbalyst/runtime/ai/server/types';
import {
  composeClaudeCliPtySubmission,
  type ClaudeCliDocumentContext,
} from './claudeCliPromptComposer';

/** Carriage return = Enter for the CLI's readline (PTYs expect `\r`, not `\n`). */
const SUBMIT_TERMINATOR = '\r';
/** Gap between the text write and the Enter write so the TUI consumes both. */
export const SUBMIT_WRITE_GAP_MS = 25;
/** Upper bound on the scaled gap, so a huge paste can't stall submission. */
export const SUBMIT_WRITE_GAP_MAX_MS = 1000;

/**
 * Bracketed-paste markers. A single large `pty.write` is fragmented by the OS
 * PTY layer, and the CLI's paste detector treats each fragment as a SEPARATE
 * paste — one message becomes several "[Pasted text #N]" placeholders and only
 * the tail stays inline. Wrapping the payload makes the TUI consume it as one
 * atomic paste. Measured on Windows/ConPTY with CLI 2.1.220: a 20k-char prompt
 * produced 8 placeholders unwrapped, 1 wrapped.
 */
const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';

/**
 * How long to wait between the payload and Enter.
 *
 * The gap was a flat 25ms, which is fine for ordinary prompts but loses large
 * ones: Enter arriving while the payload is still draining submits a partial
 * line. Scale with payload size, keeping 25ms as the floor so short prompts are
 * unaffected. (20k bytes needs >25ms; 75ms was sufficient in testing.)
 *
 * #1387: the argument is a BYTE count, not a character count. The PTY drains
 * bytes (and Windows ConPTY synthesises a console key event per character), so
 * sizing this off a JS string's `.length` — UTF-16 code units — gives a CJK
 * payload roughly a third of the drain time an ASCII payload of the same
 * character count gets. Enter then arrives before the closing bracketed-paste
 * terminator is consumed and lands as a literal newline inside the paste.
 */
export function submitWriteGapMs(payloadByteLength: number): number {
  return Math.min(
    SUBMIT_WRITE_GAP_MAX_MS,
    Math.max(SUBMIT_WRITE_GAP_MS, Math.ceil(payloadByteLength / 100)),
  );
}

/**
 * Written once when a Stop lands after part of a queued prompt was typed but
 * before its Enter (#1744). At the CLI's idle prompt with text in the input
 * box, Ctrl-C clears the input box; it does not interrupt anything, because
 * the prompt was never submitted. It clears the whole input box: if the user
 * had typed into the CLI's own input before the queue flush typed after it,
 * that text goes too (the flush cannot see the box's contents).
 */
export const CLEAR_TYPED_INPUT = '\x03';

/** The real gap between PTY writes, used by the production submit. */
export const ptyWriteDelay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface SubmitClaudeCliPromptInput {
  sessionId: string;
  workspacePath: string;
  prompt: string;
  attachments?: ChatAttachment[];
  /** Active document / selection context (NIM-818) — appended to the PTY line. */
  documentContext?: ClaudeCliDocumentContext | null;
  /**
   * The queue flush passes this: true once a user Stop covers the prompt
   * (#1744). Checked before the first PTY write and before Enter.
   */
  shouldAbort?: () => boolean;
}

export interface SubmitClaudeCliPromptDeps {
  writeToTerminal: (sessionId: string, data: string) => void;
  logUserPrompt: (input: {
    sessionId: string;
    workspacePath: string;
    prompt: string;
    attachments?: ChatAttachment[];
    promptProvenance?: PromptProvenance;
  }) => Promise<void>;
  sendAnalytics: (payload: {
    messageLength: number;
    hasAttachments: boolean;
    attachmentCount: number;
    hasDocumentContext: boolean;
  }) => void;
  delay: (ms: number) => Promise<void>;
}

/**
 * Compose + write + log + analytics for one CLI submission. Returns
 * `{ submitted: false }` (a no-op) when there's nothing to send.
 */
export async function submitClaudeCliPrompt(
  input: SubmitClaudeCliPromptInput,
  deps: SubmitClaudeCliPromptDeps,
): Promise<{ submitted: boolean; stopped?: boolean }> {
  const prompt = (input.prompt ?? '').trim();
  const attachments = input.attachments ?? [];
  const stopped = () => input.shouldAbort?.() === true;
  if (stopped()) return { submitted: false, stopped: true };
  // #1744: every write is checked. Once a Stop covers the prompt nothing more
  // of it is written, and what was already typed is cleared so a later Enter
  // (the user's, or the next queued prompt's) cannot submit it.
  let typedAny = false;
  const write = (data: string): boolean => {
    if (stopped()) {
      if (typedAny) deps.writeToTerminal(input.sessionId, CLEAR_TYPED_INPUT);
      return false;
    }
    deps.writeToTerminal(input.sessionId, data);
    typedAny = true;
    return true;
  };
  const STOPPED = { submitted: false, stopped: true } as const;

  // NIM-819: the claude TUI only opens its slash-command/memory mode when
  // / or # arrives as the FIRST interactive keystroke on an empty prompt — a
  // bulk-pasted "/clear" is treated as literal text. Write the trigger char as
  // its own keystroke, then the remainder, then Enter. Skips the document
  // context block (it would corrupt the command line) and only applies to
  // attachment-free prompts (paths after a command make no sense).
  const isTuiTrigger =
    (prompt.startsWith('/') || prompt.startsWith('#')) && attachments.length === 0;

  if (isTuiTrigger) {
    if (!write(prompt[0])) return STOPPED;
    await deps.delay(SUBMIT_WRITE_GAP_MS);
    if (prompt.length > 1) {
      if (!write(prompt.slice(1))) return STOPPED;
      await deps.delay(SUBMIT_WRITE_GAP_MS);
    }
    // NIM-851: writing `/` first opens the claude TUI's slash-command
    // autocomplete menu, and that menu (a) fuzzy-matches command DESCRIPTIONS
    // not just names — typing "implement" surfaces `/investigate` ("...before
    // implementing") and `/session-cleanup` ("...implementing -> validating") —
    // and (b) hijacks Enter to run the HIGHLIGHTED row instead of the literal
    // typed text. For a bare command (no args) the menu stays open through
    // Enter, so a stale/recency-shifted highlight runs the wrong command (real
    // incident: typed `/implement`, ran `/investigate` with empty args). Type a
    // trailing space first: it ends the command token and dismisses the menu
    // (verified on claude 2.1.177), so Enter submits the literal command.
    // Commands WITH args already closed the menu via their separating space;
    // bare `/` and `#` memory mode are different UIs and left untouched.
    const isBareSlashCommand =
      prompt.startsWith('/') && prompt.length > 1 && !/\s/.test(prompt);
    if (isBareSlashCommand) {
      if (!write(' ')) return STOPPED;
      await deps.delay(SUBMIT_WRITE_GAP_MS);
    }
    if (!write(SUBMIT_TERMINATOR)) return STOPPED;
  } else {
    const ptyText = composeClaudeCliPtySubmission({
      prompt,
      attachments,
      documentContext: input.documentContext,
    });
    if (!ptyText) {
      return { submitted: false };
    }

    // Wrapped, so the CLI sees one paste instead of one per PTY fragment.
    // The slash/# branch above is deliberately NOT wrapped: the trigger char
    // has to land as a real keystroke to open the TUI's command menu.
    if (!write(BRACKETED_PASTE_START + ptyText + BRACKETED_PASTE_END)) return STOPPED;
    await deps.delay(submitWriteGapMs(Buffer.byteLength(ptyText, 'utf8')));
    if (!write(SUBMIT_TERMINATOR)) return STOPPED;
  }

  // Log the CLEAN typed prompt (+ attachment chips), NOT the path-augmented PTY
  // line. Best-effort: the CLI turn already started.
  await deps.logUserPrompt({
    sessionId: input.sessionId,
    workspacePath: input.workspacePath,
    prompt,
    attachments,
    promptProvenance: input.documentContext?.promptProvenance,
  });

  deps.sendAnalytics({
    messageLength: prompt.length,
    hasAttachments: attachments.length > 0,
    attachmentCount: attachments.length,
    hasDocumentContext: !!(
      input.documentContext?.filePath ||
      (typeof input.documentContext?.textSelection === 'string'
        ? input.documentContext.textSelection
        : input.documentContext?.textSelection?.text)
    ),
  });

  return { submitted: true };
}
