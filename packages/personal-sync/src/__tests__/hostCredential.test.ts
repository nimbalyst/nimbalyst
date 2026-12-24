import { expect, it } from 'vitest';
import fixture from '../../../collab-protocol/fixtures/relay/hostAuth.json';
import { ed25519Verifies, fromHex, fromBase64Url, publicKeyBytes, relayKeyId } from '../bytes';
import { mintToken, verifyChallenge, verifyRelayToken, type RelaySigningKeys } from '../hostCredential';

const OTHER_SECRET = 'another-test-only-secret';
const now = fixture.now * 1000;
const end = fixture.token.claims.exp * 1000;
const keys: RelaySigningKeys = { active: fixture.kid, secrets: new Map([[fixture.kid, fixture.secret]]) };

it('T9.1 agrees with the fixtures: key id, binding, challenge, answers and token', async () => {
  const publicKey = publicKeyBytes(fixture.signingPublicKey)!;
  expect(await relayKeyId(publicKey)).toBe(fixture.keyId);
  expect(await relayKeyId(publicKeyBytes(fixture.noisePublicKey)!)).toBe(fixture.noiseKeyId);
  for (const { message, signature } of [fixture.binding, fixture.answers.token, fixture.answers.unenroll]) {
    expect(await ed25519Verifies(publicKey, fromBase64Url(signature)!, fromHex(message))).toBe(true);
  }
  expect(await verifyChallenge(keys, fixture.challenge.text, now)).toBe(fixture.keyId);
  const record = {
    orgId: fixture.org, userId: fixture.user, hostId: fixture.hostId, name: '', enrolledByDevice: '', enrolledAt: 0,
    signingPublicKey: fixture.signingPublicKey, noisePublicKey: fixture.noisePublicKey,
  };
  expect(await mintToken(keys, fixture.keyId, record, now)).toEqual({ token: fixture.token.text, expiresAt: end });
  expect(await verifyRelayToken(keys, fixture.token.text, now)).toEqual({
    orgId: fixture.org, userId: fixture.user, hostId: fixture.hostId, keyId: fixture.keyId, noiseKey: fixture.noisePublicKey, expiresAt: end,
  });
});

it('takes a token until its second comes, never as a challenge, and under either slot while it is set', async () => {
  const { text } = fixture.token;
  expect(await verifyRelayToken(keys, text, end - 1)).not.toBeNull();
  expect(await verifyRelayToken(keys, text, end)).toBeNull();
  expect(await verifyRelayToken(keys, fixture.challenge.text, now)).toBeNull();
  expect(await verifyChallenge(keys, text, now)).toBeNull();
  const rotated = { active: 'b', secrets: new Map([[fixture.kid, fixture.secret], ['b', OTHER_SECRET]]) };
  expect(await verifyRelayToken(rotated, text, now)).not.toBeNull();
  expect(await verifyRelayToken({ active: 'b', secrets: new Map([['b', OTHER_SECRET]]) }, text, now)).toBeNull();
});
