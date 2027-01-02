package com.nimbalyst.app.attachments

import java.io.ByteArrayOutputStream
import java.time.Instant
import java.util.Base64
import java.util.Random
import java.util.zip.Inflater
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PastedTextTest {
    @Test
    fun `large pastes are attached at the desktop thresholds`() {
        assertFalse(PastedText.shouldAttach("a".repeat(1_999)))
        assertTrue(PastedText.shouldAttach("a".repeat(2_000)))
        assertFalse(PastedText.shouldAttach("a\n".repeat(23)))
        assertTrue(PastedText.shouldAttach("a\r\n".repeat(24)))
        assertTrue("UTF-16 units, like the desktop", PastedText.shouldAttach("\uD83D\uDE00".repeat(1_000)))
    }

    @Test
    fun `text up to the plain limit travels as it is, and above it as raw DEFLATE`() {
        val plain = PastedText.of("a".repeat(PastedText.MAX_UNCOMPRESSED_BYTES))!!
        assertFalse("must stay readable by an older desktop", plain.isCompressed)
        assertEquals(PastedText.MAX_UNCOMPRESSED_BYTES, plain.payload.size)

        // The limit counts UTF-8 bytes, not characters: é is two.
        val text = "é\r\n" + "a".repeat(PastedText.MAX_UNCOMPRESSED_BYTES - 3) + "\n"
        val deflated = PastedText.of(text)!!
        assertTrue(deflated.isCompressed)
        assertEquals("the size is the text's own", text.toByteArray().size, deflated.size)
        assertEquals(3, deflated.lineCount)
        assertArrayEquals(text.toByteArray(), inflateRaw(deflated.payload))
    }

    @Test
    fun `text that cannot fit beside what the prompt carries is refused`() {
        assertNull(PastedText.of("a".repeat(PastedText.MAX_BYTES + 1)))
        val noise = Base64.getEncoder().encodeToString(ByteArray(1_500_000).also { Random(1).nextBytes(it) })
        assertNull("does not compress enough", PastedText.of(noise))
        val text = "a".repeat(200 * 1024)
        assertNotNull(PastedText.of(text))
        assertNull(PastedText.of(text, usedBytes = PastedText.MAX_PROMPT_BYTES - 1))
    }

    @Test
    fun `the filename is a UTC stamp every filesystem accepts`() {
        val at = Instant.parse("2026-12-28T12:36:05.900Z")
        val names = List(50) { PastedText.filename(at) }
        assertTrue(names.all { Regex("pasted-text-2026-12-28T12-36-05-[0-9a-f]{8}\\.txt").matches(it) })
        assertEquals("two pastes in one second must not share a file on the desktop", 50, names.toSet().size)
    }

    @Test
    fun `a clipboard image wins only when the text is its address`() {
        assertTrue(PastePolicy.prefersImage(null))
        assertTrue(PastePolicy.prefersImage(" \n"))
        assertTrue(PastePolicy.prefersImage("https://example.com/cat.png"))
        assertFalse(PastePolicy.prefersImage("A copied paragraph"))
        assertFalse(PastePolicy.prefersImage("word"))
        assertFalse(PastePolicy.prefersImage("See https://example.com"))
    }

    private fun inflateRaw(data: ByteArray): ByteArray {
        val inflater = Inflater(true).apply { setInput(data) }
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (!inflater.finished()) out.write(buffer, 0, inflater.inflate(buffer))
        return out.toByteArray()
    }
}
