import { describe, it, expect, vi } from 'vitest';
import { escalateClaudeCliInterrupt, CLAUDE_CLI_INTERRUPT } from '../claudeCliInterrupt';
import {
  claudeCliUserEnteredSince,
  forgetClaudeCliSession,
  noteClaudeCliUserTerminalInput,
} from '../claudeCliTurnTracker';
import type { ClaudeTurnState } from '../claudeCliPidState';

/**
 * NIM-814: a single Ctrl-C can be ignored by a CLI blocked in a network read,
 * leaving the turn (and the red X) dead. The stop path escalates:
 * Ctrl-C → Ctrl-C → SIGINT, re-checking the PID-file turn state between steps.
 */

function harness(stateSequence: Array<ClaudeTurnState | null>, justSubmitted?: boolean, abandonedAfterReads?: number) {
  const writes: string[] = [];
  const kills: Array<string | undefined> = [];
  const delays: number[] = [];
  let readIndex = 0;
  const result = escalateClaudeCliInterrupt({
    write: (data) => writes.push(data),
    kill: (signal) => kills.push(signal),
    readTurnState: async () => {
      const state = stateSequence[Math.min(readIndex, stateSequence.length - 1)];
      readIndex += 1;
      return state;
    },
    delay: async (ms) => {
      delays.push(ms);
    },
    justSubmitted,
    abandoned: abandonedAfterReads === undefined ? undefined : () => readIndex >= abandonedAfterReads,
  });
  return { writes, kills, delays, result };
}

describe('escalateClaudeCliInterrupt', () => {
  /**
   * NIM-842: an interrupt against an already-resolved turn must be a no-op.
   * Writing Ctrl-C anyway pushes a keystroke into the idle TUI; the claude TUI
   * treats Ctrl-C at an idle prompt as "press again to exit", so two interrupt
   * requests against an idle session quit the CLI entirely (exit code 0) and
   * every later prompt is dropped into a dead terminal.
   */
  it('is a no-op (no write, no kill) when the turn is already idle', async () => {
    const h = harness(['idle']);
    const outcome = await h.result;
    expect(h.writes).toEqual([]);
    expect(h.kills).toEqual([]);
    expect(outcome.resolvedAfter).toBe('already-idle');
  });

  it('is a no-op when the turn is already waiting_for_input', async () => {
    const h = harness(['waiting_for_input']);
    const outcome = await h.result;
    expect(h.writes).toEqual([]);
    expect(h.kills).toEqual([]);
    expect(outcome.resolvedAfter).toBe('already-idle');
  });

  it('stops after the first Ctrl-C when the turn resolves', async () => {
    const h = harness(['running', 'idle']);
    const outcome = await h.result;
    expect(h.writes).toEqual([CLAUDE_CLI_INTERRUPT]);
    expect(h.kills).toEqual([]);
    expect(outcome.resolvedAfter).toBe('first-interrupt');
  });

  it('treats waiting_for_input after the first Ctrl-C as resolved (turn no longer running)', async () => {
    const h = harness(['running', 'waiting_for_input']);
    const outcome = await h.result;
    expect(h.writes).toEqual([CLAUDE_CLI_INTERRUPT]);
    expect(outcome.resolvedAfter).toBe('first-interrupt');
  });

  it('sends a second Ctrl-C when still running, and stops there if it works', async () => {
    const h = harness(['running', 'running', 'idle']);
    const outcome = await h.result;
    expect(h.writes).toEqual([CLAUDE_CLI_INTERRUPT, CLAUDE_CLI_INTERRUPT]);
    expect(h.kills).toEqual([]);
    expect(outcome.resolvedAfter).toBe('second-interrupt');
  });

  it('escalates to SIGINT when both Ctrl-Cs are ignored', async () => {
    const h = harness(['running', 'running', 'running', 'idle']);
    const outcome = await h.result;
    expect(h.writes).toEqual([CLAUDE_CLI_INTERRUPT, CLAUDE_CLI_INTERRUPT]);
    expect(h.kills).toEqual(['SIGINT']);
    expect(outcome.resolvedAfter).toBe('sigint');
  });

  it('reports unresolved when even SIGINT does not clear the turn', async () => {
    const h = harness(['running', 'running', 'running', 'running']);
    const outcome = await h.result;
    expect(h.kills).toEqual(['SIGINT']);
    expect(outcome.resolvedAfter).toBe('unresolved');
  });

  it('keeps escalating while the state is unknown (null) — an unobservable turn is not a resolved one', async () => {
    const h = harness([null, null, null, 'idle']);
    const outcome = await h.result;
    expect(h.writes).toEqual([CLAUDE_CLI_INTERRUPT, CLAUDE_CLI_INTERRUPT]);
    expect(h.kills).toEqual(['SIGINT']);
    expect(outcome.resolvedAfter).toBe('sigint');
  });
});

// #1744: Stop waited for a queued prompt our flush was typing, and that
// prompt's Enter was just written. The PID file can still read idle; the
// interrupt waits for the turn instead of skipping, and writes Ctrl-C only to
// a turn it saw running.
describe('escalateClaudeCliInterrupt after our own Enter (#1744)', () => {
  it('waits through a stale idle read and interrupts the turn once it shows running', async () => {
    const h = harness(['idle', 'idle', 'running', 'idle'], true);
    const outcome = await h.result;
    expect(h.writes).toEqual([CLAUDE_CLI_INTERRUPT]);
    expect(h.kills).toEqual([]);
    expect(outcome.resolvedAfter).toBe('first-interrupt');
  });

  it('writes nothing when the submitted prompt never starts a turn (a local command)', async () => {
    const h = harness(['idle'], true);
    const outcome = await h.result;
    expect(h.writes).toEqual([]);
    expect(outcome.resolvedAfter).toBe('not-started');
  });

  // Review round 4: an unknown reading (the PID file unreadable or unparsable)
  // is "not yet known", never permission to write.
  it('writes nothing for idle, then unknown, then idle (a local command)', async () => {
    const h = harness(['idle', null, 'idle'], true);
    const outcome = await h.result;
    expect(h.writes).toEqual([]);
    expect(h.kills).toEqual([]);
    expect(outcome.resolvedAfter).toBe('not-started');
  });

  it('writes exactly one Ctrl-C for idle, then unknown, then running', async () => {
    const h = harness(['idle', null, 'running', 'idle'], true);
    const outcome = await h.result;
    expect(h.writes).toEqual([CLAUDE_CLI_INTERRUPT]);
    expect(h.kills).toEqual([]);
    expect(outcome.resolvedAfter).toBe('first-interrupt');
  });

  it('writes nothing and sends no SIGINT when the state stays unknown to the bound', async () => {
    const h = harness([null], true);
    const outcome = await h.result;
    expect(h.writes).toEqual([]);
    expect(h.kills).toEqual([]);
    expect(outcome.resolvedAfter).toBe('not-started');
  });

  // Unchanged from before #1744: without a just-submitted prompt, an initial
  // unknown reading escalates (an unobservable turn is not a resolved one).
  it('without a just-submitted prompt, an initial unknown reading still writes Ctrl-C', async () => {
    const h = harness([null, 'idle']);
    const outcome = await h.result;
    expect(h.writes).toEqual([CLAUDE_CLI_INTERRUPT]);
    expect(h.kills).toEqual([]);
    expect(outcome.resolvedAfter).toBe('first-interrupt');
  });
});


// The wait above is for the turn our own Enter started. Once the user presses
// Enter in the CLI terminal themselves, a turn that shows running may be
// theirs, so the wait gives up without writing anything.
describe('just-submitted wait and the user typing in the CLI terminal (#1744)', () => {
  it('writes nothing when the user pressed Enter before the turn showed running', async () => {
    const h = harness(['idle', 'idle', 'running', 'running'], true, 2);
    const outcome = await h.result;
    expect(h.writes).toEqual([]);
    expect(h.kills).toEqual([]);
    expect(outcome.resolvedAfter).toBe('not-started');
  });

  it('writes nothing when the user pressed Enter in the same poll the turn showed running', async () => {
    const h = harness(['idle', 'running', 'running'], true, 2);
    const outcome = await h.result;
    expect(h.writes).toEqual([]);
    expect(outcome.resolvedAfter).toBe('not-started');
  });

  it('knows whether the user pressed Enter since a given moment, and ignores input that submits nothing', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const id = 's-user-enter';
      const stopBeganAt = Date.now();
      expect(claudeCliUserEnteredSince(id, stopBeganAt)).toBe(false);
      vi.advanceTimersByTime(50);
      noteClaudeCliUserTerminalInput(id, '\x1b[I');
      noteClaudeCliUserTerminalInput(id, 'half a thought');
      expect(claudeCliUserEnteredSince(id, stopBeganAt)).toBe(false);
      noteClaudeCliUserTerminalInput(id, 'do something else\r');
      expect(claudeCliUserEnteredSince(id, stopBeganAt)).toBe(true);
      // A Stop that begins later is not affected by that earlier Enter.
      vi.advanceTimersByTime(50);
      expect(claudeCliUserEnteredSince(id, Date.now())).toBe(false);
      forgetClaudeCliSession(id);
      expect(claudeCliUserEnteredSince(id, stopBeganAt)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
