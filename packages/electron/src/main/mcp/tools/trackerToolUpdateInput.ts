/**
 * `customFields` is the bag where synced items keep comments and other fields,
 * not a field itself. Writing it whole replaced that bag on update, and on
 * create a status inside it skipped the human-only check while the record view
 * lifted it over the real status. Unpack an object passed under that name into
 * single fields before the status checks and the writes, so every later step
 * sees the same fields. A key given directly in `fields` wins over the same key
 * inside the object. Shared by tracker_create and tracker_update (#2165).
 */
export function unpackFieldsCustomFields(args: any): void {
  const nested = args?.fields?.customFields;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const { customFields: _ignored, ...innerFields } = nested as Record<string, unknown>;
    const { customFields: _bag, ...directFields } = args.fields as Record<string, unknown>;
    args.fields = { ...innerFields, ...directFields };
  }
}

/** Validate the mutation target before looking up or preparing any item. */
export function prepareTrackerUpdateInput(args: any): void {
  if (typeof args?.id !== 'string' || !args.id.trim()) {
    throw new Error('tracker_update requires a non-empty string id. Use id, not itemId.');
  }

  assertTagList(args, 'tags', true);
  assertTagList(args, 'typeTags', false);

  unpackFieldsCustomFields(args);
  if (args.fields && typeof args.fields === 'object' && args.fields.tags !== null) {
    assertTagList(args.fields, 'tags', false);
  }

  // A description in the generic fields bag must seed the canonical body just
  // like a top-level description, without also writing data.description.
  if (
    args.fields &&
    typeof args.fields === 'object' &&
    args.fields.description !== undefined &&
    args.description === undefined
  ) {
    args.description = args.fields.description;
    delete args.fields.description;
  }
}

/**
 * Refuse a tag value that is not a list of strings, before anything is written.
 * Turning a wrong shape into an empty list used to wipe every tag and report
 * success.
 *
 * Args:
 *     args (any): The tracker_update arguments, or their `fields` bag;
 *         `null` tags become `[]` when `nullClears` is set.
 *     key ('tags' | 'typeTags'): The argument to check.
 *     nullClears (boolean): Whether `null` means "clear the list".
 *
 * Raises:
 *     Error: The value is set but is not an array of strings.
 */
function assertTagList(args: any, key: 'tags' | 'typeTags', nullClears: boolean): void {
  const value = args[key];
  if (value === undefined) return;
  if (value === null && nullClears) {
    args[key] = [];
    return;
  }
  if (!Array.isArray(value) || !value.every((tag) => typeof tag === 'string')) {
    throw new Error(`tracker_update ${key} must be a list of strings, for example ["ui", "login"].`);
  }
}
