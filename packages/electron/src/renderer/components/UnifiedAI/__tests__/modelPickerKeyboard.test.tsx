// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { ModelSelector } from '../ModelSelector';
import { AIInputControls } from '../AIInputControls';
import { isOpenModelPickerShortcut } from '../AIInput';
import { advancedSettingsAtom } from '../../../store/atoms/appSettings';
import { settingAtom } from '../../../store/atoms/settingAtomFamily';
import { modelCatalogChangeAtom } from '../../../store/atoms/modelCatalogAtoms';
import { store } from '@nimbalyst/runtime/store';
import { sessionStoreAtom } from '../../../store/atoms/sessions';
import { initSessionListListeners } from '../../../store/listeners/sessionListListeners';

vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: () => null,
}));

vi.mock('@nimbalyst/runtime/ui/icons/ProviderIcons', async (importOriginal) => ({
  ...await importOriginal<typeof import('@nimbalyst/runtime/ui/icons/ProviderIcons')>(),
  getProviderIcon: () => null,
}));

vi.mock('@nimbalyst/runtime/ai/server/types', () => ({
  isAgentProvider: () => false,
  shouldBlockStartedSessionProviderSwitch: () => false,
}));

vi.mock('../../../help', () => ({
  HelpTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../ContextUsageDisplay', () => ({ ContextUsageDisplay: () => null }));

afterEach(() => cleanup());

function renderModelSelector(ui: React.ReactElement, showDirectChatProviders = false, testStore = createStore()) {
  testStore.set(advancedSettingsAtom, {
    ...testStore.get(advancedSettingsAtom),
    showDirectChatProviders,
  });
  const rendered = render(<Provider store={testStore}>{ui}</Provider>);
  return {
    ...rendered,
    rerender: (nextUi: React.ReactElement) => rendered.rerender(
      <Provider store={testStore}>{nextUi}</Provider>,
    ),
  };
}

it('keeps Codex speed per session, follows other windows, and hides it on unsupported models', async () => {
  const aiGetModels = vi.fn().mockResolvedValue({ success: true, grouped: {
    'openai-codex': [
      { id: 'openai-codex:a', provider: 'openai-codex', name: 'A', supportsCodexFast: true },
      { id: 'openai-codex:b', provider: 'openai-codex', name: 'B' },
    ],
  } });
  let broadcast!: (sessionId: string, updates: Record<string, unknown>) => void;
  const on = (channel: string, handler: typeof broadcast) => {
    if (channel === 'sessions:session-updated') broadcast = handler;
    return () => {};
  };
  const invoke = vi.fn(async (channel: string, id: string, updates: Record<string, unknown>) => {
    if (channel === 'sessions:update-session-metadata') broadcast(id, updates);
    return { success: true };
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels, on, invoke } });
  const dispose = initSessionListListeners();
  const picker = (sessionId: string, model = 'a') => (
    <ModelSelector sessionId={sessionId} currentModel={`openai-codex:${model}`} onModelChange={() => {}} />
  );
  const label = 'Codex speed for this session';
  const speed = () => screen.getByLabelText<HTMLSelectElement>(label);
  for (const id of ['one', 'two']) {
    store.set(sessionStoreAtom(id), {
      id, provider: 'openai-codex', messages: [], createdAt: 1, updatedAt: 1, metadata: { tags: ['work'] },
    });
  }
  try {
    const view = renderModelSelector(picker('one'), true, store);
    await screen.findByLabelText(label);
    expect(speed().value).toBe('');
    fireEvent.change(speed(), { target: { value: 'priority' } });
    await waitFor(() => expect(speed().value).toBe('priority'));
    expect(invoke).toHaveBeenCalledWith('sessions:update-session-metadata', 'one', { codexServiceTier: 'priority' });
    view.rerender(picker('two'));
    expect(speed().value).toBe('');
    act(() => broadcast('two', { codexServiceTier: 'default' }));
    expect(speed().value).toBe('default');
    // A hidden model is absent from the picker but the full catalog may
    // still apply its saved speed. Only resetting to Config is safe here.
    view.rerender(picker('two', 'hidden'));
    expect(speed().selectedOptions[0].textContent).toBe('Standard (saved)');
    expect(Array.from(speed().options).filter(option => !option.disabled).map(option => option.value)).toEqual(['']);
    view.rerender(picker('one', 'b'));
    expect(screen.queryByLabelText(label)).toBeNull();
    view.rerender(picker('one'));
    expect(speed().value).toBe('priority');
    invoke.mockResolvedValueOnce({ success: false });
    fireEvent.change(speed(), { target: { value: 'default' } });
    await screen.findByRole('alert');
    expect(speed().value).toBe('priority');
    fireEvent.change(speed(), { target: { value: '' } });
    await waitFor(() => expect(speed().value).toBe(''));
    expect(store.get(sessionStoreAtom('one'))?.metadata).toEqual({ tags: ['work'], codexServiceTier: null });
    expect(store.get(sessionStoreAtom('two'))?.metadata?.codexServiceTier).toBe('default');
    view.rerender(picker('one', 'hidden'));
    expect(screen.queryByLabelText(label)).toBeNull();
    act(() => broadcast('one', { codexServiceTier: 'priority' }));
    expect(speed().selectedOptions[0].textContent).toBe('Fast (saved)');
    expect(speed().selectedOptions[0].disabled).toBe(true);
    fireEvent.change(speed(), { target: { value: '' } });
    await waitFor(() => expect(screen.queryByLabelText(label)).toBeNull());
    expect(invoke).toHaveBeenLastCalledWith('sessions:update-session-metadata', 'one', { codexServiceTier: null });
  } finally {
    dispose();
    cleanup();
    for (const id of ['one', 'two']) store.set(sessionStoreAtom(id), null);
  }
});

describe('AI model picker keyboard controls', () => {
  it('recognizes Cmd/Ctrl+Shift+M as the model-picker shortcut', () => {
    expect(isOpenModelPickerShortcut({ key: 'm', metaKey: true, ctrlKey: false, shiftKey: true })).toBe(true);
    expect(isOpenModelPickerShortcut({ key: 'M', metaKey: false, ctrlKey: true, shiftKey: true })).toBe(true);
    expect(isOpenModelPickerShortcut({ key: 'm', metaKey: true, ctrlKey: false, shiftKey: false })).toBe(false);
    // The same key on a Russian layout.
    expect(isOpenModelPickerShortcut({ key: 'Ь', code: 'KeyM', metaKey: false, ctrlKey: true, shiftKey: true })).toBe(true);
  });

  it('preloads the catalog before the picker opens', async () => {
    const aiGetModels = vi.fn().mockResolvedValue({
      success: true,
      grouped: {
        claude: [{ id: 'claude:haiku', name: 'Haiku', provider: 'claude' }],
      },
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { aiGetModels },
    });

    renderModelSelector(
      <ModelSelector currentModel="claude:haiku" onModelChange={() => {}} />,
      true,
    );

    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(aiGetModels).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('model-picker'));
    expect(await screen.findByRole('button', { name: 'Haiku' })).toBeTruthy();
    expect(screen.queryByText('Loading models...')).toBeNull();
  });

  // Endpoint changes are broadcast to every window as a settings change; a
  // mounted picker must reload rather than keep a stale endpoint list (#1568).
  it('reloads the catalog when the OpenAI-compatible endpoint list changes', async () => {
    const aiGetModels = vi.fn().mockResolvedValue({ success: true, grouped: {} });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels } });
    const testStore = createStore();
    render(
      <Provider store={testStore}>
        <ModelSelector currentModel="claude:haiku" onModelChange={() => {}} />
      </Provider>,
    );
    await waitFor(() => expect(aiGetModels).toHaveBeenCalledTimes(1));

    await act(async () => {
      await testStore.set(settingAtom('ai.openAICompatible.endpoints'), [
        { id: 'ep_1', name: 'Local', baseUrl: 'http://127.0.0.1:8000', manualModelIds: [] },
      ]);
    });

    await waitFor(() => expect(aiGetModels).toHaveBeenCalledTimes(2));
  });

  it('opens from the input shortcut, then changes models with ArrowDown and Enter', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        aiGetModels: vi.fn().mockResolvedValue({
          success: true,
          grouped: {
            claude: [
              { id: 'claude:haiku', name: 'Haiku', provider: 'claude' },
              { id: 'claude:sonnet', name: 'Sonnet', provider: 'claude' },
            ],
          },
        }),
      },
    });
    const onModelChange = vi.fn();
    const aiInput = document.createElement('textarea');
    document.body.appendChild(aiInput);
    const view = renderModelSelector(
      <ModelSelector
        currentModel="claude:haiku"
        onModelChange={onModelChange}
        openRequest={0}
        onKeyboardDismiss={() => aiInput.focus()}
      />,
      true,
    );

    view.rerender(
      <ModelSelector
        currentModel="claude:haiku"
        onModelChange={onModelChange}
        openRequest={1}
        onKeyboardDismiss={() => aiInput.focus()}
      />
    );

    const haiku = await screen.findByRole('button', { name: 'Haiku' });
    await waitFor(() => expect(document.activeElement).toBe(haiku));

    fireEvent.keyDown(haiku, { key: 'ArrowDown' });
    const sonnet = screen.getByRole('button', { name: 'Sonnet' });
    expect(document.activeElement).toBe(sonnet);

    fireEvent.keyDown(sonnet, { key: 'Enter' });
    expect(onModelChange).toHaveBeenCalledWith('claude:sonnet');

    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    view.rerender(
      <ModelSelector
        currentModel="claude:sonnet"
        onModelChange={onModelChange}
        openRequest={2}
        onKeyboardDismiss={() => aiInput.focus()}
      />
    );

    const reopenedSonnet = await screen.findByRole('button', { name: 'Sonnet' });
    await waitFor(() => expect(document.activeElement).toBe(reopenedSonnet));
    fireEvent.keyDown(reopenedSonnet, { key: 'ArrowUp' });
    const reopenedHaiku = screen.getByRole('button', { name: 'Haiku' });
    expect(document.activeElement).toBe(reopenedHaiku);

    fireEvent.keyDown(reopenedHaiku, { key: 'Escape' });
    expect(document.activeElement).toBe(aiInput);
    expect(screen.queryByRole('menu')).toBeNull();
    aiInput.remove();
  });

  it('captures focus while the model list is still loading', async () => {
    let resolveModels!: (value: unknown) => void;
    const modelsPromise = new Promise(resolve => {
      resolveModels = resolve;
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        aiGetModels: vi.fn().mockReturnValue(modelsPromise),
      },
    });
    const aiInput = document.createElement('textarea');
    document.body.appendChild(aiInput);
    const view = renderModelSelector(
      <ModelSelector
        currentModel="claude:haiku"
        onModelChange={() => {}}
        openRequest={0}
        onKeyboardDismiss={() => aiInput.focus()}
      />,
      true,
    );

    view.rerender(
      <ModelSelector
        currentModel="claude:haiku"
        onModelChange={() => {}}
        openRequest={1}
        onKeyboardDismiss={() => aiInput.focus()}
      />
    );

    const menu = await screen.findByRole('menu');
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(document.activeElement).toBe(aiInput);
    expect(screen.queryByRole('menu')).toBeNull();

    await act(async () => {
      resolveModels({ success: false });
      await modelsPromise;
    });
    aiInput.remove();
  });

  it('focuses models by typing ahead against names and model IDs', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        aiGetModels: vi.fn().mockResolvedValue({
          success: true,
          grouped: {
            agents: [
              { id: 'agents:fable', name: 'Fable', provider: 'agents' },
              { id: 'agents:gpt-5.6-sol', name: 'GPT-5.6', provider: 'agents' },
              { id: 'agents:haiku', name: 'Haiku', provider: 'agents' },
            ],
          },
        }),
      },
    });
    const onModelChange = vi.fn();
    const view = renderModelSelector(
      <ModelSelector currentModel="agents:haiku" onModelChange={onModelChange} openRequest={0} />,
    );

    view.rerender(
      <ModelSelector currentModel="agents:haiku" onModelChange={onModelChange} openRequest={1} />,
    );

    const haiku = await screen.findByRole('button', { name: 'Haiku' });
    const fable = screen.getByRole('button', { name: 'Fable' });
    await waitFor(() => expect(document.activeElement).toBe(haiku));

    fireEvent.keyDown(haiku, { key: 'f' });
    fireEvent.keyDown(fable, { key: 'a' });
    fireEvent.keyDown(fable, { key: 'b' });
    expect(document.activeElement).toBe(fable);

    fireEvent.keyDown(fable, { key: 'Enter' });
    expect(onModelChange).toHaveBeenCalledWith('agents:fable');

    view.rerender(
      <ModelSelector currentModel="agents:fable" onModelChange={onModelChange} openRequest={2} />,
    );

    const reopenedFable = await screen.findByRole('button', { name: 'Fable' });
    const sol = screen.getByRole('button', { name: 'GPT-5.6' });
    await waitFor(() => expect(document.activeElement).toBe(reopenedFable));

    vi.useFakeTimers();
    try {
      fireEvent.keyDown(reopenedFable, { key: 'x' });
      act(() => vi.advanceTimersByTime(701));

      fireEvent.keyDown(reopenedFable, { key: 's' });
      fireEvent.keyDown(sol, { key: 'o' });
      fireEvent.keyDown(sol, { key: 'l' });
      expect(document.activeElement).toBe(sol);

      fireEvent.keyDown(sol, { key: 'Enter' });
      expect(onModelChange).toHaveBeenCalledWith('agents:gpt-5.6-sol');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('AI model picker provider visibility', () => {
  const groupedModels = {
    opencode: [{ id: 'opencode:kimi', name: 'Kimi', provider: 'opencode' }],
    claude: [{ id: 'claude:haiku', name: 'Haiku', provider: 'claude' }],
    openai: [{ id: 'openai:gpt-5', name: 'GPT-5', provider: 'openai' }],
    lmstudio: [{ id: 'lmstudio:local', name: 'Local Model', provider: 'lmstudio' }],
  };

  function mockModels() {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        aiGetModels: vi.fn().mockResolvedValue({ success: true, grouped: groupedModels }),
      },
    });
  }

  it('hides unconfigured direct chat providers by default', async () => {
    mockModels();
    renderModelSelector(
      <ModelSelector currentModel="opencode:kimi" currentProvider="opencode" onModelChange={() => {}} />,
    );

    fireEvent.click(screen.getByTestId('model-picker'));

    expect(await screen.findByRole('button', { name: 'Kimi' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Haiku' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'GPT-5' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Local Model' })).toBeNull();
  });

  it('reveals direct chat providers when the advanced toggle is on', async () => {
    mockModels();
    renderModelSelector(
      <ModelSelector currentModel="opencode:kimi" currentProvider="opencode" onModelChange={() => {}} />,
      true,
    );

    fireEvent.click(screen.getByTestId('model-picker'));

    expect(await screen.findByRole('button', { name: 'Haiku' })).toBeTruthy();
    screen.getByRole('button', { name: 'GPT-5' });
    screen.getByRole('button', { name: 'Local Model' });
  });

  it('keeps the current direct provider reachable for a started session', async () => {
    mockModels();
    renderModelSelector(
      <ModelSelector
        currentModel="claude:haiku"
        currentProvider="claude"
        sessionHasMessages
        onModelChange={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId('model-picker'));

    expect(await screen.findByRole('button', { name: 'Haiku' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'GPT-5' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Local Model' })).toBeNull();
  });
});


describe('AI input menu handoff', () => {
  function setup({ showEffort = true, disabledEffort = false, actions = true } = {}) {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        aiGetModels: vi.fn().mockResolvedValue({ success: true, grouped: {
          agents: [{ id: 'agents:example', name: 'Example', provider: 'agents' }],
        } }),
        invoke: vi.fn().mockResolvedValue({
          actions: actions ? [
            { id: 'review', label: 'Review', body: 'Review the changes' },
            { id: 'tests', label: 'Write tests', body: 'Write regression tests' },
            { id: 'types', label: 'Write types', body: 'Write type definitions' },
          ] : [],
          fileExists: actions,
        }),
      },
    });
    const onModelChange = vi.fn();
    const onLevelChange = vi.fn();
    const onInsert = vi.fn();
    function Harness() {
      const input = React.useRef<HTMLTextAreaElement>(null);
      const [request, setRequest] = React.useState(0);
      return <>
        <textarea aria-label="Prompt" ref={input} onKeyDown={event => {
          if (isOpenModelPickerShortcut(event)) {
            event.preventDefault();
            setRequest(value => value + 1);
          }
        }} />
        <AIInputControls currentModel="agents:example" onModelChange={onModelChange}
          showEffortLevel={showEffort} effortLevel="high" onEffortLevelChange={onLevelChange}
          reasoningControlsDisabled={disabledEffort} workspacePath="/menu-test"
          modelPickerOpenRequest={request} focusInput={() => input.current?.focus()}
          onActionInsert={onInsert} />
      </>;
    }
    renderModelSelector(<Harness />);
    const input = screen.getByRole('textbox', { name: 'Prompt' });
    input.focus();
    fireEvent.keyDown(input, { key: 'M', metaKey: true, shiftKey: true });
    return { input, onModelChange, onLevelChange, onInsert };
  }

  it('hands focus between portaled menus without selecting, and restores the prompt on Escape', async () => {
    const { input, onModelChange, onLevelChange, onInsert } = setup();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Example' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'High' })));
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'Medium' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('action-prompts-dropdown-panel')));
    expect(onModelChange).not.toHaveBeenCalled();
    expect(onLevelChange).not.toHaveBeenCalled();
    expect(onInsert).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'High' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Example' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('action-prompts-dropdown-panel')));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await act(async () => {});
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it.each([{ showEffort: false }, { disabledEffort: true }])('skips unavailable effort and allows action selection: %j', async options => {
    const { onInsert } = setup(options);
    await screen.findByRole('button', { name: 'Example' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('action-prompts-dropdown-panel')));
    await screen.findByTestId('action-prompt-item-review');
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Enter' }); });
    expect(onInsert).toHaveBeenCalledWith('Review the changes', { effort: undefined, model: undefined });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('can leave an empty Actions menu using Tab or Escape', async () => {
    const { input } = setup({ actions: false });
    await screen.findByRole('button', { name: 'Example' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('action-prompts-dropdown-panel')));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Example' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'High' })));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await act(async () => {});
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('selects actions by word typeahead, ignoring modifiers and resetting across menu handoffs', async () => {
    const { onInsert } = setup();
    await screen.findByRole('button', { name: 'Example' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    const panel = await screen.findByTestId('action-prompts-dropdown-panel');
    await screen.findByTestId('action-prompt-item-types');
    fireEvent.keyDown(panel, { key: 'x', ctrlKey: true });
    fireEvent.keyDown(panel, { key: 'x', isComposing: true });
    for (const key of 'ty') fireEvent.keyDown(panel, { key });
    expect(onInsert).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(panel, { key: 'Enter' }); });
    expect(onInsert).toHaveBeenLastCalledWith('Write type definitions', { effort: undefined, model: undefined });

    fireEvent.click(screen.getByTestId('action-prompts-dropdown'));
    fireEvent.keyDown(screen.getByTestId('action-prompts-dropdown-panel'), { key: 'r' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    const reopenedPanel = screen.getByTestId('action-prompts-dropdown-panel');
    for (const key of 'te') fireEvent.keyDown(reopenedPanel, { key });
    await act(async () => { fireEvent.keyDown(reopenedPanel, { key: 'Enter' }); });
    expect(onInsert).toHaveBeenLastCalledWith('Write regression tests', { effort: undefined, model: undefined });
  });
});

// #1895: a mounted picker must show what main would answer when the menu
// opens, and re-read when main announces a provider's catalog changed.
describe('model picker catalog freshness (#1895)', () => {
  const catalog = (name: string) => ({
    success: true,
    grouped: { 'antigravity-gemini-agent': [{ id: `antigravity-gemini-agent:${name}`, name, provider: 'antigravity-gemini-agent' }] },
  });

  it('re-reads the catalog when the menu opens', async () => {
    const aiGetModels = vi.fn().mockResolvedValue(catalog('Gemini Flash (Antigravity CLI)'));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels } });

    renderModelSelector(<ModelSelector currentModel="antigravity-gemini-agent:agy/gemini-flash" onModelChange={() => {}} />, true);
    await waitFor(() => expect(aiGetModels).toHaveBeenCalledTimes(1));
    expect(aiGetModels.mock.calls[0]).toEqual([]);

    fireEvent.click(screen.getByTestId('model-picker'));
    await waitFor(() => expect(aiGetModels).toHaveBeenCalledTimes(2));
    // The re-read keeps the list on screen rather than a loading row.
    expect(screen.queryByText('Loading models...')).toBeNull();
  });

  it('updates an open menu in place once when main announces a catalog change', async () => {
    const aiGetModels = vi.fn().mockResolvedValue(catalog('Gemini Flash (Antigravity CLI)'));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels } });
    const testStore = createStore();

    renderModelSelector(<ModelSelector currentModel="antigravity-gemini-agent:agy/gemini-flash" onModelChange={() => {}} />, true, testStore);
    fireEvent.click(screen.getByTestId('model-picker'));
    await screen.findByRole('button', { name: 'Gemini Flash (Antigravity CLI)' });
    const callsBefore = aiGetModels.mock.calls.length;

    aiGetModels.mockResolvedValue(catalog('Gemini 4 Carbon'));
    act(() => {
      testStore.set(modelCatalogChangeAtom, { version: 1, provider: 'antigravity-gemini-agent' });
    });

    expect(await screen.findByRole('button', { name: 'Gemini 4 Carbon' })).toBeTruthy();
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(aiGetModels.mock.calls.length).toBe(callsBefore + 1);
  });

  it('keeps the highlighted option when an open menu refreshes', async () => {
    const two = {
      success: true,
      grouped: { 'antigravity-gemini-agent': [
        { id: 'antigravity-gemini-agent:agy/gemini-flash', name: 'Gemini Flash', provider: 'antigravity-gemini-agent' },
        { id: 'antigravity-gemini-agent:gemini-4-neon', name: 'Gemini 4 Neon', provider: 'antigravity-gemini-agent' },
      ] },
    };
    const aiGetModels = vi.fn().mockResolvedValue(two);
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { aiGetModels } });
    const testStore = createStore();

    renderModelSelector(<ModelSelector currentModel="antigravity-gemini-agent:agy/gemini-flash" onModelChange={() => {}} />, true, testStore);
    fireEvent.click(screen.getByTestId('model-picker'));
    const flash = await screen.findByRole('button', { name: 'Gemini Flash' });
    await waitFor(() => expect(document.activeElement).toBe(flash));
    fireEvent.keyDown(flash, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Gemini 4 Neon' }));

    aiGetModels.mockResolvedValue({
      success: true,
      grouped: { 'antigravity-gemini-agent': [
        ...two.grouped['antigravity-gemini-agent'],
        { id: 'antigravity-gemini-agent:gemini-4-carbon', name: 'Gemini 4 Carbon', provider: 'antigravity-gemini-agent' },
      ] },
    });
    act(() => {
      testStore.set(modelCatalogChangeAtom, { version: 1, provider: 'antigravity-gemini-agent' });
    });
    await screen.findByRole('button', { name: 'Gemini 4 Carbon' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Gemini 4 Neon' }));
  });
});
