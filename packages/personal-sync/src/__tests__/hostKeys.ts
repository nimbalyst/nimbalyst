/** Hosts for the tests. Every key comes from a fixed seed, so none is a secret and none is ever generated. */
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { relayBindingMessage, relayHostAnswerMessage, type RelayHostPurpose } from '@nimbalyst/collab-protocol';
import type { Lab } from './lab';

export interface Account { orgId: string; userId: string }

export class TestHost {
  readonly signingPublicKey: string;
  readonly noisePublicKey: string;
  readonly #key;

  constructor(readonly number: number, readonly hostId = `host-${number}`, noise: number | Uint8Array = number) {
    const seed = Buffer.alloc(32);
    seed.writeUInt32BE(number, 28);
    this.#key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
    this.signingPublicKey = createPublicKey(this.#key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
    // Only its length matters to the service, so most tests give a number. One that opens a pipe gives the real key.
    const noiseKey = Buffer.alloc(32, 7);
    if (typeof noise === 'number') noiseKey.writeUInt32BE(noise, 0); else noiseKey.set(noise);
    this.noisePublicKey = noiseKey.toString('base64url');
  }

  get keyId(): string {
    return createHash('sha256').update('nimbalyst-relay-key-v1\0').update(Buffer.from(this.signingPublicKey, 'base64url')).digest('hex').slice(0, 32);
  }
  sign(message: Uint8Array): string {
    return sign(null, message, this.#key).toString('base64url');
  }
  enrollBody() {
    const { hostId, signingPublicKey, noisePublicKey } = this;
    return { hostId, name: `Host ${this.number}`, signingPublicKey, noisePublicKey, bindingSignature: this.sign(relayBindingMessage(hostId, Buffer.from(noisePublicKey, 'base64url'))) };
  }
  answer(purpose: RelayHostPurpose, origin: string, challenge: string) {
    return { challenge, signature: this.sign(relayHostAnswerMessage(purpose, origin, challenge)) };
  }
}

export interface Reply { status: number; body: any; retryAfter: string | null }

export class Api {
  #addresses = 0;
  constructor(readonly lab: Lab) {}

  async call(path: string, { body, bearer, method = 'POST', address = `10.0.0.${++this.#addresses}` }: { body?: unknown; bearer?: string; method?: string; address?: string } = {}): Promise<Reply> {
    const response = await fetch(`${this.lab.url}/auth/relay-host/${path}`, {
      method,
      headers: { 'CF-Connecting-IP': address, ...(bearer && { Authorization: `Bearer ${bearer}` }) },
      ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json(), retryAfter: response.headers.get('Retry-After') };
  }
  static bearer = ({ orgId, userId }: Account) => `user:${orgId}:${userId}`;

  async enroll(host: TestHost, account: Account): Promise<string> {
    const reply = await this.call('enroll', { bearer: Api.bearer(account), body: host.enrollBody() });
    if (reply.status !== 200) throw new Error(`enroll: ${JSON.stringify(reply)}`);
    return reply.body.keyId;
  }
  async challenge(keyId: string): Promise<string> {
    return (await this.call('challenge', { body: { keyId } })).body.challenge;
  }
  async token(host: TestHost, keyId: string, extra: object = {}): Promise<Reply> {
    return this.call('token', { body: { ...host.answer('token', this.lab.url, await this.challenge(keyId)), ...extra } });
  }
}
