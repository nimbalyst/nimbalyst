/**
 * What the host knows, synchronously, about a Claude Code CLI session's turn
 * (#1744): the PID watcher's last reported state, whether we are typing a
 * prompt into it right now, and when we last wrote Enter.
 *
 * The queue flush checks `isClaudeCliIdleNow` immediately before the first
 * byte of a prompt, with no await in between, so it never starts typing into a
 * turn that began meanwhile. Typing is one unit: once the first byte is
 * written the rest and Enter follow. A Stop waits for the unit with
 * `claudeCliTypingSettled` and then interrupts the turn it started; the
 * interrupt uses `claudeCliEnterWrittenSince` as the evidence that a turn was
 * just submitted even while the PID file still reads idle.
 */
import type { ClaudeTurnState } from './claudeCliPidState';

/**
 * After our own Enter, the PID watcher can report the old idle state for a
 * while. Until it reports a change, or this long has passed, the session is
 * not treated as idle.
 */
export const CLI_SUBMIT_SETTLE_MS = 5000;

/**
 * How long, after a Stop's wait for a just-submitted prompt's turn timed out,
 * that turn may still start and be interrupted (#1744). A turn can start late
 * when the CLI runs UserPromptSubmit hooks or is still busy setting up before
 * it marks itself busy; 30 s covers that with room, while keeping short the
 * window in which a turn the user starts by hand in the CLI terminal could be
 * taken for ours. A judgment, not a measurement.
 */
export const CLI_LATE_INTERRUPT_MS = 30_000;

const watcherStates = new Map<string, ClaudeTurnState>();
/** Our last Enter not yet followed by a watcher report. */
const unconfirmedEnterAt = new Map<string, number>();
/** Our last Enter, for a Stop deciding whether a turn was just submitted. */
const lastEnterAt = new Map<string, number>();
const typing = new Map<string, { settled: Promise<void>; resolve: () => void }>();
const lateInterrupts = new Map<string, { fire: () => void; timer: ReturnType<typeof setTimeout> }>();

/**
 * Keep a Stop's interrupt for one submission pending (#1744): `fire` runs
 * once, when the PID watcher next reports the session running, if that
 * happens within `boundMs`. Dropped without running when the bound passes,
 * when we start typing another prompt into the session, when its CLI exits,
 * or when a new Stop for it begins (`dropLateClaudeCliInterrupt`).
 */
export function armLateClaudeCliInterrupt(sessionId: string, fire: () => void, boundMs: number = CLI_LATE_INTERRUPT_MS): void {
  dropLateClaudeCliInterrupt(sessionId);
  const timer = setTimeout(() => {
    if (lateInterrupts.get(sessionId)?.timer === timer) lateInterrupts.delete(sessionId);
  }, boundMs);
  (timer as { unref?: () => void }).unref?.();
  lateInterrupts.set(sessionId, { fire, timer });
}

export function dropLateClaudeCliInterrupt(sessionId: string): void {
  const pending = lateInterrupts.get(sessionId);
  if (!pending) return;
  clearTimeout(pending.timer);
  lateInterrupts.delete(sessionId);
}

/**
 * The user typed into the session's CLI terminal (#1744). Once they press
 * Enter themselves, a turn that starts may be theirs and not the one our
 * prompt was expected to start, so a pending late interrupt is dropped. Input
 * that submits nothing (text without Enter, focus and mouse reports) leaves it
 * armed.
 */
export function noteClaudeCliUserTerminalInput(sessionId: string, data: string): void {
  if (data.includes('\r')) dropLateClaudeCliInterrupt(sessionId);
}

/** The PID watcher reported a turn-state change for the session. */
export function noteClaudeCliTurnState(sessionId: string, state: ClaudeTurnState): void {
  watcherStates.set(sessionId, state);
  unconfirmedEnterAt.delete(sessionId);
  if (state === 'running') {
    const pending = lateInterrupts.get(sessionId);
    if (pending) {
      dropLateClaudeCliInterrupt(sessionId);
      pending.fire();
    }
  }
}

/** The session's CLI exited; nothing known about it any more. */
export function forgetClaudeCliSession(sessionId: string): void {
  dropLateClaudeCliInterrupt(sessionId);
  watcherStates.delete(sessionId);
  unconfirmedEnterAt.delete(sessionId);
  lastEnterAt.delete(sessionId);
  typing.get(sessionId)?.resolve();
  typing.delete(sessionId);
}

/**
 * Idle by everything the host knows right now: the watcher last reported idle,
 * nothing is being typed, and no Enter of ours is waiting for the watcher to
 * catch up. Unknown (no watcher report yet) is not idle; the watcher's first
 * report is a change and flushes the queue.
 */
export function isClaudeCliIdleNow(sessionId: string, now: number = Date.now()): boolean {
  if (typing.has(sessionId)) return false;
  const enteredAt = unconfirmedEnterAt.get(sessionId);
  if (enteredAt !== undefined && now - enteredAt < CLI_SUBMIT_SETTLE_MS) return false;
  return watcherStates.get(sessionId) === 'idle';
}

/**
 * Begin typing one prompt. Call immediately before its first byte; call the
 * returned function after its Enter (`entered`), or if typing stopped early.
 */
export function beginClaudeCliTyping(sessionId: string): (entered: boolean) => void {
  // Another prompt of ours: a pending late interrupt was for the previous one.
  dropLateClaudeCliInterrupt(sessionId);
  let resolve!: () => void;
  const settled = new Promise<void>((r) => { resolve = r; });
  const entry = { settled, resolve };
  typing.set(sessionId, entry);
  let done = false;
  return (entered) => {
    if (done) return;
    done = true;
    if (entered) {
      const now = Date.now();
      lastEnterAt.set(sessionId, now);
      unconfirmedEnterAt.set(sessionId, now);
    }
    if (typing.get(sessionId) === entry) typing.delete(sessionId);
    resolve();
  };
}

/** Resolves once no prompt is being typed into the session. */
export async function claudeCliTypingSettled(sessionId: string): Promise<void> {
  for (let entry = typing.get(sessionId); entry; entry = typing.get(sessionId)) {
    await entry.settled;
  }
}

/** True when we wrote Enter for the session at or after `since`. */
export function claudeCliEnterWrittenSince(sessionId: string, since: number): boolean {
  return (lastEnterAt.get(sessionId) ?? -Infinity) >= since;
}
