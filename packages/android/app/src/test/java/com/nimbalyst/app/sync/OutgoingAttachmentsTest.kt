package com.nimbalyst.app.sync

import android.graphics.Bitmap
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.gson.Gson
import com.nimbalyst.app.attachments.AttachmentContent
import com.nimbalyst.app.attachments.ImageCompressor
import com.nimbalyst.app.attachments.PastedText
import com.nimbalyst.app.attachments.PendingAttachment
import com.nimbalyst.app.crypto.CryptoManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class OutgoingAttachmentsTest {
    private val crypto = CryptoManager.fromSeed("seed", "user")

    private fun text(value: String) =
        PendingAttachment(AttachmentContent.Text(PastedText.of(value)!!), filename = "pasted-text.txt")

    private fun image() = PendingAttachment(Bitmap.createBitmap(4, 3, Bitmap.Config.ARGB_8888))

    @Test
    fun `text goes out in the shape the desktop decodes`() {
        val long = "line é\n".repeat(60_000)
        val (large, small) = OutgoingAttachments.encrypt(listOf(text(long), text("short")), crypto)
        assertEquals("text/plain", large.mimeType)
        assertEquals("deflate", large.compression)
        assertEquals(long.toByteArray().size, large.size)
        assertEquals("text/plain", small.mimeType)
        assertFalse("no compression field for an older desktop", Gson().toJson(small).contains("compression"))
        assertFalse(Gson().toJson(small).contains("width"))
    }

    @Test
    fun `nine images share the room pasted text leaves, in order`() {
        val limits = mutableListOf<Int>()
        val pasted = text("a".repeat(200 * 1024))
        val wire = OutgoingAttachments.encrypt(List(9) { image() } + pasted, crypto) { _, limit ->
            limits += limit
            ImageCompressor.CompressedImage(ByteArray(limit), 4, 3)
        }
        assertEquals(10, wire.size)
        assertEquals("text/plain", wire.last().mimeType)
        assertEquals(List(9) { (1200 - 200) * 1024 / 9 }, limits)
        // The server keeps the prompt and its attachments in one 2MB row.
        assertTrue(wire.sumOf { it.encryptedData.length } < 1_800_000)
    }

    @Test
    fun `an image that cannot be prepared, or a total that does not fit, fails the whole prompt`() {
        assertThrows(PromptNotSendable::class.java) {
            OutgoingAttachments.encrypt(listOf(text("keep me"), image()), crypto) { _, _ -> null }
        }
        assertThrows(PromptNotSendable::class.java) {
            OutgoingAttachments.encrypt(listOf(image()), crypto) { _, _ ->
                ImageCompressor.CompressedImage(ByteArray(ImageCompressor.MAX_PROMPT_BYTES + 1), 4, 3)
            }
        }
    }

    @Test
    fun `text alone over the limit, or too many attachments, never reaches the wire`() {
        val large = text("a".repeat(200 * 1024))
        assertThrows(PromptNotSendable::class.java) { OutgoingAttachments.encrypt(List(6) { large }, crypto) }
        assertThrows(PromptNotSendable::class.java) { OutgoingAttachments.encrypt(List(11) { text("short") }, crypto) }
    }

    @Test
    fun `one image keeps the single image limit`() {
        assertEquals(ImageCompressor.MAX_BYTES, ImageCompressor.byteLimit(imageCount = 1))
    }
}
