import Foundation

/// A large paste, sent as a text file instead of as part of the prompt.
public struct PastedText: Equatable, Sendable {
    /// The desktop composer's thresholds (AIInput.tsx).
    static let lineThreshold = 25
    static let characterThreshold = 2000

    /// The desktop's limit for a text attachment.
    static let maxBytes = 10 * 1024 * 1024
    /// Up to this size the text travels as it is, which every desktop reads.
    static let maxUncompressedBytes = 300 * 1024
    /// Maximum for all pasted text of one prompt, as sent. It shares the server
    /// row with the images, which keep the rest of `ImageCompressor.maxPromptBytes`.
    static let maxPromptBytes = 1000 * 1024

    /// The bytes to send: UTF-8, deflated when `isCompressed`.
    let payload: Data
    let isCompressed: Bool
    /// Size of the text itself in bytes.
    let size: Int
    let lineCount: Int

    static func shouldAttach(_ text: String) -> Bool {
        text.utf16.count >= characterThreshold || countLines(text) >= lineThreshold
    }

    /// Nil when the text cannot fit in a prompt that already carries `usedBytes`.
    init?(_ text: String, usedBytes: Int = 0) {
        let raw = Data(text.utf8)
        guard raw.count <= Self.maxBytes else { return nil }
        if raw.count <= Self.maxUncompressedBytes {
            payload = raw
            isCompressed = false
        } else {
            // Raw DEFLATE (RFC 1951), despite the name.
            guard let deflated = try? (raw as NSData).compressed(using: .zlib) as Data else { return nil }
            payload = deflated
            isCompressed = true
        }
        guard usedBytes + payload.count <= Self.maxPromptBytes else { return nil }
        size = raw.count
        lineCount = Self.countLines(text)
    }

    private static func countLines(_ text: String) -> Int {
        text.utf8.reduce(1) { $1 == UInt8(ascii: "\n") ? $0 + 1 : $0 }
    }

    static func filename(at date: Date = Date()) -> String {
        let stamp = date.formatted(.iso8601.year().month().day().time(includingFractionalSeconds: false))
        return "pasted-text-\(stamp.replacingOccurrences(of: ":", with: "-")).txt"
    }
}
