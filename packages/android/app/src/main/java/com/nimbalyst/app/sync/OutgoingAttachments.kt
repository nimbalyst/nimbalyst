package com.nimbalyst.app.sync

import android.graphics.Bitmap
import com.nimbalyst.app.attachments.AttachmentContent
import com.nimbalyst.app.attachments.ImageCompressor
import com.nimbalyst.app.attachments.ImageCompressor.CompressedImage
import com.nimbalyst.app.attachments.PendingAttachment
import com.nimbalyst.app.attachments.PromptBudget
import com.nimbalyst.app.crypto.CryptoManager

/** A prompt that was never sent because of what it holds. The composer words [reason] for the user. */
class PromptNotSendable(val reason: Reason) : IllegalStateException("Prompt not sendable: $reason") {
    enum class Reason { TOO_MANY, TOO_LARGE, IMAGE }
}

/**
 * Turns a prompt's images and pasted text into encrypted wire attachments that
 * fit the server row together. Port of iOS `OutgoingAttachments`. Throws rather
 * than leaving one out: that would be a different prompt.
 */
internal object OutgoingAttachments {
    fun encrypt(
        attachments: List<PendingAttachment>,
        crypto: CryptoManager,
        compress: (Bitmap, Int) -> CompressedImage? = ImageCompressor::compress,
    ): List<WireEncryptedAttachment> {
        val contents = attachments.map { it.content }
        when (PromptBudget.problem(contents)) {
            PromptBudget.Problem.TOO_MANY -> throw PromptNotSendable(PromptNotSendable.Reason.TOO_MANY)
            PromptBudget.Problem.TOO_LARGE -> throw PromptNotSendable(PromptNotSendable.Reason.TOO_LARGE)
            null -> Unit
        }
        val textBytes = PromptBudget.textBytes(contents)
        val imageLimit = ImageCompressor.byteLimit(
            imageCount = attachments.count { it.content is AttachmentContent.Image },
            reserved = textBytes
        )
        var total = textBytes
        return attachments.map { attachment ->
            when (val content = attachment.content) {
                is AttachmentContent.Text -> {
                    val encrypted = crypto.encryptData(content.text.payload)
                    WireEncryptedAttachment(
                        id = attachment.id,
                        filename = attachment.filename,
                        mimeType = "text/plain",
                        encryptedData = encrypted.encrypted,
                        iv = encrypted.iv,
                        size = content.text.size,
                        compression = if (content.text.isCompressed) "deflate" else null
                    )
                }
                is AttachmentContent.Image -> {
                    val compressed = compress(content.bitmap, imageLimit)
                        ?: throw PromptNotSendable(PromptNotSendable.Reason.IMAGE)
                    total += compressed.data.size
                    if (total > ImageCompressor.MAX_PROMPT_BYTES) throw PromptNotSendable(PromptNotSendable.Reason.TOO_LARGE)
                    val encrypted = crypto.encryptData(compressed.data)
                    WireEncryptedAttachment(
                        id = attachment.id,
                        filename = attachment.filename,
                        mimeType = "image/jpeg",
                        encryptedData = encrypted.encrypted,
                        iv = encrypted.iv,
                        size = compressed.data.size,
                        width = compressed.width,
                        height = compressed.height
                    )
                }
            }
        }
    }
}
