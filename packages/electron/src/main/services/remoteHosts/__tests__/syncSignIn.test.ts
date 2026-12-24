// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The app's own sign-in, as main keeps it, is the only source of a token. */
const auth = vi.hoisted(() => ({ jwt: null as string | null, renewed: null as string | null, reason: 'rejected', refreshes: [] as string[], signedIn: true, personalOrg: 'org-1' as string | null, environment: undefined as string | undefined }));
vi.mock('../../StytchAuthService', () => ({
  getPersonalOrgId: () => auth.personalOrg, getPersonalUserId: () => 'user-1', isAuthenticated: () => auth.signedIn, getPersonalSessionJwt: () => auth.jwt, onAuthStateChange: () => () => {},
  refreshPersonalSessionDetailed: async (url: string) => { auth.refreshes.push(url); if (!auth.renewed) return { ok: false, reason: auth.reason }; auth.jwt = auth.renewed; return { ok: true }; },
  resolveSyncServerUrl: (config: { environment?: string } | undefined, dev: boolean) => (dev && config?.environment === 'development' ? 'http://localhost:8790' : 'https://sync.built-in.test'),
}));
vi.mock('../../../utils/store', () => ({ getSessionSyncConfig: () => ({ environment: auth.environment, serverUrl: 'https://elsewhere.test' }) }));

import { syncAccount, syncOrigin, syncToken } from '../syncSignIn';
import { createSyncServiceClient } from '../syncServiceClient';

const token = (endsAt: number, name = 'a') => `${name}.${Buffer.from(JSON.stringify({ exp: endsAt / 1000 })).toString('base64url')}.sig`;
const NOW = 1_800_000_000_000;
const at = () => NOW;
beforeEach(() => { Object.assign(auth, { jwt: null, renewed: null, reason: 'rejected', refreshes: [], signedIn: true, personalOrg: 'org-1', environment: undefined }); });

describe('the sign-in', () => {
  it('is the personal account, or nobody', () => {
    expect(syncAccount()).toEqual({ orgId: 'org-1', userId: 'user-1' });
    auth.personalOrg = null;
    expect(syncAccount()).toBeNull();
    auth.personalOrg = 'org-1';
    auth.signedIn = false;
    expect(syncAccount()).toBeNull();
  });

  it('goes to the built-in address whatever the settings hold', () => {
    expect(syncOrigin()).toBe('https://sync.built-in.test');
  });

  it('gives the token it holds while that is good, and a new one when it is about to end or was refused', async () => {
    auth.jwt = token(NOW + 120_000);
    expect(await syncToken(false, at)).toBe(auth.jwt);
    expect(auth.refreshes).toEqual([]);
    auth.renewed = token(NOW + 300_000, 'b');
    expect(await syncToken(true, at)).toBe(auth.renewed);
    auth.jwt = token(NOW + 30_000);
    expect(await syncToken(false, at)).toBe(auth.renewed);
    auth.jwt = 'not a token';
    expect(await syncToken(false, at)).toBe(auth.renewed);
    expect(auth.refreshes).toEqual(Array(3).fill('https://sync.built-in.test'));
  });

  it('that cannot be renewed says whether the service was there', async () => {
    await expect(syncToken(false, at)).rejects.toMatchObject({ why: 'notSignedIn' });
    auth.reason = 'network';
    await expect(syncToken(false, at)).rejects.toMatchObject({ why: 'serviceUnreachable' });
  });
});

describe('the service', () => {
  const answering = (status: number, body: string) => {
    const asked: Array<{ url: string; init: RequestInit }> = [];
    const client = createSyncServiceClient({ origin: 'https://sync.built-in.test', token: async () => 't', fetch: (async (url: string, init: RequestInit) => { asked.push({ url, init }); return new Response(body, { status }); }) as typeof fetch });
    return { client, asked };
  };

  it.each([
    [404, 'Not Found', 'notServed'],
    [404, '{"error":"no such route"}', 'notServed'],
    [401, '{"code":"unauthorized"}', 'notSignedIn'],
    [409, '{"code":"enrolledElsewhere"}', 'otherAccount'],
    [409, '{"code":"tooManyHosts"}', 'tooManyHosts'],
    [400, '{"code":"badRequest"}', 'serviceRefused'],
    [502, '<html>', 'serviceUnreachable'],
    [200, '<html>', 'serviceRefused'],
  ])('answering %i %s is %s', async (status, body, why) => {
    const { client, asked } = answering(status, body);
    await expect(client.list()).rejects.toMatchObject({ why });
    expect(asked).toHaveLength(1);
    // A sign-in never follows a redirect to somewhere else.
    expect(asked[0].init.redirect).toBe('error');
  });

  it('has forgotten a host already: taking it out is done', async () => {
    await expect(answering(404, '{"code":"notEnrolled"}').client.remove('k')).resolves.toBeUndefined();
    await expect(answering(404, 'Not Found').client.remove('k')).rejects.toMatchObject({ why: 'notServed' });
  });
});
