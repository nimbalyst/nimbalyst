import { inflateRawSync } from 'zlib';

/** AttachmentService's limit for a text attachment, which is all a phone compresses. */
const MAX_INFLATED_BYTES = 10 * 1024 * 1024;

/**
 * The bytes of a decrypted phone attachment. The phone deflates a large pasted
 * text so that it fits the prompt's server row. Throws on an unknown
 * compression rather than saving bytes the agent cannot read.
 */
export function decodeMobileAttachment(decrypted: Uint8Array, compression: string | undefined): Buffer {
  const bytes = Buffer.from(decrypted);
  if (!compression) return bytes;
  if (compression !== 'deflate') throw new Error(`Unknown attachment compression: ${compression}`);
  return inflateRawSync(bytes, { maxOutputLength: MAX_INFLATED_BYTES });
}
