package com.nimbalyst.app.attachments

import java.io.ByteArrayOutputStream
import java.net.URI
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.UUID
import java.util.zip.Deflater

/**
 * A large paste, sent as a text file instead of as part of the prompt. Port of
 * iOS `PastedText`; the thresholds are the desktop composer's (AIInput.tsx).
 */
class PastedText private constructor(
    /** The bytes to send: UTF-8, deflated when [isCompressed]. */
    val payload: ByteArray,
    val isCompressed: Boolean,
    /** Size of the text itself in bytes. */
    val size: Int,
    val lineCount: Int,
) {
    companion object {
        private const val LINE_THRESHOLD = 25
        private const val CHARACTER_THRESHOLD = 2000

        /** The desktop's limit for a text attachment. */
        const val MAX_BYTES = 10 * 1024 * 1024

        /** Up to this size the text travels as it is, which every desktop reads. */
        const val MAX_UNCOMPRESSED_BYTES = 300 * 1024

        /**
         * Maximum for all pasted text of one prompt, as sent. It shares the server
         * row with the images, which keep the rest of [ImageCompressor.MAX_PROMPT_BYTES].
         */
        const val MAX_PROMPT_BYTES = 1000 * 1024

        private val STAMP = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH-mm-ss").withZone(ZoneOffset.UTC)

        fun shouldAttach(text: String): Boolean =
            text.length >= CHARACTER_THRESHOLD || countLines(text) >= LINE_THRESHOLD

        /** Null when the text cannot fit in a prompt that already carries [usedBytes] of pasted text. */
        fun of(text: String, usedBytes: Int = 0): PastedText? {
            // A character is at least one byte, so this bounds the encoding below.
            if (text.length > MAX_BYTES) return null
            val raw = text.toByteArray()
            if (raw.size > MAX_BYTES) return null
            val isCompressed = raw.size > MAX_UNCOMPRESSED_BYTES
            val room = MAX_PROMPT_BYTES - usedBytes
            val payload = (if (isCompressed) deflate(raw, room) else raw) ?: return null
            if (payload.size > room) return null
            return PastedText(payload, isCompressed, raw.size, countLines(text))
        }

        /** Ends in something unique: the desktop may overwrite one of two files of the same name that arrive together. */
        fun filename(at: Instant = Instant.now()): String =
            "pasted-text-${STAMP.format(at)}-${UUID.randomUUID().toString().take(8)}.txt"

        private fun countLines(text: String): Int = 1 + text.count { it == '\n' }

        /** Raw DEFLATE (RFC 1951), without the zlib header. Null as soon as it is over [limit]. */
        private fun deflate(raw: ByteArray, limit: Int): ByteArray? {
            val deflater = Deflater(Deflater.DEFAULT_COMPRESSION, true)
            try {
                deflater.setInput(raw)
                deflater.finish()
                val out = ByteArrayOutputStream(64 * 1024)
                val buffer = ByteArray(16 * 1024)
                while (!deflater.finished()) {
                    out.write(buffer, 0, deflater.deflate(buffer))
                    if (out.size() > limit) return null
                }
                return out.toByteArray()
            } finally {
                deflater.end()
            }
        }
    }
}

/** Port of iOS `PastePolicy`. */
object PastePolicy {
    /**
     * Whether a clipboard holding an image should attach it. Copying a picture
     * in a browser also copies its address; copying a passage can also copy a
     * rendering of it, and there the words are what was meant.
     */
    fun prefersImage(text: String?): Boolean {
        val trimmed = text?.trim().orEmpty()
        if (trimmed.isEmpty()) return true
        if (trimmed.any(Char::isWhitespace)) return false
        val scheme = runCatching { URI(trimmed).scheme }.getOrNull()?.lowercase()
        return scheme in setOf("http", "https", "file", "data", "content")
    }
}
