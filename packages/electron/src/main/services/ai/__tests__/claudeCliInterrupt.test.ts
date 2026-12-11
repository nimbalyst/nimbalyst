import { describe, it, expect, vi } from 'vitest';
import { escalateClaudeCliInterrupt, CLAUDE_CLI_INTERRUPT } from '../claudeCliInterrupt';
import {
  armLateClaudeCliInterrupt,
  forgetClaudeCliSession,
  noteClaudeCliTurnState,
  noteClaudeCliUserTerminalInput,
} from '../claudeCliTurnTracker';
import type { ClaudeTurnState } from '../claudeCliPidState';

/**
 * NIM-814: a single Ctrl-C can be ignored by a CLI blocked in a network read,
 * leaving the turn (and the red X) dead. The stop path escalates:
 * Ctrl-C → Ctrl-C → SIGINT, re-checking the PID-file turn state between steps.
 */

function harness(stateSequence: Array<ClaudeTurnState | null>, justSubmitted?: boolean) {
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


// A pending late interrupt was armed for a prompt we typed. Once the user
// presses Enter in the CLI terminal themselves, a turn that starts may be
// theirs, so the pending interrupt must not fire on it.
describe('late interrupt and the user typing in the CLI terminal (#1744)', () => {
  it('is dropped when the user presses Enter in the terminal', () => {
    const fire = vi.fn();
    armLateClaudeCliInterrupt('s-user-enter', fire);
    noteClaudeCliUserTerminalInput('s-user-enter', 'do something else\r');
    noteClaudeCliTurnState('s-user-enter', 'running');
    expect(fire).not.toHaveBeenCalled();
    forgetClaudeCliSession('s-user-enter');
  });

  it('survives terminal input that submits nothing', () => {
    const fire = vi.fn();
    armLateClaudeCliInterrupt('s-user-focus', fire);
    noteClaudeCliUserTerminalInput('s-user-focus', '\x1b[I');
    noteClaudeCliUserTerminalInput('s-user-focus', 'half a thought');
    noteClaudeCliTurnState('s-user-focus', 'running');
    expect(fire).toHaveBeenCalledTimes(1);
    forgetClaudeCliSession('s-user-focus');
  });
});
