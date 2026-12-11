// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { TrackerRecord } from '@nimbalyst/runtime/core/TrackerRecord';
import { buildHeaderFilterFields } from '../trackerHeaderFilterFields';
import type { TrackerFilterField } from '../trackerFilterFields';

const collectionField: TrackerFilterField = {
  id: 'collection',
  label: 'Collection',
  type: 'relationship',
};

function task(id: string, collection: unknown): TrackerRecord {
  return { id, fields: { collection } } as unknown as TrackerRecord;
}

const readField = (item: TrackerRecord, fieldId: string): unknown =>
  (item as unknown as { fields: Record<string, unknown> }).fields[fieldId];

describe('buildHeaderFilterFields', () => {
  it('labels relationship options with the live title of items outside the view, keeping the id as the value', () => {
    // #1950: tasks store only `{ itemId }` for their milestone, and the
    // milestones themselves are not among the view's rows.
    const items = [
      task('t1', [{ itemId: 'milestone_a' }]),
      task('t2', [{ itemId: 'milestone_a' }]),
      // A stale stored title loses to the live one (milestone was renamed).
      task('t3', [{ itemId: 'milestone_b', title: 'Old name' }]),
      // An id nothing resolves still falls back to stored title, then the id.
      task('t4', [{ itemId: 'milestone_gone' }]),
    ];
    const liveTitles = new Map([
      ['milestone_a', 'Q4 launch'],
      ['milestone_b', 'Beta'],
    ]);

    const [field] = buildHeaderFilterFields(
      [collectionField],
      items,
      readField,
      itemId => liveTitles.get(itemId),
    );

    expect(field.options).toEqual([
      { value: 'milestone_b', label: 'Beta', count: 1, color: undefined, icon: undefined },
      { value: 'milestone_gone', label: 'milestone_gone', count: 1, color: undefined, icon: undefined },
      { value: 'milestone_a', label: 'Q4 launch', count: 2, color: undefined, icon: undefined },
    ]);
  });
});
