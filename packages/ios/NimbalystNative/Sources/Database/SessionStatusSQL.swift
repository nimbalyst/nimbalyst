import Foundation

/// What a session's status and visibility mean in SQL. The session list (live query and
/// persisted projection) and the per-project activity counts all read these, so a drawer
/// count cannot disagree with the rows it summarizes.
enum SessionStatusSQL {
    private static func column(_ name: String, _ alias: String?) -> String {
        alias.map { "\($0).\(name)" } ?? name
    }

    /// The list's `waitingForInput`. Takes precedence over running.
    static func waiting(_ alias: String? = nil) -> String {
        "\(column("isExecuting", alias)) = 1 AND \(column("hasQueuedPrompts", alias)) = 1"
    }

    /// Mirrors `SessionListRow.hasUnread`.
    static func unread(_ alias: String? = nil) -> String {
        let message = column("lastMessageAt", alias), read = column("lastReadAt", alias)
        return "\(message) IS NOT NULL AND \(message) > 0 AND (\(read) IS NULL OR \(message) > \(read))"
    }

    static func unarchived(_ alias: String) -> String { "\(alias).isArchived = 0" }

    /// Binds `:hostDeviceId` and `:includeUnattributedSessions`.
    static func onSelectedHost(_ alias: String) -> String {
        """
        (:hostDeviceId IS NULL OR \(alias).hostDeviceId = :hostDeviceId
            OR (:includeUnattributedSessions = 1 AND \(alias).hostDeviceId IS NULL))
        """
    }
}
