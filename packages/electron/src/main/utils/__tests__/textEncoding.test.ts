import { describe, it, expect } from 'vitest';
import * as chardet from 'chardet';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { decodeTextFileBuffer } from '../textEncoding';
import { verifyFileSave } from '../../file/verifyFileSave';

// The editor's save baseline is the decoded text. The save check reads the
// file again, and must decode it the same way or every save of a file that is
// not plain UTF-8 is refused as "changed on disk".
describe('the save check on a file the decoder had to convert', () => {
  const cases: Array<[string, Buffer]> = [
    ['UTF-8 with a byte-order mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Title\n', 'utf8')])],
    ['UTF-16 LE with a byte-order mark', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('# Title\n', 'utf16le')])],
    ['Latin-1', Buffer.from('caf\u00e9 r\u00e9sum\u00e9 na\u00efve fa\u00e7ade\n', 'latin1')],
  ];
  for (const [name, bytes] of cases) {
    it(`accepts the text the editor loaded from a ${name} file`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'nim-save-check-'));
      try {
        const file = join(dir, 'note.md');
        writeFileSync(file, bytes);
        const loaded = decodeTextFileBuffer(readFileSync(file)).content;
        expect(verifyFileSave(file, loaded)).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe('decodeTextFileBuffer', () => {
  // Regression for GitHub #794 / NIM-1575: UTF-8 markdown with smart punctuation
  // was decoded as latin1 because chardet guessed windows-1252, producing `â`
  // mojibake and a reload loop. These strings must round-trip unchanged.
  const smartPunctuation = [
    'Hello world — this is a note.',
    'It’s a test — really.',
    '“hello” said the world', // chardet.detect() returns windows-1252 for this
    'café résumé naïve',
    'It’s here—really, it’s café',
    'ellipsis… and more “quotes”',
  ];

  it('proves the misdetection this fix guards against still exists in chardet', () => {
    // If chardet ever stops misclassifying this, the fix is still correct but the
    // most important regression case is gone -- flag it so we notice.
    const buf = Buffer.from('“hello” said the world', 'utf-8');
    expect(chardet.detect(buf)).toMatch(/1252|8859/i);
  });

  for (const text of smartPunctuation) {
    it(`round-trips UTF-8 smart punctuation: ${JSON.stringify(text)}`, () => {
      const buf = Buffer.from(text, 'utf-8');
      const { content, encoding } = decodeTextFileBuffer(buf);
      expect(content).toBe(text);
      expect(content).not.toContain('â'); // no `â` mojibake
      expect(encoding).toBe('utf8');
    });
  }

  it('decodes plain ASCII as UTF-8', () => {
    const buf = Buffer.from('just plain ascii text here\n', 'utf-8');
    expect(decodeTextFileBuffer(buf)).toEqual({
      content: 'just plain ascii text here\n',
      encoding: 'utf8',
    });
  });

  it('strips a UTF-8 BOM', () => {
    const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hi — there', 'utf-8')]);
    const { content, encoding } = decodeTextFileBuffer(buf);
    expect(content).toBe('hi — there');
    expect(encoding).toBe('utf8');
  });

  it('decodes a UTF-16 LE BOM file', () => {
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello', 'utf16le')]);
    const { content, encoding } = decodeTextFileBuffer(buf);
    expect(content).toBe('hello');
    expect(encoding).toBe('utf16le');
  });

  it('decodes a UTF-16 BE BOM file', () => {
    const le = Buffer.from('hello', 'utf16le');
    const be = Buffer.from(le);
    be.swap16();
    const buf = Buffer.concat([Buffer.from([0xfe, 0xff]), be]);
    const { content, encoding } = decodeTextFileBuffer(buf);
    expect(content).toBe('hello');
    expect(encoding).toBe('utf16le');
  });

  it('falls back to latin1 for genuinely non-UTF-8 bytes', () => {
    // Real latin1 text: bytes like 0xE9 (é) are invalid UTF-8, so UTF-8 is
    // rejected and chardet detects ISO-8859-1. Needs enough content for chardet
    // to make a confident non-UTF-8 guess.
    const original = 'This is a café résumé with señor naïve words. '.repeat(4);
    const buf = Buffer.from(original, 'latin1');
    expect(isUtf8Safe(buf)).toBe(false);
    const { content } = decodeTextFileBuffer(buf);
    expect(content).toBe(original);
    expect(content).not.toContain('�'); // no replacement char
  });

  it('detects the encoding of a large non-UTF-8 buffer from its first 64 KB only', () => {
    // chardet over a whole multi-MB file (e.g. an open video) blocked the main
    // process for seconds. The 4 MB tail would sway full-buffer detection.
    const head = Buffer.from('Le café est très bon, merci beaucoup. Où est la gare? '.repeat(1300), 'latin1');
    const tail = Buffer.alloc(4 * 1024 * 1024);
    for (let i = 0; i < tail.length; i += 2) {
      tail[i] = 0x82;
      tail[i + 1] = 0xa0 + ((i / 2) % 80);
    }
    const buf = Buffer.concat([head, tail]);
    expect(chardet.detect(buf)).not.toMatch(/8859-1|1252/i);
    const { content, encoding } = decodeTextFileBuffer(buf);
    expect(encoding).toBe('latin1');
    expect(content.length).toBe(buf.length);
  });

  it('samples from the first non-ASCII byte when the head is pure ASCII', () => {
    // A head-only sample of numeric CSV rows looks like ASCII/UTF-8 to chardet,
    // which would decode the later latin1 accents as replacement characters.
    const ascii = '12345,67890,13579,24680\n'.repeat(5000);
    const latin1 = 'Le café est très bon, merci beaucoup. Où est la gare? '.repeat(50);
    const original = ascii + latin1;
    const buf = Buffer.from(original, 'latin1');
    expect(buf.length).toBeGreaterThan(64 * 1024);
    const { content, encoding } = decodeTextFileBuffer(buf);
    expect(encoding).toBe('latin1');
    expect(content).toBe(original);
  });

  it('handles an empty buffer', () => {
    expect(decodeTextFileBuffer(Buffer.alloc(0))).toEqual({ content: '', encoding: 'utf8' });
  });
});

function isUtf8Safe(buf: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}
