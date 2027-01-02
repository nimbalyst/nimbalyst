package com.nimbalyst.app.attachments

/** What one prompt can carry. Checked when sending too: a failed send can bring attachments back beside newer ones. */
object PromptBudget {
    const val MAX_ATTACHMENTS = 10

    enum class Problem { TOO_MANY, TOO_LARGE }

    fun textBytes(contents: List<AttachmentContent?>): Int =
        contents.sumOf { (it as? AttachmentContent.Text)?.text?.payload?.size ?: 0 }

    /** Images are not counted: they are compressed to whatever room the text leaves. */
    fun problem(contents: List<AttachmentContent?>): Problem? = when {
        contents.size > MAX_ATTACHMENTS -> Problem.TOO_MANY
        textBytes(contents) > PastedText.MAX_PROMPT_BYTES -> Problem.TOO_LARGE
        else -> null
    }
}
