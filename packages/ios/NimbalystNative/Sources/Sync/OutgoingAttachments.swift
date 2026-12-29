import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Turns a prompt's pending images and pasted text into encrypted wire
/// attachments that fit the server row together.
enum OutgoingAttachments {
    @MainActor
    static func encrypt(_ attachments: [PendingAttachment], crypto: CryptoManager) async throws -> [WireEncryptedAttachment]? {
        guard !attachments.isEmpty else { return nil }
        let textBytes = attachments.reduce(0) { $0 + ($1.pastedText?.payload.count ?? 0) }
        let imageLimit = ImageCompressor.byteLimit(imageCount: attachments.count { $0.pastedText == nil }, reserved: textBytes)
        var wire: [WireEncryptedAttachment] = []
        for attachment in attachments {
            switch attachment.content {
            case .text(let text):
                let encrypted = try crypto.encryptData(text.payload)
                wire.append(WireEncryptedAttachment(
                    id: attachment.id, filename: attachment.filename, mimeType: "text/plain",
                    encryptedData: encrypted.encrypted, iv: encrypted.iv, size: text.size, width: nil, height: nil,
                    compression: text.isCompressed ? "deflate" : nil
                ))
            #if canImport(UIKit)
            case .image(let image):
                // Off the main actor: several photos take long enough to freeze the screen.
                let compressed = await Task.detached(priority: .userInitiated) {
                    ImageCompressor.compress(image, limit: imageLimit)
                }.value
                guard let compressed else { continue }
                let encrypted = try crypto.encryptData(compressed.data)
                wire.append(WireEncryptedAttachment(
                    id: attachment.id, filename: attachment.filename, mimeType: "image/jpeg",
                    encryptedData: encrypted.encrypted, iv: encrypted.iv, size: compressed.data.count,
                    width: compressed.width, height: compressed.height, compression: nil
                ))
            #endif
            }
        }
        return wire
    }
}
