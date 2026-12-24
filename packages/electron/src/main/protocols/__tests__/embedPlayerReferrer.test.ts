// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const webRequest = vi.hoisted(() => ({ onBeforeSendHeaders: vi.fn() }));
vi.mock('electron', () => ({ session: { defaultSession: { webRequest } } }));

import { registerEmbedPlayerReferrer } from '../embedPlayerReferrer';

function send(details: { url: string; resourceType: string; requestHeaders: Record<string, string> }) {
  const [, listener] = webRequest.onBeforeSendHeaders.mock.lastCall!;
  const callback = vi.fn();
  listener({ id: 1, ...details }, callback);
  return callback.mock.lastCall![0];
}

describe('registerEmbedPlayerReferrer', () => {
  it('identifies the app on a YouTube player frame that has no Referer, and leaves other requests alone', () => {
    registerEmbedPlayerReferrer();
    const frame = { url: 'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ', resourceType: 'subFrame', requestHeaders: { Accept: '*/*' } };

    expect(send(frame)).toEqual({ requestHeaders: { Accept: '*/*', Referer: 'https://com.nimbalyst.electron' } });
    expect(send({ ...frame, requestHeaders: { Referer: 'http://localhost:5273/' } })).toEqual({});
    expect(send({ ...frame, resourceType: 'xhr' })).toEqual({});
  });
});
