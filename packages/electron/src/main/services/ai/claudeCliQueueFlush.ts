/**
 * Pure core for flushing the next queued prompt into a `claude-code-cli` session
 * (NIM-806 — input integration / queued prompts).
 *
 * The SDK path flushes its queue via `ai:triggerQueueProcessing` → the in-process
 * send loop. The CLI has no such loop — it's driven by the PTY — so when a CLI
 * turn ends (the PID watcher's authoritative `idle` transition), we claim the
 * oldest pending prompt and submit it to the PTY via the shared
 * `submitClaudeCliPrompt` composer (so its attachments flush identically to an
 * immediate send). Writing the prompt restarts the CLI (idle → running → idle),
 * and the next idle flushes the following prompt, so the queue drains one prompt
 * per turn with no extra scheduling.
 *
 * Kept dependency-free (store/submit injected) so it unit-tests without pulling
 * in electron/RepositoryManager. Production wiring lives in
 * `claudeCliQueueFlushSingleton.ts`.
 */

import { releaseUndeliveredClaim } from './releaseUndeliveredClaim';
import { projectPromptPermission, PROJECT_TASK_REVOKED, reportRejectedProjectPrompt } from '../projectAsk/projectPromptPermission';
import { isSessionStopping, runWhenSessionStopEnds, sessionStopGeneration, stoppedSince } from './sessionStopGeneration';
import { QUEUED_PROMPT_STOPPED_MESSAGE } from '../PGLiteQueuedPromptsStore';
import { getAgentSessionPromptSource } from '@nimbalyst/runtime/ai/server/promptAttribution';
import { mergeClaimedRun, type CoalescibleQueuedPrompt } from './coalesceQueuedPrompts';
import type { ChatAttachment } from '@nimbalyst/runtime/ai/server/types';
import type { ClaudeCliDocumentContext } from './claudeCliPromptComposer';

export interface FlushQueuedPrompt {
  id: string;
  prompt?: string | null;
  attachments?: unknown[] | null;
  /** Active-doc/selection context captured at queue time (NIM-818). */
  documentContext?: ClaudeCliDocumentContext | null;
  createdAt?: number;
}

export interface FlushClaudeCliQueueDeps {
  /** Names the session that sent an agent's prompt. */
  resolveSessionTitle?: (sessionId: string) => Promise<string | undefined>;
  listPending: (sessionId: string) => Promise<FlushQueuedPrompt[]>;
  releaseClaim?: (id: string) => Promise<void>;
  isEligible?: (sessionId: string) => Promise<boolean>;
  claim: (promptId: string) => Promise<FlushQueuedPrompt | null>;
  complete: (promptId: string) => Promise<void>;
  fail: (promptId: string, errorMessage: string) => Promise<void>;
  submit: (input: {
    sessionId: string;
    workspacePath: string;
    prompt: string;
    attachments?: ChatAttachment[];
    documentContext?: ClaudeCliDocumentContext | null;
    /** Asked once, immediately before the first byte (#1744); see `SubmitClaudeCliPromptInput`. */
    beforeFirstByte?: () => 'go' | 'stopped' | 'busy';
  }) => Promise<{ submitted: boolean; stopped?: boolean; busy?: boolean }>;
  /**
   * Tell the renderer a queued prompt has left the pending queue, so it drops
   * the row from the queued-prompts UI (NIM-830). Mirrors the SDK dispatcher's
   * `ai:promptClaimed`. Fired right after a successful claim.
   */
  notifyClaimed?: (promptId: string) => void;
  /** A claimed prompt was marked stopped because a Stop covered it (#1744). */
  notifyStopped?: (prompt: FlushQueuedPrompt) => void;
  /**
   * Run the flush again once a running Stop ends (#1744). Defaults to calling
   * this core again with the same arguments.
   */
  retryAfterStop?: () => unknown;
  /**
   * Synchronous idle check (#1744): before the claim and immediately before
   * the first byte. Without it the flush types whenever it is called.
   */
  isIdleNow?: (sessionId: string) => boolean;
  /** A claimed prompt went back to pending because the CLI was not idle. */
  notifyReleased?: (prompt: FlushQueuedPrompt) => void;
  /** The flush declined because the CLI was not idle; the caller may try again later. */
  onBusy?: () => void;
}

/** The same sender label the other providers get, since the terminal shows only text. */
async function labelSender(claimed: FlushQueuedPrompt, resolveSessionTitle: FlushClaudeCliQueueDeps['resolveSessionTitle']): Promise<FlushQueuedPrompt> {
  const sender = getAgentSessionPromptSource(claimed.documentContext?.promptProvenance);
  // The prompt still goes out, labeled by session id, when the title is unavailable.
  const title = sender && await resolveSessionTitle?.(sender.sessionId).catch(() => undefined);
  const row = { ...claimed, prompt: claimed.prompt ?? '' } as CoalescibleQueuedPrompt;
  return mergeClaimedRun([row], () => title) as FlushQueuedPrompt;
}

/**
 * Claim + submit the oldest pending queued prompt for the session. Returns true
 * iff a prompt was claimed and written to the PTY. Marks the prompt completed on
 * success, failed on error or on a submission that delivered nothing (so it
 * doesn't get stuck in `executing`, and doesn't disappear as if it had run).
 */
export async function flushNextClaudeCliQueuedPrompt(
  args: { sessionId: string; workspacePath: string },
  deps: FlushClaudeCliQueueDeps,
): Promise<boolean> {
  const pending = await deps.listPending(args.sessionId);
  if (pending.length === 0) return false;

  if (deps.isEligible && !await deps.isEligible(args.sessionId)) return false;
  // #1744: nothing is claimed while a Stop is running. Its sweep owns what is
  // pending now; a prompt queued after the sweep is flushed once it ends.
  if (isSessionStopping(args.sessionId)) {
    runWhenSessionStopEnds(
      args.sessionId,
      'claude-cli-queue-flush',
      deps.retryAfterStop ?? (() => flushNextClaudeCliQueuedPrompt(args, deps)),
    );
    return false;
  }
  // Not idle: leave the queue for the CLI's next idle transition.
  if (deps.isIdleNow && !deps.isIdleNow(args.sessionId)) {
    deps.onBusy?.();
    return false;
  }
  // Read at the same point as the check above; a later Stop changes it.
  const stopGeneration = sessionStopGeneration(args.sessionId);
  const stopCovers = () => stoppedSince(args.sessionId, stopGeneration);
  const isProjectAllowed = await projectPromptPermission(args.sessionId, pending[0]);
  const rejectProject = async () => {
    await deps.fail(pending[0].id, PROJECT_TASK_REVOKED);
    await reportRejectedProjectPrompt(args.sessionId);
  };
  const continueAfterRejection = () => pending.length > 1
    ? flushNextClaudeCliQueuedPrompt(args, { ...deps, listPending: async () => pending.slice(1) })
    : Promise.resolve(false);
  if (!isProjectAllowed()) { await rejectProject(); return continueAfterRejection(); }
  const claimed = await deps.claim(pending[0].id);
  if (!claimed) return false;
  // The CLI Stop does not sweep claimed rows, so this flush settles its own.
  const markStopped = async () => {
    await deps.fail(claimed.id, QUEUED_PROMPT_STOPPED_MESSAGE);
    deps.notifyStopped?.(claimed);
  };
  if (stopCovers()) {
    await markStopped();
    return false;
  }

  if (deps.isEligible && !await deps.isEligible(args.sessionId).catch(() => false)) {
    // Released to pending only when no Stop covers it; after Stop's sweep a
    // released row would be typed by the next flush.
    if (stopCovers()) await markStopped();
    else await releaseUndeliveredClaim(deps, claimed.id);
    return false;
  }
  deps.notifyClaimed?.(claimed.id);

  // #1744: asked immediately before the first byte, with no await between.
  // After it says go, the prompt is typed whole and counts as sent.
  let typingStarted = false;
  const beforeFirstByte = (): 'go' | 'stopped' | 'busy' => {
    if (!isProjectAllowed()) return 'stopped';
    if (stopCovers()) return 'stopped';
    if (deps.isIdleNow && !deps.isIdleNow(args.sessionId)) return 'busy';
    typingStarted = true;
    return 'go';
  };
  try {
    const labeled = await labelSender(claimed, deps.resolveSessionTitle);
    if (!isProjectAllowed()) { await rejectProject(); return continueAfterRejection(); }
    const { submitted, stopped, busy } = await deps.submit({
      sessionId: args.sessionId,
      workspacePath: args.workspacePath,
      prompt: labeled.prompt ?? '',
      attachments: (claimed.attachments as ChatAttachment[] | undefined) ?? undefined,
      documentContext: labeled.documentContext ?? undefined,
      beforeFirstByte,
    });
    if (stopped) {
      if (!isProjectAllowed()) { await rejectProject(); return continueAfterRejection(); }
      else await markStopped();
      return false;
    }
    if (busy) {
      // Back to pending, not stopped: the CLI's next idle transition flushes it.
      await releaseUndeliveredClaim(deps, claimed.id);
      deps.notifyReleased?.(claimed);
      deps.onBusy?.();
      return false;
    }
    // #1387: `submitted: false` means the prompt never reached the PTY (nothing
    // to compose). Completing it anyway dropped it from the queue silently, with
    // no record and nothing shown to the user.
    if (!submitted) {
      await deps.fail(claimed.id, 'Prompt was not delivered to the Claude CLI (nothing to send).');
      return false;
    }
    await deps.complete(claimed.id);
    return true;
  } catch (error) {
    if (!typingStarted && stopCovers()) {
      await markStopped();
      return false;
    }
    await deps.fail(claimed.id, error instanceof Error ? error.message : 'Unknown error');
    return false;
  }
}
