import { captureOnboardingCompletion, DEFAULT_DEVELOPER_MODE } from './onboardingAnalytics';

/** The first-run setup on the start page: both answers are optional. */
export interface OnboardingData {
  developerMode: boolean;
  /** Bare category or `category:detail` ("search:markdown editor"); null when unanswered. */
  referralSource: string | null;
}

/**
 * The start page keeps the user's answers here until the first project opens.
 * The start page window becomes that project's window by reloading, and other
 * open paths (Finder, the CLI) create a new window, so the answers must outlive
 * the renderer that collected them. Same origin for every app window.
 */
export const ONBOARDING_SETUP_DRAFT_KEY = 'nimbalyst:first-run-setup';

export function readOnboardingSetupDraft(storage: Pick<Storage, 'getItem'> = window.localStorage): OnboardingData {
  try {
    const raw = storage.getItem(ONBOARDING_SETUP_DRAFT_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return {
      developerMode: typeof parsed?.developerMode === 'boolean' ? parsed.developerMode : DEFAULT_DEVELOPER_MODE,
      referralSource: typeof parsed?.referralSource === 'string' && parsed.referralSource ? parsed.referralSource : null,
    };
  } catch {
    return { developerMode: DEFAULT_DEVELOPER_MODE, referralSource: null };
  }
}

export function saveOnboardingSetupDraft(
  draft: OnboardingData,
  storage: Pick<Storage, 'setItem'> = window.localStorage,
): void {
  try {
    storage.setItem(ONBOARDING_SETUP_DRAFT_KEY, JSON.stringify(draft));
  } catch (error) {
    console.error('[onboarding] Failed to save setup draft:', error);
  }
}

/**
 * Saves the answers and marks setup complete in one main-process step. Only the
 * window that wins that claim reports `onboarding_completed`, so two project
 * windows mounting together count once. Returns whether this caller won.
 */
export async function persistOnboardingCompletion(data: OnboardingData): Promise<boolean> {
  const claim = (await window.electronAPI.invoke('onboarding:claim-first-run-completion', {
    developerMode: data.developerMode,
    referralSource: data.referralSource,
  })) as { claimed?: boolean } | null;
  if (!claim?.claimed) return false;

  // Reported here rather than at the call sites so a new completion path cannot
  // silently skip it.
  captureOnboardingCompletion(data);
  return true;
}

let completionInFlight: Promise<OnboardingData | null> | null = null;

/**
 * Called when a project window mounts. If this install has not finished
 * first-run setup, the first project has just opened: save the start page's
 * answers (or the defaults, for a project opened from Finder or the CLI) and
 * report `onboarding_completed`. Returns the saved answers, or null when setup
 * was already complete (in this window or another).
 */
export function completeFirstRunSetupIfPending(): Promise<OnboardingData | null> {
  if (completionInFlight) return completionInFlight;
  completionInFlight = (async () => {
    const state = (await window.electronAPI.invoke('onboarding:get')) as { unifiedOnboardingCompleted?: boolean } | null;
    if (state?.unifiedOnboardingCompleted) return null;
    const data = readOnboardingSetupDraft();
    // Another window may have completed setup since the read above; the claim
    // decides, atomically, in the main process.
    if (!(await persistOnboardingCompletion(data))) return null;
    try {
      window.localStorage.removeItem(ONBOARDING_SETUP_DRAFT_KEY);
    } catch {
      // The draft is ignored once setup is complete.
    }
    return data;
  })().finally(() => {
    completionInFlight = null;
  });
  return completionInFlight;
}
