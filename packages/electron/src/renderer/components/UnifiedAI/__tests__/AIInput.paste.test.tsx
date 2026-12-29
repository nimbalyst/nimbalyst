// @vitest-environment jsdom
import React, { useState } from 'react';
import { File as NodeFile } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AIInput } from '../AIInput';
import { store as appStore } from '@nimbalyst/runtime/store';
import { settingAtom } from '../../../store/atoms/settingAtomFamily';
import { sessionHasPendingInteractivePromptAtom } from '../../../store/atoms/sessions';
import { DEFAULT_DICTATION_SETTINGS } from '../../../../shared/dictation';
import { dictationSettingsAtom } from '../../../store/atoms/dictation';
import { getDictationTarget } from '../../../dictation/dictationTargets';
import { getDictationController } from '../../../dictation/dictationController';

vi.mock('../AIInputControls', () => ({ AIInputControls: () => null }));
vi.mock('../../../help', () => ({ HelpTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(save?: Promise<unknown>) {
  let resolveClipboard!: (image: { mimeType: string; data: Uint8Array } | null) => void;
  const clipboard = new Promise<{ mimeType: string; data: Uint8Array } | null>(resolve => { resolveClipboard = resolve; });
  const onAttachmentAdd = vi.fn();
  const onSend = vi.fn();
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'attachment:validate') return { valid: true };
    if (channel === 'attachment:save') return save ?? { success: true, attachment: { id: 'pasted' } };
    return {};
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    readWindowsClipboardImage: vi.fn(() => clipboard), invoke,
  } });
  // jsdom's File does not implement arrayBuffer.
  vi.stubGlobal('File', NodeFile);
  function Harness({ sessionId = 'clipboard-test' }: { sessionId?: string }) {
    const [value, setValue] = useState('original');
    return <AIInput value={value} onChange={setValue} onSend={onSend}
      sessionId={sessionId} remoteSession onAttachmentAdd={onAttachmentAdd} />;
  }
  const store = createStore();
  const view = render(<Provider store={store}><Harness /></Provider>);
  const input = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.paste(input, { clipboardData: { items: [], files: [], getData: () => '' } });
  return { input, onAttachmentAdd, onSend, invoke, resolveClipboard, unmount: view.unmount,
    switchSession: () => view.rerender(<Provider store={store}><Harness sessionId="other-session" /></Provider>),
  };
}

it('keeps Stop available for a pending prompt even without the running indicator, and preserves Send', async () => {
  const store = createStore(), sessionId = 'waiting-input-control';
  store.set(sessionHasPendingInteractivePromptAtom(sessionId), true);
  const onCancel = vi.fn(), onSend = vi.fn();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke: vi.fn(async () => ({})) } });
  render(<Provider store={store}><AIInput value="Please continue" onChange={vi.fn()} onSend={onSend}
    sessionId={sessionId} remoteSession isLoading={false} onCancel={onCancel} /></Provider>);
  const stop = screen.getByRole('button', { name: 'Cancel request' });
  expect((stop as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(stop);
  expect(onCancel).toHaveBeenCalledOnce();
  const send = screen.getByRole('button', { name: 'Send message' });
  expect((send as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(send);
  expect(onSend).toHaveBeenCalledWith('Please continue');
  await act(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
  expect(onSend).toHaveBeenCalledTimes(2);
  act(() => { store.set(sessionHasPendingInteractivePromptAtom(sessionId), false); });
  expect(screen.queryByRole('button', { name: 'Cancel request' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Send message' })).toBeDefined();
});

describe('Windows clipboard image paste', () => {
  it('cancels an image read when the paste is undone before the clipboard responds', async () => {
    const { input, onAttachmentAdd, invoke, resolveClipboard } = setup();
    fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
    await act(async () => { resolveClipboard({ mimeType: 'image/png', data: new Uint8Array(8) }); });
    expect(onAttachmentAdd).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith('attachment:save', expect.anything());
    expect(input.value).toBe('original');
  });

  it('preserves edits made while waiting and blocks sending until the image is attached', async () => {
    const { input, onAttachmentAdd, onSend, resolveClipboard } = setup();
    fireEvent.change(input, { target: { value: 'edited while waiting' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => { resolveClipboard({ mimeType: 'image/png', data: new Uint8Array(8) }); });
    expect(onAttachmentAdd).toHaveBeenCalledTimes(1);
    expect(input.value).toMatch(/^edited while waiting @pasted-image-.*\.png $/);
  });

  it('releases the pending state when the clipboard has no image', async () => {
    const { input, onSend, resolveClipboard } = setup();
    await act(async () => { resolveClipboard(null); });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('original');
  });

  it.each(['switchSession', 'unmount'] as const)('discards the clipboard result after %s', async action => {
    const result = setup();
    result[action]();
    await act(async () => { result.resolveClipboard({ mimeType: 'image/png', data: new Uint8Array(8) }); });
    expect(result.onAttachmentAdd).not.toHaveBeenCalled();
    expect(result.invoke).not.toHaveBeenCalledWith('attachment:save', expect.anything());
  });

  it('preserves edits made during attachment storage as well as the clipboard read', async () => {
    let finishSave!: (result: unknown) => void;
    const save = new Promise(resolve => { finishSave = resolve; });
    const { input, resolveClipboard, onAttachmentAdd } = setup(save);
    await act(async () => { resolveClipboard({ mimeType: 'image/png', data: new Uint8Array(8) }); });
    fireEvent.change(input, { target: { value: 'edited during save' } });
    await act(async () => { finishSave({ success: true, attachment: { id: 'pasted' } }); });
    expect(onAttachmentAdd).toHaveBeenCalledTimes(1);
    expect(input.value).toMatch(/^edited during save @pasted-image-.*\.png $/);
  });
});

describe('dictation in the agent input', () => {
  function renderInput(enabled: boolean) {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke: vi.fn(async () => ({})) } });
    const onSend = vi.fn();
    function Harness() {
      const [value, setValue] = useState('fix the bug');
      return <AIInput value={value} onChange={setValue} onSend={onSend} sessionId="dictation-test" remoteSession />;
    }
    const store = createStore();
    store.set(dictationSettingsAtom, { ...DEFAULT_DICTATION_SETTINGS, enabled });
    render(<Provider store={store}><Harness /></Provider>);
    return { input: screen.getByRole('textbox') as HTMLTextAreaElement, onSend };
  }

  it('renders no mic button when dictation is disabled in Settings', () => {
    renderInput(false);
    expect(screen.queryByTestId('dictation-button')).toBeNull();
    cleanup();
    renderInput(true);
    expect(screen.getAllByTestId('dictation-button')).toHaveLength(1);
  });

  it('writes partials and finals into the draft at the caret without sending', () => {
    const { input, onSend } = renderInput(true);
    input.focus();
    input.setSelectionRange(7, 7);
    const target = getDictationTarget('agent-input:dictation-test')!;
    act(() => target.showPartial!('log'));
    expect(input.value).toBe('fix the log bug');
    act(() => target.commitFinal('login'));
    expect(input.value).toBe('fix the login bug');
    act(() => target.showPartial!('discard'));
    act(() => target.clearPartial());
    expect(input.value).toBe('fix the login bug');
    expect(onSend).not.toHaveBeenCalled();
    // The committed phrase is one undo step.
    fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
    expect(input.value).toBe('fix the bug');
  });

  it('stops dictation on send and sends the visible text, partial included', () => {
    const { input, onSend } = renderInput(true);
    input.focus();
    input.setSelectionRange(11, 11);
    const controller = getDictationController();
    vi.spyOn(controller, 'isRecording').mockImplementation((key) => key === 'agent-input:dictation-test');
    const stop = vi.spyOn(controller, 'stop').mockImplementation(() => {
      // The real stop(true) clears the pending partial through the target.
      getDictationTarget('agent-input:dictation-test')!.clearPartial();
    });
    const target = getDictationTarget('agent-input:dictation-test')!;
    act(() => target.showPartial!('now'));
    expect(input.value).toBe('fix the bug now');

    fireEvent.keyDown(input, { key: 'Enter' });

    expect(stop).toHaveBeenCalledWith(true);
    expect(onSend).toHaveBeenCalledWith('fix the bug now');
    // Stopping must not strip the partial out of the text that was just sent.
    expect(input.value).toBe('fix the bug now');
    vi.restoreAllMocks();
  });
});

describe('chords on a Russian layout', () => {
  it.each([['я', 'Я'], ['z', 'Z']])('undoes with Ctrl+%s and redoes with Ctrl+Shift+%s', (key, shifted) => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: 'original edited' } });
    fireEvent.keyDown(input, { key, code: 'KeyZ', ctrlKey: true });
    expect(input.value).toBe('original');
    // Ctrl+Shift+Y is not redo.
    fireEvent.keyDown(input, { key: 'Y', code: 'KeyY', ctrlKey: true, shiftKey: true });
    expect(input.value).toBe('original');
    fireEvent.keyDown(input, { key: shifted, code: 'KeyZ', ctrlKey: true, shiftKey: true });
    expect(input.value).toBe('original edited');
  });

  it('pastes as text with Ctrl+Shift+V, and not while that is turned off', async () => {
    const { input } = setup();
    const readClipboard = vi.fn(async () => ({ text: 'pasted' }));
    Object.assign((window as unknown as { electronAPI: object }).electronAPI, { readClipboard });
    const pressPaste = () => fireEvent.keyDown(input, { key: 'М', code: 'KeyV', ctrlKey: true, shiftKey: true });
    appStore.set(settingAtom('keyboard.disabledShortcuts'), ['edit.pasteAsText']);
    try {
      // fireEvent returns false when the handler prevented the default.
      expect(pressPaste()).toBe(true);
      expect(readClipboard).not.toHaveBeenCalled();
    } finally {
      appStore.set(settingAtom('keyboard.disabledShortcuts'), []);
    }
    await act(async () => { expect(pressPaste()).toBe(false); });
    expect(readClipboard).toHaveBeenCalledTimes(1);
    expect(input.value).toContain('pasted');
  });
});
