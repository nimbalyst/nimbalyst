import Foundation
import GRDB

/// A prompt queued by the user (on mobile or desktop), waiting to be processed.
public struct QueuedPrompt: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var sessionId: String
    public var promptTextEncrypted: String
    public var iv: String
    public var createdAt: Int
    public var sentAt: Int?  // nil until acknowledged by desktop
    /// Decrypted prompt text for display
    public var promptTextDecrypted: String?
    /// Source device/input: "desktop", "keyboard", "voice". Nil while the prompt
    /// is this phone's own and no desktop has listed it in the session's queue.
    public var source: String?

    /// On its way: the desktop has not yet said it has this prompt.
    public var isSending: Bool { source == nil }
}

// MARK: - GRDB Conformance

extension QueuedPrompt: FetchableRecord, PersistableRecord {
    public static let databaseTableName = "queuedPrompts"

    public enum Columns: String, ColumnExpression {
        case id, sessionId, promptTextEncrypted, iv, createdAt, sentAt, promptTextDecrypted, source
    }

    /// Association to parent session.
    static let session = belongsTo(Session.self)
}
