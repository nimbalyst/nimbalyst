import React, { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { AGENT_READINESS_LABELS, isAgentKnownSignedOut } from '../../../shared/agentReadiness';
import {
  FIRST_SESSION_FALLBACK_MODELS,
  agentReadinessByIdAtom,
  otherReadyAgents,
  providerOfModel,
  readinessIdForProvider,
} from '../../store/atoms/agentReadiness';
import { firstSessionAgentSwitchAtom } from '../../store/atoms/appSettings';
import { track } from '../../analytics/track';
import { AgentInstallButton } from './AgentInstallButton';
import { ClaudeSignInDialogHost } from './ClaudeSignInDialog';
import { useAgentSignIn, useRefreshReadinessOnFocus } from './agentReadinessActions';

const PRIMARY_BUTTON = 'cursor-pointer rounded-md border border-[var(--nim-warning)] bg-transparent px-2.5 py-1 text-[12px] font-medium text-nim-warning disabled:cursor-not-allowed disabled:opacity-60';

interface AgentReadinessStripProps {
  /** The model selected for the composer (provider-qualified id). */
  model: string | null | undefined;
  /** Analytics surface: 'agent_session', 'files_chat'. */
  surface: string;
  /**
   * Switch the composer to another model. Omit when the agent can no longer
   * be changed (a session that has started), and "Use X instead" is hidden.
   */
  onSwitchModel?: (modelId: string) => void;
}

/**
 * Strip above the composer, shown only when the selected agent still has to be
 * downloaded or is known to be signed out: the reason, Install or Sign in, and "Use Codex instead" when another
 * enabled agent is known Ready. Hidden when sign-in is unknown. Also carries
 * the first-session line when a new user's session was started on another
 * agent because Claude is signed out.
 */
export function AgentReadinessStrip({ model, surface, onSwitchModel }: AgentReadinessStripProps): React.ReactElement | null {
  const readiness = useAtomValue(agentReadinessByIdAtom);
  const firstSessionSwitch = useAtomValue(firstSessionAgentSwitchAtom);
  const signIn = useAgentSignIn(surface);
  const [waiting, setWaiting] = useState(false);
  useRefreshReadinessOnFocus();

  const agentId = readinessIdForProvider(providerOfModel(model));
  const agent = agentId ? readiness[agentId] : undefined;
  const signedOut = isAgentKnownSignedOut(agent) && agent?.enabled !== false;
  const blocked = signedOut || !!agent?.install;
  const showFirstSessionLine = !blocked && !!firstSessionSwitch && model === firstSessionSwitch.model;

  useEffect(() => {
    if (!signedOut) setWaiting(false);
  }, [signedOut]);

  useEffect(() => {
    if (!showFirstSessionLine || !firstSessionSwitch) return;
    reportFirstSessionSwitch(firstSessionSwitch.from, firstSessionSwitch.to);
  }, [showFirstSessionLine, firstSessionSwitch]);

  if (showFirstSessionLine && firstSessionSwitch) {
    return (
      <div className="agent-readiness-strip agent-readiness-strip--switched flex items-center gap-2 border-t border-nim bg-nim-secondary px-3 py-1.5 text-[12px] text-nim-muted" role="status" data-testid="first-session-agent-notice">
        <MaterialSymbol icon="info" size={14} />
        <span className="min-w-0 flex-1">
          Using {AGENT_READINESS_LABELS[firstSessionSwitch.to]} because {AGENT_READINESS_LABELS[firstSessionSwitch.from]} is not signed in.{' '}
          <button
            type="button"
            className="cursor-pointer border-none bg-transparent p-0 text-[12px] text-nim-primary hover:underline"
            onClick={() => { void signIn(firstSessionSwitch.from); }}
          >
            Sign in to Claude
          </button>
        </span>
        <ClaudeSignInDialogHost surface={surface} />
      </div>
    );
  }

  if (!blocked || !agent || !agentId) return <ClaudeSignInDialogHost surface={surface} />;

  const alternative = onSwitchModel
    ? otherReadyAgents(readiness, agentId).find((candidate) => FIRST_SESSION_FALLBACK_MODELS[candidate.id])
    : undefined;
  const alternativeModel = alternative ? FIRST_SESSION_FALLBACK_MODELS[alternative.id] : undefined;

  return (
    <div
      className="agent-readiness-strip flex items-center justify-between gap-2.5 border-y border-[color-mix(in_srgb,var(--nim-warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--nim-warning)_10%,transparent)] px-3 py-2 text-[12.5px] text-nim"
      role="status"
      data-testid="agent-readiness-strip"
      data-agent={agentId}
    >
      <span className="agent-readiness-strip-info flex min-w-0 items-center gap-2">
        <MaterialSymbol icon="warning" size={16} className="shrink-0 text-nim-warning" />
        <span className="min-w-0">{agent.install ? agent.install.error ?? `${agent.label} is not installed.` : `${agent.label} is not signed in.`}</span>
      </span>
      <span className="agent-readiness-strip-actions flex shrink-0 items-center gap-2">
        {agent.install ? (
          <AgentInstallButton agent={agent} className={PRIMARY_BUTTON} />
        ) : (
          <button
            type="button"
            className={PRIMARY_BUTTON}
            onClick={async () => { if (await signIn(agentId)) setWaiting(true); }}
            disabled={waiting}
            data-testid="agent-readiness-strip-sign-in"
          >
            {waiting ? 'Waiting...' : 'Sign in'}
          </button>
        )}
        {alternative && alternativeModel && onSwitchModel && (
          <button
            type="button"
            className="cursor-pointer rounded-md border border-nim bg-nim-secondary px-2.5 py-1 text-[12px] font-medium text-nim hover:bg-nim-hover"
            onClick={() => onSwitchModel(alternativeModel)}
            data-testid="agent-readiness-strip-use-other"
          >
            Use {shortAgentName(alternative.label)} instead
          </button>
        )}
      </span>
      <ClaudeSignInDialogHost surface={surface} />
    </div>
  );
}

function shortAgentName(label: string): string {
  return label.replace(/^OpenAI /, '');
}

const FIRST_SESSION_SWITCH_REPORTED_KEY = 'nimbalyst.firstSessionAgentSwitchReported';

/** `first_session_agent_switched` fires once per install, the first time the switched session is shown. */
function reportFirstSessionSwitch(from: string, to: string): void {
  try {
    if (window.localStorage.getItem(FIRST_SESSION_SWITCH_REPORTED_KEY)) return;
    window.localStorage.setItem(FIRST_SESSION_SWITCH_REPORTED_KEY, '1');
  } catch {
    return;
  }
  track('first_session_agent_switched', { from, to });
}
