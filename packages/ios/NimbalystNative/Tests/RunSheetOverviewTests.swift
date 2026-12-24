import XCTest
@testable import NimbalystNative

/// Finding the run sheet that covers a session (the Overview entry) and the
/// save rule for a sheet opened from it.
final class RunSheetOverviewTests: XCTestCase {
    private let sheet = "---\nrunSheet:\n  tracker: NIM-1\n---\n# Effort 1: example\n"

    private func find(
        _ start: String,
        sessions: [String: String?],
        files: [String: String]
    ) -> RunSheetOverview.Found? {
        RunSheetOverview.findSheet(
            startingAt: start,
            spawnerOf: { id in sessions[id].map { RunSheetOverview.SessionLink(createdBySessionId: $0) } },
            sheetContent: { files[$0] }
        )
    }

    func testWorkerTwoLevelsDownFindsItsCoordinatorsSheet() {
        let found = find(
            "worker",
            sessions: ["worker": "reviewer", "reviewer": "coord", "coord": nil],
            files: ["nimbalyst-local/orchestration/coord.md": sheet]
        )
        XCTAssertEqual(found, RunSheetOverview.Found(coordinatorSessionId: "coord", relativePath: "nimbalyst-local/orchestration/coord.md"))
    }

    func testASameNamedFileWithoutRunSheetFrontmatterIsSkipped() {
        let found = find(
            "worker",
            sessions: ["worker": "mid", "mid": "coord", "coord": nil],
            files: [
                "nimbalyst-local/orchestration/mid.md": "# An older ledger\n",
                "nimbalyst-local/orchestration/coord.md": sheet,
            ]
        )
        XCTAssertEqual(found?.coordinatorSessionId, "coord")
    }

    func testTheSessionItselfIsCheckedFirst() {
        let found = find(
            "coord",
            sessions: ["coord": "outer", "outer": nil],
            files: ["nimbalyst-local/orchestration/coord.md": sheet, "nimbalyst-local/orchestration/outer.md": sheet]
        )
        XCTAssertEqual(found?.coordinatorSessionId, "coord")
    }

    func testACycleInSpawnEdgesEndsTheWalk() {
        var lookups = 0
        let found = RunSheetOverview.findSheet(
            startingAt: "a",
            spawnerOf: { id in
                lookups += 1
                return RunSheetOverview.SessionLink(createdBySessionId: id == "a" ? "b" : "a")
            },
            sheetContent: { _ in nil }
        )
        XCTAssertNil(found)
        XCTAssertEqual(lookups, 2)
    }

    func testALongChainStopsAtTheBound() {
        var lookups = 0
        let found = RunSheetOverview.findSheet(
            startingAt: "s0",
            spawnerOf: { id in
                lookups += 1
                return RunSheetOverview.SessionLink(createdBySessionId: "s\(Int(id.dropFirst())! + 1)")
            },
            sheetContent: { _ in nil }
        )
        XCTAssertNil(found)
        XCTAssertEqual(lookups, RunSheetOverview.maxWalk)
    }

    func testASessionMissingOnThisDeviceEndsTheWalk() {
        let found = find(
            "worker",
            sessions: ["worker": "gone"],
            files: ["nimbalyst-local/orchestration/gone.md": sheet]
        )
        XCTAssertNil(found, "as on the desktop, a session that is not known ends the walk")
    }

    func testNoSheetAnywhereIsNil() {
        XCTAssertNil(find("worker", sessions: ["worker": "coord", "coord": nil], files: [:]))
    }

    func testRunSheetFrontmatter() {
        XCTAssertTrue(RunSheetOverview.hasRunSheetFrontmatter(sheet))
        XCTAssertTrue(RunSheetOverview.hasRunSheetFrontmatter("\u{FEFF}---\r\ntitle: x\r\nrunSheet:\r\n---\r\n"))
        XCTAssertTrue(RunSheetOverview.hasRunSheetFrontmatter("---\nrunSheet: {}\n---"))
        XCTAssertFalse(RunSheetOverview.hasRunSheetFrontmatter("---\nother:\n  runSheet: x\n---\n"), "nested key")
        XCTAssertFalse(RunSheetOverview.hasRunSheetFrontmatter("---\nrunSheet:\n"), "never closed")
        XCTAssertFalse(RunSheetOverview.hasRunSheetFrontmatter("# Title\n---\nrunSheet:\n---\n"), "not at the start")
        XCTAssertFalse(RunSheetOverview.hasRunSheetFrontmatter("---\nrunSheets: x\n---\n"))
    }

    // MARK: - Answer-only editor

    func testAReplayedRevisionIsIgnoredAndSavesOnce() {
        var editor = AnswerOnlyEditor()
        var saves = 0
        XCTAssertEqual(editor.answer(revision: 1) { saves += 1; return true }, true)
        XCTAssertNil(editor.answer(revision: 1) { saves += 1; return true }, "a replay is ignored")
        XCTAssertNil(editor.answer(revision: 0) { saves += 1; return true })
        XCTAssertEqual(saves, 1)
        XCTAssertEqual(editor.answer(revision: 2) { saves += 1; return true }, true)
        editor.ready()
        XCTAssertEqual(editor.answer(revision: 1) { saves += 1; return true }, true, "a new editor numbers from 1 again")
        XCTAssertEqual(saves, 3)
    }

    func testAFailedSaveIsNotAcknowledgedAsSaved() {
        var editor = AnswerOnlyEditor()
        XCTAssertEqual(editor.answer(revision: 1) { false }, false)
        XCTAssertEqual(editor.answer(revision: 2) { true }, true, "the retry comes with the next revision")
    }

    func testAStoredCopyIsLoadedOnlyWhenItDiffersFromWhatWasLoaded() {
        var editor = AnswerOnlyEditor()
        editor.loaded("A")
        XCTAssertFalse(editor.shouldLoad("A"))
        XCTAssertFalse(editor.shouldLoad(nil))
        // The phone's own saved answer comes back through the stored row.
        XCTAssertTrue(editor.shouldLoad("A1"))
        editor.loaded("A1")
        XCTAssertFalse(editor.shouldLoad("A1"))
    }

    // MARK: - Observation (review P5)

    /// Waits for the next walk result the observation delivers.
    private func next(_ results: @escaping () -> [RunSheetOverview.Found?], count: Int, file: StaticString = #filePath, line: UInt = #line) -> RunSheetOverview.Found?? {
        let deadline = Date().addingTimeInterval(3)
        while results().count < count && Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertGreaterThanOrEqual(results().count, count, "no walk result arrived", file: file, line: line)
        return results().count >= count ? results()[count - 1] : nil
    }

    @MainActor
    func testTheEntryFollowsSessionsArrivingAndSpawnEdgesChanging() throws {
        let db = try DatabaseManager()
        let project = "/p"
        try db.upsertProject(Project(id: project, name: "p"))
        try db.upsertSession(Session(id: "worker", projectId: project, createdBySessionId: "coord"))
        try db.upsertDocument(SyncedDocument(id: "sheet", projectId: project, relativePath: "nimbalyst-local/orchestration/coord.md",
                                             title: "coord", contentDecrypted: sheet))
        var results: [RunSheetOverview.Found?] = []
        let cancellable = RunSheetOverview.observe(in: db, projectId: project, sessionId: "worker", content: { $0.contentDecrypted }) {
            results.append($0)
        }
        defer { cancellable.cancel() }
        XCTAssertEqual(next({ results }, count: 1), .some(nil), "the coordinator session has not synced yet")

        try db.upsertSession(Session(id: "coord", projectId: project))
        XCTAssertEqual(next({ results }, count: 2)??.coordinatorSessionId, "coord", "the arriving ancestor completes the chain")

        try db.upsertSession(Session(id: "worker", projectId: project, createdBySessionId: nil))
        XCTAssertEqual(next({ results }, count: 3), .some(nil), "a changed spawn edge drops the old coordinator's sheet")
    }
}
