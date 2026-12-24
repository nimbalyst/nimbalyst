import React, { useState, useEffect } from 'react';
import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import { windowControlsClearance } from '@nimbalyst/runtime/ui/floating/windowControlsClearance';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { getProviderIcon } from '@nimbalyst/runtime/ui/icons/ProviderIcons';
import { isAgentProvider, shouldBlockStartedSessionProviderSwitch, type AIModel } from '@nimbalyst/runtime/ai/server/types';
import { registerClaudeCustomModelsFromCatalog } from '@nimbalyst/runtime/ai/claudeCustomModels';
import { registerModelEffortLevels } from '@nimbalyst/runtime/ai/server/effortLevels';
import { registerClaudeAgentCatalogFromModels } from '@nimbalyst/runtime/ai/claudeAgentModelCatalog';
import { getClaudeCodeModelLabel } from '../../utils/modelUtils';
import { advancedSettingsAtom, aiProviderSettingsAtom } from '../../store/atoms/appSettings';
import { settingAtom } from '../../store/atoms/settingAtomFamily';
import { setWindowModeAtom } from '../../store/atoms/windowMode';
import { navigateToSettingsAtom } from '../../store/atoms/settingsNavigation';
import { agentReadinessByIdAtom, readinessIdForProvider } from '../../store/atoms/agentReadiness';
import { modelCatalogChangeAtom } from '../../store/atoms/modelCatalogAtoms';
import { sessionStoreAtom } from '../../store/atoms/sessions';
import type { SettingsCategory } from '../Settings/SettingsSidebar';
import { AlphaBadge } from '../common/AlphaBadge';
import { HelpTooltip } from '../../help';
import { isDirectChatProvider, isProviderVisible } from '../../utils/chatProviderVisibility';
import { useMenuTypeahead } from '../../hooks/useMenuTypeahead';

const ALPHA_PROVIDERS = new Set(['opencode', 'copilot-cli', 'grok-build', 'cursor-agent', 'antigravity-gemini-agent']);

interface Model extends Pick<AIModel, 'id' | 'name' | 'supportsCodexFast'> {
  provider: string;
}

type ProviderType = 'agent' | 'model';

interface ModelSelectorProps {
  sessionId?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  currentModel: string;  // Full provider:model ID
  onModelChange: (modelId: string) => void;
  sessionHasMessages?: boolean;  // Whether current session has any messages
  currentProvider?: string | null;  // Current session provider
  /**
   * Render the current model as a non-interactive chip (no dropdown). Used for
   * committed claude-code-cli sessions where the model is fixed at spawn — we
   * still want to SHOW which provider/model is running, just not let it change.
   */
  readOnly?: boolean;
  /** Tooltip shown on the read-only chip explaining why it can't change. */
  readOnlyTitle?: string;
  /**
   * Monotonic signal from the AI input to open the picker from a keyboard
   * shortcut. Keeping the trigger here makes the menu own its focus behavior.
   */
  openRequest?: number;
  /** Restore focus to the AI input when Escape dismisses the menu. */
  onKeyboardDismiss?: () => void;
}

function CodexSpeed({ sessionId, model }: { sessionId: string; model?: Model }) {
  const session = useAtomValue(sessionStoreAtom(sessionId));
  const tier = session?.metadata?.codexServiceTier;
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const selected = tier === 'priority' || tier === 'default' ? tier : '';
  // Hidden models are absent from the picker but can still run with the
  // saved tier. Let the user clear it without offering unverified speeds.
  if (model ? !model.supportsCodexFast : !selected) return null;

  async function save(value: string) {
    setSaving(true);
    setFailed(false);
    try {
      // The session-updated broadcast updates the picker in every open window.
      const result = await window.electronAPI.invoke('sessions:update-session-metadata', sessionId, {
        codexServiceTier: value || null,
      });
      if (!result?.success) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <label className="codex-speed inline-flex items-center gap-1 text-[11px] font-medium text-[var(--nim-text-muted)]">
      Speed
      <select
        aria-label="Codex speed for this session"
        title="Applies to all new turns in this session, including queued prompts. Config follows the Codex thread setting. Fast may increase usage."
        className="codex-speed-select rounded-xl px-1 py-[3px] cursor-pointer bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]"
        value={selected}
        disabled={saving || !session}
        onChange={event => void save(event.target.value)}
      >
        <option value="">Config</option>
        {model ? (
          <>
            <option value="default">Standard</option>
            <option value="priority">Fast</option>
          </>
        ) : (
          <option value={selected} disabled>{selected === 'priority' ? 'Fast' : 'Standard'} (saved)</option>
        )}
      </select>
      {failed && <span role="alert">Speed not saved</span>}
    </label>
  );
}

export function ModelSelector({
  sessionId,
  open,
  onOpenChange,
  currentModel,
  onModelChange,
  sessionHasMessages = false,
  currentProvider = null,
  readOnly = false,
  readOnlyTitle,
  openRequest,
  onKeyboardDismiss,
}: ModelSelectorProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = open ?? internalOpen;
  const setIsOpen = React.useCallback((value: boolean) => {
    if (open === undefined) setInternalOpen(value);
    else onOpenChange?.(value);
  }, [open, onOpenChange]);
  const [models, setModels] = useState<Record<string, Model[]>>({});
  const [providerLabels, setProviderLabels] = useState<Record<string, string>>({});
  const [providerIcons, setProviderIcons] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const aiProviderSettings = useAtomValue(aiProviderSettingsAtom);
  const advancedSettings = useAtomValue(advancedSettingsAtom);
  const { providers } = aiProviderSettings;
  // OpenAI-compatible endpoints are their own setting, written by the main
  // process and broadcast to every window. A change must reload the catalog
  // like a provider-setting change does (#1568).
  const openAICompatibleEndpoints = useAtomValue(settingAtom('ai.openAICompatible.endpoints'));
  const setWindowMode = useSetAtom(setWindowModeAtom);
  const navigateToSettings = useSetAtom(navigateToSettingsAtom);
  const menuRef = React.useRef<HTMLDivElement>(null);
  const lastOpenRequestRef = React.useRef(openRequest);
  const { getTypeaheadMatch, resetTypeahead } = useMenuTypeahead(isOpen);
  const { refs, floatingStyles, context } = useFloating({
    open: isOpen,
    onOpenChange: setIsOpen,
    placement: 'top-start',
    strategy: 'fixed',
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(4),
      flip({ fallbackPlacements: ['bottom-start', 'top-end', 'bottom-end'], padding: 8 }),
      shift({ padding: 8 }),
      windowControlsClearance(),
    ],
  });
  const dismiss = useDismiss(context, {
    // Escape is handled on the menu so the AI input can reclaim focus.
    escapeKey: false,
    outsidePress: (event) => !(event.target as Element | null)?.closest?.('.help-tooltip'),
  });
  const role = useRole(context, { role: 'menu' });
  const { getReferenceProps, getFloatingProps } = useInteractions([dismiss, role]);

  const loadRequestRef = React.useRef(0);
  /**
   * `background` keeps the current list on screen (no loading row) so an open
   * menu updates in place.
   */
  const loadModels = React.useCallback(async (
    options: { background?: boolean } = {},
  ) => {
    const requestId = ++loadRequestRef.current;
    if (!options.background) setLoading(true);
    try {
      const response = await window.electronAPI.aiGetModels();
      // A later read (open, announced change) supersedes this one.
      if (requestId !== loadRequestRef.current) return;
      if (response.success && response.grouped) {
        setModels(response.grouped);
        // Labels and effort/thinking support for custom Claude gateway models.
        registerClaudeCustomModelsFromCatalog(Object.values(response.grouped).flat() as AIModel[]);
        // The Claude Agent model list the SDK reported, so session labels
        // (`Opus 5.6`) match the picker.
        registerClaudeAgentCatalogFromModels(Object.values(response.grouped).flat() as AIModel[]);
        // Levels a provider's catalog reports per model (Gemini CLI families).
        registerModelEffortLevels(Object.values(response.grouped).flat() as AIModel[]);
        const meta = response as {
          providerLabels?: Record<string, string>;
          providerIcons?: Record<string, string>;
        };
        if (meta.providerLabels) setProviderLabels(meta.providerLabels);
        if (meta.providerIcons) setProviderIcons(meta.providerIcons);
      }
    } catch (error) {
      console.error('Failed to load models:', error);
    } finally {
      if (requestId === loadRequestRef.current) setLoading(false);
    }
  }, []);

  React.useLayoutEffect(() => {
    if (openRequest === undefined || openRequest === lastOpenRequestRef.current) return;
    lastOpenRequestRef.current = openRequest;
    setIsOpen(true);
  }, [openRequest, setIsOpen]);

  // Preload before the user opens the picker. The main process serves its last
  // successful catalog immediately and refreshes stale providers in the
  // background, so mounting a new session input never turns a click into a
  // network/CLI discovery boundary.
  useEffect(() => {
    setModels({});
    void loadModels();
  }, [providers, openAICompatibleEndpoints, loadModels]);

  // #1895: the preload above can be stale by the time the user looks (a
  // discovered catalog arrives later). Re-read once per open, keeping the
  // current list on screen, and re-read when main announces a change.
  const wasOpenRef = React.useRef(isOpen);
  useEffect(() => {
    const opened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (opened) void loadModels({ background: true });
  }, [isOpen, loadModels]);

  const catalogChange = useAtomValue(modelCatalogChangeAtom);
  const seenCatalogChangeRef = React.useRef(catalogChange);
  useEffect(() => {
    if (catalogChange === seenCatalogChangeRef.current) return;
    seenCatalogChangeRef.current = catalogChange;
    void loadModels({ background: true });
  }, [catalogChange, loadModels]);

  const handleModelSelect = (modelId: string) => {
    resetTypeahead();
    onModelChange(modelId);
    setIsOpen(false);
  };

  const getEnabledModelOptions = React.useCallback((): HTMLButtonElement[] => {
    if (!menuRef.current) return [];
    return Array.from(
      menuRef.current.querySelectorAll<HTMLButtonElement>('.model-selector-option:not([aria-disabled="true"])')
    );
  }, []);

  const focusMenu = React.useCallback((menu: HTMLDivElement) => {
    const options = Array.from(
      menu.querySelectorAll<HTMLButtonElement>('.model-selector-option:not([aria-disabled="true"])')
    );
    const currentOption = options.find(option => option.dataset.modelId === currentModel);
    (currentOption ?? options[0] ?? menu).focus();
  }, [currentModel]);

  const setMenuReference = React.useCallback((node: HTMLDivElement | null) => {
    refs.setFloating(node);
    menuRef.current = node;
    // A portal's children may attach after the parent's layout effects. Focus
    // from the ref as well so reopening a cached list never waits for another
    // state change before keyboard navigation becomes active.
    if (node) focusMenu(node);
  }, [refs.setFloating, focusMenu]);

  const handleOptionKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const options = getEnabledModelOptions();
    const currentIndex = options.indexOf(event.currentTarget);

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      resetTypeahead();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const nextIndex = Math.max(0, Math.min(options.length - 1, currentIndex + direction));
      options[nextIndex]?.focus();
      return;
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      handleModelSelect(event.currentTarget.dataset.modelId!);
      return;
    }

  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      resetTypeahead();
      setIsOpen(false);
      onKeyboardDismiss?.();
      return;
    }

    const options = getEnabledModelOptions();
    const match = getTypeaheadMatch(event, options.map(option => ({
      label: option.dataset.modelName ?? '',
      keywords: option.dataset.modelId,
    })));
    options[match]?.focus();
  };

  const getSettingsCategoryForModel = (modelId: string): SettingsCategory => {
    const provider = modelId.split(':')[0];
    switch (provider) {
      case 'claude':
      case 'claude-code':
      case 'openai':
      case 'openai-codex':
      case 'opencode':
      case 'copilot-cli':
      case 'grok-build':
      case 'cursor-agent':
      case 'antigravity-gemini-agent':
      case 'lmstudio':
      case 'openai-compatible':
        return provider;
      case 'openai-codex-acp':
        // Settings still live under the OpenAI Codex panel.
        return 'openai-codex';
      default:
        return 'claude-code';
    }
  };

  const handleConfigureModels = () => {
    setIsOpen(false);
    navigateToSettings({
      category: getSettingsCategoryForModel(currentModel),
      scope: 'application',
    });
    setWindowMode('settings');
  };

  const getCurrentModelName = () => {
    // Voice sessions run the OpenAI Realtime voice agent, not the Claude
    // model the session row defaults its `model` field to. Label it by
    // provider so the chip doesn't misreport e.g. "Sonnet 4.6".
    if (currentProvider === 'openai-realtime') return 'OpenAI Voice Agent';

    if (!currentModel) return 'Select Model';

    // Find the model in our list
    for (const providerModels of Object.values(models)) {
      const model = providerModels.find(m => m.id === currentModel);
      if (model) return model.name;
    }

    // Fallback - strip provider prefix for display
    if (currentModel.startsWith('claude-code')) {
      return getClaudeCodeModelLabel(currentModel);
    }
    const [, ...modelParts] = currentModel.split(':');
    return modelParts.join(':') || currentModel;
  };

  const getProviderLabel = (provider: string) => {
    // Extension-contributed providers carry their manifest displayName from
    // ai:getModels; prefer it over the prettified-id fallback below.
    if (providerLabels[provider]) return providerLabels[provider];
    switch (provider) {
      case 'claude': return 'Claude Chat';
      // Agents are named neutrally; readiness (Ready / Needs sign-in) is shown
      // beside each group header instead of steering toward one agent.
      case 'claude-code': return 'Claude Agent';
      case 'claude-code-cli': return 'Claude Code CLI';
      case 'openai': return 'OpenAI';
      case 'openai-codex': return 'OpenAI Codex';
      case 'openai-codex-acp': return 'OpenAI Codex (ACP)';
      case 'opencode': return 'OpenCode';
      case 'copilot-cli': return 'GitHub Copilot';
      case 'grok-build': return 'Grok Build';
      case 'cursor-agent': return 'Cursor Agent';
      case 'antigravity-gemini-agent': return 'Gemini';
      case 'lmstudio': return 'LMStudio';
      case 'openai-compatible': return 'OpenAI-compatible';
      default: {
        // Extension-contributed providers carry their contribution id here
        // (e.g. "antigravity-gemini-agent"). Prettify it for the group header
        // rather than showing the raw id; the per-model names already come
        // from the extension manifest.
        const cleaned = provider.replace(/-agent$/, '').replace(/[-_]+/g, ' ').trim();
        return cleaned.replace(/\b\w/g, (c) => c.toUpperCase()) || provider;
      }
    }
  };

  // Built-in chat-model providers are a small closed set. Built-in agent CLIs
  // are matched by isAgentProvider. Anything left over is an extension-
  // contributed agent provider id (e.g. antigravity-gemini-agent), which we
  // group under "Agents" so it surfaces the same way Codex / Claude Code do --
  // without the renderer needing the main-process AgentProviderRegistry.
  // Extension providers ship a Material icon name in their manifest; prefer it
  // so the picker header matches the Agent Providers sidebar. Built-ins fall
  // back to getProviderIcon.
  const renderProviderIcon = (provider: string, size: number) => {
    const ext = providerIcons[provider];
    if (ext) return <MaterialSymbol icon={ext} size={size} />;
    return getProviderIcon(provider, { size });
  };

  const getProviderType = (provider: string): ProviderType => {
    if (isAgentProvider(provider)) return 'agent';
    if (isDirectChatProvider(provider)) return 'model';
    return 'agent';
  };

  const isProviderSwitchDisabled = (targetProvider: string): boolean => {
    return shouldBlockStartedSessionProviderSwitch(currentProvider, targetProvider, sessionHasMessages);
  };

  const isSectionDisabled = (sectionType: 'agent' | 'model'): boolean => {
    if (!sessionHasMessages || !currentProvider) return false;
    const currentProviderType = getProviderType(currentProvider);
    return sectionType !== currentProviderType;
  };

  const preservedProvider = sessionHasMessages ? currentProvider : null;
  const visibleModels = Object.fromEntries(
    Object.entries(models).filter(([provider]) => isProviderVisible(provider, {
      revealAll: advancedSettings.showDirectChatProviders,
      settings: aiProviderSettings,
      preserveProviderId: preservedProvider,
    })),
  );

  // Group providers by type (agents vs models)
  const groupedProviders = Object.entries(visibleModels).reduce((acc, [provider, providerModels]) => {
    const isAgent = getProviderType(provider) === 'agent';
    const type = isAgent ? 'agents' : 'models';
    if (!acc[type]) acc[type] = {};
    acc[type][provider] = providerModels;
    return acc;
  }, {} as Record<'agents' | 'models', Record<string, Model[]>>);

  // Capture focus as soon as the popup opens, including while models are still
  // loading. Once options exist, move focus to the active model (or the first
  // available one) so Arrow keys work immediately.
  // A list that refreshes while open (#1895) keeps the option the user has
  // highlighted, as long as that option is still in the list.
  React.useLayoutEffect(() => {
    if (!isOpen || !menuRef.current) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.classList.contains('model-selector-option') && menuRef.current.contains(active)) return;
    focusMenu(menuRef.current);
  }, [isOpen, loading, models, focusMenu]);

  // Read-only chip: show the running provider/model without a dropdown. Used by
  // committed claude-code-cli sessions where the model is fixed at spawn, and
  // by voice sessions (openai-realtime) whose model isn't user-selectable.
  if (readOnly || currentProvider === 'openai-realtime') {
    return (
      <div className="model-selector inline-block">
        <span
          className="model-selector-button model-selector-readonly flex items-center gap-1 px-2 py-[3px] rounded-xl text-[11px] font-medium whitespace-nowrap max-w-[200px] bg-[var(--nim-bg-secondary)] text-[var(--nim-text-muted)] border border-[var(--nim-border)] cursor-default"
          aria-label={`Current model: ${getCurrentModelName()}`}
          data-testid="model-picker"
          title={readOnlyTitle}
        >
          <span className="model-selector-label overflow-hidden text-ellipsis">{getCurrentModelName()}</span>
        </span>
      </div>
    );
  }

  return (
    <div className="model-selector inline-flex items-center gap-1">
      <button
        ref={refs.setReference}
        className="model-selector-button flex items-center gap-1 px-2 py-[3px] rounded-xl text-[11px] font-medium cursor-pointer transition-all duration-200 outline-none whitespace-nowrap max-w-[200px] bg-[var(--nim-bg-secondary)] text-[var(--nim-text-muted)] border border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)]"
        aria-label={`Current model: ${getCurrentModelName()}`}
        data-testid="model-picker"
        {...getReferenceProps({
          onClick: () => setIsOpen(!isOpen),
        })}
      >
        <span className="model-selector-label overflow-hidden text-ellipsis">{getCurrentModelName()}</span>
        <MaterialSymbol icon="expand_more" size={14} className={`model-selector-arrow transition-transform duration-200 shrink-0 ${isOpen ? 'rotate-180' : ''}`} />
      </button>

      {sessionId && currentModel.startsWith('openai-codex:') && (
        <CodexSpeed
          key={sessionId}
          sessionId={sessionId}
          model={models['openai-codex']?.find(model => model.id === currentModel)}
        />
      )}

      {isOpen && (
        <FloatingPortal>
          <div
            ref={setMenuReference}
            className="model-selector-dropdown nim-scrollbar min-w-[240px] max-w-[320px] max-h-[min(400px,calc(100vh-24px))] overflow-y-auto rounded-lg p-1 z-[1000] bg-[var(--nim-bg)] border border-[var(--nim-border)] shadow-[0_4px_12px_rgba(0,0,0,0.15)]"
            style={floatingStyles}
            tabIndex={-1}
            {...getFloatingProps({ onKeyDown: handleMenuKeyDown })}
          >
          {loading ? (
            <div className="model-selector-loading p-3 text-center text-xs text-[var(--nim-text-faint)]">Loading models...</div>
          ) : Object.keys(visibleModels).length === 0 ? (
            <div className="model-selector-empty p-3 text-center text-xs text-[var(--nim-text-faint)]">No models available</div>
          ) : (
            <>
              {/* Agents Section */}
              {groupedProviders.agents && Object.keys(groupedProviders.agents).length > 0 && (
                <>
                  <div className="model-selector-section-header px-2 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-[0.5px] text-[var(--nim-text-faint)]">Agents</div>
                  {isSectionDisabled('agent') && (
                    <div className="model-selector-disabled-notice px-2 pt-1 pb-1.5 text-[11px] italic text-[var(--nim-text-faint)]">
                      Start a new session to use agents
                    </div>
                  )}
                  {Object.entries(groupedProviders.agents).map(([provider, providerModels]) => (
                    <div key={provider} className="model-selector-provider-group mb-1">
                      {/* Hover help (NIM-825): providers with a
                          model-picker-provider-<id> HelpContent entry get a
                          tooltip explaining what they are (e.g. Claude Agent
                          vs Claude Code CLI); others render unchanged. */}
                      <HelpTooltip testId={`model-picker-provider-${provider}`} placement="right">
                        <div
                          className="model-selector-provider-header flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-[var(--nim-text-muted)]"
                          data-testid={`model-picker-provider-${provider}`}
                        >
                          {renderProviderIcon(provider, 12)}
                          <span>{getProviderLabel(provider)}</span>
                          {ALPHA_PROVIDERS.has(provider) && <AlphaBadge size="xs" />}
                          <ProviderReadinessBadge provider={provider} />
                        </div>
                      </HelpTooltip>
                      {providerModels.map(model => {
                        const isCurrent = model.id === currentModel;
                        const isDisabled = isProviderSwitchDisabled(provider);
                        const disabledTooltip = 'Start a new session to switch providers after the session has started';
                        return (
                          <button
                            key={model.id}
                            className={`model-selector-option flex items-center justify-between gap-2 pl-6 pr-2 py-1.5 w-full border-none rounded text-xs cursor-pointer transition-[background] duration-150 text-left text-[var(--nim-text)] ${isCurrent ? 'selected bg-[var(--nim-bg-secondary)] text-[var(--nim-primary)]' : ''} ${isDisabled ? 'disabled opacity-50 cursor-not-allowed' : 'hover:bg-[var(--nim-bg-hover)]'}`}
                            onClick={() => !isDisabled && handleModelSelect(model.id)}
                            onKeyDown={handleOptionKeyDown}
                            title={isDisabled ? disabledTooltip : undefined}
                            aria-disabled={isDisabled}
                            data-model-id={model.id}
                            data-model-name={model.name}
                          >
                            <span className={`model-selector-option-name flex-1 overflow-hidden text-ellipsis whitespace-nowrap ${isDisabled ? 'text-[var(--nim-text-faint)]' : ''}`}>{model.name}</span>
                            {isDisabled ? (
                              <MaterialSymbol icon="block" size={14} className="disabled-icon text-[var(--nim-text-faint)]" />
                            ) : isCurrent ? (
                              <MaterialSymbol icon="check" size={14} />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </>
              )}

              {/* Chat with open document Section */}
              {groupedProviders.models && Object.keys(groupedProviders.models).length > 0 && (
                <>
                  {groupedProviders.agents && Object.keys(groupedProviders.agents).length > 0 && (
                    <div className="model-selector-divider h-px my-1 bg-[var(--nim-border)]" />
                  )}
                  <div className="model-selector-section-header px-2 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-[0.5px] text-[var(--nim-text-faint)]">Chat with open document</div>
                  {isSectionDisabled('model') && (
                    <div className="model-selector-disabled-notice px-2 pt-1 pb-1.5 text-[11px] italic text-[var(--nim-text-faint)]">
                      Start a new session to use chat models
                    </div>
                  )}
                  {Object.entries(groupedProviders.models).map(([provider, providerModels]) => (
                    <div key={provider} className="model-selector-provider-group mb-1">
                      <div className="model-selector-provider-header flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-[var(--nim-text-muted)]">
                        {renderProviderIcon(provider, 12)}
                        {getProviderLabel(provider)}
                      </div>
                      {providerModels.map(model => {
                        const isCurrent = model.id === currentModel;
                        const isDisabled = isProviderSwitchDisabled(provider);
                        const disabledTooltip = 'Start a new session to switch providers after the session has started';
                        return (
                          <button
                            key={model.id}
                            className={`model-selector-option flex items-center justify-between gap-2 pl-6 pr-2 py-1.5 w-full border-none rounded text-xs cursor-pointer transition-[background] duration-150 text-left text-[var(--nim-text)] ${isCurrent ? 'selected bg-[var(--nim-bg-secondary)] text-[var(--nim-primary)]' : ''} ${isDisabled ? 'disabled opacity-50 cursor-not-allowed' : 'hover:bg-[var(--nim-bg-hover)]'}`}
                            onClick={() => !isDisabled && handleModelSelect(model.id)}
                            onKeyDown={handleOptionKeyDown}
                            title={isDisabled ? disabledTooltip : undefined}
                            aria-disabled={isDisabled}
                            data-model-id={model.id}
                            data-model-name={model.name}
                          >
                            <span className={`model-selector-option-name flex-1 overflow-hidden text-ellipsis whitespace-nowrap ${isDisabled ? 'text-[var(--nim-text-faint)]' : ''}`}>{model.name}</span>
                            {isDisabled ? (
                              <MaterialSymbol icon="block" size={14} className="disabled-icon text-[var(--nim-text-faint)]" />
                            ) : isCurrent ? (
                              <MaterialSymbol icon="check" size={14} />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </>
              )}

              {/* Configure Models */}
              <div className="model-selector-divider h-px my-1 bg-[var(--nim-border)]" />
              <button
                className="model-selector-configure flex items-center gap-2 px-2 py-1.5 w-full bg-transparent border-none rounded text-xs cursor-pointer transition-[background] duration-150 text-left text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]"
                onClick={handleConfigureModels}
              >
                <MaterialSymbol icon="settings" size={14} />
                <span>Configure models</span>
              </button>
            </>
          )}
          </div>
        </FloatingPortal>
      )}
    </div>
  );
}

/**
 * Readiness beside an agent group header in the picker. Models stay
 * selectable in every state; 'unknown' shows nothing rather than a guess.
 */
function ProviderReadinessBadge({ provider }: { provider: string }): React.ReactElement | null {
  const readiness = useAtomValue(agentReadinessByIdAtom);
  const id = readinessIdForProvider(provider);
  const agent = id ? readiness[id] : undefined;
  if (!agent || !agent.installed || agent.signedIn === 'unknown') return null;
  const ready = agent.signedIn === true;
  return (
    <span
      className={`model-selector-provider-readiness ml-auto inline-flex items-center gap-1 text-[10.5px] font-medium ${ready ? 'text-nim-success' : 'text-nim-warning'}`}
      data-testid={`model-picker-readiness-${provider}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${ready ? 'bg-[var(--nim-success)]' : 'bg-[var(--nim-warning)]'}`} aria-hidden="true" />
      {ready ? 'Ready' : 'Needs sign-in'}
    </span>
  );
}
