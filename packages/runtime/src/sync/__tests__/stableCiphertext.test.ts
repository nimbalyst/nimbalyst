// @vitest-environment node
import { createHmac, pbkdf2Sync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AgentMessage } from '../../ai/server/types';
import { decrypt } from '../collabV3Crypto';
import { encryptSessionMessage } from '../encryptSessionMessage';
import { deriveEncryptionKey } from '../encryptionKey';
import { clearStableCiphertextCache, encryptStable } from '../stableCiphertext';

const newKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

describe('encryptStable', () => {
  it('repeats ciphertext only for the same plaintext in the same scope and key', async () => {
    const key = await newKey();
    const first = await encryptStable('title:s1', 'Fix sync', key);
    expect(await encryptStable('title:s1', 'Fix sync', key)).toEqual(first);
    // A changed value, another session, or a rotated key never reuses the IV.
    const changed = await encryptStable('title:s1', 'Fix sync costs', key);
    const otherSession = await encryptStable('title:s2', 'Fix sync', key);
    const rotated = await encryptStable('title:s1', 'Fix sync', await newKey());
    expect(new Set([first.iv, changed.iv, otherSession.iv, rotated.iv]).size).toBe(4);
    expect(await decrypt(changed.encrypted, changed.iv, key)).toBe('Fix sync costs');
    // Changing back is a new encryption, not the stale first entry.
    expect((await encryptStable('title:s1', 'Fix sync', key)).iv).not.toBe(first.iv);
  });

  it('keeps the ciphertext of an unchanged field across a desktop restart', async () => {
    // A restart derives the key again from the same seed and starts with an
    // empty cache. The server compares bytes, so a fresh IV here made every
    // republished title and metadata blob a billed index-row rewrite.
    const beforeRestart = await encryptStable('title:s1', 'Fix sync', await deriveEncryptionKey('seed', 'nimbalyst:member-1'));
    clearStableCiphertextCache();
    const key = await deriveEncryptionKey('seed', 'nimbalyst:member-1');
    const afterRestart = await encryptStable('title:s1', 'Fix sync', key);
    expect(afterRestart).toEqual(beforeRestart);
    expect(await decrypt(afterRestart.encrypted, afterRestart.iv, key)).toBe('Fix sync');
    // The IV is a keyed digest of the scope and content, under a key derived
    // from the seed with its own salt -- never a plain hash the server could
    // test guesses against.
    const ivKey = pbkdf2Sync('seed', 'nimbalyst:member-1|stable-iv-v1', 100000, 32, 'sha256');
    const expectedIv = createHmac('sha256', ivKey).update('field:title:s1\0Fix sync').digest().subarray(0, 12);
    expect(afterRestart.iv).toBe(expectedIv.toString('base64'));
  });
});

describe('encryptSessionMessage', () => {
  const createdAt = new Date('2026-12-01T10:00:00.123Z');
  const live: AgentMessage = {
    id: 0, sessionId: 's1', createdAt, source: 'openai-codex', direction: 'output',
    content: '{"type":"item.completed","item":{"id":"item_1","text":"done"}}',
    metadata: { transport: 'app-server', eventType: 'item/completed' }, hidden: false,
  };

  it('encrypts a row resent from the database to the bytes the live send produced', async () => {
    // The live path holds the row as the provider logged it. A reconcile,
    // backfill or outbox retry reads it back from the database: keys reordered
    // by JSONB, or on SQLite a JSON string and 0/1 for the flag. The server
    // skips a resend only when the bytes match; otherwise it rewrites the row.
    const first = await encryptSessionMessage(live, await deriveEncryptionKey('seed', 'nimbalyst:member-1'));
    const key = await deriveEncryptionKey('seed', 'nimbalyst:member-1');
    const fromJsonb = { ...live, id: 41, metadata: { eventType: 'item/completed', transport: 'app-server' } };
    const fromSqlite = { ...live, id: 41, metadata: '{"transport":"app-server","eventType":"item/completed"}', hidden: 0 } as unknown as AgentMessage;
    for (const resent of [fromJsonb, fromSqlite]) {
      const again = await encryptSessionMessage(resent, key);
      expect([again.id, again.iv, again.encryptedContent]).toEqual([first.id, first.iv, first.encryptedContent]);
    }
    expect(JSON.parse(await decrypt(first.encryptedContent, first.iv, key))).toEqual({
      content: live.content, metadata: { eventType: 'item/completed', transport: 'app-server' }, hidden: false,
    });

    // A row with no metadata is stored as NULL and read back as null.
    const bare = await encryptSessionMessage({ ...live, metadata: undefined }, key);
    expect((await encryptSessionMessage({ ...live, metadata: null as unknown as undefined }, key)).encryptedContent).toBe(bare.encryptedContent);

    // Changed content and a changed sync seed still produce new bytes, so the
    // server replaces the stored copy (the key-change republish, #1545).
    const hiddenRow = await encryptSessionMessage({ ...live, hidden: true }, key);
    const otherSeed = await encryptSessionMessage(live, await deriveEncryptionKey('other seed', 'nimbalyst:member-1'));
    expect(new Set([first.iv, hiddenRow.iv, otherSeed.iv, bare.iv]).size).toBe(4);
    expect(otherSeed.id).toBe(first.id);
  });
});
