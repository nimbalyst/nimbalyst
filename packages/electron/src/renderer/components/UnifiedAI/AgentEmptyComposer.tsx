import React, { useCallback, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import type { ChatAttachment } from '@nimbalyst/runtime/ai/server/types';
import { ModelIdentifier } from '@nimbalyst/runtime/ai/server/types';
import { DEFAULT_EFFORT_LEVEL, resolveDefaultEffortForModel } from '@nimbalyst/runtime/ai/server/effortLevels';
import { AIInput, type AIInputRef } from './AIInput';
import { launchSessionPrompt } from './SessionLaunchPopup';
import { expandSessionMentions } from './sessionMentions';
import { AgentReadinessStrip } from '../AgentReadiness/AgentReadinessStrip';
import { sendThroughTrustGate } from '../ProjectTrustToast/trustGate';
import { createNewSessionActionAtom } from '../../store/actions/sessionHistoryActions';
import {
  defaultAgentModelAtom,
  defaultThinkingModeAtom,
  effortDefaultsAtom,
  setAgentModeSettingsAtom,
} from '../../store/atoms/appSettings';
import { sessionRegistryAtom } from '../../store/atoms/sessions';
import { errorNotificationService } from '../../services/ErrorNotificationService';
import { trackSendWallEvent } from '../../utils/sendWallAnalytics';
import { bucketPromptLength, toStableAnalyticsCategory } from '../../../shared/analytics/sendOutcomes';

/** Starter prompts. They fill the composer; neither sends by itself. */
export const AGENT_STARTER_PROMPTS = [
  {
    id: 'summarize',
    label: 'Summarize this project',
    text: 'Summarize this project: what it does, how it is organized, and where to start.',
  },
  {
    id: 'plan',
    label: 'Draft a plan for...',
    text: 'Draft a plan for ',
  },
] as const;

/**
 * Apply a starter prompt to the draft. Pure so the "fills, never sends" rule
 * is testable: the result is only ever a new draft value and the caret
 * position (the end of the text, so "Draft a plan for " can be finished).
 */
export function applyStarterPrompt(starterId: string): { value: string; caret: number } | null {
  const starter = AGENT_STARTER_PROMPTS.find((candidate) => candidate.id === starterId);
  if (!starter) return null;
  return { value: starter.text, caret: starter.text.length };
}

interface AgentEmptyComposerProps {
  workspacePath: string;
}

/**
 * The first Agent-mode screen: a composer in the main area instead of a
 * "New Session" button. Sending creates the session and starts its first
 * turn; the readiness strip appears above the input when the selected agent
 * is known signed out.
 */
export function AgentEmptyComposer({ workspacePath }: AgentEmptyComposerProps): React.ReactElement {
  const defaultModel = useAtomValue(defaultAgentModelAtom);
  const defaultThinkingMode = useAtomValue(defaultThinkingModeAtom);
  const effortDefaults = useAtomValue(effortDefaultsAtom);
  const sessionRegistry = useAtomValue(sessionRegistryAtom);
  const setAgentModeSettings = useSetAtom(setAgentModeSettingsAtom);
  const createNewSession = useSetAtom(createNewSessionActionAtom);
  const [value, setValue] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [model, setModel] = useState<string | null>(null);
  const [mode, setMode] = useState<'agent' | 'planning'>('agent');
  const [pendingSessionId] = useState(() => crypto.randomUUID());
  const [usedStarter, setUsedStarter] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<AIInputRef>(null);

  // Starter prompts only while the project has no sessions at all.
  const showStarters = sessionRegistry.size === 0;
  const selectedModel = model ?? defaultModel;
  const provider = (selectedModel ? ModelIdentifier.tryParse(selectedModel)?.provider : null) ?? 'claude-code';

  const handleModelChange = useCallback((next: string) => {
    setModel(next);
    setAgentModeSettings({ defaultModel: next });
  }, [setAgentModeSettings]);

  const handleStarter = (starterId: string) => {
    const applied = applyStarterPrompt(starterId);
    if (!applied) return;
    setValue(applied.value);
    setUsedStarter(true);
    requestAnimationFrame(() => {
      const textarea = inputRef.current?.textarea;
      inputRef.current?.focus();
      textarea?.setSelectionRange(applied.caret, applied.caret);
    });
  };

  // The composer as it is now. A send held by the trust gate re-reads this
  // when it is released, so edits made while the notice waited are what go.
  const latestRef = useRef({ value, attachments, selectedModel, mode, provider });
  latestRef.current = { value, attachments, selectedModel, mode, provider };
  const sendInFlightRef = useRef(false);

  const handleSend = useCallback(async () => {
    const atPress = latestRef.current;
    const pressProvider = toStableAnalyticsCategory(atPress.provider);
    trackSendWallEvent('ai_message_submit_attempted', {
      surface: 'agent_empty_composer',
      provider: pressProvider,
      promptLengthBucket: bucketPromptLength(atPress.value.trim().length),
      isFirstMessageInSession: true,
      sessionMode: toStableAnalyticsCategory(atPress.mode),
    });
    if (sendInFlightRef.current) return;
    if (!atPress.value.trim()) {
      trackSendWallEvent('ai_send_blocked', { surface: 'agent_empty_composer', reason: 'empty_draft', provider: pressProvider });
      return;
    }
    if (!atPress.selectedModel) {
      trackSendWallEvent('ai_send_blocked', { surface: 'agent_empty_composer', reason: 'no_session_data', provider: pressProvider });
      return;
    }

    const outcome = await sendThroughTrustGate({
      workspacePath,
      inFlight: sendInFlightRef,
      read: () => {
        const now = latestRef.current;
        if (!now.value.trim() || !now.selectedModel) return null;
        return { ...now, selectedModel: now.selectedModel };
      },
      send: async (snapshot) => {
        const blocked = (reason: 'slash_command_only') =>
          trackSendWallEvent('ai_send_blocked', { surface: 'agent_empty_composer', reason, provider: toStableAnalyticsCategory(snapshot.provider) });
        let prompt = snapshot.value.trim();
        let launchMode = snapshot.mode;
        const planCommand = prompt.match(/^\/plan(?:\s|$)/);
        if (planCommand) {
          launchMode = 'planning';
          prompt = prompt.slice(planCommand[0].length).trim();
          if (!prompt) {
            setError('Add instructions after /plan before starting the session.');
            blocked('slash_command_only');
            return;
          }
        }
        prompt = expandSessionMentions(prompt, sessionRegistry);
        setIsSubmitting(true);
        setError(null);
        try {
          const effortLevel = resolveDefaultEffortForModel(snapshot.selectedModel, effortDefaults) ?? effortDefaults.globalLast ?? DEFAULT_EFFORT_LEVEL;
          const sessionId = await createNewSession({
            sessionId: pendingSessionId,
            model: snapshot.selectedModel,
            mode: launchMode,
            launchSource: usedStarter ? 'starter_prompt' : 'workspace_welcome',
            metadata: { effortLevel, thinkingMode: defaultThinkingMode },
          });
          if (!sessionId) throw new Error('Failed to create the session.');
          // Clear only what was sent; a newer draft typed meanwhile stays.
          setValue((current) => (current === snapshot.value ? '' : current));
          setAttachments((current) => (current === snapshot.attachments ? [] : current));
          void launchSessionPrompt({
            sessionId,
            workspacePath,
            provider: snapshot.provider,
            model: snapshot.selectedModel,
            prompt,
            mode: launchMode,
            attachments: snapshot.attachments,
          }).catch((launchError) => {
            console.error('[AgentEmptyComposer] First turn failed to start:', launchError);
            errorNotificationService.showError(
              'Could not start the session',
              launchError instanceof Error ? launchError.message : 'Failed to start the session.',
            );
          });
        } catch (launchError) {
          console.error('[AgentEmptyComposer] Failed to create session:', launchError);
          setError(launchError instanceof Error ? launchError.message : 'Failed to start the session.');
        } finally {
          setIsSubmitting(false);
        }
      },
    });
    if (outcome === 'blocked') {
      trackSendWallEvent('ai_send_blocked', { surface: 'agent_empty_composer', reason: 'trust_not_confirmed', provider: pressProvider });
    } else if (outcome === 'empty') {
      trackSendWallEvent('ai_send_blocked', { surface: 'agent_empty_composer', reason: 'empty_draft', provider: pressProvider });
    }
  }, [sessionRegistry, effortDefaults, createNewSession, pendingSessionId, usedStarter, defaultThinkingMode, workspacePath]);

  return (
    <div className="agent-empty-composer flex h-full flex-col items-center justify-center px-6" data-testid="agent-empty-composer">
      <div className="agent-empty-composer-body flex w-full max-w-[720px] flex-col gap-3">
        <h2 className="agent-empty-composer-title m-0 text-[18px] font-semibold text-nim">What should we work on?</h2>
        <div className="agent-empty-composer-input overflow-hidden rounded-lg border border-nim bg-nim">
          <AgentReadinessStrip model={selectedModel} surface="agent_empty_composer" onSwitchModel={handleModelChange} />
          <AIInput
            ref={inputRef}
            value={value}
            onChange={setValue}
            onSend={() => void handleSend()}
            disabled={isSubmitting}
            isLoading={isSubmitting}
            placeholder="Ask or instruct..."
            workspacePath={workspacePath}
            sessionId={pendingSessionId}
            attachments={attachments}
            onAttachmentAdd={(attachment) => setAttachments((current) => [...current, attachment])}
            onAttachmentRemove={(id) => setAttachments((current) => current.filter((attachment) => attachment.id !== id))}
            enableSlashCommands
            mode={mode}
            onModeChange={setMode}
            currentModel={selectedModel}
            onModelChange={handleModelChange}
            sessionHasMessages={false}
            currentProvider={provider}
            provider={provider}
            testId="agent-empty-composer-input"
          />
        </div>
        {error && (
          <div className="agent-empty-composer-error select-text text-xs text-[var(--nim-error)]" role="alert">{error}</div>
        )}
        {showStarters && (
          <div className="agent-empty-composer-starters flex flex-wrap gap-2" aria-label="Starter prompts">
            {AGENT_STARTER_PROMPTS.map((starter) => (
              <button
                key={starter.id}
                type="button"
                className="agent-empty-composer-starter cursor-pointer rounded-full border border-nim bg-nim-secondary px-3 py-1.5 text-[13px] text-nim hover:bg-nim-hover"
                onClick={() => handleStarter(starter.id)}
                data-testid={`agent-starter-${starter.id}`}
              >
                {starter.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
