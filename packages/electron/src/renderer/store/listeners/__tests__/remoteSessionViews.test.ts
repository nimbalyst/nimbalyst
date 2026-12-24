// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { acquireRemoteSession, initRemoteSessionListeners, remoteSessionSnapshotAtom } from '../remoteSessionViews';

/**
 * A remote session's publications as the transcript reads them: IPC gives
 * every publication new message objects, and the transcript's rows are
 * memoized on the object, so an unchanged message must keep the one it had.
 */

const KEY = 'host:rh_1:s1';
let stop: () => void = () => {};

afterEach(() => { stop(); vi.unstubAllGlobals(); });

function watched() {
  let publish!: (payload: unknown) => void;
  let watchId = '';
  vi.stubGlobal('window', { electronAPI: {
    on: (channel: string, listener: typeof publish) => { if (channel === 'ai:remoteSessionSnapshot') publish = listener; return () => {}; },
    invoke: async (channel: string, ...args: unknown[]) => { if (channel === 'ai:watchRemoteSession') watchId = args[2] as string; },
  } });
  const stopListeners = initRemoteSessionListeners();
  const release = acquireRemoteSession(KEY, '/repo');
  stop = () => { release(); stopListeners(); };
  // Over IPC each publication is a copy.
  const send = (messages: unknown[], title = 'One') => publish(structuredClone({ watchId, snapshot: { session: { id: KEY, title, provider: 'claude-code', messages } } }));
  return { send, shown: () => store.get(remoteSessionSnapshotAtom(KEY))!.session };
}

const message = (id: number, text: string) => ({ id, sequence: id, type: 'assistant_message', text, createdAt: new Date(id), toolCall: { providerToolCallId: `t${id}`, result: { rows: [id] } } });

describe('publications of a remote session', () => {
  it('a publication that changes the last message leaves every earlier message the object it was', () => {
    const v = watched();
    v.send([message(1, 'a'), message(2, 'b'), message(3, 'writ')]);
    const first = v.shown().messages;
    v.send([message(1, 'a'), message(2, 'b'), message(3, 'writing')]);
    const second = v.shown().messages;
    expect(second.map((m) => m.text)).toEqual(['a', 'b', 'writing']);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second[2]).not.toBe(first[2]);

    // Older messages loaded in front: the ones already shown keep theirs.
    v.send([message(0, 'z'), message(1, 'a'), message(2, 'b'), message(3, 'writing')]);
    expect(v.shown().messages.slice(1).every((m, i) => m === second[i])).toBe(true);

    // Nothing about the transcript changed: the same list, with the publication's other facts.
    const third = v.shown().messages;
    v.send([message(0, 'z'), message(1, 'a'), message(2, 'b'), message(3, 'writing')], 'Two');
    expect(v.shown().messages).toBe(third);
    expect(v.shown().title).toBe('Two');
  });
});
