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

export interface SubmitWhileBusyDeps {
  action: BusySendBehavior;
  /** The composer's submission lock, shared with the idle send path. */
  submitting: { current: boolean };
  steer: () => Promise<boolean>;
  queue: () => Promise<boolean>;
  sendQueuedNow: () => Promise<void>;
  onSteered: () => void;
  blocked: (reason: 'steered_mid_turn' | 'queued_while_loading' | 'duplicate_prompt') => void;
}

/**
 * Send while a turn is running (#1978): steer, queue, or queue and interrupt.
 * Holds the composer's submission lock across its awaits, as the idle send
 * path does, so a second Enter before the first resolves is dropped instead
 * of submitting the same draft again (review V2-07).
 */
export async function submitWhileBusy(deps: SubmitWhileBusyDeps): Promise<void> {
  if (deps.submitting.current) {
    deps.blocked('duplicate_prompt');
    return;
  }
  deps.submitting.current = true;
  try {
    if (deps.action === 'steer' && await deps.steer()) {
      deps.onSteered();
      deps.blocked('steered_mid_turn');
      return;
    }
    const queued = await deps.queue();
    if (queued && deps.action === 'interrupt') await deps.sendQueuedNow();
    deps.blocked('queued_while_loading');
  } finally {
    deps.submitting.current = false;
  }
}
