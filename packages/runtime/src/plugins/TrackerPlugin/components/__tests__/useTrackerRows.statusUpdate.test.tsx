// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrackerRecord } from '../../../../core/TrackerRecord';
import { globalRegistry, type TrackerDataModel } from '../../models';
import { useTrackerRows } from '../useTrackerRows';

vi.mock('../../../../analytics/analyticsHost', () => ({ track: vi.fn() }));

const customType = 'statusBulkRoleSpec';

function registerCustomType(): void {
  const model: TrackerDataModel = {
    type: customType,
    displayName: 'Spec',
    displayNamePlural: 'Specs',
    icon: 'assignment',
    color: '#000000',
    modes: { inline: true, fullDocument: false },
    idPrefix: 'spc',
    idFormat: 'ulid',
    fields: [
      { name: 'title', type: 'string', required: true },
      {
        name: 'phase',
        type: 'select',
        options: [
          { value: 'draft', label: 'Draft' },
          { value: 'reviewing', label: 'Reviewing' },
        ],
      },
    ],
    roles: { title: 'title', workflowStatus: 'phase' },
  };
  globalRegistry.register(model);
}

function makeRecord(id: string): TrackerRecord {
  return {
    id,
    primaryType: customType,
    typeTags: [customType],
    source: 'native',
    archived: false,
    syncStatus: 'local',
    system: {
      workspace: '/workspace',
      createdAt: '2026-06-29T00:00:00.000Z',
      updatedAt: '2026-06-29T00:00:00.000Z',
    },
    fields: { title: `Custom item ${id}`, phase: 'draft' },
  };
}

describe('useTrackerRows bulk status update', () => {
  afterEach(() => {
    globalRegistry.unregister(customType);
    delete (window as any).electronAPI;
    vi.unstubAllGlobals();
  });

  it('writes bulk status updates to the field mapped by workflowStatus', async () => {
    registerCustomType();
    const updateTrackerItem = vi.fn().mockResolvedValue({ success: true });
    const updateTrackerItems = vi.fn(async ({ entries }: { entries: Array<{ itemId: string }> }) => ({
      success: true,
      results: entries.map(entry => ({ itemId: entry.itemId, success: true })),
    }));
    (window as any).electronAPI = {
      documentService: { updateTrackerItem, updateTrackerItems },
    };

    const items = [makeRecord('item-1'), makeRecord('item-2')];
    const { result } = renderHook(() => useTrackerRows({
      items,
      activeTypeFilter: customType,
    }));

    await act(async () => {
      result.current.setSelectedIds(new Set(items.map(item => item.id)));
    });

    await act(async () => {
      await result.current.handleBulkStatusUpdate('reviewing');
    });

    expect(updateTrackerItems).toHaveBeenCalledTimes(1);
    expect(updateTrackerItems).toHaveBeenCalledWith({
      entries: items.map(item => ({
        itemId: item.id,
        storeUpdates: { phase: 'reviewing' },
        sharing: 'personal',
        draftByDefault: false,
      })),
    });
    expect(updateTrackerItem).not.toHaveBeenCalled();
  });
});
