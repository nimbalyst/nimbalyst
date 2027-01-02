package com.nimbalyst.app.attachments

import android.graphics.Bitmap
import android.graphics.Color
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.util.Random
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.GraphicsMode

@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ImageCompressorTest {
    /** Noise is the worst case for JPEG: quality alone cannot get it under the limit. */
    private fun noise(width: Int, height: Int): Bitmap {
        val random = Random(1)
        val pixels = IntArray(width * height) { random.nextInt() or Color.BLACK }
        return Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888)
    }

    @Test
    fun `an image that compresses badly is made smaller until it fits`() {
        val limit = ImageCompressor.byteLimit(imageCount = 9, reserved = PastedText.MAX_PROMPT_BYTES)
        val compressed = ImageCompressor.compress(noise(1200, 800), limit)!!
        assertTrue("${compressed.data.size} over $limit", compressed.data.size <= limit)
        assertEquals("keeps its shape", 1.5, compressed.width.toDouble() / compressed.height, 0.02)
        assertNull("refused, not sent over the limit", ImageCompressor.compress(noise(300, 300), limit = 100))
    }

    @Test
    fun `a small image keeps its size`() {
        val compressed = ImageCompressor.compress(noise(64, 32))!!
        assertEquals(64 to 32, compressed.width to compressed.height)
    }
}
