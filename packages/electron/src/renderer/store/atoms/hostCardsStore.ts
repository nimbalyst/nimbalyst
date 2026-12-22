/**
 * The question and plan card state of each watched remote host session, one
 * per session key, in renderer memory only. This module is the only writer:
 * the state atom is private, `hostCardsAtom` is read-only, and every change
 * goes through `dispatchHostCards`, `beginHostCardAnswer` or
 * `resetHostCards`, each a call of the pure reducer in `hostCards.ts`.
 *
 * The state lives as long as the watch in `remoteSessionViews.ts`, never as
 * long as a component: that listener feeds each publication and resets it
 * when the last view of the session lets go.
 */

import { atom, type Atom } from 'jotai';
import { store as defaultStore } from '@nimbalyst/runtime/store/store';
import type { WidgetDecisionStatus } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/InteractiveWidgetHost';
import { atomFamily } from '../debug/atomFamilyRegistry';
import {
  beginHostAnswer,
  EMPTY_HOST_CARDS,
  reduceHostCards,
  WAITING_HOST_CARD_STATUS,
  type HostCardsEvent,
  type HostCardsState,
  type HostSendCommand,
} from '../../components/UnifiedAI/hostCards';

type StoreLike = Pick<typeof defaultStore, 'get' | 'set'>;

/**
 * Not exported. Kept for the window's life once a session was watched (one
 * empty state per session key): removing a member would leave a mounted
 * card's derived atom reading an orphan.
 */
const hostCardsStateAtom = atomFamily((_sessionKey: string) => atom<HostCardsState>(EMPTY_HOST_CARDS));

/** Read-only view of one session's card state. */
export const hostCardsAtom = atomFamily((sessionKey: string): Atom<HostCardsState> => atom((get) => get(hostCardsStateAtom(sessionKey))));

export function dispatchHostCards(sessionKey: string, event: HostCardsEvent, target: StoreLike = defaultStore): void {
  const before = target.get(hostCardsStateAtom(sessionKey));
  const next = reduceHostCards(before, event);
  if (next !== before) target.set(hostCardsStateAtom(sessionKey), next);
}

/** A click: the attempt starts in the same turn (the card is held at once), and the command says what to send, or null. */
export function beginHostCardAnswer(sessionKey: string, toolCallId: string, body: string, freshAnswerId: string, target: StoreLike = defaultStore): HostSendCommand | null {
  const before = target.get(hostCardsStateAtom(sessionKey));
  const { state, command } = beginHostAnswer(before, toolCallId, body, freshAnswerId);
  if (state !== before) target.set(hostCardsStateAtom(sessionKey), state);
  return command;
}

export function resetHostCards(sessionKey: string, target: StoreLike = defaultStore): void {
  dispatchHostCards(sessionKey, { type: 'reset' }, target);
}

/** One card's status, read-only. A new small atom per call; a widget keeps its own in a memo. */
export function createHostCardStatusAtom(sessionKey: string, toolCallId: string): Atom<WidgetDecisionStatus> {
  return atom((get) => get(hostCardsStateAtom(sessionKey)).statuses.get(toolCallId) ?? WAITING_HOST_CARD_STATUS);
}
