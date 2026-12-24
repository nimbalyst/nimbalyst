/**
 * One handshake with one endpoint, from the client's side: message 1, message
 * 2 within 5 seconds, then the encrypted pipe with the client's `open` already
 * sent. Which endpoint to try, and how often, is `clientTransport.ts`.
 */

import {
  RELAY_FRAME_MESSAGE_1,
  RELAY_FRAME_MESSAGE_2,
  RELAY_FRAME_RECORD,
  RELAY_FRAME_RESET,
  RELAY_HANDSHAKE_WAIT_MS,
  RELAY_OPEN_JOIN_BODY_BYTES,
  RELAY_RESET_HANDSHAKE_FAILED,
  RELAY_RESULT_APPROVED,
  RELAY_RESULT_DENIED,
  cleanDeviceName,
  type RelayHelloPayload,
  type RelayPeer,
} from '@nimbalyst/collab-protocol';

import type { HostRouteFailure } from '../pipe';
import { createDeadline, type RelayClock } from './clock';
import { newRelayId, type RelayKeyPair } from './keys';
import type { RelayChannel, RelayLink } from './link';
import { RelayHandshake, type RelayTransportKeys } from './noise';
import { createRecordPipe, type RekeyLimits, type RelayPipeEnd, type RelayRecordPipe } from './recordPipe';
import { encodeHandshakePayload, parseReplyPayload, relayPrologue, type RelayReplyPayload } from './wire';

export interface RelayAttemptOptions {
  link: RelayLink;
  /** This device's own id, as its socket stated it. */
  device: string;
  clock: RelayClock;
  identity: RelayKeyPair;
  /** The entry to try: where to send, and the device id both sides hash. Its key is not used. */
  peer: RelayPeer;
  /** The host's key as this device has it on record. For a join, the one the roster states. */
  hostKey: Uint8Array;
  name: string;
  kind: 'desktop' | 'mobile';
  /** Present a code's token. */
  admit?: { token: string };
  /** Ask to be let in. `commit` goes in message 1; the 16 bytes it commits to go in `open`. */
  join?: { commit: string; opening: Uint8Array };
  /** What a person is told when an attached pipe ends. */
  failureFor?(end: RelayPipeEnd): HostRouteFailure | undefined;
  onRekeyDue?(): void;
  /** Lowered only by tests. */
  limits?: Partial<RekeyLimits>;
  signal?: AbortSignal;
}

/** How a wait for a person ended. `closed`: with no answer. */
export type RelayWaitOutcome = 'approved' | 'denied' | 'expired' | 'closed';

export interface RelayWaitingPipe {
  readonly outcome: Promise<RelayWaitOutcome>;
  close(reason: number): void;
}

export type RelayAttemptResult =
  /** Open: `open` is sent, and data may follow at once. */
  | { result: 'ok'; hostName: string; pipe: RelayRecordPipe }
  /** The host asks a person. Never becomes a pipe that carries the protocol. */
  | { result: 'pending'; hostName: string; requestId: string; expiresInMs: number; nonce?: Buffer; waiting: RelayWaitingPipe }
  /** The host proved who it is and said no. */
  | { result: 'refused'; hostName: string; reason: string }
  /**
   * `noAnswer`: nothing within 5 seconds. `notVerified`: what came back was
   * not from the holder of the key on record, or the host could not read what
   * was sent. `gone`: the endpoint or this device's socket went.
   */
  | { result: 'failed'; why: 'noAnswer' | 'notVerified' | 'gone' };

export function attemptRelayPipe(options: RelayAttemptOptions): Promise<RelayAttemptResult> {
  const { link, peer, clock } = options;
  if (options.admit && options.join) throw new Error('A handshake carries a token or a request to join, not both.');
  if (options.join && options.join.opening.length !== RELAY_OPEN_JOIN_BODY_BYTES) throw new Error('A request to join opens with 16 bytes.');

  return new Promise<RelayAttemptResult>((resolve) => {
    // Fresh for every attempt: the host drops a pair it has seen.
    const pipeId = newRelayId();
    const handshake = RelayHandshake.initiator({
      local: options.identity,
      remotePublic: options.hostKey,
      prologue: relayPrologue({ initiatorEndpoint: link.endpoint, responderEndpoint: peer.endpoint, pipe: pipeId, initiatorDevice: options.device, responderDevice: peer.device }),
    });
    const payload: RelayHelloPayload = {
      v: 1, name: cleanDeviceName(options.name), kind: options.kind,
      ...(options.admit ? { admit: { token: options.admit.token } } : {}),
      ...(options.join ? { join: { commit: options.join.commit } } : {}),
    };

    let settled = false;
    let pipe: RelayRecordPipe | null = null;
    let channel: RelayChannel | null = null;
    const limit = createDeadline(clock, () => fail('noAnswer'));
    const aborted = () => fail('gone');

    function settle(result: RelayAttemptResult): void {
      if (settled) return;
      settled = true;
      limit.clear();
      options.signal?.removeEventListener('abort', aborted);
      if (!pipe) { handshake.destroy(); channel?.release(); }
      resolve(result);
    }

    function fail(why: 'noAnswer' | 'notVerified' | 'gone'): void { settle({ result: 'failed', why }); }

    if (options.signal?.aborted) { fail('gone'); return; }
    let message1: Buffer;
    try {
      message1 = handshake.writeMessage1(encodeHandshakePayload(payload));
      channel = link.open(peer.endpoint, pipeId, {
        frame(kind, bytes) {
          if (pipe) {
            if (kind === RELAY_FRAME_RECORD) pipe.receive(bytes);
            else if (kind === RELAY_FRAME_RESET) pipe.ended('reset');
          } else if (kind === RELAY_FRAME_MESSAGE_2) {
            onMessage2(bytes);
          } else if (kind === RELAY_FRAME_RESET) {
            // Anyone on the way could have written it, so it only ever ends this one attempt.
            fail(bytes[0] === RELAY_RESET_HANDSHAKE_FAILED ? 'notVerified' : 'gone');
          }
        },
        writable: () => pipe?.writable(),
        gone(detail) { if (pipe) pipe.ended('gone', detail); else fail('gone'); },
      });
    } catch {
      // A key on record that gives no secret, or a link that closed just now.
      fail(link.closed ? 'gone' : 'notVerified');
      return;
    }

    function onMessage2(bytes: Uint8Array): void {
      if (settled) return;
      let keys: RelayTransportKeys;
      let reply: RelayReplyPayload | null;
      try {
        const read = handshake.readMessage2(bytes);
        keys = read.keys;
        reply = parseReplyPayload(read.payload, options.join !== undefined);
      } catch {
        fail('notVerified');
        return;
      }
      if (!reply) { keys.destroy(); fail('notVerified'); return; }
      if (reply.result === 'refused') {
        keys.destroy();
        settle({ result: 'refused', hostName: reply.hostName, reason: reply.reason });
        return;
      }
      let outcome: RelayWaitOutcome = 'closed';
      let ended!: (outcome: RelayWaitOutcome) => void;
      const waited = new Promise<RelayWaitOutcome>((done) => { ended = done; });
      const waiting = reply.result === 'pending';
      const opened = createRecordPipe({
        side: 'client',
        waiting,
        keys,
        clock,
        transport: channel!,
        ...(options.join ? { openBody: options.join.opening } : {}),
        ...(options.limits ? { limits: options.limits } : {}),
        ...(options.failureFor ? { failureFor: options.failureFor } : {}),
        ...(options.onRekeyDue ? { onRekeyDue: options.onRekeyDue } : {}),
        onResult(status) { outcome = status === RELAY_RESULT_APPROVED ? 'approved' : status === RELAY_RESULT_DENIED ? 'denied' : 'expired'; },
        onEnd() { channel!.release(); ended(outcome); },
      });
      pipe = opened;
      if (reply.result === 'pending') {
        const { hostName, requestId, expiresInMs, nonce } = reply;
        settle({ result: 'pending', hostName, requestId, expiresInMs, ...(nonce ? { nonce } : {}), waiting: { outcome: waited, close: opened.close } });
      } else {
        settle({ result: 'ok', hostName: reply.hostName, pipe: opened });
      }
    }

    options.signal?.addEventListener('abort', aborted);
    limit.set(clock.now() + RELAY_HANDSHAKE_WAIT_MS);
    channel.send(RELAY_FRAME_MESSAGE_1, message1);
  });
}
