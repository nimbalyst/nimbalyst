import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { FloatingPortal } from '@floating-ui/react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { track } from '../../analytics/track';
import { permissionsChangedVersionAtom } from '../../store/atoms/permissions';
import { requestConfirmation } from '../../dialogs/requestConfirmation';
import { AGENT_READINESS_LABELS } from '../../../shared/agentReadiness';
import {
  DEFAULT_PROJECT_TRUST_CHOICE,
  PROJECT_TRUST_CHOICE_DESCRIPTIONS,
  PROJECT_TRUST_CHOICE_LABELS,
  getProjectTrustChoice,
  persistProjectTrustChoice,
  type ProjectTrustChoice,
} from './projectTrustChoices';
import {
  ambientTrustNoticeKind,
  reevaluateHeldTrustRequest,
  trustGateRequestAtom,
  trustSendSignalAtom,
  type RendererTrustState,
  type TrustNoticeKind,
} from './trustGate';

interface ProjectTrustNoticeProps {
  workspacePath: string | null;
  onOpenSettings?: () => void;
  /** Open the four choices (TrustIndicator's "change"). */
  forceShow?: boolean;
  /** Called when the forced choices dialog closes. */
  onDismiss?: () => void;
}

const PROJECT_TRUST_CHOICES: ProjectTrustChoice[] = [
  'agent-verified',
  'allow-everything',
  'allow-edits-only',
  'ask-every-time',
];

const EXTRA_AGENT_LABELS: Record<string, string> = {
  'claude-code-cli': 'Claude Code CLI',
  'openai-codex-acp': 'OpenAI Codex (ACP)',
};

function agentLabel(provider: string): string {
  return (AGENT_READINESS_LABELS as Record<string, string>)[provider]
    ?? EXTRA_AGENT_LABELS[provider]
    ?? provider.replace(/-agent$/, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Trust without a modal (plan section 4). Replaces the trust dialog that used
 * to open on every new project:
 *
 * - On open, main applies Agent-verified to a never-configured folder without
 *   its own configuration (trustSource 'default') and this shows a notice at
 *   the top right of the window until it is dismissed or a message is sent.
 * - A never-configured folder that has its own MCP servers or Claude settings
 *   gets no default; the notice asks for one click, and a message sent first
 *   is held (draft kept) until the click.
 * - An agent without a checker, on default-sourced trust, is held for one
 *   click before its turn.
 * - "Change" and "Choose..." open the four choices with Cancel and Save.
 *
 * A folder the user configured, including one they untrusted, shows nothing
 * and behaves exactly as before.
 */
export const ProjectTrustNotice: React.FC<ProjectTrustNoticeProps> = ({
  workspacePath,
  onOpenSettings,
  forceShow = false,
  onDismiss,
}) => {
  const [ambientKind, setAmbientKind] = useState<TrustNoticeKind | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const gateRequest = useAtomValue(trustGateRequestAtom);
  const sendSignal = useAtomValue(trustSendSignalAtom);
  const permissionsVersion = useAtomValue(permissionsChangedVersionAtom);
  const forcedRef = useRef(false);

  const heldRequest = gateRequest && gateRequest.workspacePath === workspacePath ? gateRequest : null;
  const activeKind: TrustNoticeKind | null = heldRequest ? heldRequest.kind : ambientKind;

  // On open: apply the automatic default where it is real; otherwise decide
  // whether this folder needs a click.
  useEffect(() => {
    setAmbientKind(null);
    setDialogOpen(false);
    if (!workspacePath) return;
    let cancelled = false;
    window.electronAPI
      .invoke('permissions:applyDefaultTrust', workspacePath)
      .then((result: { outcome: string; state: RendererTrustState }) => {
        if (cancelled || !result) return;
        // From the record, not the outcome: only the first call ever says
        // 'applied', and StrictMode or a remount discards that one (P1).
        setAmbientKind(ambientTrustNoticeKind(result.state));
      })
      .catch((error: unknown) => {
        console.error('[ProjectTrustNotice] Failed to apply default trust:', error);
      });
    return () => {
      cancelled = true;
    };
  }, [workspacePath]);

  // "Default applied" steps aside once a message is sent.
  const initialSendSignal = useRef(sendSignal);
  useEffect(() => {
    if (sendSignal === initialSendSignal.current) return;
    setAmbientKind((kind) => (kind === 'default_applied' ? null : kind));
  }, [sendSignal]);

  // A choice made anywhere (the choices dialog including "Don't trust",
  // settings, the trust indicator, another window) clears a pending "needs a
  // click" notice and releases a held send under that choice (review V1-4).
  const initialPermissionsVersion = useRef(permissionsVersion);
  useEffect(() => {
    if (permissionsVersion === initialPermissionsVersion.current || !workspacePath) return;
    void reevaluateHeldTrustRequest();
    let cancelled = false;
    window.electronAPI
      .invoke('permissions:getTrustState', workspacePath)
      .then((state: RendererTrustState) => {
        if (cancelled || !state) return;
        const derived = ambientTrustNoticeKind(state);
        setAmbientKind((kind) => {
          // A dismissed or sent-past default notice (here or in another
          // window) and a choice made anywhere both retire the notice.
          if (kind === 'default_applied') return derived === 'default_applied' ? kind : null;
          if (kind === 'needs_click') return derived === 'needs_click' ? kind : null;
          return kind;
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [permissionsVersion, workspacePath]);

  // TrustIndicator's "change" opens the choices.
  useEffect(() => {
    if (forceShow && workspacePath) {
      forcedRef.current = true;
      setDialogOpen(true);
    }
  }, [forceShow, workspacePath]);

  // trust_notice_shown, once per appearance of a kind.
  const shownKindRef = useRef<TrustNoticeKind | null>(null);
  useEffect(() => {
    if (activeKind && activeKind !== shownKindRef.current) {
      track('trust_notice_shown', { kind: activeKind });
    }
    shownKindRef.current = activeKind;
  }, [activeKind]);

  const closeDialog = useCallback(() => {
    setDialogOpen(false);
    if (forcedRef.current) {
      forcedRef.current = false;
      onDismiss?.();
    }
  }, [onDismiss]);

  const confirmAgentVerified = useCallback(async () => {
    if (!workspacePath || !activeKind || busy) return;
    setBusy(true);
    try {
      await persistProjectTrustChoice((channel, path, value) => window.electronAPI.invoke(channel, path, value), workspacePath, 'agent-verified');
      track('trust_notice_confirmed', { kind: activeKind });
      setAmbientKind(null);
      heldRequest?.resolve(true);
    } catch (error) {
      console.error('[ProjectTrustNotice] Failed to save trust:', error);
    } finally {
      setBusy(false);
    }
  }, [workspacePath, activeKind, busy, heldRequest]);

  const openChoices = useCallback(() => {
    if (activeKind) track('trust_notice_change_clicked', { kind: activeKind });
    setDialogOpen(true);
  }, [activeKind]);

  const dismissNotice = useCallback(() => {
    if (activeKind) track('trust_notice_dismissed', { kind: activeKind });
    if (activeKind === 'default_applied' && workspacePath) {
      // Recorded with the trust record so it survives remounts and reloads.
      void Promise.resolve(window.electronAPI.invoke('permissions:markDefaultTrustNoticeHandled', workspacePath)).catch((error: unknown) => {
        console.error('[ProjectTrustNotice] Failed to record the notice as dismissed:', error);
      });
    }
    setAmbientKind(null);
    heldRequest?.resolve(false);
  }, [activeKind, heldRequest, workspacePath]);

  const handleSaved = useCallback(() => {
    setAmbientKind(null);
    heldRequest?.resolve(true);
    closeDialog();
  }, [heldRequest, closeDialog]);

  if (!workspacePath) return null;

  return (
    <>
      {activeKind && !dialogOpen && (
        <TrustNoticeBar
          kind={activeKind}
          heldSend={!!heldRequest}
          agentName={heldRequest?.kind === 'unchecked_agent' ? agentLabel(heldRequest.provider) : undefined}
          busy={busy}
          onConfirm={confirmAgentVerified}
          onChoose={openChoices}
          onDismiss={dismissNotice}
        />
      )}
      {dialogOpen && (
        <TrustChoicesDialog
          workspacePath={workspacePath}
          isChangingMode={forcedRef.current || activeKind === 'default_applied'}
          onCancel={closeDialog}
          onSaved={handleSaved}
          onOpenSettings={onOpenSettings ? () => { closeDialog(); onOpenSettings(); } : undefined}
        />
      )}
    </>
  );
};

function TrustNoticeBar({
  kind,
  heldSend,
  agentName,
  busy,
  onConfirm,
  onChoose,
  onDismiss,
}: {
  kind: TrustNoticeKind;
  heldSend: boolean;
  agentName?: string;
  busy: boolean;
  onConfirm: () => void;
  onChoose: () => void;
  onDismiss: () => void;
}): React.ReactElement {
  let text: React.ReactNode;
  let primary: string | null = null;
  let secondary = 'Choose...';
  if (kind === 'default_applied') {
    text = <><strong className="font-semibold text-nim">Agent-verified:</strong> Claude Agent and Codex check actions before they run.</>;
    secondary = 'Change';
  } else if (kind === 'needs_click') {
    text = <>This folder has its own MCP servers or hooks. Choose how agents may work here{heldSend ? '; your message sends after you choose' : ''}.</>;
    primary = 'Use Agent-verified';
  } else {
    text = <>{agentName ?? 'This agent'} runs actions in this project without checks{heldSend ? '. Your message sends after you allow it' : ''}.</>;
    primary = 'Allow';
  }

  // Portaled to <body> and, while a send is held, stacked above the launch
  // popup's backdrop (z 900, portaled later in DOM order) and popup (z 901):
  // otherwise the click that releases a send from the popup lands on the
  // backdrop and closes the popup instead (review V1-5).
  //
  // Top right, where error toasts go. Not along the bottom: the composer is at
  // the bottom centre in Agent mode and the bottom right in Files mode, and a
  // notice there covers the box a new user is about to type in.
  return (
    <FloatingPortal>
    <div
      className={`project-trust-notice fixed top-12 right-5 ${heldSend ? 'z-[950]' : 'z-[900]'} flex w-[min(480px,calc(100%_-_40px))] items-center gap-3 rounded-lg border border-nim bg-nim px-3.5 py-2.5 text-[13px] text-nim-muted shadow-[0_8px_24px_rgba(0,0,0,0.25)]`}
      role="status"
      aria-live="polite"
      data-testid="project-trust-notice"
      data-kind={kind}
    >
      <MaterialSymbol icon={kind === 'default_applied' ? 'verified_user' : 'shield'} size={18} className="shrink-0 text-nim-primary" />
      <span className="project-trust-notice-text min-w-0 flex-1 leading-[1.4]">{text}</span>
      <span className="project-trust-notice-actions flex shrink-0 items-center gap-2">
        {primary && (
          <button
            type="button"
            className="project-trust-notice-confirm cursor-pointer rounded-md border-none bg-nim-primary px-3 py-1.5 text-[12.5px] font-medium text-nim-on-primary hover:bg-nim-primary-hover disabled:cursor-not-allowed disabled:opacity-70"
            onClick={onConfirm}
            disabled={busy}
            data-testid="project-trust-notice-confirm"
          >
            {primary}
          </button>
        )}
        <button
          type="button"
          className="project-trust-notice-choose cursor-pointer rounded-md border border-nim bg-transparent px-3 py-1.5 text-[12.5px] font-medium text-nim hover:bg-nim-hover"
          onClick={onChoose}
          data-testid="project-trust-notice-choose"
        >
          {secondary}
        </button>
        <button
          type="button"
          className="project-trust-notice-dismiss flex cursor-pointer items-center rounded border-none bg-transparent p-1 text-nim-faint hover:text-nim"
          onClick={onDismiss}
          aria-label="Dismiss"
          data-testid="project-trust-notice-dismiss"
        >
          <MaterialSymbol icon="close" size={16} />
        </button>
      </span>
    </div>
    </FloatingPortal>
  );
}

function TrustChoicesDialog({
  workspacePath,
  isChangingMode,
  onCancel,
  onSaved,
  onOpenSettings,
}: {
  workspacePath: string;
  isChangingMode: boolean;
  onCancel: () => void;
  onSaved: () => void;
  onOpenSettings?: () => void;
}): React.ReactElement {
  const [selectedChoice, setSelectedChoice] = useState<ProjectTrustChoice>(DEFAULT_PROJECT_TRUST_CHOICE);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const titleId = useId();
  const projectName = workspacePath.split(/[\\/]/).pop() || 'this project';

  useEffect(() => {
    let cancelled = false;
    window.electronAPI
      .invoke('permissions:getTrustState', workspacePath)
      .then((state: RendererTrustState) => {
        if (!cancelled && state?.permissionMode) {
          setSelectedChoice(getProjectTrustChoice(state.permissionMode, state.allowAllUsesClassifier === true));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [workspacePath]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  const handleSave = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      const settings = await persistProjectTrustChoice((channel, path, value) => window.electronAPI.invoke(channel, path, value), workspacePath, selectedChoice);
      track('trust_dialog_saved', {
        permissionMode: settings.permissionMode,
        isChangingMode,
        allowAllUsesClassifier: settings.allowAllUsesClassifier,
      });
      onSaved();
    } catch (error) {
      console.error('[ProjectTrustNotice] Failed to save trust:', error);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDontTrust = async () => {
    if (isSubmitting) return;
    const confirmed = await requestConfirmation({
      title: 'Stop trusting project',
      message: `Stop trusting "${projectName}"?\n\nThe AI agent won't run any tools in this workspace until you trust it again.`,
      confirmLabel: 'Stop trusting',
      destructive: true,
    });
    if (!confirmed) return;
    setIsSubmitting(true);
    try {
      await window.electronAPI.invoke('permissions:revokeWorkspaceTrust', workspacePath);
      track('permission_setting_changed', { action: 'revoke_trust', source: 'trust_toast' });
      // An explicit "Don't trust" is a choice: a held send goes out under it
      // (the agent behaves as in any untrusted project) and the draft is kept
      // if anything stops it. The broadcast does this too; this is not racing it.
      await reevaluateHeldTrustRequest();
      onCancel();
    } catch (error) {
      console.error('[ProjectTrustNotice] Failed to revoke trust:', error);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="project-trust-toast-overlay nim-overlay">
      <div
        className="project-trust-toast w-[calc(100%_-_32px)] max-w-[520px] rounded-xl border border-nim bg-nim p-6 shadow-[0_16px_48px_rgba(0,0,0,0.3)]"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="project-trust-choices"
      >
        <h2 id={titleId} className="project-trust-toast-title m-0 mb-1 text-[17px] font-semibold text-nim">
          How agents work in "{projectName}"
        </h2>
        <p className="project-trust-toast-subtitle m-0 mb-4 text-[13px] leading-[1.45] text-nim-muted">
          You can change this anytime in the project's settings.
        </p>
        <div className="project-trust-toast-options mb-4 flex flex-col gap-2" role="radiogroup" aria-labelledby={titleId}>
          {PROJECT_TRUST_CHOICES.map((choice) => {
            const isSelected = selectedChoice === choice;
            return (
              <label
                key={choice}
                className={`project-trust-toast-option flex cursor-pointer items-start gap-3 rounded-[10px] border px-3.5 py-2.5 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--nim-primary)] ${
                  isSelected
                    ? 'project-trust-toast-option--selected border-[var(--nim-primary)] bg-[color-mix(in_srgb,var(--nim-primary)_8%,transparent)]'
                    : 'border-nim bg-nim-secondary hover:bg-nim-hover'
                }`}
              >
                <input
                  type="radio"
                  name="projectTrustChoice"
                  value={choice}
                  checked={isSelected}
                  onChange={() => setSelectedChoice(choice)}
                  disabled={isSubmitting}
                  className="mt-1"
                />
                <span className="project-trust-toast-option-body min-w-0 flex-1">
                  <span className="project-trust-toast-option-title block text-sm font-semibold text-nim">
                    {PROJECT_TRUST_CHOICE_LABELS[choice]}
                  </span>
                  <span className="project-trust-toast-option-description block text-[12.5px] leading-[1.45] text-nim-muted">
                    {PROJECT_TRUST_CHOICE_DESCRIPTIONS[choice]}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        <p className="project-trust-toast-footnote m-0 mb-5 text-xs leading-[1.5] text-nim-faint">
          Agents can run this project's code. If you don't recognize where this project came from,{' '}
          <button
            type="button"
            className="project-trust-toast-revoke-link cursor-pointer border-none bg-transparent p-0 font-inherit text-nim-muted underline disabled:cursor-not-allowed disabled:opacity-50"
            onClick={handleDontTrust}
            disabled={isSubmitting}
          >
            don't trust it
          </button>
          .
        </p>
        <div className="project-trust-toast-footer flex items-center justify-between">
          {onOpenSettings ? (
            <button
              type="button"
              className="project-trust-toast-settings-link cursor-pointer rounded border-none bg-transparent px-0.5 py-1 text-[13px] text-nim-faint hover:underline"
              onClick={onOpenSettings}
            >
              Advanced settings
            </button>
          ) : <span />}
          <div className="project-trust-toast-actions flex gap-2">
            <button
              type="button"
              className="project-trust-toast-cancel cursor-pointer rounded-[7px] border border-nim bg-transparent px-4 py-2 text-[13.5px] font-medium text-nim-muted disabled:cursor-not-allowed disabled:opacity-50"
              onClick={onCancel}
              disabled={isSubmitting}
            >
              Cancel
            </button>
            <button
              type="button"
              className="project-trust-toast-save cursor-pointer rounded-[7px] border-none bg-nim-primary px-4 py-2 text-[13.5px] font-medium text-nim-on-primary hover:bg-nim-primary-hover disabled:cursor-not-allowed disabled:opacity-70"
              onClick={() => { void handleSave(); }}
              disabled={isSubmitting}
              data-testid="project-trust-choices-save"
            >
              {isSubmitting ? 'Saving...' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
