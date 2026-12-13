/**
 * First-run setup completes when the first project window mounts. Several
 * windows can mount at once (a forced new window, Finder plus the start page),
 * each with its own renderer, so the "has this install finished setup?" check
 * and the write that marks it finished must be one step in the main process.
 * Exactly one caller wins and reports `onboarding_completed`.
 */

export interface FirstRunCompletionRequest {
  developerMode: boolean;
  /** Bare category or `category:detail`; null when the question was skipped. */
  referralSource: string | null;
}

export interface FirstRunCompletionStore {
  isCompleted(): boolean;
  setDeveloperMode(enabled: boolean): void;
  markCompleted(referralSource: string | undefined): void;
}

export interface FirstRunCompletionClaim {
  /** True for the one caller that completed setup; only it sends the event. */
  claimed: boolean;
  /** Developer mode before this claim, so the caller can tell whether it changed. */
  previousDeveloperMode?: boolean;
}

/**
 * Synchronous on purpose: with no await between the read and the writes, no
 * other IPC call can interleave. Developer mode is written before the
 * completion flag, so a failed write leaves setup pending and the next project
 * window retries; the install is never marked complete without its event.
 */
export function claimFirstRunCompletion(
  request: FirstRunCompletionRequest,
  store: FirstRunCompletionStore & { isDeveloperMode(): boolean },
): FirstRunCompletionClaim {
  if (typeof request?.developerMode !== 'boolean') {
    throw new Error('onboarding:claim-first-run-completion requires developerMode');
  }
  if (store.isCompleted()) return { claimed: false };
  const previousDeveloperMode = store.isDeveloperMode();
  store.setDeveloperMode(request.developerMode);
  store.markCompleted(request.referralSource || undefined);
  return { claimed: true, previousDeveloperMode };
}
