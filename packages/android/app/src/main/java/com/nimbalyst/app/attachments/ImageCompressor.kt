package com.nimbalyst.app.attachments

import android.graphics.Bitmap
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

object ImageCompressor {
    private const val MAX_DIMENSION = 1024
    private const val MIN_DIMENSION = 128
    private val QUALITIES = intArrayOf(60, 45, 30)

    /** Maximum compressed size of one image. */
    const val MAX_BYTES = 500 * 1024

    /**
     * Maximum for all attachments of one prompt. The server stores a prompt with
     * its attachments in a single row, which cannot exceed 2MB, and base64 adds a third.
     */
    const val MAX_PROMPT_BYTES = 1200 * 1024

    /** What each image of a prompt may use so that together they fit beside [reserved] bytes of pasted text. */
    fun byteLimit(imageCount: Int, reserved: Int = 0): Int =
        min(MAX_BYTES, (MAX_PROMPT_BYTES - reserved).coerceAtLeast(0) / imageCount.coerceAtLeast(1))

    data class CompressedImage(
        val data: ByteArray,
        val width: Int,
        val height: Int,
    )

    /** Lowers the quality first, then the dimensions, until the image fits [limit]. Null when it cannot. */
    fun compress(bitmap: Bitmap, limit: Int = MAX_BYTES): CompressedImage? {
        var longest = min(MAX_DIMENSION, max(bitmap.width, bitmap.height))
        while (true) {
            val resized = fitted(bitmap, longest)
            for (quality in QUALITIES) {
                val bytes = jpegBytes(resized, quality) ?: return null
                if (bytes.size <= limit) return CompressedImage(bytes, resized.width, resized.height)
            }
            if (longest <= MIN_DIMENSION) return null
            longest = (longest * 3 / 4).coerceAtLeast(MIN_DIMENSION)
        }
    }

    private fun fitted(bitmap: Bitmap, maxDimension: Int): Bitmap {
        val longest = max(bitmap.width, bitmap.height)
        if (longest <= maxDimension) return bitmap
        val scale = maxDimension.toFloat() / longest
        return Bitmap.createScaledBitmap(
            bitmap,
            (bitmap.width * scale).roundToInt().coerceAtLeast(1),
            (bitmap.height * scale).roundToInt().coerceAtLeast(1),
            true
        )
    }

    private fun jpegBytes(bitmap: Bitmap, quality: Int): ByteArray? {
        val output = ByteArrayOutputStream()
        return if (bitmap.compress(Bitmap.CompressFormat.JPEG, quality, output)) {
            output.toByteArray()
        } else {
            null
        }
    }
}
