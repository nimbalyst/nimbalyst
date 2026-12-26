import XCTest
import GRDB
@testable import NimbalystNative

final class ProjectActivityTests: XCTestCase {

    private func makeDatabase(projects: [String] = ["/a", "/b", "/c"]) throws -> DatabaseManager {
        let db = try DatabaseManager()
        for id in projects { try db.upsertProject(Project(id: id, name: id)) }
        return db
    }

    private func save(_ db: DatabaseManager, _ sessions: [Session]) throws {
        try db.writer.write { database in for session in sessions { try session.save(database) } }
    }

    private func activity(
        _ db: DatabaseManager, host: String? = nil, unattributed: Bool = false
    ) throws -> [String: ProjectActivity] {
        try db.writer.read {
            try ProjectActivityQuery.fetch($0, hostDeviceId: host, includeUnattributedSessions: unattributed)
        }
    }

    func testCountsWaitingAndRunningPerProject() throws {
        let db = try makeDatabase()
        try save(db, [
            Session(id: "a1", projectId: "/a", isExecuting: true, hasQueuedPrompts: true),
            Session(id: "a2", projectId: "/a", isExecuting: true),
            Session(id: "a3", projectId: "/a", isExecuting: true),
            // Queued without executing is the list's "pending prompt", neither count.
            Session(id: "a4", projectId: "/a", hasQueuedPrompts: true),
            Session(id: "b1", projectId: "/b", isExecuting: true, hasQueuedPrompts: true),
            Session(id: "c1", projectId: "/c", isPinned: true),
        ])
        let result = try activity(db)
        XCTAssertEqual(result["/a"], ProjectActivity(waiting: 1, running: 2, hasUnread: false))
        XCTAssertEqual(result["/b"], ProjectActivity(waiting: 1, running: 0, hasUnread: false))
        XCTAssertNil(result["/c"])
    }

    func testArchivedSessionsAreExcluded() throws {
        let db = try makeDatabase()
        try save(db, [
            Session(id: "a1", projectId: "/a", isArchived: true, isExecuting: true, hasQueuedPrompts: true),
            Session(id: "a2", projectId: "/a", isArchived: true, isExecuting: true),
            Session(id: "b1", projectId: "/b", isExecuting: true),
        ])
        XCTAssertEqual(try activity(db), ["/b": ProjectActivity(waiting: 0, running: 1, hasUnread: false)])
    }

    func testComputerFilterWithAndWithoutUnattributedSessions() throws {
        let db = try makeDatabase()
        try save(db, [
            Session(id: "a1", projectId: "/a", hostDeviceId: "mac", isExecuting: true, hasQueuedPrompts: true),
            Session(id: "a2", projectId: "/a", hostDeviceId: "other", isExecuting: true, hasQueuedPrompts: true),
            Session(id: "a3", projectId: "/a", isExecuting: true, hasQueuedPrompts: true),
        ])
        XCTAssertEqual(try activity(db)["/a"]?.waiting, 3)
        XCTAssertEqual(try activity(db, host: "mac")["/a"]?.waiting, 1)
        XCTAssertEqual(try activity(db, host: "mac", unattributed: true)["/a"]?.waiting, 2)
        XCTAssertTrue(try activity(db, host: "nobody").isEmpty)
    }

    // MARK: - Agreement with the session list

    /// The counts must equal what the list's own rows show. The expected values come from
    /// the list's queries and `computeAggregatedStatus`, so changing either definition of
    /// waiting, running, visibility or grouping without the other fails here.
    func testCountsMatchTheRowsTheSessionListShows() throws {
        let projects = ["/a", "/b", "/c"]
        var random = SeededGenerator(state: 17)
        var sawSilentContainer = false
        for _ in 0..<3 {
            let db = try makeDatabase(projects: projects)
            try save(db, (0..<60).map { index in
                // The first few are containers, and half the parent links point at them.
                let isContainer = index < 12
                let parent = Int.random(in: 0..<(Bool.random(using: &random) ? 12 : 64), using: &random)
                return Session(
                    id: "s\(index)", projectId: projects[index % 3],
                    sessionType: isContainer ? "workstream" : [nil, nil, "session", "workstream", "blitz"].randomElement(using: &random)!,
                    // Some parents are in another project, archived, missing or cyclic.
                    parentSessionId: Bool.random(using: &random) ? "s\(parent)" : nil,
                    agentRole: index % 11 == 0 ? "meta-agent" : nil,
                    createdBySessionId: index % 7 == 0 ? "s0" : nil,
                    worktreeId: Int.random(in: 0..<5, using: &random) == 0 ? "wt\(index % 4)" : nil,
                    hostDeviceId: [nil, "mac", "other"].randomElement(using: &random)!,
                    isArchived: Int.random(in: 0..<4, using: &random) == 0,
                    isExecuting: Bool.random(using: &random),
                    hasQueuedPrompts: Bool.random(using: &random),
                    createdAt: index, updatedAt: index
                )
            })
            for (host, unattributed) in [(nil, false), ("mac", false), ("mac", true)] as [(String?, Bool)] {
                let actual = try activity(db, host: host, unattributed: unattributed)
                for project in projects {
                    // The meta-agent gate must not change which sessions count.
                    for metaAgentEnabled in host == nil ? [true, false] : [true] {
                        let filter = SessionListFilter(projectId: project, metaAgentEnabled: metaAgentEnabled,
                                                       hostDeviceId: host, includeUnattributedSessions: unattributed)
                        let expected = try listActivity(db, filter, sawSilentContainer: &sawSilentContainer)
                        XCTAssertEqual(actual[project], expected, "\(project) host=\(host ?? "any") \(unattributed)")
                    }
                }
            }
        }
        XCTAssertTrue(sawSilentContainer, "the corpus never exercised a container whose children report for it")
    }

    /// A child in a worktree is listed under the worktree, so the container still speaks
    /// for itself; an ordinary child silences it.
    func testWorkstreamContainerCountsOnlyWhenNoChildReportsForIt() throws {
        let db = try makeDatabase()
        try save(db, [
            Session(id: "ws", projectId: "/a", sessionType: "workstream", isExecuting: true),
            Session(id: "wt-child", projectId: "/a", parentSessionId: "ws", worktreeId: "wt"),
        ])
        var ignored = false
        let filter = SessionListFilter(projectId: "/a")
        XCTAssertEqual(try activity(db)["/a"]?.running, 1)
        XCTAssertEqual(try activity(db)["/a"], try listActivity(db, filter, sawSilentContainer: &ignored))

        try save(db, [Session(id: "child", projectId: "/a", parentSessionId: "ws")])
        XCTAssertNil(try activity(db)["/a"])
        XCTAssertNil(try listActivity(db, filter, sawSilentContainer: &ignored))
    }

    private func listActivity(
        _ db: DatabaseManager, _ filter: SessionListFilter, sawSilentContainer: inout Bool
    ) throws -> ProjectActivity? {
        var statuses: [AggregatedStatus] = []
        for item in try db.sessionListPageLive(filter: filter, after: nil, limit: 500).items {
            var rows = [item.parent]
            if item.group.childCount > 0 {
                rows = try db.sessionListChildren(filter: filter, groupKey: item.group.key, after: nil, limit: 500).rows
                // A worktree lists its header's session among the children; any other header
                // is its own row, except a workstream container, which only summarizes.
                if item.group.kind != .worktree {
                    if item.parent.sessionType == "workstream" { sawSilentContainer = true } else { rows.append(item.parent) }
                }
            }
            XCTAssertEqual(computeAggregatedStatus(rows), item.group.status, "group \(item.group.key)")
            statuses += rows.map { computeAggregatedStatus([$0]) }
        }
        let waiting = statuses.filter { $0 == .waitingForInput }.count
        let running = statuses.filter { $0 == .processing }.count
        return waiting + running == 0 ? nil : ProjectActivity(waiting: waiting, running: running, hasUnread: false)
    }

    // MARK: - Observer

    @MainActor
    private func waitFor(_ observer: ProjectActivityObserver, _ expected: [String: Int], line: UInt = #line) async throws {
        let deadline = Date().addingTimeInterval(3)
        while observer.activity.mapValues(\.waiting) != expected, Date() < deadline {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertEqual(observer.activity.mapValues(\.waiting), expected, line: line)
    }

    private func waitingSession(_ id: String, _ project: String, host: String? = nil) -> Session {
        Session(id: id, projectId: project, hostDeviceId: host, isExecuting: true, hasQueuedPrompts: true)
    }

    @MainActor
    func testObserverPublishesChangesAndRestartsForANewFilterOrDatabase() async throws {
        let first = try makeDatabase()
        let second = try makeDatabase()
        try save(first, [waitingSession("a1", "/a", host: "mac")])
        try save(second, [waitingSession("c1", "/c")])
        let observer = ProjectActivityObserver()

        observer.start(database: first, hostDeviceId: nil, includeUnattributedSessions: false)
        try await waitFor(observer, ["/a": 1])
        try save(first, [waitingSession("b1", "/b", host: "other")])
        try await waitFor(observer, ["/a": 1, "/b": 1])

        observer.start(database: first, hostDeviceId: "other", includeUnattributedSessions: false)
        try await waitFor(observer, ["/b": 1])

        observer.start(database: second, hostDeviceId: nil, includeUnattributedSessions: false)
        XCTAssertTrue(observer.activity.isEmpty, "the previous account's counts must not outlive the switch")
        try await waitFor(observer, ["/c": 1])
        try save(first, [waitingSession("a2", "/a")])
        try save(second, [waitingSession("c2", "/c")])
        try await waitFor(observer, ["/c": 2])
    }

    @MainActor
    func testStopDropsAValueAlreadyOnItsWay() async throws {
        let db = try makeDatabase()
        try save(db, [waitingSession("a1", "/a")])
        let observer = ProjectActivityObserver()
        observer.start(database: db, hostDeviceId: nil, includeUnattributedSessions: false)
        try await waitFor(observer, ["/a": 1])

        // The write's notification is queued for the main actor, which this test holds
        // until after stop().
        try save(db, [waitingSession("a2", "/a")])
        observer.stop()
        XCTAssertTrue(observer.activity.isEmpty)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(observer.activity.isEmpty)

        observer.start(database: db, hostDeviceId: nil, includeUnattributedSessions: false)
        try await waitFor(observer, ["/a": 2])
        observer.start(database: nil, hostDeviceId: nil, includeUnattributedSessions: false)
        XCTAssertTrue(observer.activity.isEmpty)
    }

    // MARK: - Drawer order

    func testDrawerOrderPinsWaitingAndOtherwiseMatchesTheProjectList() throws {
        let db = try DatabaseManager()
        let projects = [
            Project(id: "1", name: "beta", lastUpdatedAt: 10), Project(id: "2", name: "Zed", lastUpdatedAt: 10),
            Project(id: "3", name: "new", lastUpdatedAt: 99), Project(id: "4", name: "never"),
            Project(id: "5", name: "old", lastUpdatedAt: 1), Project(id: "6", name: "\u{e9}t\u{e9}", lastUpdatedAt: 10),
        ]
        for project in projects { try db.upsertProject(project) }
        // The query ProjectListView runs today.
        let today = try db.writer.read {
            try Project.order(Project.Columns.lastUpdatedAt.desc, Project.Columns.name).fetchAll($0).map(\.id)
        }
        XCTAssertEqual(ProjectDrawerOrder.sorted(projects, activity: [:]).map(\.id), today)

        let activity = [
            "5": ProjectActivity(waiting: 1, running: 0, hasUnread: false),
            "2": ProjectActivity(waiting: 4, running: 0, hasUnread: false),
            "4": ProjectActivity(waiting: 0, running: 3, hasUnread: true),
        ]
        XCTAssertEqual(ProjectDrawerOrder.sorted(projects, activity: activity).map(\.id),
                       ["2", "5"] + today.filter { $0 != "2" && $0 != "5" })
    }

    func testDrawerOrderIsStableForIdenticalProjects() {
        let projects = (0..<40).map { Project(id: "\($0)", name: "same", lastUpdatedAt: 5) }
        let waiting = ProjectActivity(waiting: 1, running: 0, hasUnread: false)
        let sorted = ProjectDrawerOrder.sorted(projects, activity: ["30": waiting, "7": waiting])
        XCTAssertEqual(sorted.map(\.id), ["7", "30"] + projects.map(\.id).filter { $0 != "7" && $0 != "30" })
    }

    // MARK: - Capsule

    func testCapsuleStatusForEachConnectionStateWithAndWithoutAnotherProjectWaiting() {
        let mine = ProjectActivity(waiting: 2, running: 0, hasUnread: false)
        let cases: [(phone: Bool, desktop: Bool, CapsuleConnection, String)] = [
            (true, true, .connected, "Computer connected"),
            (true, false, .desktopOffline, "Computer offline"),
            (false, false, .phoneOffline, "Phone not connected"),
            (false, true, .phoneOffline, "Phone not connected"),
        ]
        for (phone, desktop, connection, state) in cases {
            for otherWaits in [false, true] {
                var activity = ["/a": mine, "/b": ProjectActivity(waiting: 0, running: 1, hasUnread: true)]
                if otherWaits { activity["/b"]?.waiting = 1 }
                let status = ProjectCapsuleStatus.derive(
                    projectName: "alpha", currentProjectId: "/a", activity: activity,
                    phoneConnected: phone, desktopConnected: desktop)
                XCTAssertEqual(status.connection, connection)
                XCTAssertEqual(status.otherProjectWaiting, otherWaits)
                XCTAssertEqual(status.accessibilityLabel,
                               "alpha, \(state)" + (otherWaits ? ", Another project is waiting for you" : ""))
            }
        }
    }
}

/// SplitMix64, so a failing corpus is the same corpus on the next run.
private struct SeededGenerator: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
