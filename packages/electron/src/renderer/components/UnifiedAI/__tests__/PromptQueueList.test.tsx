// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PromptQueueList } from '../PromptQueueList';

const widget = {
  id: 'widget', prompt: 'Selected blue', timestamp: 1,
  widgetSender: { extensionId: 'com.test.colors' },
};

afterEach(cleanup);

it('shows the extension sender on a stopped widget prompt', () => {
  render(<PromptQueueList queue={[]} stopped={[widget]} onCancel={vi.fn()} />);

  expect(screen.getByText('From com.test.colors widget').closest('.prompt-queue-item-stopped')?.textContent)
    .toContain('Selected blue');
});

it('makes user authorship explicit when putting a stopped widget prompt in the composer', () => {
  const onEditStopped = vi.fn();
  const typed = { id: 'typed', prompt: 'Typed prompt', timestamp: 2 };
  render(<PromptQueueList queue={[]} stopped={[widget, typed]} onCancel={vi.fn()} onEditStopped={onEditStopped} />);

  const editWidget = screen.getByRole('button', { name: 'Edit as your message' });
  expect(editWidget.textContent).toBe('Edit as your message');
  fireEvent.click(editWidget);
  fireEvent.click(screen.getByTitle('Put this prompt back in the input'));

  expect(onEditStopped.mock.calls).toEqual([
    ['widget', 'Selected blue'],
    ['typed', 'Typed prompt'],
  ]);
});
