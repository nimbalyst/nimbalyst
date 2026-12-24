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

/** For a turn-bound provider (`midTurnInputTurnBound`), a missing IPC reply
 * may follow a successful write, so it reads as uncertain. Other providers
 * keep the fallback that a failed IPC call sent nothing. */
export function steerDelivery(result: unknown, turnBound: boolean | undefined): boolean | null {
  const delivered = (result as { delivered?: unknown } | null)?.delivered;
  if (typeof delivered === 'boolean') return delivered;
  return delivered === null || turnBound ? null : false;
}

export interface SubmitWhileBusyDeps {
  action: BusySendBehavior;
  /** The composer's submission lock, shared with the idle send path. */
  submitting: { current: boolean };
  /** null means the message may already have reached the running turn. */
  steer: () => Promise<boolean | null>;
  queue: () => Promise<boolean>;
  sendQueuedNow: () => Promise<void>;
  onSteered: () => void;
  onUnconfirmed: () => void;
  blocked: (reason: 'steered_mid_turn' | 'queued_while_loading' | 'duplicate_prompt' | 'ipc_error') => void;
}

/**
 * Send while a turn is running (#1978): steer, queue, or queue and interrupt.
 * Holds the composer's submission lock until the draft is accepted (steered,
 * or queued and cleared from the composer), as the idle send path holds it
 * until the draft is recorded. A second Enter on the same draft before then
 * is dropped instead of submitting it again (review V2-07). The lock is not
 * held through the interrupt: a different draft entered then is queued, as it
 * was before the lock existed.
 */
export async function submitWhileBusy(deps: SubmitWhileBusyDeps): Promise<void> {
  if (deps.submitting.current) {
    deps.blocked('duplicate_prompt');
    return;
  }
  deps.submitting.current = true;
  let held = true;
  // Once released, the lock may belong to the next draft; never clear it again.
  const release = () => {
    if (!held) return;
    held = false;
    deps.submitting.current = false;
  };
  try {
    if (deps.action === 'steer') {
      const delivered = await deps.steer();
      if (delivered !== false) {
        if (delivered === true) deps.onSteered();
        else deps.onUnconfirmed();
        release();
        deps.blocked(delivered === true ? 'steered_mid_turn' : 'ipc_error');
        return;
      }
    }
    const queued = await deps.queue();
    release();
    if (queued && deps.action === 'interrupt') await deps.sendQueuedNow();
    deps.blocked('queued_while_loading');
  } finally {
    release();
  }
}
