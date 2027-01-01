import React, { useEffect, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { getProviderIcon } from '@nimbalyst/runtime/ui/icons/ProviderIcons';
import type { AgentReadiness } from '../../../shared/agentReadiness';
import { agentReadinessSnapshotAtom } from '../../store/atoms/agentReadiness';
import { setProviderConfigAtom } from '../../store/atoms/appSettings';
import { openAICodexAuthVersionAtom } from '../../store/atoms/openAICodexAuth';
import { navigateToSettingsAtom } from '../../store/atoms/settingsNavigation';
import { setWindowModeAtom } from '../../store/atoms/windowMode';
import type { SettingsCategory } from '../Settings/SettingsSidebar';
import { AgentInstallButton } from './AgentInstallButton';
import { ClaudeSignInDialogHost } from './ClaudeSignInDialog';
import { useAgentSignIn, useRefreshReadinessOnFocus } from './agentReadinessActions';

const SURFACE = 'start_page';

/** Agents that are listed with an Enable button when detected but off (decision 7). */
const ENABLE_OFFERED: ReadonlySet<string> = new Set(['opencode', 'copilot-cli']);

/**
 * "Your agents": one row per installed agent with its readiness, a Sign in
 * button when it is known signed out, and an Enable button for a detected
 * OpenCode or Copilot that is off. An agent the app can download is listed with
 * an Install button. Other agents that are not installed sit behind
 * "More agents" (Settings > AI). No props: the start page and the first
 * Agent-mode screen mount it as-is.
 */
export function AgentReadinessPanel(): React.ReactElement {
  const snapshot = useAtomValue(agentReadinessSnapshotAtom);
  const navigateToSettings = useSetAtom(navigateToSettingsAtom);
  const setWindowMode = useSetAtom(setWindowModeAtom);

  useRefreshReadinessOnFocus();

  const openSettings = (category: SettingsCategory) => {
    navigateToSettings({ category, scope: 'application' });
    setWindowMode('settings');
  };

  const listed = (snapshot?.agents ?? []).filter((agent) => agent.installed || agent.install);

  return (
    <section className="agent-readiness-panel flex flex-col gap-1" aria-labelledby="agent-readiness-panel-title" data-testid="agent-readiness-panel">
      <h3 id="agent-readiness-panel-title" className="agent-readiness-panel-title m-0 mb-1 text-[12px] font-semibold uppercase tracking-[0.04em] text-nim-faint">
        Your agents
      </h3>
      {!snapshot ? (
        <p className="agent-readiness-panel-loading m-0 text-[13px] text-nim-faint" role="status">Checking which agents are installed...</p>
      ) : (
        <ul className="agent-readiness-panel-list m-0 flex list-none flex-col gap-1 p-0">
          {listed.map((agent) => (
            <AgentReadinessRow key={agent.id} agent={agent} />
          ))}
        </ul>
      )}
      <button
        type="button"
        className="agent-readiness-panel-more mt-1 self-start cursor-pointer border-none bg-transparent p-0 text-[13px] text-nim-primary hover:underline"
        onClick={() => openSettings('claude-code')}
        data-testid="agent-readiness-more-agents"
      >
        More agents
      </button>
      <ClaudeSignInDialogHost surface={SURFACE} />
    </section>
  );
}

function AgentReadinessRow({ agent }: { agent: AgentReadiness }): React.ReactElement {
  const signIn = useAgentSignIn(SURFACE);
  const setProviderConfig = useSetAtom(setProviderConfigAtom);
  const [busy, setBusy] = useState(false);
  const codexAuthVersion = useAtomValue(openAICodexAuthVersionAtom);
  const initialCodexAuthVersion = useRef(codexAuthVersion);
  useEffect(() => {
    if (codexAuthVersion !== initialCodexAuthVersion.current) setBusy(false);
  }, [codexAuthVersion]);

  const showEnable = !agent.enabled && ENABLE_OFFERED.has(agent.id);
  const needsSignIn = agent.enabled && agent.signedIn === false;
  const ready = agent.enabled && agent.signedIn === true;

  const handleSignIn = async () => {
    const waiting = await signIn(agent.id);
    if (waiting) setBusy(true);
  };

  const handleEnable = () => {
    setProviderConfig({ providerId: agent.id, config: { enabled: true } });
  };

  return (
    <li
      className="agent-readiness-row flex items-center gap-2.5 rounded-lg px-2 py-1.5"
      data-testid={`agent-readiness-row-${agent.id}`}
      data-signed-in={String(agent.signedIn)}
    >
      <span className="agent-readiness-row-icon flex h-6 w-6 shrink-0 items-center justify-center text-nim-muted" aria-hidden="true">
        {getProviderIcon(agent.id, { size: 16 })}
      </span>
      <span className="agent-readiness-row-text flex min-w-0 flex-1 flex-col">
        <span className="agent-readiness-row-label text-[13px] font-medium text-nim">{agent.label}</span>
        <span className="agent-readiness-row-detail truncate text-[12px] text-nim-faint">{agent.install?.error ?? agent.detail}</span>
      </span>
      <span className="agent-readiness-row-status flex shrink-0 items-center gap-2 text-[12px]" aria-live="polite">
        {agent.install ? (
          <AgentInstallButton
            agent={agent}
            className="agent-readiness-row-install cursor-pointer rounded-md border border-nim bg-nim-secondary px-2.5 py-1 text-[12px] font-medium text-nim hover:bg-nim-hover disabled:cursor-not-allowed disabled:opacity-60"
          />
        ) : showEnable ? (
          <>
            <span className="text-nim-faint">Off</span>
            <button
              type="button"
              className="agent-readiness-row-enable cursor-pointer rounded-md border border-nim bg-nim-secondary px-2.5 py-1 text-[12px] font-medium text-nim hover:bg-nim-hover"
              onClick={handleEnable}
              data-testid={`agent-readiness-enable-${agent.id}`}
            >
              Enable
            </button>
          </>
        ) : ready ? (
          <span className="agent-readiness-row-ready flex items-center gap-1.5 text-nim-success">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--nim-success)]" aria-hidden="true" />
            Ready
          </span>
        ) : needsSignIn ? (
          <>
            <span className="agent-readiness-row-needs-sign-in text-nim-warning">Needs sign-in</span>
            <button
              type="button"
              className="agent-readiness-row-sign-in cursor-pointer rounded-md border border-nim bg-nim-secondary px-2.5 py-1 text-[12px] font-medium text-nim hover:bg-nim-hover disabled:cursor-not-allowed disabled:opacity-60"
              onClick={() => { void handleSignIn(); }}
              disabled={busy}
              data-testid={`agent-readiness-sign-in-${agent.id}`}
            >
              {busy ? 'Waiting...' : 'Sign in'}
            </button>
          </>
        ) : !agent.enabled ? (
          <span className="text-nim-faint">Off</span>
        ) : (
          <span className="agent-readiness-row-unknown text-nim-faint">Sign-in is checked when you send</span>
        )}
      </span>
    </li>
  );
}
