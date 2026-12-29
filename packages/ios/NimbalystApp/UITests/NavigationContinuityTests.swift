import XCTest

final class NavigationContinuityTests: XCTestCase {
    @MainActor
    func testNewSessionOpensTranscriptWithoutReopening() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=sessions", "--session-creation-fixture",
                               "-hasPromptedForNotifications", "YES"]
        app.launch()
        defer { app.terminate() }
        /// Side by side there is no Back; the list is already there.
        func backToList() {
            if app.frame.width < 700 { app.navigationBars.buttons.element(boundBy: 0).tap() }
        }
        for number in 1...3 {
            let create = app.buttons["session-create-menu"]
            XCTAssertTrue(create.waitForExistence(timeout: 10), app.debugDescription)
            create.tap()
            app.buttons["New Session"].tap()
            XCTAssertTrue(app.navigationBars["Created session \(number)"].waitForExistence(timeout: 10))
            XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 10))
            let loaded = NSPredicate { _, _ in
                ["Loading transcript...", "Load Timeout", "Display Error", "Sync Failed", "Decryption Failed", "No Messages"]
                    .allSatisfy { !app.staticTexts[$0].exists }
            }
            expectation(for: loaded, evaluatedWith: app)
            waitForExpectations(timeout: 20)
            XCTAssertTrue(app.descendants(matching: .any)["session-compose-input"].firstMatch.isHittable)
            backToList()

            // Row navigation must keep the same observers alive as creation.
            // In a collapsed split view, NavigationLink also updates its stack.
            app.collectionViews.staticTexts["Created session \(number)"].firstMatch.tap()
            XCTAssertTrue(app.navigationBars["Created session \(number)"].waitForExistence(timeout: 10))
            expectation(for: loaded, evaluatedWith: app)
            waitForExpectations(timeout: 20)
            XCTAssertTrue(app.descendants(matching: .any)["session-compose-input"].firstMatch.isHittable)
            backToList()

            if number == 3 {
                // The fixture's final session is a meta-agent with a child, listed
                // as a group. Its expansion is remembered between runs.
                let child = app.staticTexts["Child session"].firstMatch
                if !child.waitForExistence(timeout: 2) {
                    let header = app.collectionViews.staticTexts["Created session 3"].firstMatch
                    let columnEnd = app.buttons["sidebar-search-button"].frame.maxX
                    app.coordinate(withNormalizedOffset: .zero)
                        .withOffset(CGVector(dx: columnEnd - 12, dy: header.frame.midY)).tap()
                }
                XCTAssertTrue(child.waitForExistence(timeout: 5))
                child.tap()
                XCTAssertTrue(app.navigationBars["Child session"].waitForExistence(timeout: 10))
                expectation(for: loaded, evaluatedWith: app)
                waitForExpectations(timeout: 20)
                backToList()
            }
        }
    }

    @MainActor
    func testFilesDownloadsLargeProjectAndRetriesInterruptedSync() throws {
        continueAfterFailure = false
        guard let server = ProcessInfo.processInfo.environment["NIMBALYST_DOCUMENT_FIXTURE_URL"] else {
            throw XCTSkip("Requires the local document-sync-fixture.cjs server; see ios/TESTING.md")
        }
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=sessions", "--document-sync-fixture=\(server)", "-hasPromptedForNotifications", "YES"]
        app.launch()
        defer { app.terminate() }
        let filesTab = app.buttons["Files"]
        XCTAssertTrue(filesTab.waitForExistence(timeout: 10))
        filesTab.tap()
        XCTAssertFalse(app.staticTexts["No Documents"].exists)
        let completed = app.staticTexts["2,293 files"]
        // Transport recovery may finish before XCTest observes the Retry button.
        let retry = app.buttons["Retry"]
        expectation(for: NSPredicate { _, _ in retry.exists || completed.exists }, evaluatedWith: app)
        waitForExpectations(timeout: 15)
        if retry.exists {
            XCTAssertTrue(app.staticTexts["Document 0000.md"].exists)
            retry.tap()
        }
        XCTAssertTrue(completed.waitForExistence(timeout: 15))
        app.staticTexts["Document 0000.md"].tap()
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.webViews.staticTexts["Downloaded document"].waitForExistence(timeout: 10))
    }

    @MainActor
    func testEmptyListsWaitForIndexSync() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        for (screen, noun) in [("projects", "Projects"), ("sessions", "Sessions")] {
            let app = XCUIApplication()
            app.launchArguments = ["--screenshot-mode", "--screenshot-screen=\(screen)", "--loading-fixture", "-hasPromptedForNotifications", "YES"]
            app.launch()
            defer { app.terminate() }
            let loading = app.staticTexts["Loading \(noun.lowercased())…"]
            XCTAssertTrue(loading.waitForExistence(timeout: 3), "An empty database during sync must show loading")
            XCTAssertFalse(app.staticTexts["No \(noun)"].exists)
            XCTAssertTrue(app.staticTexts["No \(noun)"].waitForExistence(timeout: 15), "A completed empty response must finish loading")
            XCTAssertFalse(loading.exists)
        }
    }

    @MainActor
    func testSearchOpensOldSessionWithTenThousandRetainedRows() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=navigation",
                               "--retained-history-fixture", "-hasPromptedForNotifications", "YES"]
        app.launch()
        defer { app.terminate() }
        let project = app.buttons["project-row-nimbalyst"]
        XCTAssertTrue(project.waitForExistence(timeout: 20))
        project.tap()
        XCTAssertTrue(app.staticTexts["Implement dark mode theme switching"].firstMatch.waitForExistence(timeout: 10))
        app.buttons["sidebar-search-button"].tap()
        let search = app.textFields["sidebar-search-field"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "Opening search must focus it")
        XCTAssertLessThanOrEqual(search.frame.maxY, app.keyboards.firstMatch.frame.minY, "The field sits above the keyboard")
        search.typeText("Retained history 00000")
        let oldest = app.staticTexts["Retained history 00000"].firstMatch
        XCTAssertTrue(oldest.waitForExistence(timeout: 10), "Search must reach history beyond the materialized window")
        oldest.tap()
        XCTAssertTrue(app.navigationBars["Retained history 00000"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.descendants(matching: .any)["session-compose-input"].firstMatch.waitForExistence(timeout: 10))
    }

    @MainActor
    func testSessionDraftAndBackHistorySurviveRotation() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=navigation", "-hasPromptedForNotifications", "YES"]
        app.launch()
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }

        // Exercise the production navigation tree with an in-memory demo account.
        // On iPad this must start at the same project chooser as on iPhone.
        let project = app.buttons["project-row-nimbalyst"]
        XCTAssertTrue(project.waitForExistence(timeout: 15))
        project.tap()
        let title = "Implement dark mode theme switching"
        let session = app.staticTexts[title].firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 10))
        session.tap()
        // SwiftUI's vertical field changes its accessibility type while editing.
        let compose = app.descendants(matching: .any)["session-compose-input"].firstMatch
        XCTAssertTrue(compose.waitForExistence(timeout: 10))
        compose.tap()
        let draft = "Keep this unsent draft through rotation"
        compose.typeText(draft)

        for orientation: UIDeviceOrientation in [.landscapeLeft, .portrait, .landscapeRight, .portrait] {
            XCUIDevice.shared.orientation = orientation
            XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 5), "Rotation must preserve the selected session")
            XCTAssertEqual(compose.value as? String, draft, "Rotation must preserve unsent input")
            if app.frame.width >= 700 {
                // The landscape keyboard can cover the rows and the bottom bar. The
                // project button above them proves the sidebar is beside the detail.
                let sidebarProject = app.buttons["Choose Project"].firstMatch
                XCTAssertTrue(sidebarProject.waitForExistence(timeout: 5), "Wide screens must keep the session sidebar beside the transcript. \(app.debugDescription)")
                XCTAssertTrue(sidebarProject.isHittable)
                try? capture("wide-typing-\(orientation.rawValue)")
                XCTAssertLessThan(sidebarProject.frame.maxX, compose.frame.minX)
            }
        }

        if app.frame.width < 700 {
            app.navigationBars[title].buttons.element(boundBy: 0).tap()
        }
        XCTAssertTrue(session.waitForExistence(timeout: 5), "Back must return to the same project's sessions")
        app.buttons["Choose Project"].tap()
        let otherProject = app.buttons["project-row-api-server"]
        XCTAssertTrue(otherProject.waitForExistence(timeout: 5), "The project button must show the projects on every device")
        otherProject.tap()
        XCTAssertTrue(capsule(app, shows: "api-server"))
    }

    /// iOS 18 sends toolbar items to an overflow menu while the columns move. The
    /// list repairs that once the layout settles, whichever way the phone ends up.
    @MainActor
    func testTurningBackAndForthKeepsTheToolbar() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = launchNavigation()
        defer {
            app.terminate()
            XCUIDevice.shared.orientation = .portrait
        }
        let project = app.buttons["project-row-nimbalyst"]
        XCTAssertTrue(project.waitForExistence(timeout: 15))
        project.tap()
        XCTAssertTrue(capsule(app, shows: "nimbalyst"))
        // Present in the bar, not hittable: iOS 18 nests a button in each menu that hides it.
        func toolbarIsWhole() -> Bool {
            ["Choose Project", "session-filter-menu", "session-create-menu"].allSatisfy { app.navigationBars.buttons[$0].firstMatch.exists }
        }
        for turns: [UIDeviceOrientation] in [[.landscapeLeft, .portrait], [.landscapeLeft, .portrait, .landscapeRight]] {
            waitUntil("The toolbar starts whole") { toolbarIsWhole() }
            turns.forEach { XCUIDevice.shared.orientation = $0 }
            // Past the repair, so a bar that was whole only until then does not pass.
            Thread.sleep(forTimeInterval: 1.5)
            waitUntil("The toolbar is whole after \(turns.count) turns") { toolbarIsWhole() }
        }
        try? capture("turned-back-and-forth")
    }

    // MARK: Projects, tabs and the drawer

    /// Navigation memory is wiped at launch unless `keepingState`.
    @MainActor
    private func launchNavigation(keepingState: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=navigation", "-hasPromptedForNotifications", "YES"]
            + (keepingState ? ["--keep-navigation-state"] : [])
        app.launch()
        return app
    }

    @MainActor
    private func capsule(_ app: XCUIApplication, shows project: String) -> Bool {
        app.buttons.matching(NSPredicate(format: "identifier == 'Choose Project' AND label BEGINSWITH %@", project))
            .firstMatch.waitForExistence(timeout: 5)
    }

    @MainActor
    private func waitUntil(_ message: String, _ condition: @escaping () -> Bool) {
        let met = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in condition() }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [met], timeout: 5), .completed, message)
    }

    @MainActor
    private func capture(_ name: String) throws {
        guard let dir = ProcessInfo.processInfo.environment["NIMBALYST_UI_SCREENSHOT_DIR"] else { return }
        sleep(1) // let the transition finish
        try XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }

    @MainActor
    private func dragAcross(_ app: XCUIApplication, from start: CGFloat, to end: CGFloat, y: CGFloat = 0.5) {
        app.coordinate(withNormalizedOffset: CGVector(dx: start, dy: y))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: end, dy: y)))
    }

    /// Copied images go in through the text field's own edit menu.
    @MainActor
    func testComposerPastesACopiedImageFromTheEditMenu() throws {
        continueAfterFailure = false
        let app = openComposer()
        defer { app.terminate() }
        // On an iOS 27 simulator the clipboard daemon replaces the image with one
        // that cannot be read, so run this on iOS 26 or a phone.
        let png = UIGraphicsImageRenderer(size: CGSize(width: 300, height: 200)).pngData {
            UIColor.systemTeal.setFill()
            $0.fill(CGRect(x: 0, y: 0, width: 300, height: 200))
        }
        UIPasteboard.general.setItems([["public.png": png]], options: [.localOnly: true])

        let compose = app.descendants(matching: .any)["session-compose-input"].firstMatch
        compose.tap()
        compose.press(forDuration: 1.2)
        let paste = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Paste'")).firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 5), "The edit menu must offer Paste for an image")
        try capture("composer-paste-menu")
        paste.tap()
        XCTAssertTrue(app.buttons["Remove attachment"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["session-compose-send"].isEnabled, "An image alone can be sent")
        try capture("composer-pasted-image")
    }

    /// A long paste becomes an attachment instead of filling the message field.
    @MainActor
    func testComposerAttachesALargePastedText() throws {
        continueAfterFailure = false
        let app = openComposer()
        defer { app.terminate() }
        UIPasteboard.general.setItems([["public.utf8-plain-text": String(repeating: "a line of a log\n", count: 290_000)]],
                                      options: [.localOnly: true])
        let compose = app.descendants(matching: .any)["session-compose-input"].firstMatch
        compose.tap()
        compose.press(forDuration: 1.2)
        let paste = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Paste'")).firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 5))
        paste.tap()
        XCTAssertTrue(app.descendants(matching: .any)["pasted-text-attachment"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertEqual(compose.value as? String ?? "", "", "The text must not also land in the field")
        XCTAssertTrue(app.buttons["session-compose-send"].isEnabled)
        try capture("composer-pasted-text")
    }

    /// Several photos in one visit to a picker that leaves the session visible.
    @MainActor
    func testComposerAddsSeveralPhotosFromAHalfHeightPicker() throws {
        continueAfterFailure = false
        let app = openComposer()
        defer { app.terminate() }
        try capture("composer-empty")
        app.buttons["session-compose-add"].tap()
        XCTAssertFalse(app.buttons["Paste from Clipboard"].exists)
        XCTAssertTrue(app.buttons["Photos"].waitForExistence(timeout: 5))
        try capture("composer-add-menu")
        app.buttons["Photos"].tap()
        let photos = app.images.matching(NSPredicate(format: "label BEGINSWITH 'Photo, '"))
        XCTAssertTrue(photos.firstMatch.waitForExistence(timeout: 15), app.debugDescription)
        XCTAssertGreaterThan(photos.firstMatch.frame.minY, app.frame.height * 0.4, "The picker opens at half height")
        // The picker runs in another process, so its cells are never "hittable",
        // and its floating toolbar covers the lower part of the first row.
        for index in 0...1 {
            photos.element(boundBy: index).coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
        }
        try capture("composer-photo-picker")
        app.buttons["photo-picker-add"].tap()
        let removes = app.buttons.matching(identifier: "Remove attachment")
        XCTAssertTrue(removes.element(boundBy: 1).waitForExistence(timeout: 15), "Both photos must be attached")

        let compose = app.descendants(matching: .any)["session-compose-input"].firstMatch
        let oneLine = compose.frame.height
        compose.tap()
        compose.typeText("What changed between these two screenshots, and which of them matches the design we agreed on?")
        XCTAssertGreaterThan(compose.frame.height, oneLine, "The field grows with its text")
        try capture("composer-photos-and-text")
        // Typing can hide the on-screen keyboard for a moment; tapping while it
        // slides back in would miss the button.
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        sleep(1)
        app.buttons["session-compose-send"].tap()
        try capture("composer-after-send")
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "Sending puts the keyboard away")
    }

    /// The simulator has no camera, so this covers only the sheet around it.
    @MainActor
    func testCameraOpensAtHalfHeight() throws {
        let app = openComposer(["--camera-fixture"])
        defer { app.terminate() }
        app.buttons["session-compose-add"].tap()
        app.buttons["Camera"].tap()
        let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow"].firstMatch
        if allow.waitForExistence(timeout: 3) { allow.tap() }
        let close = app.buttons["Close"]
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(close.frame.minY, app.frame.height * 0.4)
        try capture("composer-camera")
        close.tap()
        XCTAssertTrue(app.buttons["session-compose-add"].waitForExistence(timeout: 5))
    }

    @MainActor
    private func openComposer(_ extraArguments: [String] = []) -> XCUIApplication {
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=navigation", "-hasPromptedForNotifications", "YES"] + extraArguments
        app.launch()
        let project = app.buttons["project-row-nimbalyst"]
        XCTAssertTrue(project.waitForExistence(timeout: 15))
        project.tap()
        let session = app.staticTexts["Implement dark mode theme switching"].firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 10))
        session.tap()
        XCTAssertTrue(app.descendants(matching: .any)["session-compose-input"].firstMatch.waitForExistence(timeout: 10))
        return app
    }

    /// Pin from the list, unpin from the open session.
    @MainActor
    func testPinningMovesASessionInAndOutOfThePinnedSection() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=sessions", "--session-creation-fixture",
                               "-hasPromptedForNotifications", "YES"]
        app.launch()
        defer { app.terminate() }
        let create = app.buttons["session-create-menu"]
        XCTAssertTrue(create.waitForExistence(timeout: 10))
        create.tap()
        app.buttons["New Session"].tap()
        XCTAssertTrue(app.navigationBars["Created session 1"].waitForExistence(timeout: 10))
        let isCompact = app.frame.width < 700
        if isCompact { app.navigationBars.buttons.element(boundBy: 0).tap() }

        let row = app.collectionViews.staticTexts["Created session 1"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        let pinnedHeader = app.collectionViews.staticTexts["Pinned"].firstMatch
        XCTAssertFalse(pinnedHeader.exists)
        row.press(forDuration: 1)
        XCTAssertTrue(app.buttons["Pin"].waitForExistence(timeout: 5))
        try capture("pin-menu-\(Int(app.frame.width))")
        app.buttons["Pin"].tap()
        XCTAssertTrue(pinnedHeader.waitForExistence(timeout: 5))
        XCTAssertEqual(app.collectionViews.staticTexts.matching(identifier: "Created session 1").count, 1)
        try capture("pinned-\(Int(app.frame.width))")

        if isCompact { row.tap() }
        let menu = app.buttons["session-menu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
        XCTAssertTrue(app.buttons["Unpin"].waitForExistence(timeout: 5))
        app.buttons["Unpin"].tap()
        if isCompact { app.navigationBars.buttons.element(boundBy: 0).tap() }
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(pinnedHeader.waitForNonExistence(timeout: 5))
    }

    @MainActor
    func testDrawerOpensAndClosesWithoutSwitchingProject() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = launchNavigation()
        defer { app.terminate() }
        let current = app.buttons["project-row-nimbalyst"]
        let other = app.buttons["project-row-api-server"]
        XCTAssertTrue(current.waitForExistence(timeout: 15), "With no project chosen the list is the screen")
        try XCTSkipIf(app.frame.width >= 700, "The wide layout has no drawer")
        try capture("no-project")
        current.tap()
        XCTAssertTrue(capsule(app, shows: "nimbalyst"))
        try capture("sessions")

        app.buttons["Choose Project"].tap()
        XCTAssertTrue(other.waitForExistence(timeout: 5), "The project button opens the drawer")
        try capture("drawer")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        waitUntil("Tapping the dimmed area closes the drawer") { !other.exists }
        XCTAssertTrue(capsule(app, shows: "nimbalyst"))

        dragAcross(app, from: 0, to: 0.7)
        XCTAssertTrue(other.waitForExistence(timeout: 5), "A swipe from the leading edge opens the drawer")
        try capture("drawer-by-swipe")
        waitUntil("The drawer settles") { other.isHittable }
        // Start on a row: the swipe must not also tap it.
        let row = other.frame.midY / app.frame.height
        dragAcross(app, from: 0.6, to: 0.05, y: row)
        waitUntil("A swipe back closes the drawer") { !other.exists }
        XCTAssertTrue(capsule(app, shows: "nimbalyst"), "Closing by swipe must not pick the row under the finger")

        app.buttons["Choose Project"].tap()
        XCTAssertTrue(current.waitForExistence(timeout: 5))
        current.tap()
        waitUntil("Picking the current project closes the drawer") { !other.exists }
        XCTAssertTrue(capsule(app, shows: "nimbalyst"))
    }

    @MainActor
    func testEachProjectReopensOnItsLastTabAcrossRelaunch() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        var app = launchNavigation()
        defer { app.terminate() }
        func pick(_ name: String) {
            let row = app.buttons["project-row-\(name)"]
            XCTAssertTrue(row.waitForExistence(timeout: 15))
            row.tap()
            XCTAssertTrue(capsule(app, shows: name))
        }
        func isSelected(_ tab: String) -> Bool {
            app.buttons["project-tab-\(tab)"].waitForExistence(timeout: 5) && app.buttons["project-tab-\(tab)"].isSelected
        }
        pick("api-server")
        XCTAssertTrue(isSelected("sessions"))
        app.buttons["project-tab-wiki"].tap()
        XCTAssertTrue(isSelected("wiki"))
        let expand = app.buttons["Expand Architecture"]
        XCTAssertTrue(expand.waitForExistence(timeout: 5) || app.buttons["Collapse Architecture"].exists)
        if expand.exists { expand.tap() }

        app.buttons["Choose Project"].tap()
        pick("nimbalyst")
        XCTAssertTrue(isSelected("sessions"))
        XCTAssertFalse(app.buttons["project-tab-wiki"].exists, "This project has no wiki")

        app.buttons["Choose Project"].tap()
        pick("api-server")
        XCTAssertTrue(isSelected("wiki"), "A project reopens on the tab it was left on")
        XCTAssertTrue(app.buttons["Collapse Architecture"].waitForExistence(timeout: 5), "with its tree as it was")
        try capture(app.frame.width >= 700 ? "ipad-wiki" : "wiki-reopened")

        app.terminate()
        app = launchNavigation(keepingState: true)
        XCTAssertTrue(capsule(app, shows: "api-server"), "A relaunch reopens the last project")
        XCTAssertTrue(isSelected("wiki"))
    }

    /// Wide layout: the project list takes over the sidebar and the open
    /// session stays until another project is picked.
    @MainActor
    func testWideProjectListKeepsTheOpenSession() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = launchNavigation()
        defer { app.terminate() }
        let current = app.buttons["project-row-nimbalyst"]
        XCTAssertTrue(current.waitForExistence(timeout: 15))
        try XCTSkipIf(app.frame.width < 700, "Needs the wide layout")
        current.tap()
        let title = "Implement dark mode theme switching"
        let session = app.staticTexts[title].firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 10))
        session.tap()
        XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 10))
        app.buttons["Choose Project"].tap()
        XCTAssertTrue(current.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["project-tab-sessions"].exists)
        XCTAssertTrue(app.navigationBars[title].exists, "The list must not close the open session")
        try capture("ipad-projects")
        current.tap()
        XCTAssertTrue(app.buttons["project-tab-sessions"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.navigationBars[title].exists)
        app.buttons["Choose Project"].tap()
        app.buttons["project-row-api-server"].tap()
        XCTAssertTrue(capsule(app, shows: "api-server"))
        waitUntil("Another project closes the session") { !app.navigationBars[title].exists }
    }

    /// The bar belongs to the lists: a session has none, and the system back
    /// swipe returns to the list, where the next swipe opens the drawer.
    @MainActor
    func testSwipesGoFromSessionToListToDrawer() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = launchNavigation()
        defer { app.terminate() }
        let project = app.buttons["project-row-nimbalyst"]
        XCTAssertTrue(project.waitForExistence(timeout: 15))
        try XCTSkipIf(app.frame.width >= 700, "Side by side, there is nothing to swipe back to")
        project.tap()
        let title = "Implement dark mode theme switching"
        let session = app.staticTexts[title].firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 10))
        session.tap()
        XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 10))
        let tab = app.buttons["project-tab-sessions"]
        waitUntil("A session has no bottom bar") { !tab.exists || !tab.isHittable }
        try capture("in-session")
        dragAcross(app, from: 0, to: 0.8)
        waitUntil("Back swipe returns to the list") { tab.exists && tab.isHittable }
        XCTAssertFalse(app.buttons["project-row-api-server"].exists, "One swipe goes up one level")
        dragAcross(app, from: 0, to: 0.7)
        XCTAssertTrue(app.buttons["project-row-api-server"].waitForExistence(timeout: 5))

        // What the project list's toolbar held is in the drawer's footer.
        app.buttons["open-settings"].tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        try capture("settings")
        app.buttons["Done"].tap()
        XCTAssertTrue(app.buttons["project-row-api-server"].waitForExistence(timeout: 5))
    }

    /// With two computers the project list's footer switches between them, and
    /// the creation menu still offers everything.
    @MainActor
    func testComputerPickerAndCreationMenuStayReachable() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=sessions", "--session-creation-fixture",
                               "--two-computers-fixture", "-hasPromptedForNotifications", "YES"]
        app.launch()
        defer { app.terminate() }
        let create = app.buttons["session-create-menu"]
        XCTAssertTrue(create.waitForExistence(timeout: 10))
        create.tap()
        for item in ["New Session", "New Worktree", "New Workstream"] {
            XCTAssertTrue(app.buttons[item].waitForExistence(timeout: 5), item)
        }
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7)).tap()
        waitUntil("The menu closes") { !app.buttons["New Workstream"].exists }

        app.buttons["Choose Project"].tap()
        let picker = app.buttons["Switch Computer"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Switch account"].exists)
        XCTAssertTrue((picker.value as? String ?? "").contains("Fixture desktop"))
        picker.tap()
        let vm = app.buttons["Fixture VM"]
        if !vm.waitForExistence(timeout: 2) { app.buttons["Machine"].tap() }
        XCTAssertTrue(vm.waitForExistence(timeout: 5), app.debugDescription)
        try capture("computer-picker")
        vm.tap()
        waitUntil("The other computer is chosen") { (picker.value as? String ?? "").contains("Fixture VM") }
    }

    /// The bar floats over the lists, which must still bring their end above it.
    @MainActor
    func testLastRowScrollsAboveTheBar() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = launchNavigation()
        defer { app.terminate() }
        let project = app.buttons["project-row-nimbalyst"]
        XCTAssertTrue(project.waitForExistence(timeout: 15))
        project.tap()
        XCTAssertTrue(app.buttons["project-tab-sessions"].waitForExistence(timeout: 5))
        let tab = app.buttons["project-tab-sessions"]
        // Drag inside the list column, which is not the middle of an iPad.
        let start = tab.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0)).withOffset(CGVector(dx: 60, dy: -80))
        for _ in 0..<2 { start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -400))) }
        try capture("scrolled-\(Int(app.frame.width))")
        let last = app.staticTexts["Performance optimization for file watcher"].firstMatch
        XCTAssertTrue(last.waitForExistence(timeout: 5))
        XCTAssertLessThan(last.frame.maxY, tab.frame.minY)
        app.buttons["sidebar-search-button"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.typeText("dark")
        XCTAssertTrue(app.staticTexts["Implement dark mode theme switching"].firstMatch.waitForExistence(timeout: 5))
        try capture(app.frame.width >= 700 ? "ipad-search" : "search")
        app.buttons["sidebar-search-close"].tap()
        XCTAssertTrue(app.buttons["project-tab-files"].waitForExistence(timeout: 5))
    }

    /// Team Wiki for a mapped project opens Pages; an unreachable console shows
    /// the native error with Retry, and Back returns to the Team tab.
    /// `--console-pages-fixture` maps every project to a fixture team and points
    /// the console at an unreachable origin. Set
    /// `TEST_RUNNER_NIMBALYST_UI_SCREENSHOT_DIR` to keep screenshots.
    @MainActor
    func testTeamWikiOpensPagesWithNativeErrorState() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=sessions", "--console-pages-fixture", "-hasPromptedForNotifications", "YES"]
        app.launch()
        defer { app.terminate() }
        let screenshots = ProcessInfo.processInfo.environment["NIMBALYST_UI_SCREENSHOT_DIR"]
        func capture(_ name: String) throws {
            guard let screenshots else { return }
            try app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: screenshots).appendingPathComponent("\(name).png"))
        }

        let teamTab = app.buttons["Team"]
        XCTAssertTrue(teamTab.waitForExistence(timeout: 10), app.debugDescription)
        teamTab.tap()
        let teamWiki = app.staticTexts["Team Wiki"].firstMatch
        XCTAssertTrue(teamWiki.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Team Trackers"].firstMatch.exists)
        try capture("team-tab")

        teamWiki.tap()
        let failure = app.descendants(matching: .any)["pages-failure"].firstMatch
        XCTAssertTrue(failure.waitForExistence(timeout: 20), app.debugDescription)
        try capture("pages-error")
        XCTAssertTrue(app.buttons["Retry"].exists, app.debugDescription)

        // Side by side the Team tab never left.
        if app.frame.width < 700 { app.buttons["pages-back"].tap() }
        XCTAssertTrue(teamWiki.waitForExistence(timeout: 5), "Back must return to the Team tab")
    }

    /// The Overview entry on a worker's session screen opens its coordinator's
    /// run sheet answer-only; answering a decision block pushes the sheet
    /// with only that block sealed, and a second question in the same sheet
    /// is answerable afterwards, built on the stored first answer. Needs packages/ios/scripts/run-sheet-fixture.cjs
    /// running locally (TEST_RUNNER_NIMBALYST_RUN_SHEET_FIXTURE_URL); screenshots
    /// go to TEST_RUNNER_NIMBALYST_SHOT_DIR when set. See ios/TESTING.md.
    @MainActor
    func testRunSheetOverviewAnswersADecisionAndPushesIt() throws {
        continueAfterFailure = false
        let env = ProcessInfo.processInfo.environment
        guard let server = env["NIMBALYST_RUN_SHEET_FIXTURE_URL"] else {
            throw XCTSkip("Requires the local run sheet fixture server")
        }
        func shot(_ name: String) {
            guard let dir = env["NIMBALYST_SHOT_DIR"] else { return }
            try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
        func fixture() -> [String: Any] {
            guard let data = try? Data(contentsOf: URL(string: server)!),
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
            return json
        }
        func pushes() -> [[String: Any]] { fixture()["pushes"] as? [[String: Any]] ?? [] }
        /// The text before the decision fence and after its closing line.
        func outsideDecision(_ text: String) -> (String, String)? {
            guard let open = text.range(of: "```decision\n"),
                  let close = text.range(of: "\n```\n", range: open.upperBound..<text.endIndex) else { return nil }
            return (String(text[..<open.lowerBound]), String(text[close.upperBound...]))
        }
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=run-sheet-worker",
                               "--run-sheet-fixture=\(server)",
                               "-hasPromptedForNotifications", "YES"]
        app.launch()
        defer { app.terminate() }

        let menu = app.buttons["session-menu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10), app.debugDescription)
        // The entry appears once the sheet has synced from the fixture.
        let overview = app.buttons["Overview"]
        let appeared = NSPredicate { _, _ in
            menu.tap()
            if overview.waitForExistence(timeout: 1) { return true }
            app.tap() // close the menu and try again
            return false
        }
        expectation(for: appeared, evaluatedWith: app)
        waitForExpectations(timeout: 20)
        shot("ios-1-menu")
        overview.tap()

        // The transcript's web view stays behind the sheet; query both and scroll the editor's.
        let web = app.webViews
        let editor = app.webViews.containing(NSPredicate(format: "label == %@", "Runtime blocks")).firstMatch
        XCTAssertTrue(web.staticTexts["Runtime blocks"].firstMatch.waitForExistence(timeout: 15), app.debugDescription)
        sleep(1)
        shot("ios-2-sheet-top")
        // Scroll the editor until the question's Answer button is on screen.
        let question = web.staticTexts["Deploy both fixes?"].firstMatch
        let screenBottom = app.windows.firstMatch.frame.maxY
        XCTAssertTrue(question.waitForExistence(timeout: 5), app.debugDescription)
        for _ in 0..<12 where !(question.exists && question.frame.maxY < screenBottom - 250) {
            editor.swipeUp(velocity: .slow)
        }
        XCTAssertLessThan(question.frame.maxY, screenBottom - 250, "the question must be on screen")
        sleep(1)
        shot("ios-3-sheet-bottom")
        XCTAssertEqual(pushes().count, 0, "opening the sheet must not save it")

        let option = web.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@ AND NOT (label CONTAINS %@)", "Deploy both", "fixes")).firstMatch
        if option.exists {
            option.tap()
        } else {
            // The option row sits just below the question.
            question.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).withOffset(CGVector(dx: 0, dy: 56)).tap()
        }
        let answer = web.buttons["Answer"].firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 5), app.debugDescription)
        answer.tap()
        let pushed = NSPredicate { _, _ in !pushes().isEmpty }
        expectation(for: pushed, evaluatedWith: app)
        waitForExpectations(timeout: 15)
        // The sealed block stays where the person answered it.
        let sealed = web.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Decided by You")).firstMatch
        XCTAssertTrue(sealed.waitForExistence(timeout: 5), app.debugDescription)
        sleep(1)
        XCTAssertLessThan(sealed.frame.maxY, screenBottom, "the answered block stays on screen")
        sleep(1)
        shot("ios-4-answered")
        let sent = pushes()
        XCTAssertEqual(sent.count, 1, "one answer, one push")
        let content = sent.first?["content"] as? String ?? ""
        XCTAssertTrue(content.contains("resolved: Deploy both"), content)
        let served = fixture()["sheet"] as? String ?? ""
        let pushedOutside = outsideDecision(content)
        let servedOutside = outsideDecision(served)
        XCTAssertNotNil(servedOutside, "the fixture's sheet has a decision fence")
        XCTAssertEqual(pushedOutside?.0, servedOutside?.0, "every byte before the decision fence is kept")
        XCTAssertEqual(pushedOutside?.1, servedOutside?.1, "every byte after the decision fence is kept")
        XCTAssertEqual(sent.first?["path"] as? String, "nimbalyst-local/orchestration/fixture-coordinator.md")

        // The second question, answered after the first is stored and shown.
        let second = web.staticTexts["Publish the release notes?"].firstMatch
        XCTAssertTrue(second.waitForExistence(timeout: 5), app.debugDescription)
        for _ in 0..<12 where !(second.exists && second.frame.maxY < screenBottom - 250) {
            editor.swipeUp(velocity: .slow)
        }
        let publish = web.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", "Publish now")).firstMatch
        if publish.exists {
            publish.tap()
        } else {
            second.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).withOffset(CGVector(dx: 0, dy: 56)).tap()
        }
        let secondAnswer = web.buttons["Answer"].firstMatch
        XCTAssertTrue(secondAnswer.waitForExistence(timeout: 5), app.debugDescription)
        secondAnswer.tap()
        let pushedTwice = NSPredicate { _, _ in pushes().count >= 2 }
        expectation(for: pushedTwice, evaluatedWith: app)
        waitForExpectations(timeout: 15)
        let both = web.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Decided by You"))
        let twoSealed = NSPredicate { _, _ in both.count == 2 }
        expectation(for: twoSealed, evaluatedWith: app)
        waitForExpectations(timeout: 5)
        sleep(1)
        shot("ios-5-second-answered")
        let all = pushes()
        XCTAssertEqual(all.count, 2, "two answers, two pushes")
        let secondContent = all.last?["content"] as? String ?? ""
        XCTAssertTrue(secondContent.contains("resolved: Deploy both"), "built on the stored first answer: \(secondContent)")
        XCTAssertTrue(secondContent.contains("resolved: Publish now"), secondContent)
        let marker = "```decision\nid: release-notes"
        XCTAssertEqual(
            secondContent.components(separatedBy: marker).first,
            content.components(separatedBy: marker).first,
            "everything before the second question is the first push, byte for byte"
        )
    }
}
