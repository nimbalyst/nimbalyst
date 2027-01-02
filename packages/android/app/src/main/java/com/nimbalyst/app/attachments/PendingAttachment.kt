package com.nimbalyst.app.attachments

import android.graphics.Bitmap
import java.util.UUID

/** What an attachment holds: an image, or a large pasted text. */
sealed interface AttachmentContent {
    data class Image(val bitmap: Bitmap) : AttachmentContent
    data class Text(val text: PastedText) : AttachmentContent
}

data class PendingAttachment(
    val content: AttachmentContent,
    val filename: String,
    val id: String = UUID.randomUUID().toString(),
) {
    constructor(bitmap: Bitmap, filename: String = "photo.jpg") : this(AttachmentContent.Image(bitmap), filename)
}
