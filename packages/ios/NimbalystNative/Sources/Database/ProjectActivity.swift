import Foundation
import GRDB

/// Attention counts for one project, under the current computer filter.
struct ProjectActivity: Equatable, Sendable {
    /// Sessions waiting on the user.
    var waiting: Int
    /// Sessions executing and not waiting.
    var running: Int
    /// Always false for now: no bounded read exists without a new index, and adding one is deferred.
    var hasUnread: Bool
}

/// Attention state for every project in one read. A project with nothing to report has
/// no entry.
enum ProjectActivityQuery {

    /// Which sessions the default list shows a status for: unarchived, on the selected
    /// computer, and not a workstream container whose children report instead of it
    /// (`SessionListSQL.statusExpr`). A container is always its own group root unless it
    /// sits in a worktree, so its direct children decide this without a tree walk.
    ///
    /// Work is proportional to the sessions needing attention plus the direct children of
    /// executing containers. The attention index cannot answer the child lookup: an idle
    /// visible child silences its container too, and idle children are not in that index.
    private static func showsStatus(_ alias: String) -> String {
        """
        \(SessionStatusSQL.unarchived(alias)) AND \(SessionStatusSQL.onSelectedHost(alias))
        AND NOT (COALESCE(\(alias).sessionType, '') = 'workstream' AND \(alias).worktreeId IS NULL
            AND EXISTS (
                SELECT 1 FROM sessions c INDEXED BY idx_sessions_parent
                WHERE c.parentSessionId = \(alias).id AND c.id <> \(alias).id
                  AND c.projectId = \(alias).projectId AND c.worktreeId IS NULL
                  AND COALESCE(c.sessionType, '') NOT IN ('workstream', 'blitz')
                  AND \(SessionStatusSQL.unarchived("c")) AND \(SessionStatusSQL.onSelectedHost("c"))
            ))
        """
    }

    /// INDEXED BY because without a project in the predicate the planner may prefer
    /// walking a whole-history project index to get the GROUP BY order for free.
    static let executingSQL = """
        SELECT s.projectId,
               SUM(CASE WHEN \(SessionStatusSQL.waiting("s")) THEN 1 ELSE 0 END) AS waiting,
               SUM(CASE WHEN \(SessionStatusSQL.waiting("s")) THEN 0 ELSE 1 END) AS running
        FROM sessions s INDEXED BY idx_sessions_project_attention
        WHERE s.isExecuting = 1 AND \(showsStatus("s"))
        GROUP BY s.projectId
        """

    static func arguments(hostDeviceId: String?, includeUnattributedSessions: Bool) -> StatementArguments {
        ["hostDeviceId": hostDeviceId, "includeUnattributedSessions": includeUnattributedSessions ? 1 : 0]
    }

    static func fetch(
        _ db: Database, hostDeviceId: String?, includeUnattributedSessions: Bool
    ) throws -> [String: ProjectActivity] {
        let arguments = arguments(hostDeviceId: hostDeviceId, includeUnattributedSessions: includeUnattributedSessions)
        var result: [String: ProjectActivity] = [:]
        for row in try Row.fetchAll(db, sql: executingSQL, arguments: arguments) {
            result[row["projectId"]] = ProjectActivity(waiting: row["waiting"], running: row["running"], hasUnread: false)
        }
        return result
    }
}

/// One observation for every project. Restarts when the filter or the database changes.
@MainActor
final class ProjectActivityObserver: ObservableObject {
    /// Keyed by `Project.id`; a project with nothing to report has no entry.
    @Published private(set) var activity: [String: ProjectActivity] = [:]

    private struct Filter: Equatable {
        var hostDeviceId: String?
        var includeUnattributedSessions: Bool
    }

    private var database: DatabaseManager?
    private var filter: Filter?
    private var cancellable: AnyDatabaseCancellable?
    /// Drops callbacks already queued on the main actor when their observation ended.
    private var generation = 0

    func start(database: DatabaseManager?, hostDeviceId: String?, includeUnattributedSessions: Bool) {
        let filter = Filter(hostDeviceId: hostDeviceId, includeUnattributedSessions: includeUnattributedSessions)
        // Views call this on every appearance; the same request keeps its observation.
        if cancellable != nil, self.database === database, self.filter == filter { return }
        stop()
        guard let database else { return }
        self.database = database
        self.filter = filter
        let generation = generation
        cancellable = ValueObservation.tracking { db in
            try ProjectActivityQuery.fetch(db, hostDeviceId: hostDeviceId,
                                           includeUnattributedSessions: includeUnattributedSessions)
        }
        .removeDuplicates()
        .start(
            in: database.writer,
            onError: { [weak self] error in
                guard let self, self.generation == generation else { return }
                print("Project activity observation error: \(error)")
                self.stop()
            },
            onChange: { [weak self] activity in
                guard let self, self.generation == generation else { return }
                self.activity = activity
            }
        )
    }

    func stop() {
        generation &+= 1
        cancellable?.cancel()
        cancellable = nil
        database = nil
        filter = nil
        // Publishing an equal value would still invalidate every observing view.
        if !activity.isEmpty { activity = [:] }
    }
}

/// Drawer order: projects with waiting sessions first, then the project list's order
/// (`lastUpdatedAt` descending, then name). Stable within each group.
enum ProjectDrawerOrder {
    static func sorted(_ projects: [Project], activity: [String: ProjectActivity]) -> [Project] {
        projects.enumerated().sorted { lhs, rhs in
            let (left, right) = (lhs.element, rhs.element)
            let leftWaits = (activity[left.id]?.waiting ?? 0) > 0
            let rightWaits = (activity[right.id]?.waiting ?? 0) > 0
            if leftWaits != rightWaits { return leftWaits }
            // SQLite sorts NULL last when descending, and compares names bytewise.
            let (leftDate, rightDate) = (left.lastUpdatedAt ?? .min, right.lastUpdatedAt ?? .min)
            if leftDate != rightDate { return leftDate > rightDate }
            if !left.name.utf8.elementsEqual(right.name.utf8) {
                return left.name.utf8.lexicographicallyPrecedes(right.name.utf8)
            }
            return lhs.offset < rhs.offset
        }.map(\.element)
    }
}
