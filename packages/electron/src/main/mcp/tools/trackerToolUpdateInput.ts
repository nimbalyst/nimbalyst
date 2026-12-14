/** Validate the mutation target before looking up or preparing any item. */
export function prepareTrackerUpdateInput(args: any): void {
  if (typeof args?.id !== 'string' || !args.id.trim()) {
    throw new Error('tracker_update requires a non-empty string id. Use id, not itemId.');
  }

  // `customFields` is the bag where synced items keep comments and other
  // fields, not a field itself. Writing it whole replaced that bag. Unpack an
  // object passed under that name into single fields here, before the status
  // checks and the writes, so every later step sees the same fields. A key
  // given directly in `fields` wins over the same key inside the object.
  const nested = args.fields?.customFields;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const { customFields: _ignored, ...innerFields } = nested as Record<string, unknown>;
    const { customFields: _bag, ...directFields } = args.fields as Record<string, unknown>;
    args.fields = { ...innerFields, ...directFields };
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
