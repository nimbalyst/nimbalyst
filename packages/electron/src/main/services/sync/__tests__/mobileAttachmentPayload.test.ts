// @vitest-environment node
import { deflateRawSync } from 'zlib';
import { describe, expect, it } from 'vitest';
import { decodeMobileAttachment } from '../mobileAttachmentPayload';

describe('decodeMobileAttachment', () => {
  it('restores text the phone deflated', () => {
    // Produced by the phone's call: NSData.compressed(using: .zlib).
    const fromPhone = Buffer.from('K0gsLklNUTi8kqtglDVCWAA=', 'base64');
    expect(decodeMobileAttachment(fromPhone, 'deflate').toString('utf-8')).toBe('pasted é\n'.repeat(50));
  });

  it('passes images and small text through unchanged', () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x00]);
    expect(decodeMobileAttachment(bytes, undefined)).toEqual(Buffer.from(bytes));
  });

  it('refuses what it cannot restore', () => {
    expect(() => decodeMobileAttachment(new Uint8Array([1]), 'br')).toThrow(/Unknown attachment compression/);
    expect(() => decodeMobileAttachment(deflateRawSync(Buffer.alloc(11 * 1024 * 1024)), 'deflate')).toThrow();
  });
});
