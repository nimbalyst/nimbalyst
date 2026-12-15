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
            app.navigationBars.buttons.element(boundBy: 0).tap()

            // Row navigation must keep the same observers alive as creation.
            // In a collapsed split view, NavigationLink also updates its stack.
            app.staticTexts["Created session \(number)"].firstMatch.tap()
            XCTAssertTrue(app.navigationBars["Created session \(number)"].waitForExistence(timeout: 10))
            expectation(for: loaded, evaluatedWith: app)
            waitForExpectations(timeout: 20)
            XCTAssertTrue(app.descendants(matching: .any)["session-compose-input"].firstMatch.isHittable)
            app.navigationBars.buttons.element(boundBy: 0).tap()

            if number == 3 {
                // The fixture's final session is a meta-agent with a child.
                let child = app.staticTexts["Child session"].firstMatch
                XCTAssertTrue(child.waitForExistence(timeout: 5))
                child.tap()
                XCTAssertTrue(app.navigationBars["Child session"].waitForExistence(timeout: 10))
                expectation(for: loaded, evaluatedWith: app)
                waitForExpectations(timeout: 20)
                app.navigationBars.buttons.element(boundBy: 0).tap()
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
        let project = app.staticTexts["nimbalyst"].firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 20))
        project.tap()
        XCTAssertTrue(app.staticTexts["Implement dark mode theme switching"].firstMatch.waitForExistence(timeout: 10))
        let search = app.searchFields.firstMatch
        if !search.isHittable { app.swipeDown() }
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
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
        let project = app.staticTexts["nimbalyst"].firstMatch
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
                // The landscape keyboard can cover every session row. The tab
                // remains visible and proves the sidebar is beside the detail.
                let sidebarTab = app.buttons["Sessions"].firstMatch
                XCTAssertTrue(sidebarTab.waitForExistence(timeout: 5), "Wide screens must keep the session sidebar beside the transcript. \(app.debugDescription)")
                XCTAssertTrue(sidebarTab.isHittable)
                XCTAssertLessThan(sidebarTab.frame.maxX, compose.frame.minX)
            }
        }

        if app.frame.width < 700 {
            app.navigationBars[title].buttons.element(boundBy: 0).tap()
        }
        XCTAssertTrue(session.waitForExistence(timeout: 5), "Back must return to the same project's sessions")
        app.buttons["Choose Project"].tap()
        let otherProject = app.staticTexts["api-server"].firstMatch
        XCTAssertTrue(otherProject.waitForExistence(timeout: 5), "Back must return to the project chooser on every device")
        otherProject.tap()
        XCTAssertTrue(app.navigationBars["api-server"].waitForExistence(timeout: 5))
    }

    /// The project chooser is swapped into the sidebar rather than pushed, so the
    /// system back swipe does not apply; the session list provides its own.
    @MainActor
    func testEdgeSwipeReturnsFromSessionsToProjects() {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--screenshot-mode", "--screenshot-screen=navigation", "-hasPromptedForNotifications", "YES"]
        app.launch()
        defer { app.terminate() }
        let project = app.staticTexts["nimbalyst"].firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 15))
        project.tap()
        XCTAssertTrue(app.buttons["Choose Project"].waitForExistence(timeout: 10))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.5)))
        XCTAssertTrue(app.staticTexts["api-server"].firstMatch.waitForExistence(timeout: 5), "Swiping from the leading edge must return to the project chooser")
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

        app.buttons["pages-back"].tap()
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
