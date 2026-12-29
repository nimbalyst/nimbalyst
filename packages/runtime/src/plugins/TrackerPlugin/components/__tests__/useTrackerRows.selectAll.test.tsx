// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TrackerRecord } from '../../../../core/TrackerRecord';
import { useTrackerRows } from '../useTrackerRows';

vi.mock('../../../../analytics/analyticsHost', () => ({ track: vi.fn() }));

const items = ['one', 'two'].map(id => ({
  id, primaryType: 'task', typeTags: ['task'], source: 'native', archived: false, syncStatus: 'local',
  system: { workspace: '/workspace', createdAt: '2026-07-23T00:00:00.000Z', updatedAt: '2026-07-23T00:00:00.000Z' },
  fields: { title: id },
})) as TrackerRecord[];

function List(): React.ReactElement {
  const { containerRef, selectedIds } = useTrackerRows({ items, activeTypeFilter: 'task' });
  return (
    <div ref={containerRef} data-testid="list" data-selected={selectedIds.size}>
      <input aria-label="title" />
    </div>
  );
}

afterEach(cleanup);

describe('select all in the tracker list', () => {
  it.each(['a', 'ф'])('selects every row with Ctrl+%s', (key) => {
    render(<List />);
    fireEvent.keyDown(screen.getByTestId('list'), { key, code: 'KeyA', ctrlKey: true });
    expect(screen.getByTestId('list').dataset.selected).toBe('2');
  });

  it.each(['a', 'ф'])('leaves Ctrl+%s to the inline title input', (key) => {
    render(<List />);
    expect(fireEvent.keyDown(screen.getByLabelText('title'), { key, code: 'KeyA', ctrlKey: true })).toBe(true);
    expect(screen.getByTestId('list').dataset.selected).toBe('0');
  });
});
