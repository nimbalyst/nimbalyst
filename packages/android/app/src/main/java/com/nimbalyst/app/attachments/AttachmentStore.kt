package com.nimbalyst.app.attachments

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.net.Uri
import androidx.core.content.FileProvider
import java.io.File
import java.util.UUID
import kotlin.math.max
import kotlin.math.roundToInt

/** A pending attachment's on-disk copy, so a draft's attachments survive process death. */
data class StoredAttachment(
    val id: String,
    val filename: String,
    val path: String,
    val kind: Kind = Kind.IMAGE,
) {
    enum class Kind { IMAGE, TEXT }
}

/**
 * Decodes picked, captured, and pasted images, and keeps unsent attachments,
 * pasted text included, on disk under `files/compose-attachments/<sessionId>/`
 * until they are sent or removed.
 */
object AttachmentStore {
    /**
     * Decode bound. Above [ImageCompressor]'s 1024px send size, so nothing sent
     * is lost, while a 12MP camera frame does not cost ~48MB of heap per draft
     * attachment.
     */
    private const val DECODE_MAX_DIMENSION = 2048
    private const val STORED_JPEG_QUALITY = 92

    fun decode(context: Context, uri: Uri): Bitmap? =
        decode(ImageDecoder.createSource(context.contentResolver, uri))

    fun decode(file: File): Bitmap? = decode(ImageDecoder.createSource(file))

    private fun decode(source: ImageDecoder.Source): Bitmap? = runCatching {
        ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
            // Software so ImageCompressor can scale and re-encode it.
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            val longest = max(info.size.width, info.size.height)
            if (longest > DECODE_MAX_DIMENSION) {
                val scale = DECODE_MAX_DIMENSION.toFloat() / longest
                decoder.setTargetSize(
                    (info.size.width * scale).roundToInt().coerceAtLeast(1),
                    (info.size.height * scale).roundToInt().coerceAtLeast(1)
                )
            }
        }
    }.getOrNull()

    fun save(context: Context, sessionId: String, bitmap: Bitmap, filename: String): StoredAttachment =
        save(context, sessionId, filename, StoredAttachment.Kind.IMAGE, "jpg") { file ->
            file.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.JPEG, STORED_JPEG_QUALITY, it)) }
        }

    fun saveText(context: Context, sessionId: String, text: String, filename: String): StoredAttachment =
        save(context, sessionId, filename, StoredAttachment.Kind.TEXT, "txt") { it.writeText(text) }

    /** Without a path when it could not be stored, and then [load] finds nothing. */
    private fun save(
        context: Context,
        sessionId: String,
        filename: String,
        kind: StoredAttachment.Kind,
        extension: String,
        write: (File) -> Unit,
    ): StoredAttachment {
        val id = UUID.randomUUID().toString()
        val file = File(sessionDir(context, sessionId), "$id.$extension")
        val stored = runCatching {
            file.parentFile?.mkdirs()
            write(file)
        }.onFailure { file.delete() }.isSuccess
        return StoredAttachment(id, filename, if (stored) file.absolutePath else "", kind)
    }

    /** Null when the file is gone or cannot be read. */
    fun load(stored: StoredAttachment): AttachmentContent? = runCatching {
        when (stored.kind) {
            StoredAttachment.Kind.IMAGE -> BitmapFactory.decodeFile(stored.path)?.let(AttachmentContent::Image)
            StoredAttachment.Kind.TEXT -> File(stored.path).readText().takeIf(String::isNotEmpty)
                ?.let { PastedText.of(it) }?.let(AttachmentContent::Text)
        }
    }.getOrNull()

    fun delete(stored: StoredAttachment) {
        File(stored.path).delete()
    }

    /** A fresh full-resolution capture target for `ActivityResultContracts.TakePicture`. */
    fun newCameraFile(context: Context): File =
        File(File(context.cacheDir, "camera").apply { mkdirs() }, "${UUID.randomUUID()}.jpg")

    fun uriForCameraFile(context: Context, file: File): Uri =
        FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)

    private fun sessionDir(context: Context, sessionId: String): File =
        File(File(context.filesDir, "compose-attachments"), sessionId.replace(Regex("[^A-Za-z0-9._-]"), "_"))
}
