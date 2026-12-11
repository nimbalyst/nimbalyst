// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  isPromptImageMarker,
  stripPromptImagesFromRow,
} from '../promptImageRetention';
import { ClaudeCodeRawParser } from '../../ai/server/transcript/parsers/ClaudeCodeRawParser';
import type { ParseContext } from '../../ai/server/transcript/parsers/IRawMessageParser';
import type { RawMessage } from '../../ai/server/transcript/TranscriptTransformer';

const STAMP = '2026-12-11T12:00:00.000Z';
const PNG = 'iVBORw0KGgo' + 'A'.repeat(40_000);
const JPEG_THUMB = `data:image/jpeg;base64,/9j/${'B'.repeat(8_000)}`;

const ctx: ParseContext = {
  sessionId: 's',
  hasToolCall: () => false,
  hasSubagent: () => false,
  findByProviderToolCallId: async () => null,
  findActiveToolCallByRawProviderId: async () => null,
};

function attachment(extra: Record<string, unknown> = {}) {
  return {
    id: 'att-1',
    filename: 'screenshot.png',
    filepath: '/tmp/nimbalyst-attachments/x/saved/s/1_screenshot.png',
    mimeType: 'image/png',
    size: 123_456,
    type: 'image',
    addedAt: 1,
    ...extra,
  };
}

describe('stripPromptImagesFromRow: input row attachment thumbnails (v0.45.40 shape)', () => {
  const content = JSON.stringify({ prompt: '', options: { cwd: '/w' } });
  const metadata = JSON.stringify({
    mode: 'agent',
    attachments: [
      attachment({ thumbnail: JPEG_THUMB }),
      { id: 'pdf-1', filename: 'spec.pdf', filepath: '/tmp/spec.pdf', mimeType: 'application/pdf', size: 9, type: 'pdf', addedAt: 1 },
    ],
  });

  it('drops only the image bytes and keeps prompt text, the PDF and the original file path', () => {
    const out = stripPromptImagesFromRow(
      { source: 'claude-code', direction: 'input', messageKind: 'user', content, metadata },
      STAMP,
    )!;
    expect(out).not.toBeNull();
    expect(out.content).toBe(content);
    const meta = JSON.parse(out.metadata!);
    expect(meta.mode).toBe('agent');
    expect(meta.attachments[0]).toEqual({ ...attachment(), imageBytesRemovedAt: STAMP });
    expect(meta.attachments[1].filename).toBe('spec.pdf');
    expect(out.removed).toHaveLength(1);
    expect(out.removed[0].bytes).toBe(JPEG_THUMB.length);
    expect(out.metadata!.length).toBeLessThan(metadata.length - 7_000);
  });

  it('is idempotent: a stripped row is not a candidate again', () => {
    const once = stripPromptImagesFromRow(
      { source: 'claude-code', direction: 'input', messageKind: 'user', content, metadata },
      STAMP,
    )!;
    expect(
      stripPromptImagesFromRow(
        { source: 'claude-code', direction: 'input', messageKind: 'user', content: once.content, metadata: once.metadata },
        STAMP,
      ),
    ).toBeNull();
  });

  it('an image-only turn still parses to a user message with its attachment chip', async () => {
    const out = stripPromptImagesFromRow(
      { source: 'claude-code', direction: 'input', messageKind: 'user', content, metadata },
      STAMP,
    )!;
    const msg: RawMessage = {
      id: 1,
      sessionId: 's',
      source: 'claude-code',
      direction: 'input',
      content: out.content,
      metadata: JSON.parse(out.metadata!),
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const descriptors = await new ClaudeCodeRawParser().parseMessage(msg, ctx);
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]).toMatchObject({ type: 'user_message' });
    const atts = (descriptors[0] as { attachments?: Array<Record<string, unknown>> }).attachments!;
    expect(atts[0]).toMatchObject({ filename: 'screenshot.png', filepath: attachment().filepath, imageBytesRemovedAt: STAMP });
    expect(atts[0].thumbnail).toBeUndefined();
  });

  it('also strips the copy gemini-antigravity keeps under documentContext, counted as one picture', () => {
    const meta = JSON.stringify({
      attachments: [attachment({ thumbnail: JPEG_THUMB })],
      documentContext: { attachments: [attachment({ thumbnail: JPEG_THUMB })] },
    });
    const out = stripPromptImagesFromRow(
      { source: 'gemini-antigravity', direction: 'input', messageKind: 'user', content: 'look', metadata: meta },
      STAMP,
    )!;
    expect(out.removed).toHaveLength(2);
    expect(new Set(out.removed.map((r) => r.key)).size).toBe(1);
    expect(out.metadata).not.toContain('data:image');
  });

  it('leaves a non-image thumbnail and a path-only attachment alone', () => {
    const meta = JSON.stringify({ attachments: [attachment()] });
    expect(
      stripPromptImagesFromRow({ source: 'claude-code', direction: 'input', messageKind: 'user', content, metadata: meta }, STAMP),
    ).toBeNull();
  });
});

describe('stripPromptImagesFromRow: inline image data in attachment filepath', () => {
  const FULL = `data:image/png;base64,${PNG}`;
  const pdf = { id: 'pdf-1', filename: 'spec.pdf', filepath: 'data:application/pdf;base64,JVBERi0x', mimeType: 'application/pdf', size: 9, type: 'pdf', addedAt: 1 };
  const onDisk = attachment({ id: 'disk', filepath: '/Users/me/Desktop/shot.png' });

  it('removes a data URL filepath and a thumbnail on the same item as one picture, two copies', () => {
    const metadata = JSON.stringify({ attachments: [attachment({ filepath: FULL, thumbnail: JPEG_THUMB }), onDisk, pdf] });
    const out = stripPromptImagesFromRow(
      { source: 'claude-code', direction: 'input', messageKind: 'user', content: JSON.stringify({ prompt: 'x' }), metadata },
      STAMP,
    )!;
    const atts = JSON.parse(out.metadata!).attachments;
    expect(atts[0].filepath).toBe('');
    expect(atts[0].thumbnail).toBeUndefined();
    expect(atts[0]).toMatchObject({ filename: 'screenshot.png', size: 123_456, imageBytesRemovedAt: STAMP });
    // A real path and a PDF are untouched, even a PDF carried inline.
    expect(atts[1]).toEqual(onDisk);
    expect(atts[2]).toEqual(pdf);
    expect(out.removed.map((r) => r.bytes).sort((a, b) => a - b)).toEqual([JPEG_THUMB.length, FULL.length].sort((a, b) => a - b));
    expect(new Set(out.removed.map((r) => r.key)).size).toBe(1);
  });

  it('removes a data URL filepath on its own', () => {
    const metadata = JSON.stringify({ attachments: [attachment({ filepath: FULL })] });
    const out = stripPromptImagesFromRow(
      { source: 'openai-codex', direction: 'input', messageKind: 'user', content: 'look', metadata },
      STAMP,
    )!;
    expect(out.removed).toEqual([expect.objectContaining({ bytes: FULL.length })]);
    expect(out.metadata).not.toContain('base64');
  });

  it('handles metadata stored as a JSON-encoded string and keeps that encoding', () => {
    const inner = JSON.stringify({ attachments: [attachment({ thumbnail: JPEG_THUMB })] });
    const out = stripPromptImagesFromRow(
      { source: 'claude-code', direction: 'input', messageKind: 'user', content: '{"prompt":"x"}', metadata: JSON.stringify(inner) },
      STAMP,
    )!;
    expect(typeof JSON.parse(out.metadata!)).toBe('string');
    expect(JSON.parse(JSON.parse(out.metadata!)).attachments[0].imageBytesRemovedAt).toBe(STAMP);
  });
});

describe('stripPromptImagesFromRow: what the renderer treats as an image', () => {
  it('only touches attachments typed image; an ambiguous document with image data is skipped', () => {
    const doc = { id: 'd', filename: 'x.png', filepath: `data:image/png;base64,${PNG}`, mimeType: 'image/png', size: 1, type: 'document', addedAt: 1 };
    const metadata = JSON.stringify({ attachments: [doc] });
    expect(
      stripPromptImagesFromRow({ source: 'claude-code', direction: 'input', messageKind: 'user', content: '{"prompt":"x"}', metadata }, STAMP),
    ).toBeNull();
  });

  it('skips a user row that also carries a tool_result, as the transcript parser does', () => {
    const mixed = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't', content: 'ok' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
      ] },
    });
    expect(
      stripPromptImagesFromRow({ source: 'claude-code', direction: 'output', messageKind: 'tool', content: mixed, metadata: null }, STAMP),
    ).toBeNull();
  });
});

describe('stripPromptImagesFromRow: user-role image blocks (imported Claude Code prompts)', () => {
  const userWithImage = JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'text', text: 'what is wrong here?' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
      ],
    },
    session_id: 'cli',
    uuid: 'u1',
  });

  it('replaces the image block with a legible text marker and keeps the text', () => {
    const out = stripPromptImagesFromRow(
      { source: 'claude-code', direction: 'output', messageKind: 'user', content: userWithImage, metadata: null },
      STAMP,
    )!;
    const parsed = JSON.parse(out.content);
    expect(parsed.message.content[0]).toEqual({ type: 'text', text: 'what is wrong here?' });
    expect(parsed.message.content[1].type).toBe('text');
    expect(isPromptImageMarker(parsed.message.content[1].text)).toBe(true);
    expect(parsed.message.content[1].text).toContain('image/png');
    expect(parsed.uuid).toBe('u1');
    expect(out.metadata).toBeNull();
    expect(out.removed).toEqual([expect.objectContaining({ bytes: PNG.length })]);
  });

  it('an image-only prompt keeps a marker block, so the turn is not left empty', () => {
    const imageOnly = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: PNG } }] },
    });
    const out = stripPromptImagesFromRow(
      { source: 'claude-code', direction: 'output', messageKind: 'user', content: imageOnly, metadata: null },
      STAMP,
    )!;
    const blocks = JSON.parse(out.content).message.content;
    expect(blocks).toHaveLength(1);
    expect(isPromptImageMarker(blocks[0].text)).toBe(true);
  });

  it('never touches images inside tool results (tool output, not the prompt)', () => {
    const toolResult = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 't1',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }],
        }],
      },
    });
    expect(
      stripPromptImagesFromRow({ source: 'claude-code', direction: 'output', messageKind: 'tool', content: toolResult, metadata: null }, STAMP),
    ).toBeNull();
  });

  it('never touches assistant rows or other providers\' output', () => {
    const assistant = JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] },
    });
    expect(
      stripPromptImagesFromRow({ source: 'claude-code', direction: 'output', messageKind: 'assistant', content: assistant, metadata: null }, STAMP),
    ).toBeNull();
    expect(
      stripPromptImagesFromRow({ source: 'openai-codex', direction: 'output', messageKind: 'user', content: userWithImage, metadata: null }, STAMP),
    ).toBeNull();
  });

  it('counts the same picture saved twice as one image key', () => {
    const a = stripPromptImagesFromRow({ source: 'claude-code', direction: 'output', messageKind: 'user', content: userWithImage, metadata: null }, STAMP)!;
    const b = stripPromptImagesFromRow({ source: 'claude-code', direction: 'output', messageKind: 'user', content: userWithImage, metadata: null }, STAMP)!;
    expect(a.removed[0].key).toBe(b.removed[0].key);
  });

  it('reads an envelope written with whitespace (older pretty-printed JSON)', () => {
    const pretty = JSON.stringify(JSON.parse(userWithImage), null, 2);
    const out = stripPromptImagesFromRow(
      { source: 'claude-code', direction: 'output', messageKind: 'user', content: pretty, metadata: null },
      STAMP,
    );
    expect(out?.removed).toHaveLength(1);
  });

  it('returns null for content that is not JSON rather than guessing', () => {
    expect(
      stripPromptImagesFromRow({ source: 'claude-code', direction: 'output', messageKind: 'user', content: `"type":"image" "base64" ${PNG}`, metadata: null }, STAMP),
    ).toBeNull();
  });
});
