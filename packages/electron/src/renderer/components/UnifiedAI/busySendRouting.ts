import type { SettingValue } from '../../../shared/settings/keys';

export type BusySendBehavior = SettingValue<'ai.busySendBehavior'>;

/**
 * What Enter does while a turn is running (#1978). The setting defaults to
 * queue, which is what Enter always did. Steering carries text only, so a
 * draft with attachments, or a provider that cannot take mid-turn input,
 * queues instead.
 */
export function resolveBusySendAction(
  behavior: BusySendBehavior | undefined,
  { midTurnInput, hasAttachments }: { midTurnInput: boolean | undefined; hasAttachments: boolean },
): BusySendBehavior {
  if (behavior === 'steer') {
    return midTurnInput && !hasAttachments ? 'steer' : 'queue';
  }
  return behavior === 'interrupt' ? 'interrupt' : 'queue';
}

export const BUSY_SEND_PLACEHOLDERS: Record<BusySendBehavior, string> = {
  queue: 'Agent is working... (Enter to queue for after this turn)',
  interrupt: 'Agent is working... (Enter to interrupt and send)',
  steer: 'Agent is working... (Enter to send into the running turn)',
};
