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

const watcherStates = new Map<string, ClaudeTurnState>();
/** Our last Enter not yet followed by a watcher report. */
const unconfirmedEnterAt = new Map<string, number>();
/** Our last Enter, for a Stop deciding whether a turn was just submitted. */
const lastEnterAt = new Map<string, number>();
const typing = new Map<string, { settled: Promise<void>; resolve: () => void }>();
/** The user's last Enter typed into the session's CLI terminal. */
const lastUserEnterAt = new Map<string, number>();

/**
 * The user typed into the session's CLI terminal (#1744). The time of
 * their Enter is remembered for `claudeCliUserEnteredSince`. Input that submits nothing (text
 * without Enter, focus and mouse reports) is ignored.
 */
export function noteClaudeCliUserTerminalInput(sessionId: string, data: string): void {
  if (data.includes('\r')) lastUserEnterAt.set(sessionId, Date.now());
}

/**
 * True when the user pressed Enter in the CLI terminal at or after `since`.
 * A Stop passes the moment it began: an Enter after that means a turn showing
 * up now may be one the user started after asking for the Stop, which the
 * Stop must not interrupt. An Enter before the Stop began does not count; a
 * turn the user started and then stopped is the one being stopped.
 */
export function claudeCliUserEnteredSince(sessionId: string, since: number): boolean {
  return (lastUserEnterAt.get(sessionId) ?? -Infinity) >= since;
}

/** The PID watcher reported a turn-state change for the session. */
export function noteClaudeCliTurnState(sessionId: string, state: ClaudeTurnState, idleObservedAt?: number): void {
  watcherStates.set(sessionId, state);
  if (state === 'idle' && idleObservedAt !== undefined) {
    const enteredAt = Math.max(lastEnterAt.get(sessionId) ?? -Infinity, lastUserEnterAt.get(sessionId) ?? -Infinity);
    if (enteredAt >= idleObservedAt) {
      // Publish idle but retain the normal settle window for an Enter newer
      // than this delayed observation. Empty Enter needs no later PID event.
      unconfirmedEnterAt.set(sessionId, enteredAt);
      return;
    }
  }
  unconfirmedEnterAt.delete(sessionId);
}

/** The session's CLI exited; nothing known about it any more. */
export function forgetClaudeCliSession(sessionId: string): void {
  watcherStates.delete(sessionId);
  unconfirmedEnterAt.delete(sessionId);
  lastEnterAt.delete(sessionId);
  lastUserEnterAt.delete(sessionId);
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
