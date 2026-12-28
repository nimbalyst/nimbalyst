import Foundation
import GRDB

/// An individual message within a session.
public struct Message: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var sessionId: String
    public var sequence: Int
    public var source: String         // "user" | "assistant" | "tool" | "system"
    public var direction: String      // "input" | "output"
    public var encryptedContent: String
    public var iv: String
    public var contentDecrypted: String?
    public var metadataJson: String?  // tool_name, has_attachments, content_length
    public var createdAt: Int

    public init(
        id: String, sessionId: String, sequence: Int,
        source: String, direction: String,
        encryptedContent: String, iv: String,
        contentDecrypted: String? = nil, metadataJson: String? = nil,
        createdAt: Int
    ) {
        self.id = id
        self.sessionId = sessionId
        self.sequence = sequence
        self.source = source
        self.direction = direction
        self.encryptedContent = encryptedContent
        self.iv = iv
        self.contentDecrypted = contentDecrypted
        self.metadataJson = metadataJson
        self.createdAt = createdAt
    }
}

extension Message {
    /// The queued prompt this message is the start of, as recorded by the desktop
    /// in the synced envelope. A prompt sent from this phone keeps the id it was sent with.
    var queuedPromptId: String? {
        guard direction == "input", let contentDecrypted, contentDecrypted.contains("\"queuedPromptId\""),
              let envelope = try? JSONSerialization.jsonObject(with: Data(contentDecrypted.utf8)) as? [String: Any],
              let metadata = envelope["metadata"] as? [String: Any],
              let provenance = metadata["promptProvenance"] as? [String: Any] else { return nil }
        return provenance["queuedPromptId"] as? String
    }
}

// MARK: - GRDB Conformance

extension Message: FetchableRecord, PersistableRecord {
    public static let databaseTableName = "messages"

    public enum Columns: String, ColumnExpression {
        case id, sessionId, sequence, source, direction
        case encryptedContent, iv, contentDecrypted, metadataJson, createdAt
    }

    /// Association to parent session.
    static let session = belongsTo(Session.self)
}
