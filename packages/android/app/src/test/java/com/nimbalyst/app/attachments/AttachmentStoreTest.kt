package com.nimbalyst.app.attachments

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AttachmentStoreTest {
    @Test
    fun `pasted text comes back byte for byte, and a missing or emptied file reads as unreadable`() {
        val context: Context = ApplicationProvider.getApplicationContext()
        val text = "first\r\nsecond \uD83D\uDE00 é\n".repeat(200)
        val stored = AttachmentStore.saveText(context, "s1", text, "pasted-text.txt")
        assertEquals(StoredAttachment.Kind.TEXT, stored.kind)
        val content = AttachmentStore.load(stored) as AttachmentContent.Text
        assertEquals(text, String(content.text.payload))

        File(stored.path).writeBytes(ByteArray(0))
        assertNull(AttachmentStore.load(stored))
        File(stored.path).delete()
        assertNull(AttachmentStore.load(stored))
        assertNull("never stored", AttachmentStore.load(stored.copy(path = "")))
    }
}
