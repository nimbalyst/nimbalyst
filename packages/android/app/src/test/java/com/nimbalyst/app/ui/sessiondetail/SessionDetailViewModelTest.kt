package com.nimbalyst.app.ui.sessiondetail

import android.app.Application
import android.content.Context
import android.net.Uri
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.nimbalyst.app.NimbalystApplication
import com.nimbalyst.app.attachments.AttachmentContent
import com.nimbalyst.app.attachments.AttachmentStore
import com.nimbalyst.app.attachments.PastedText
import com.nimbalyst.app.attachments.StoredAttachment
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter

/** Sync is not configured here, so every send fails: what matters is that nothing the user wrote is lost. */
@RunWith(AndroidJUnit4::class)
class SessionDetailViewModelTest {
    /** Attached but never started: onCreate needs the Android Keystore, which Robolectric lacks. */
    private val app = NimbalystApplication().also {
        ReflectionHelpers.callInstanceMethod<Unit>(
            Application::class.java, it, "attach",
            ClassParameter.from(Context::class.java, ApplicationProvider.getApplicationContext<Context>())
        )
    }
    private val handle = SavedStateHandle()
    private val log = "error at line\n".repeat(400)

    private fun viewModel(compose: SessionComposeState = SessionComposeState(handle)) =
        SessionDetailViewModel(app, compose, "s1")

    private val stores = SessionDetailStores(handle)

    private fun open(id: String): SessionDetailViewModel = ViewModelProvider(
        stores.owner(id), viewModelFactory { initializer { SessionDetailViewModel(app, stores.composeState(id), id) } }
    )[SessionDetailViewModel::class.java]

    /** Visits enough other sessions for the first one's ViewModel to be cleared, and comes back. */
    private fun leaveAndReturn(): SessionDetailViewModel {
        val left = open("s1")
        listOf("s2", "s3", "s4").forEach { open(it) }
        waitFor("the work in the background") { !stores.composeState("s1").isBusy }
        listOf("s5", "s6", "s7").forEach { open(it) }
        return open("s1").also {
            assertNotSame("the test relies on a new ViewModel", left, it)
            waitFor("the restore") { !it.isPreparing.value }
        }
    }

    private fun waitFor(what: String, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + 10_000
        while (!condition()) {
            check(System.currentTimeMillis() < deadline) { "Timed out waiting for $what" }
            shadowOf(app.mainLooper).idle()
            Thread.sleep(5)
        }
    }

    @Test
    fun `a large paste waits to be stored before it can be sent, and comes back when the send fails`() {
        val viewModel = viewModel()
        viewModel.onTextChange("fix this")
        // Large enough to still be compressing when the send is tried.
        val large = "error at line\n".repeat(300_000)
        viewModel.attachPastedText(large)
        viewModel.submit()
        assertEquals("a send now would leave the paste out", "fix this", viewModel.compose.text)
        waitFor("the paste") { !viewModel.isPreparing.value }
        val pasted = viewModel.attachments.value.single()
        assertEquals(large.length, (pasted.content as AttachmentContent.Text).text.size)

        viewModel.submit()
        assertEquals("", viewModel.compose.text)
        waitFor("the failure") { viewModel.sendError.value != null }
        assertEquals("fix this", viewModel.compose.text)
        assertEquals(listOf(pasted), viewModel.attachments.value)
        assertTrue(File(pasted.stored.path).exists())
    }

    @Test
    fun `text that cannot fit is refused and leaves the message alone`() {
        val viewModel = viewModel()
        viewModel.onTextChange("keep")
        viewModel.attachPastedText("a".repeat(PastedText.MAX_BYTES + 1))
        waitFor("the refusal") { viewModel.compose.refused == RefusedAttachment.TOO_LARGE }
        assertEquals("keep", viewModel.compose.text)
        assertTrue(viewModel.attachments.value.isEmpty())
    }

    @Test
    fun `an attachment whose file is gone stays visible and blocks sending until removed`() {
        val compose = SessionComposeState(handle)
        compose.edit("see attached", now = 1)
        compose.attachments = listOf(StoredAttachment("gone", "pasted-text.txt", "/nowhere/gone.txt", StoredAttachment.Kind.TEXT))
        val viewModel = viewModel(compose)
        waitFor("the restore") { !viewModel.isPreparing.value }
        assertNull(viewModel.attachments.value.single().content)

        viewModel.submit()
        assertEquals(SessionNotice.AttachmentUnreadable, viewModel.notice.value)
        assertEquals("see attached", viewModel.compose.text)

        viewModel.removeAttachment("gone")
        viewModel.submit()
        assertEquals("", viewModel.compose.text)
    }

    @Test
    fun `pastes made at once share one budget`() {
        val viewModel = viewModel()
        repeat(5) { viewModel.attachPastedText("a".repeat(250 * 1024)) }
        waitFor("the pastes") { !viewModel.isPreparing.value }
        assertEquals("four fill it exactly", 4, viewModel.attachments.value.size)
        assertEquals(RefusedAttachment.TOO_LARGE, viewModel.compose.refused)
    }

    @Test
    fun `more than one prompt can carry, as after a failed send joins newer attachments, is kept but not sent`() {
        fun saved(count: Int, text: String) = List(count) {
            AttachmentStore.saveText(app, "s1", text, "pasted-text.txt")
        }
        for ((refs, notice) in listOf(
            saved(6, "a".repeat(200 * 1024)) to SessionNotice.AttachmentsTooLarge,
            saved(11, "short") to SessionNotice.LimitReached
        )) {
            val compose = SessionComposeState(SavedStateHandle())
            compose.edit("both batches", now = 1)
            compose.attachments = refs
            val viewModel = viewModel(compose)
            waitFor("the restore") { !viewModel.isPreparing.value }
            viewModel.submit()
            assertEquals(notice, viewModel.notice.value)
            assertEquals("both batches", viewModel.compose.text)
            assertEquals(refs.size, viewModel.attachments.value.size)
        }
    }

    @Test
    fun `a photo that cannot be read stays as a blocker instead of leaving the prompt without it`() {
        val viewModel = viewModel()
        viewModel.onTextChange("compare these")
        viewModel.addImages(listOf(Uri.parse("content://gone/1.jpg")))
        waitFor("the photo") { !viewModel.isPreparing.value }
        assertNull(viewModel.attachments.value.single().content)
        viewModel.submit()
        assertEquals("compare these", viewModel.compose.text)
        viewModel.removeAttachment(viewModel.attachments.value.single().stored.id)
        assertTrue(viewModel.attachments.value.isEmpty())
    }

    @Test
    fun `a paste that cannot be stored blocks sending, also after leaving the session`() {
        File(app.filesDir, "compose-attachments").apply { deleteRecursively(); writeText("not a directory") }
        open("s1").apply { onTextChange("fix this"); attachPastedText(log) }
        leaveAndReturn().apply {
            assertNull(attachments.value.single().content)
            submit()
            assertEquals(SessionNotice.AttachmentUnreadable, notice.value)
            assertEquals("fix this", compose.text)
        }
    }

    @Test
    fun `a refusal is still shown to someone who had left the session, until dismissed`() {
        open("s1").attachPastedText("a".repeat(PastedText.MAX_BYTES + 1))
        leaveAndReturn().apply {
            assertEquals(RefusedAttachment.TOO_LARGE, compose.refused)
            dismissRefused()
        }
        assertNull(leaveAndReturn().compose.refused)
    }

    @Test
    fun `short text pasted from the sheet goes into the message, long text beside it`() {
        val viewModel = viewModel()
        viewModel.onTextChange("see ")
        viewModel.pasteText("this")
        viewModel.pasteText(log)
        waitFor("the paste") { !viewModel.isPreparing.value }
        assertEquals("see this", viewModel.compose.text)
        assertEquals(1, viewModel.attachments.value.size)
    }

    @Test
    fun `leaving for other sessions while a paste is prepared does not lose it`() {
        val viewModel = open("s1")
        viewModel.attachPastedText(log)
        listOf("s2", "s3", "s4", "s5").forEach { open(it) }
        waitFor("the paste") { !viewModel.isPreparing.value }
        // If it was done early, the session was let go and now loads the paste again.
        val returned = open("s1")
        waitFor("the restore") { !returned.isPreparing.value }
        assertEquals(1, returned.attachments.value.size)
        assertFalse("kept only while it was busy", stores.composeState("s1").isBusy)
    }

    @Test
    fun `a paste that waited for the last free slot and found it taken is refused`() {
        val viewModel = open("s1")
        repeat(SessionDetailViewModel.MAX_ATTACHMENTS - 1) { viewModel.attachPastedText(log) }
        waitFor("nine") { !viewModel.isPreparing.value }
        viewModel.attachPastedText(log)
        viewModel.attachPastedText(log)
        waitFor("both") { !viewModel.isPreparing.value }
        assertEquals(SessionDetailViewModel.MAX_ATTACHMENTS, viewModel.attachments.value.size)
        assertEquals(RefusedAttachment.TOO_MANY, viewModel.compose.refused)
    }

    @Test
    fun `nothing is sent until the user has seen that an attachment was turned away`() {
        val viewModel = viewModel()
        viewModel.onTextChange("fix this")
        viewModel.attachPastedText("a".repeat(PastedText.MAX_BYTES + 1))
        waitFor("the refusal") { !viewModel.isPreparing.value }
        viewModel.submit()
        assertEquals("fix this", viewModel.compose.text)
        viewModel.dismissRefused()
        viewModel.submit()
        assertEquals("", viewModel.compose.text)
    }

    @Test
    fun `photos beyond the slots a paste left are refused, and that holds the send, also after leaving`() {
        open("s1").apply { onTextChange("compare"); attachPastedText(log) }
        waitFor("the paste") { !open("s1").isPreparing.value }
        open("s1").addImages(List(SessionDetailViewModel.MAX_ATTACHMENTS) { Uri.parse("content://photos/$it.jpg") })
        leaveAndReturn().apply {
            assertEquals(SessionDetailViewModel.MAX_ATTACHMENTS, attachments.value.size)
            assertEquals(RefusedAttachment.TOO_MANY, compose.refused)
            submit()
            assertEquals("compare", compose.text)
            assertEquals(SessionDetailViewModel.MAX_ATTACHMENTS, attachments.value.size)
            assertNull("held by the refusal, before anything else is looked at", notice.value)
        }
    }
}
