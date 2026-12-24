/**
 * Keeps one relay socket inside the budget the room gives it, so a burst waits
 * here and is never refused there: at most 5,400 frames and 360 MiB in any 60
 * seconds.
 *
 * Stream data asks first (`hasRoomForData`) and waits in its own pipe, where
 * it is counted as unsent. Everything else is handed over already encrypted,
 * and what is over the budget waits here in order. While anything waits here
 * no data goes, so the frames of a pipe leave in the order of their counters.
 */

import { RELAY_BUDGET_WINDOW_MS, RELAY_PACE_BYTES, RELAY_PACE_FRAMES } from '@nimbalyst/collab-protocol';

import { createDeadline, type RelayClock } from './clock';
import { RELAY_PACE_RESERVED_BYTES, RELAY_PACE_RESERVED_FRAMES } from './policy';

export interface Pacer {
  /** Send now, or when the budget allows, in the order given. */
  push(frame: Uint8Array): void;
  hasRoomForData(frameBytes: number): boolean;
  /** `onRoom` is called once data that was refused may have room. */
  wantRoom(): void;
  stop(): void;
}

/** Frames of at most 65,571 bytes reach the number long before the bytes, which are a ceiling and not what holds in practice. */
const LIMITS = { frames: RELAY_PACE_FRAMES, bytes: RELAY_PACE_BYTES };

/** `limits` is lowered only by tests. */
export function createPacer(clock: RelayClock, send: (frame: Uint8Array) => void, onRoom: () => void, limits = LIMITS): Pacer {
  /** What was sent in the last 60 seconds, oldest first from `head`. */
  let sent: Array<{ at: number; bytes: number }> = [];
  let head = 0;
  let sentBytes = 0;
  let waiting: Uint8Array[] = [];
  let roomWanted = false;
  let stopped = false;
  const next = createDeadline(clock, () => pump());

  function expire(): void {
    const now = clock.now();
    while (head < sent.length && now - sent[head].at >= RELAY_BUDGET_WINDOW_MS) {
      sentBytes -= sent[head].bytes;
      head += 1;
    }
    if (head > RELAY_PACE_FRAMES) { sent = sent.slice(head); head = 0; }
  }

  function fits(frameBytes: number, frames: number, bytes: number): boolean {
    expire();
    return sent.length - head < frames && sentBytes + frameBytes <= bytes;
  }

  function transmit(frame: Uint8Array): void {
    sent.push({ at: clock.now(), bytes: frame.length });
    sentBytes += frame.length;
    send(frame);
  }

  function hasRoomForData(frameBytes: number): boolean {
    return !stopped && waiting.length === 0
      && fits(frameBytes, limits.frames - RELAY_PACE_RESERVED_FRAMES, limits.bytes - RELAY_PACE_RESERVED_BYTES);
  }

  /** The oldest frame counted leaves the window at a known time; nothing can go before it. */
  function schedule(): void {
    if (stopped || (waiting.length === 0 && !roomWanted)) return;
    expire();
    next.set(head < sent.length ? sent[head].at + RELAY_BUDGET_WINDOW_MS : clock.now());
  }

  function pump(): void {
    while (!stopped && waiting.length > 0 && fits(waiting[0].length, limits.frames, limits.bytes)) transmit(waiting.shift()!);
    if (waiting.length === 0 && roomWanted) {
      roomWanted = false;
      onRoom();
    }
    schedule();
  }

  return {
    push(frame) {
      if (stopped) return;
      if (waiting.length === 0 && fits(frame.length, limits.frames, limits.bytes)) { transmit(frame); return; }
      waiting.push(frame);
      schedule();
    },
    hasRoomForData,
    wantRoom() {
      roomWanted = true;
      schedule();
    },
    stop() {
      stopped = true;
      waiting = [];
      next.clear();
    },
  };
}
