package com.nimbalyst.app.ui.sessiondetail

import androidx.compose.ui.platform.ClipboardManager
import androidx.compose.ui.text.AnnotatedString
import com.nimbalyst.app.attachments.PastedText

/**
 * The clipboard as the prompt field sees it. The field reads text only to paste
 * it (menu, Ctrl+V or an accessibility service), so a large text is handed to
 * [onLargeText] and the field is told there is nothing to insert. Text a keyboard
 * inserts by itself, as from its clipboard suggestions, does not come this way.
 */
internal class PromptClipboard(
    private val system: ClipboardManager,
    private val onLargeText: (String) -> Unit,
) : ClipboardManager by system {
    override fun getText(): AnnotatedString? {
        val text = system.getText() ?: return null
        if (!PastedText.shouldAttach(text.text)) return text
        onLargeText(text.text)
        return null
    }
}
