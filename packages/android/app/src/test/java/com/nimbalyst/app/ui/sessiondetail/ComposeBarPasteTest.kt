package com.nimbalyst.app.ui.sessiondetail

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.Density
import androidx.core.view.children
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.nimbalyst.app.attachments.AttachmentContent
import com.nimbalyst.app.attachments.PastedText
import com.nimbalyst.app.attachments.StoredAttachment
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Pastes through the real text field: the interception relies on how Compose reads the clipboard. */
@RunWith(AndroidJUnit4::class)
@OptIn(ExperimentalTestApi::class)
class ComposeBarPasteTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private val activity get() = rule.activity
    private val log = "error\r\n".repeat(400)

    private var text by mutableStateOf("")
    private val attached = mutableListOf<String>()

    private fun show() = rule.setContent {
        ComposeBar(
            text = text, onTextChange = { text = it }, onFocusChanged = {}, attachments = emptyList(),
            onRemoveAttachment = {}, isExecuting = false, isPreparing = false, commands = emptyList(), hasActions = false,
            onOpenActions = {}, onPickPhotos = {}, onTakePhoto = {}, onPaste = {},
            onPasteLargeText = { attached += it },
            onSubmit = {}, onStop = {}
        )
    }

    private fun copy(value: String) {
        val clipboard = ApplicationProvider.getApplicationContext<Context>().getSystemService(ClipboardManager::class.java)
        clipboard.setPrimaryClip(ClipData.newPlainText("", value))
    }

    private fun paste(value: String) {
        copy(value)
        rule.onNodeWithTag("session-compose-input").performClick()
        rule.onNodeWithTag("session-compose-input").performSemanticsAction(SemanticsActions.PasteText)
        rule.waitForIdle()
    }

    @Test
    fun `a long paste is attached and the field keeps its text, a short one is inserted`() {
        show()
        rule.onNodeWithTag("session-compose-input").performTextInput("fix this: ")
        paste(log)
        assertEquals(listOf(log), attached)
        assertEquals("fix this: ", text)

        paste("short")
        assertEquals("fix this: short", text)
        assertEquals(1, attached.size)
    }

    @Test
    fun `copying long text, or moving the cursor afterwards, is not a paste`() {
        text = "b".repeat(3_000)
        show()
        val field = rule.onNodeWithTag("session-compose-input")
        field.performClick()
        field.performTextInputSelection(TextRange(0, 3_000))
        field.performSemanticsAction(SemanticsActions.CopyText)
        rule.waitForIdle()
        field.performTextInputSelection(TextRange(10))
        rule.waitForIdle()
        assertEquals(emptyList<String>(), attached)
        assertEquals(3_000, text.length)
    }

    @Test
    fun `long text set from outside, like a synced draft, stays text`() {
        show()
        rule.runOnIdle { text = "b".repeat(5_000) }
        rule.waitForIdle()
        assertEquals(5_000, text.length)
        assertEquals(emptyList<String>(), attached)
    }

    @Test
    fun `each attachment can be told apart and removed, at the largest font size`() {
        fun pasted(id: String, text: String) = ComposeAttachment(
            StoredAttachment(id, "pasted-text.txt", "", StoredAttachment.Kind.TEXT),
            AttachmentContent.Text(PastedText.of(text)!!)
        )
        val removed = mutableListOf<String>()
        rule.setContent {
            CompositionLocalProvider(LocalDensity provides Density(1f, fontScale = 2f)) {
                AttachmentPreviewBar(listOf(pasted("first", log), pasted("second", "a\nb")), onRemove = { removed += it })
            }
        }
        rule.onNodeWithContentDescription("Remove attachment 2: Pasted text, 2 lines", substring = true).performClick()
        assertEquals(listOf("second"), removed)
        rule.onNodeWithContentDescription("Remove attachment 1: Pasted text, 401 lines", substring = true).assertExists()
    }

    @Test
    fun `text a keyboard inserts by itself stays in the message`() {
        show()
        rule.onNodeWithTag("session-compose-input").performTextInput("why: ")
        copy(log)
        rule.runOnUiThread { inputConnection().commitText(log, 1) }
        rule.waitForIdle()
        assertEquals("why: $log", text)
        assertEquals(emptyList<String>(), attached)
    }

    private fun inputConnection(): InputConnection {
        fun find(view: View): View? = if (view.onCheckIsTextEditor()) view else
            (view as? ViewGroup)?.children?.firstNotNullOfOrNull(::find)
        return checkNotNull(find(activity.window.decorView)).onCreateInputConnection(EditorInfo())
    }
}
