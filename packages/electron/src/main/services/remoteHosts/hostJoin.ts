/**
 * Letting this computer in to a host it has no ssh access to: with a pasted
 * code, or by asking and having somebody allow it. One of each at a time, and
 * each is started by a person and never again by itself: a request to join is
 * a guess for whoever poses as the host.
 *
 * A pasted code is read here and nothing is sent for one that names another
 * server. What this computer keeps of a host is its key, and only from a code,
 * or after somebody said that both computers showed the same characters.
 */

import {
  RELAY_CLOSE_REASON_NORMAL,
  type RelayPeer,
} from '@nimbalyst/collab-protocol';
import { createDeadline } from '@nimbalyst/runtime/sync/hostSession/relay/clock';
import { decodeRelayCode, RelayCodeError, type RelayCode } from '@nimbalyst/runtime/sync/hostSession/relay/code';
import { attemptRelayPipe, type RelayAttemptResult } from '@nimbalyst/runtime/sync/hostSession/relay/connect';
import type { RelayDevice } from '@nimbalyst/runtime/sync/hostSession/relay/device';
import { askToJoin, type JoinAttempt } from '@nimbalyst/runtime/sync/hostSession/relay/join';
import { encodeRelayPublicKey, relayFingerprint } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import type { RelayLink } from '@nimbalyst/runtime/sync/hostSession/relay/link';
import type { HostCodeReading, HostJoinView, HostLinkEnd, HostLinkView, HostSyncReply } from '../../../shared/remoteHostSync';
import type { HostJoinContext } from './hostSync';

/** How long a host may take to appear. One that waits after `nimbalyst-node link` asks the service only every few seconds, and then connects. */
export const HOST_APPEARS_MS = 20_000;
/** A host that is in the room and did not answer is tried once more. */
const ATTEMPTS = 2;

export interface HostJoin {
  readCode(pasted: string): HostCodeReading;
  /** Starts linking with a pasted code. How it goes is in the account's view. */
  link(pasted: string): Promise<HostSyncReply>;
  /** Stops linking, or puts its last outcome away. */
  cancelLink(): void;
  askToJoin(keyId: string): Promise<HostSyncReply>;
  /** After `allowed`: whether the other computer showed the same code. Only a yes keeps the host. */
  confirmJoin(same: boolean): HostSyncReply<{ routeId?: string }>;
  cancelJoin(): void;
  joinView(): HostJoinView | null;
  linkView(): HostLinkView | null;
  /** Nobody waits any more: signed out, or quitting. */
  end(): void;
}

interface Run { abort: AbortController; release(): void }

export function createHostJoin(context: HostJoinContext, origin: () => string): HostJoin {
  const { clock, now, log } = context;
  let join: { view: HostJoinView; run: Run; host: Extract<JoinAttempt, { result: 'waiting' }> | null; roomPath: string; origin: string } | null = null;
  let linking: { view: HostLinkView; run: Run } | null = null;

  function newRun(): Run {
    const abort = new AbortController();
    const release = context.hold();
    let held = true;
    return { abort, release() { if (held) { held = false; release(); } } };
  }

  function stop(run: Run): void {
    run.abort.abort();
    run.release();
  }

  /** The host's newest socket in the room, waited for up to `ms`. Null when it does not come, or the run ends. */
  async function appears(device: RelayDevice, keyId: string, ms: number, signal: AbortSignal): Promise<{ link: RelayLink; peer: RelayPeer } | null> {
    const find = (link: RelayLink) => link.peers().filter((peer) => peer.auth === 'host' && peer.keyId === keyId).sort((a, b) => b.connectedAt - a.connectedAt)[0];
    return new Promise((resolve) => {
      let done = false;
      let offLink = () => {};
      const settle = (found: { link: RelayLink; peer: RelayPeer } | null) => {
        if (done) return;
        done = true;
        limit.clear();
        signal.removeEventListener('abort', gone);
        queueMicrotask(() => offLink());
        resolve(found);
      };
      const gone = () => settle(null);
      const limit = createDeadline(clock, gone);
      limit.set(clock.now() + ms);
      if (signal.aborted) { settle(null); return; }
      signal.addEventListener('abort', gone, { once: true });
      offLink = device.onLink((link) => {
        const look = () => { const peer = find(link); if (peer && !link.closed) settle({ link, peer }); };
        look();
        if (!done) link.onRoster(look);
      });
    });
  }

  // -------------------------------------------------------------------------
  // With a code
  // -------------------------------------------------------------------------

  function decode(pasted: string): { code: RelayCode } | Extract<HostCodeReading, { ok: false }> {
    try {
      return { code: decodeRelayCode(pasted, { allowedOrigin: origin() }) };
    } catch (error) {
      if (!(error instanceof RelayCodeError)) throw error;
      if (error.problem === 'otherRelay') return { ok: false, why: 'otherServer', ...(error.origin ? { server: serverName(error.origin) } : {}) };
      return { ok: false, why: error.problem === 'unsupported' ? 'unsupported' : 'incomplete' };
    }
  }

  const serverName = (address: string) => { try { return new URL(address).host; } catch { return address; } };

  function setLink(run: Run, view: HostLinkView): void {
    if (linking?.run !== run) return;
    linking = { run, view };
    if (view.state === 'linked' || view.state === 'ended') run.release();
    context.changed();
  }

  async function link(pasted: string): Promise<HostSyncReply> {
    const read = decode(pasted);
    // Before anything is asked of anybody, the service this computer is signed in to included.
    if (!('code' in read)) return { ok: false, why: 'failed' };
    const { code } = read;
    const about = { kind: code.kind, name: code.hostName || 'The host', fingerprint: relayFingerprint(code.noiseKey) };
    if (linking) stop(linking.run);
    linking = null;
    const ready = await context.ready();
    if (!ready.ok) return ready;
    if (code.kind === 'invite' && code.roomPath !== ready.roomPath) {
      context.changed();
      return { ok: false, why: 'otherAccount' };
    }
    const run = newRun();
    const { signal } = run.abort;
    linking = { run, view: { ...about, state: 'waitingForHost', endsAt: now() + HOST_APPEARS_MS } };
    context.changed();
    const ended = (why: HostLinkEnd) => setLink(run, { ...about, state: 'ended', why });
    void (async () => {
      if (code.kind === 'terminal') {
        await context.service.enroll({
          hostId: code.hostId, name: code.hostName, signingPublicKey: Buffer.from(code.signingKey).toString('base64url'), noisePublicKey: encodeRelayPublicKey(code.noiseKey),
          bindingSignature: Buffer.from(code.bindingSignature).toString('base64url'), enrolledByDevice: ready.deviceId,
        });
      }
      if (signal.aborted) return;
      const { keyId } = code;
      if (!keyId) { ended('failed'); return; }
      const found = await appears(ready.device, keyId, HOST_APPEARS_MS, signal);
      if (signal.aborted) return;
      if (!found) { ended('notConnected'); return; }
      let attempt: RelayAttemptResult = { result: 'failed', why: 'noAnswer' };
      for (let tries = 0; tries < ATTEMPTS && attempt.result === 'failed' && !signal.aborted; tries += 1) {
        attempt = await attemptRelayPipe({
          link: found.link, device: ready.device.device, clock, identity: ready.identity, peer: found.peer, hostKey: code.noiseKey, name: ready.name, kind: 'desktop',
          admit: { token: Buffer.from(code.token).toString('base64url') }, signal,
        });
      }
      if (attempt.result === 'pending') {
        const { waiting } = attempt;
        const leave = () => waiting.close(RELAY_CLOSE_REASON_NORMAL);
        if (signal.aborted) leave(); else signal.addEventListener('abort', leave, { once: true });
        setLink(run, { ...about, state: 'answerInTerminal', thisComputer: { name: ready.name, fingerprint: relayFingerprint(ready.identity.publicKey) } });
        const outcome = await waiting.outcome;
        if (signal.aborted) return;
        if (outcome !== 'approved') { ended(outcome === 'denied' ? 'deniedInTerminal' : outcome === 'expired' ? 'expired' : 'hostLeft'); return; }
      } else if (attempt.result === 'ok') {
        // Let in. The host's own client opens the connection it keeps.
        attempt.pipe.close(RELAY_CLOSE_REASON_NORMAL);
      } else {
        if (signal.aborted) return;
        ended(attempt.result === 'refused' ? (attempt.reason === 'inviteInvalid' || attempt.reason === 'notAllowed' ? 'codeRefused' : 'hostRefused') : attempt.why === 'gone' ? 'hostLeft' : 'notConnected');
        return;
      }
      setLink(run, { ...about, state: 'saving' });
      let routeId: string;
      try {
        routeId = context.save({
          url: ready.origin, roomPath: ready.roomPath, hostId: code.hostId, hostName: code.hostName, noisePublicKey: encodeRelayPublicKey(code.noiseKey), keyId,
          linkedBy: code.kind === 'terminal' ? 'terminal' : 'code', linkedAt: now(),
        });
      } catch (error) {
        log('remote-hosts:link-not-saved', { error: error instanceof Error ? error.message : String(error) });
        ended('notSaved');
        return;
      }
      log('remote-hosts:linked', { by: code.kind });
      setLink(run, { ...about, state: 'linked', routeId });
    })().catch((error: unknown) => {
      if (signal.aborted) return;
      const { why } = context.problemOf(error);
      log('remote-hosts:link-failed', { why });
      ended(why);
    });
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // By asking
  // -------------------------------------------------------------------------

  function setJoin(run: Run, view: HostJoinView): void {
    if (join?.run !== run) return;
    join = { ...join, view };
    if (view.state === 'ended') run.release();
    context.changed();
  }

  async function ask(keyId: string): Promise<HostSyncReply> {
    const ready = await context.ready();
    if (!ready.ok) return ready;
    const host = context.enrolled(keyId);
    if (!host) return { ok: false, why: 'failed' };
    if (join) stop(join.run);
    const run = newRun();
    const { signal } = run.abort;
    const about = { keyId, name: host.name || 'The host' };
    join = { run, view: { ...about, state: 'asking' }, host: null, roomPath: ready.roomPath, origin: ready.origin };
    context.changed();
    const ended = (why: Extract<HostJoinView, { state: 'ended' }>['why']) => setJoin(run, { ...about, state: 'ended', why });
    void (async () => {
      const found = await appears(ready.device, keyId, HOST_APPEARS_MS, signal);
      if (signal.aborted) return;
      if (!found) { ended('notConnected'); return; }
      const attempt = await askToJoin({ link: found.link, device: ready.device.device, clock, identity: ready.identity, peer: found.peer, name: ready.name, kind: 'desktop', signal });
      if (attempt.result === 'waiting') signal.addEventListener('abort', attempt.cancel, { once: true });
      if (signal.aborted) { if (attempt.result === 'waiting') attempt.cancel(); return; }
      if (attempt.result === 'refused') { ended(attempt.reason === 'denied' ? 'denied' : attempt.reason === 'busy' ? 'busy' : 'failed'); return; }
      if (attempt.result === 'failed') { ended(attempt.why === 'gone' ? 'hostLeft' : 'failed'); return; }
      if (join?.run !== run) return;
      join = { ...join, host: attempt };
      setJoin(run, { ...about, state: 'waiting', code: attempt.code, endsAt: now() + attempt.expiresInMs });
      const outcome = await attempt.outcome;
      if (signal.aborted) return;
      if (outcome === 'approved') setJoin(run, { ...about, state: 'allowed', code: attempt.code });
      else ended(outcome === 'closed' ? 'hostLeft' : outcome);
    })().catch((error: unknown) => {
      log('remote-hosts:join-failed', { error: error instanceof Error ? error.message : String(error) });
      if (!signal.aborted) ended('failed');
    });
    return { ok: true };
  }

  return {
    readCode(pasted) {
      const read = decode(pasted);
      return 'code' in read ? { ok: true, kind: read.code.kind, name: read.code.hostName || 'The host', fingerprint: relayFingerprint(read.code.noiseKey) } : read;
    },
    link,
    cancelLink() {
      if (!linking) return;
      stop(linking.run);
      linking = null;
      context.changed();
    },
    askToJoin: ask,
    confirmJoin(same) {
      const mine = join;
      if (mine?.view.state !== 'allowed' || !mine.host) return { ok: false, why: 'requestGone' };
      const { keyId } = mine.view;
      const { hostKey, hostName } = mine.host;
      if (!same) {
        // Something else may have answered under that name: its key is not kept.
        stop(mine.run);
        join = null;
        log('remote-hosts:join-code-differed');
        context.changed();
        return { ok: true };
      }
      const host = context.enrolled(keyId);
      let routeId: string;
      try {
        routeId = context.save({ url: mine.origin, roomPath: mine.roomPath, hostId: host?.hostId ?? '', hostName: hostName || mine.view.name, noisePublicKey: encodeRelayPublicKey(hostKey), keyId, linkedBy: 'approval', linkedAt: now() });
      } catch (error) {
        log('remote-hosts:link-not-saved', { error: error instanceof Error ? error.message : String(error) });
        return { ok: false, why: 'notSaved' };
      }
      log('remote-hosts:linked', { by: 'approval' });
      stop(mine.run);
      join = null;
      context.changed();
      return { ok: true, routeId };
    },
    cancelJoin() {
      if (!join) return;
      stop(join.run);
      join = null;
      context.changed();
    },
    joinView: () => join?.view ?? null,
    linkView: () => linking?.view ?? null,
    end() {
      if (join) stop(join.run);
      if (linking) stop(linking.run);
      join = null;
      linking = null;
    },
  };
}
