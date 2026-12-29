// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AIInput } from '../../components/UnifiedAI/AIInput';
import { WalkthroughCallout } from '../components/WalkthroughCallout';
import type { WalkthroughDefinition } from '../types';

vi.mock('../../components/UnifiedAI/AIInputControls', () => ({ AIInputControls: () => null }));
vi.mock('../../help', () => ({ HelpTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));

const definition: WalkthroughDefinition = {
  id: 'test',
  name: 'Test',
  version: 1,
  trigger: { screen: '*' },
  steps: [{ id: 'step', target: { testId: 'missing' }, title: 'Title', body: 'Body', placement: 'bottom' }],
};

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke: vi.fn(async () => ({})) } });
});

afterEach(cleanup);

function setup({ isLoading, value = '' }: { isLoading: boolean; value?: string }) {
  const onCancel = vi.fn();
  const onChange = vi.fn();
  const onDismiss = vi.fn();
  render(
    <>
      <AIInput value={value} onChange={onChange} onSend={vi.fn()} onCancel={onCancel} isLoading={isLoading}
        sessionId="walkthrough-escape" provider="claude-code" />
      <button>Elsewhere</button>
      <WalkthroughCallout definition={definition} stepIndex={0} onNext={vi.fn()} onBack={vi.fn()}
        onDismiss={onDismiss} onComplete={vi.fn()} />
    </>
  );
  return { onCancel, onChange, onDismiss };
}

it('Escape in the message box stops the running reply and closes the callout', () => {
  const { onCancel, onDismiss } = setup({ isLoading: true });
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onDismiss).toHaveBeenCalledOnce();
});

it('Escape outside the message box only closes the callout', () => {
  const { onCancel, onDismiss } = setup({ isLoading: true });
  fireEvent.keyDown(screen.getByRole('button', { name: 'Elsewhere' }), { key: 'Escape' });
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(onCancel).not.toHaveBeenCalled();
});

it.each([false, true])('Escape in a memory draft only closes the callout (reply running: %s)', isLoading => {
  const { onCancel, onChange, onDismiss } = setup({ isLoading, value: '# remember this' });
  screen.getByText('Adding to memory');
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(onCancel).not.toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalled();
});
