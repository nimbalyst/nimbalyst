import XCTest
@testable import NimbalystNative

/// What navigation remembers between projects and launches, and what closes the project list.
@MainActor
final class WorkspaceNavigationTests: XCTestCase {
    private var defaults: UserDefaults!
    private var database: DatabaseManager!
    private let first = Project(id: "/first", name: "first")
    private let second = Project(id: "/second", name: "second", localWikiFolder: "wiki")

    override func setUp() async throws {
        let suite = "WorkspaceNavigationTests"
        defaults = UserDefaults(suiteName: suite)
        defaults.removePersistentDomain(forName: suite)
        database = try DatabaseManager()
        try database.upsertProject(first)
        try database.upsertProject(second)
        try database.upsertSession(Session(id: "in-second", projectId: second.id))
    }

    /// A launch: new state over what the last one left in defaults.
    private func launch(account: String? = "account-a", database: DatabaseManager? = nil) -> WorkspaceNavigationState {
        let navigation = WorkspaceNavigationState(defaults: defaults)
        navigation.restoreLastProject(database: database ?? self.database, accountId: account)
        return navigation
    }

    func testEachProjectKeepsItsOwnTabAcrossLaunches() {
        let navigation = launch()
        XCTAssertNil(navigation.project)
        navigation.chooseProject(second)
        XCTAssertEqual(navigation.tab, .sessions)
        navigation.chooseTab(.wiki)
        navigation.chooseProject(first)
        XCTAssertEqual(navigation.tab, .sessions)
        navigation.chooseTab(.files)
        navigation.chooseProject(second)
        XCTAssertEqual(navigation.tab, .wiki)

        let relaunched = launch()
        XCTAssertEqual(relaunched.project?.id, second.id)
        XCTAssertEqual(relaunched.tab, .wiki)
        relaunched.chooseProject(first)
        XCTAssertEqual(relaunched.tab, .files)
    }

    func testRestoreWaitsForTheDatabaseAndYieldsToAnOpenedSession() {
        launch().chooseProject(first)

        let hydrating = WorkspaceNavigationState(defaults: defaults)
        hydrating.restoreLastProject(database: nil, accountId: "account-a")
        XCTAssertNil(hydrating.project)
        hydrating.restoreLastProject(database: database, accountId: "account-a")
        XCTAssertEqual(hydrating.project?.id, first.id)

        // A notification that launched the app, tapped before the database opened.
        let notified = WorkspaceNavigationState(defaults: defaults)
        notified.openSession("in-second", database: nil)
        notified.restoreLastProject(database: database, accountId: "account-a")
        XCTAssertEqual(notified.selection, .session("in-second"))
        XCTAssertNil(notified.project)
    }

    func testLastProjectThatIsGoneOrBelongsToAnotherAccountIsNotRestored() throws {
        launch().chooseProject(first)
        XCTAssertNil(launch(account: "account-b").project, "both accounts can have the same path")
        XCTAssertNil(launch(database: try DatabaseManager()).project)
    }

    func testClearingTheAccountForgetsTheProjectButNotItsOwnTabs() {
        let navigation = launch()
        navigation.chooseProject(second)
        navigation.chooseTab(.wiki)
        navigation.isProjectListPresented = true
        navigation.isSettingsPresented = true
        navigation.clearAccount()
        XCTAssertNil(navigation.project)
        XCTAssertFalse(navigation.isProjectListPresented)
        XCTAssertFalse(navigation.isSettingsPresented)

        let relaunched = launch()
        XCTAssertNil(relaunched.project)
        relaunched.chooseProject(second)
        XCTAssertEqual(relaunched.tab, .wiki)
    }

    func testAccountsSharingAProjectPathKeepTheirOwnTabs() throws {
        let otherDatabase = try DatabaseManager()
        try otherDatabase.upsertProject(second)
        let navigation = launch()
        navigation.chooseProject(second)
        navigation.chooseTab(.wiki)

        // Switching accounts while the app runs.
        navigation.clearAccount()
        navigation.restoreLastProject(database: otherDatabase, accountId: "account-b")
        XCTAssertNil(navigation.lastTab(for: second.id))
        navigation.chooseProject(second)
        XCTAssertEqual(navigation.tab, .sessions)
        navigation.chooseTab(.files)

        navigation.clearAccount()
        navigation.restoreLastProject(database: database, accountId: "account-a")
        navigation.chooseProject(second)
        XCTAssertEqual(navigation.tab, .wiki)
        XCTAssertEqual(launch(account: "account-b", database: otherDatabase).lastTab(for: second.id), .files)
        XCTAssertEqual(launch().tab, .wiki)
    }

    func testLosingATabFallsBackWithoutForgettingIt() {
        let navigation = launch()
        navigation.chooseProject(second)
        navigation.chooseTab(.wiki)
        var lost = second
        lost.localWikiFolder = nil
        XCTAssertEqual(ProjectTab.resolve(navigation.tab, in: ProjectTab.available(for: lost)), .files)
        XCTAssertEqual(ProjectTab.resolve(.team, in: ProjectTab.available(for: second)), .sessions)
        XCTAssertEqual(ProjectTab.resolve(navigation.tab, in: ProjectTab.available(for: second)), .wiki)
    }

    func testOpeningASessionElsewhereShowsItsProjectsSessionsAndKeepsTheRememberedTab() {
        let navigation = launch()
        navigation.chooseProject(second)
        navigation.chooseTab(.wiki)
        navigation.chooseProject(first)
        navigation.isProjectListPresented = true
        navigation.isSettingsPresented = true

        navigation.openSession("in-second", database: database)
        XCTAssertEqual(navigation.project?.id, second.id)
        XCTAssertEqual(navigation.tab, .sessions, "Back leads to the list the session is in")
        XCTAssertFalse(navigation.isProjectListPresented)
        XCTAssertFalse(navigation.isSettingsPresented)
        XCTAssertEqual(navigation.lastTab(for: second.id), .wiki)
    }

    func testPickingTheCurrentProjectOnlyClosesTheList() {
        let navigation = launch()
        navigation.chooseProject(second)
        navigation.select(.session("in-second"))
        navigation.isProjectListPresented = true
        navigation.pickProject(second)
        XCTAssertFalse(navigation.isProjectListPresented)
        XCTAssertEqual(navigation.selection, .session("in-second"))

        navigation.isProjectListPresented = true
        navigation.pickProject(first)
        XCTAssertFalse(navigation.isProjectListPresented)
        XCTAssertNil(navigation.selection)
    }

    func testListOverAnOpenSessionClosesWhenTheLayoutBecomesCompact() {
        let navigation = launch()
        navigation.chooseProject(second)
        navigation.isProjectListPresented = true
        navigation.layoutBecameCompact()
        XCTAssertTrue(navigation.isProjectListPresented)
        navigation.select(.session("in-second"))
        navigation.isProjectListPresented = true
        navigation.layoutBecameCompact()
        XCTAssertFalse(navigation.isProjectListPresented)
    }

    // MARK: Drawer swipes

    func testNavigationDuringADrawerDragLeavesTheDrawerClosed() {
        let ends: [ProjectDrawerDrag.End] = [.released(travel: -30, velocity: 0), .released(travel: 200, velocity: 900), .cancelled]
        for wasOpen in [true, false] {
            for end in ends {
                let navigation = launch()
                navigation.chooseProject(second)
                navigation.isProjectListPresented = wasOpen
                navigation.drawerDrag.begin()
                navigation.drawerDrag.move(to: wasOpen ? -30 : 200)

                navigation.openSession("in-second", database: database)
                XCTAssertNil(navigation.drawerDrag.travel)
                navigation.drawerDrag.move(to: wasOpen ? -40 : 210)
                XCTAssertNil(navigation.drawerDrag.travel, "the finger is still down")
                navigation.finishDrawerDrag(wasOpen: wasOpen, end)
                XCTAssertFalse(navigation.isProjectListPresented, "open: \(wasOpen), \(end)")
                XCTAssertNil(navigation.drawerDrag.travel)

                // The next swipe works again.
                navigation.drawerDrag.begin()
                navigation.drawerDrag.move(to: 200)
                navigation.finishDrawerDrag(wasOpen: false, .released(travel: 200, velocity: 0))
                XCTAssertTrue(navigation.isProjectListPresented)
            }
        }
    }

    func testCancelledDrawerDragPutsTheDrawerBack() {
        let navigation = launch()
        for wasOpen in [true, false] {
            navigation.isProjectListPresented = wasOpen
            navigation.drawerDrag.begin()
            navigation.drawerDrag.move(to: wasOpen ? -200 : 200)
            navigation.finishDrawerDrag(wasOpen: wasOpen, .cancelled)
            XCTAssertEqual(navigation.isProjectListPresented, wasOpen)
            XCTAssertNil(navigation.drawerDrag.travel)
        }
    }

    // MARK: Pauses

    func testHeldCountsBelongToOneAccountAndDatabase() throws {
        let otherDatabase = try DatabaseManager()
        let owner = HeldProjectActivity.Owner(account: "account-a", database: ObjectIdentifier(database))
        let held = HeldProjectActivity(owner: owner, counts: [first.id: ProjectActivity(waiting: 1, running: 0, hasUnread: false)])
        XCTAssertEqual(held.counts(for: owner)[first.id]?.waiting, 1)
        XCTAssertTrue(held.counts(for: .init(account: "account-b", database: ObjectIdentifier(database))).isEmpty)
        XCTAssertTrue(held.counts(for: .init(account: "account-a", database: ObjectIdentifier(otherDatabase))).isEmpty)
        XCTAssertTrue(held.counts(for: .init(account: "account-a", database: nil)).isEmpty)
    }

    func testToolbarRebuildStaysDueUntilTheLastLayoutSettles() {
        var settling = ToolbarSettling()
        XCTAssertFalse(settling.needsRebuild(isWide: false), "the first layout has nothing to repair")
        XCTAssertTrue(settling.needsRebuild(isWide: true))
        XCTAssertTrue(settling.needsRebuild(isWide: false), "turned back before the rebuild: still one due")
        settling.rebuilt()
        XCTAssertFalse(settling.needsRebuild(isWide: false), "coming back to the list is not a change of layout")
        XCTAssertTrue(settling.needsRebuild(isWide: true))
    }

    // MARK: Swipe thresholds

    func testDrawerSwipeSettles() {
        func settles(_ wasOpen: Bool, _ travel: CGFloat, _ velocity: CGFloat) -> Bool {
            DrawerSwipe.settlesOpen(wasOpen: wasOpen, travel: travel, velocity: velocity)
        }
        XCTAssertTrue(settles(false, 100, 0))
        XCTAssertTrue(settles(false, 30, 800), "a short flick opens")
        XCTAssertFalse(settles(false, 30, 0))
        XCTAssertFalse(settles(false, 200, -900), "flicked back shut")
        XCTAssertFalse(settles(true, -100, 0))
        XCTAssertFalse(settles(true, -30, -800))
        XCTAssertTrue(settles(true, -30, 0))
        XCTAssertTrue(settles(true, 50, 900), "a swipe the other way leaves it open")
        XCTAssertEqual(DrawerSwipe.progress(isOpen: false, travel: 75, panelWidth: 300), 0.25)
        XCTAssertEqual(DrawerSwipe.progress(isOpen: true, travel: -75, panelWidth: 300), 0.75)
        XCTAssertEqual(DrawerSwipe.progress(isOpen: false, travel: 900, panelWidth: 300), 1)
    }
}
