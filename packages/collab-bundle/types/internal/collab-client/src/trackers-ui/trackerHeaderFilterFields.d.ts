/**
 * Option lists for the tracker header's column filters.
 *
 * A filter dropdown offers the values actually present in the current rows, with
 * counts, rather than the schema's full vocabulary. Relationship and identity
 * values arrive as objects, so this owns the one place that decides which key
 * identifies such a value and which one labels it.
 */
import type { TrackerRecord } from '../../../runtime/src/core/TrackerRecord';
import type { TrackerFilterField } from './trackerFilterFields';
/**
 * `resolveItemLabel` returns the live title of any tracker item by id, across
 * all items rather than only the view's rows: a Tasks view links milestones that
 * are not among its rows, and items often store a relationship as `{ itemId }`
 * with no title (#1950). The option value stays the id so filters and saved
 * views survive a rename; only the label follows the live title.
 */
export declare function buildHeaderFilterFields(filterFields: TrackerFilterField[], items: TrackerRecord[], getViewFilterValue: (item: TrackerRecord, fieldId: string) => unknown, resolveItemLabel?: (itemId: string) => string | undefined): TrackerFilterField[];
