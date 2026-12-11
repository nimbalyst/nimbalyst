/**
 * Providers whose sessions offer "Fork from here" on a user message (#2117).
 * Shared by the transcript host (to show the action) and the main process (to
 * refuse a fork it cannot make). Other providers keep "Branch conversation".
 */
export const FORK_FROM_MESSAGE_PROVIDERS: ReadonlySet<string> = new Set(['claude-code']);
