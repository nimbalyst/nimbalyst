/**
 * A permission request that ends without an answer (the cross-device poll
 * timed out, or the turn was aborted) needs a terminal record in the
 * transcript. Without one the prompt card reads as pending and answerable
 * again after reload or resume, and counts as a pending prompt (#1987).
 */

/** Error message the permission pollers reject with when no answer arrived in time. */
export const PERMISSION_TIMED_OUT_MESSAGE = 'Permission request timed out';
/** Error message an aborted turn rejects a waiting permission request with. */
export const PERMISSION_ABORTED_MESSAGE = 'Request aborted';

export type PermissionExpiryReason = 'timeout' | 'aborted';

/**
 * Why a permission request ended without an answer, or null for any other
 * failure. An explicit cancel already writes its own cancellation record.
 */
export function permissionExpiryReason(error: unknown): PermissionExpiryReason | null {
  if (!(error instanceof Error)) return null;
  if (error.message === PERMISSION_TIMED_OUT_MESSAGE) return 'timeout';
  if (error.message === PERMISSION_ABORTED_MESSAGE) return 'aborted';
  return null;
}

/** The persisted result that closes an expired request's prompt card. */
export function createPermissionExpiredMessage(requestId: string, reason: PermissionExpiryReason): string {
  return JSON.stringify({
    type: 'nimbalyst_tool_result',
    tool_use_id: requestId,
    result: JSON.stringify({
      decision: 'deny',
      scope: 'once',
      expired: true,
      reason,
      respondedAt: Date.now(),
    }),
    is_error: true,
  });
}
