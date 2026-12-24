// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { HostLinkEnd, HostSyncProblem, HostSyncState } from '../remoteHostSync';
import {
  codeCancelled, codeUnreadable, deviceAdded, deviceChange, deviceNotice, deviceRemoved, joinEnded, joinRequestNotification, linkEnded, removeLastDevice, syncFailureWords, syncLine, syncNoWay, syncProblem,
  turnOffOnlyWay, codeShown, codeUsed, CODE_EXPIRED, deviceListNote, deviceNotRemoved, joinAllowed, joinAnswered, joinAsking, joinRequested, joinWaiting, LINK_NOTE, linked, linkInTerminal, linkWaiting, NO_ACCESS_HERE, selfRemoved,
  sshLine, syncProblemNotice, THROUGH_SYNC, turnedOffUntold,
} from '../remoteHostSentences';

const STATES: Record<HostSyncState, true> = {
  off: true, whenReached: true, turningOn: true, turnOnFailed: true, tooOld: true, ready: true, inUse: true, connecting: true, notAnswering: true, signedOut: true, otherAccount: true, notServed: true,
  cannotBeUsed: true, replacedByCopy: true, duplicated: true, offOnHost: true, removed: true, keyProblem: true,
};
const PROBLEMS: Record<HostSyncProblem, true> = {
  confirm: true, notSignedIn: true, notServed: true, serviceUnreachable: true, serviceRefused: true, otherAccount: true, tooManyHosts: true, hostNotConnected: true, hostRefused: true, needsSsh: true,
  notSaved: true, keyProblem: true, tooManyCodes: true, notOnList: true, requestGone: true, connectionLost: true, failed: true,
};
const keys = <T extends string>(all: Record<T, true>) => Object.keys(all) as T[];
const at = () => '9:42 AM';
const TABLET = { name: 'Tablet', fingerprint: 'TTTT-0000' };

describe('what a person reads about Nimbalyst sync', () => {
  it('names none of its parts, promises nothing, and is there for every state and reason', () => {
    const failures = ['relayUnreachable', 'hostOffline', 'hostNotVerified', 'hostDuplicated', 'connectionDropped', 'invalidRoute', 'noResponse', 'hostRefused', 'something new'];
    const said: unknown[] = [
      ...keys(STATES).flatMap((state) => [true, false].flatMap((ssh) => [{}, { since: 1, kept: true, removed: { at: 1, by: 'Laptop' } }, { removed: { at: 1, self: true as const } }].map((more) =>
        syncLine({ state, on: null, asksBeforeOff: false, devices: false, canAskToJoin: false, ...more }, 'devbox', ssh, at)))),
      ...failures.flatMap((failure) => [syncLine({ state: 'notAnswering', on: true, asksBeforeOff: false, devices: false, canAskToJoin: false, since: 1, failure }, 'devbox', true, at), syncFailureWords(failure, 'devbox'), syncFailureWords(failure, 'devbox', 'notAllowed'), syncFailureWords(failure, 'devbox', 'unsupported')]),
      ...(['removed', 'offOnHost', 'signedOut', 'notServed', 'otherAccount', 'keyProblem'] as const).map((why) => syncNoWay(why, 'devbox')),
      ...keys(PROBLEMS).flatMap((why) => [syncProblem(why, 'devbox'), linkEnded(why, 'devbox', 'terminal')]),
      ...(['notConnected', 'codeRefused', 'deniedInTerminal', 'expired', 'hostLeft'] satisfies HostLinkEnd[]).flatMap((why) => [linkEnded(why, 'devbox', 'invite'), linkEnded(why, 'devbox', 'terminal')]),
      ...(['denied', 'expired', 'busy', 'notConnected', 'hostLeft', 'failed'] as const).map((why) => joinEnded(why, 'devbox')),
      ...(['incomplete', 'unsupported', 'otherServer'] as const).map((why) => codeUnreadable({ ok: false, why, server: 'sync.example.com' })),
      ...[codeCancelled({ outcome: 'stillGood', endsAt: 1 }, 'devbox', at)],
      ...(['ssh', 'code', 'approval', 'terminal'] as const).flatMap((how) => [undefined, 'Laptop'].flatMap((by) => [
        deviceAdded({ how, addedBy: by, addedAt: 1 }, at), ...(['added', 'removed'] as const).map((what) => deviceChange({ at: 1, what, device: 'Tablet', fingerprint: 'f', how, by }, at)),
      ])),
      deviceNotice({ routeId: 'r', label: 'devbox', what: 'added', device: 'Tablet', fingerprint: 'f', by: 'Laptop' }), deviceRemoved(TABLET, 'devbox'), removeLastDevice(TABLET, 'devbox'), turnOffOnlyWay('devbox'), joinRequestNotification('Tablet', 'devbox', 'f'),
      codeShown('devbox', '4:38'), codeUsed(TABLET, 'devbox'), CODE_EXPIRED, deviceListNote('devbox'), deviceNotRemoved(TABLET, 'devbox'), joinAllowed('devbox'), joinAsking('devbox'), joinWaiting('devbox', '4:12'),
      ...['', 'Tablet'].flatMap((name) => [joinRequested(name, 'devbox', '4:12'), ...(['approved', 'denied', 'expired', 'gone'] as const).flatMap((outcome) => [true, false].map((allow) => joinAnswered(outcome, allow, { name, fingerprint: 'f' }, 'devbox')).filter((text) => text !== null))]),
      LINK_NOTE, linked('devbox'), linkInTerminal('devbox'), linkWaiting('devbox'), NO_ACCESS_HERE, selfRemoved('devbox', true), selfRemoved('devbox', false), { ...THROUGH_SYNC },
      turnedOffUntold({ hostTold: false, serviceTold: false }, 'devbox'), turnedOffUntold({ hostTold: false, serviceTold: true }, 'devbox'), turnedOffUntold({ hostTold: true, serviceTold: false }, 'devbox'),
      ...keys(PROBLEMS).map((why) => syncProblemNotice(why, 'devbox')),
      ...['cannotConnect', 'commandNotFound', 'hostNotRunning'].flatMap((code) => [{}, { waitsForPerson: true as const }].map((more) => sshLine({ state: 'failed', since: 1, failure: { code, message: 'It did not work.', action: 'Look at it.', transient: true }, ...more }, 'devbox', at))),
      sshLine({ state: 'idle' }, 'devbox', at), sshLine({ state: 'trying' }, 'devbox', at), sshLine({ state: 'inUse' }, 'devbox', at),
    ];
    const texts = said.flatMap((one) => (typeof one === 'string' ? [one] : Object.entries(one as object).filter(([name]) => name !== 'tone').map(([, text]) => text as string)));
    expect(texts.filter((text) => !text || /relay|noise|allow-?list|enroll?|undefined|\bwill\b|—/i.test(text))).toEqual([]);
  });

  it('names no device without its fingerprint, and one with no name as a computer', () => {
    const say = (tablet: string, laptop: string) => {
      const device = { name: tablet, fingerprint: 'TTTT-0000' };
      const by = { by: laptop, byFingerprint: 'LLLL-1111' };
      const added = { addedBy: laptop, addedByFingerprint: 'LLLL-1111', addedAt: 1 };
      const change = { at: 1, device: tablet, fingerprint: 'TTTT-0000', ...by };
      return {
        both: (['added', 'removed'] as const).map((what) => deviceNotice({ routeId: 'r', label: 'devbox', what, device: tablet, fingerprint: 'TTTT-0000', ...by })),
        tablet: [deviceRemoved(device, 'devbox'), removeLastDevice(device, 'devbox'), deviceNotRemoved(device, 'devbox'), codeUsed(device, 'devbox'), joinRequestNotification(tablet, 'devbox', 'TTTT-0000').title,
          ...(['approved', 'denied'] as const).map((outcome) => joinAnswered(outcome, outcome === 'denied', device, 'devbox'))],
        // The tablet's own is shown beside these.
        laptop: [syncLine({ state: 'removed', on: null, asksBeforeOff: false, devices: false, canAskToJoin: false, removed: { at: 1, ...by } }, 'devbox', true, at).text,
          deviceAdded({ how: 'code', ...added }, at), deviceAdded({ how: 'approval', ...added }, at), deviceChange({ ...change, what: 'removed', how: 'ssh' }, at), deviceChange({ ...change, what: 'added', how: 'code' }, at), deviceChange({ ...change, what: 'added', how: 'approval' }, at)],
      };
    };
    const named = say('Tablet', 'Laptop');
    for (const text of [...named.both, ...named.tablet]) expect(text).toContain('Tablet (TTTT-0000)');
    for (const text of [...named.both, ...named.laptop]) expect(text).toContain('Laptop (LLLL-1111)');
    const nameless = say('', '');
    for (const text of [...nameless.both, ...nameless.tablet]) expect(text).toMatch(/(^A|\ba|^The other) computer \(TTTT-0000\)/);
    for (const text of [...nameless.both, ...nameless.laptop]) expect(text).toMatch(/(^A|\ba) computer \(LLLL-1111\)/);
  });

  it('keeps the host\'s own words apart as a quote', () => {
    const line = syncLine({ state: 'cannotBeUsed', on: null, asksBeforeOff: false, devices: false, canAskToJoin: false, quote: 'relay-devices.json has mode 644.' }, 'devbox', true, at);
    expect(line).toMatchObject({ text: 'Cannot be used on devbox. The reason it gave:', quote: 'relay-devices.json has mode 644.' });
  });

  it('says who was not told that the switch was turned off, and nothing when all were or there was nobody to tell', () => {
    expect([turnedOffUntold({}, 'devbox'), turnedOffUntold({ hostTold: true, serviceTold: true }, 'devbox')]).toEqual([null, null]);
    // The account no longer has it, so nobody gets to it whatever the host thinks; with neither told, others may.
    expect(turnedOffUntold({ hostTold: false, serviceTold: true }, 'devbox')).toContain('none of your computers can reach it');
    expect(turnedOffUntold({ hostTold: false, serviceTold: false }, 'devbox')).toContain('other computers may still reach it');
    expect(turnedOffUntold({ hostTold: true, serviceTold: false }, 'devbox')).toContain('may still be listed');
  });

  it('says ssh keeps being tried only while it is', () => {
    const failure = { code: 'authFailed', message: 'devbox refused every key.', action: 'Load a key.', transient: false };
    expect(sshLine({ state: 'failed', since: 1, failure, waitsForPerson: true }, 'devbox', at)).toEqual({ text: 'devbox refused every key.', more: 'Load a key.', tone: 'quiet' });
    expect(sshLine({ state: 'failed', since: 1, failure: { ...failure, code: 'cannotConnect', transient: true } }, 'devbox', at).text).toBe('devbox did not answer since 9:42 AM. Nimbalyst keeps trying.');
  });
});
