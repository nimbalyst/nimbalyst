/**
 * Built-in actions for the composer's Actions menu.
 *
 * These are generated, not read from `ai-actions.md`, so a cross-agent review
 * is available without writing that file. Each is an ordinary `ActionPrompt`:
 * the menu and the new-session launcher treat it like a user action.
 */
import { DEFAULT_MODELS } from '@nimbalyst/runtime/ai/modelConstants';
import type { AgentReadinessSnapshot } from '../../../shared/agentReadiness';
import type { ActionPrompt } from './actionPrompts';
import { readinessIdForProvider } from './agentReadiness';

/**
 * Plain text rather than a slash command, so it works in agents that have none.
 * The launcher appends the originating-session reference after it.
 */
export const BUILTIN_REVIEW_PROMPT =
  'Review the work in the originating session referenced below. Read that session first, then review it as an independent second reader: correctness, edge cases, regression risk, and anything it may have missed. Report findings ranked by severity with file and line. Do not change any files.';

/** A user action's id is a kebab-case slug of its heading, so it never contains a colon. */
const BUILTIN_ID_PREFIX = 'builtin:';

export function isBuiltinAction(action: Pick<ActionPrompt, 'id'>): boolean {
  return action.id.startsWith(BUILTIN_ID_PREFIX);
}

export interface BuiltinActionsInput {
  /** Null until the first readiness answer arrives. */
  readiness: AgentReadinessSnapshot | null;
  /** The provider the session runs on; its agent is not offered as a reviewer. */
  sessionProvider: string | null | undefined;
  /** A session with no messages has nothing to review. */
  sessionHasMessages: boolean;
  /** Actions from `ai-actions.md`. One with the same heading replaces a built-in. */
  userActions: readonly ActionPrompt[];
  /** The user's choice in the menu to show or hide built-ins. */
  show: boolean;
}

/**
 * One "Review with <agent>" per agent that could take a first message, other
 * than the session's own. A sign-in state of `unknown` counts as usable, the
 * same rule every readiness surface follows. Someone with one usable agent
 * gets none.
 */
export function buildBuiltinActions(input: BuiltinActionsInput): ActionPrompt[] {
  const { readiness, sessionProvider, sessionHasMessages, userActions, show } = input;
  if (!show || !sessionHasMessages || !readiness) return [];

  const ownAgent = readinessIdForProvider(sessionProvider);
  const userHeadings = new Set(userActions.map((action) => action.label.trim().toLowerCase()));
  const defaultModels = DEFAULT_MODELS as Readonly<Record<string, string | undefined>>;

  const actions: ActionPrompt[] = [];
  for (const agent of readiness.agents) {
    if (agent.id === ownAgent) continue;
    if (!agent.installed || !agent.enabled || agent.signedIn === false) continue;
    const model = defaultModels[agent.id];
    if (!model) continue;
    const label = `Review with ${agent.label}`;
    if (userHeadings.has(label.toLowerCase())) continue;
    actions.push({
      id: `${BUILTIN_ID_PREFIX}review:${agent.id}`,
      label,
      body: BUILTIN_REVIEW_PROMPT,
      config: { launch: 'new-session', model, foreground: false, autoSubmit: true, worktree: false },
    });
  }
  return actions;
}
