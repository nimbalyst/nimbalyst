import SwiftUI
import XCTest
@testable import NimbalystNative

/// The card's model layer.
///
/// Worth testing where the views are not: the decode path is fed by an APNs
/// payload built in a different repo, and a decode failure on a Live Activity is
/// invisible — the card simply stops updating, with nothing on screen and
/// nothing in a log to say why.
final class FleetActivityTests: XCTestCase {
    private func decodeState(_ json: String) throws -> FleetActivityAttributes.ContentState {
        try JSONDecoder().decode(
            FleetActivityAttributes.ContentState.self,
            from: Data(json.utf8)
        )
    }

    func testDecodesTheServerContentStateVerbatim() throws {
        let state = try decodeState("""
        {
          "running": 3, "needsApproval": 1, "needsDecision": 1, "failed": 1,
          "stalled": 0, "unread": 2, "overflow": 1, "revision": 42,
          "updatedAt": 1700000000000, "staleAfterMs": 720000,
          "rows": [
            {"sessionId":"s1","title":"Collab retry","project":"stravu-editor","state":"approval","since":1699999000000}
          ]
        }
        """)

        XCTAssertEqual(state.running, 3)
        XCTAssertEqual(state.needsYou, 2)
        XCTAssertEqual(state.revision, 42)
        XCTAssertEqual(state.rows.first?.state, .approval)
        XCTAssertEqual(state.rows.first?.url?.absoluteString, "nimbalyst://session/s1")
        XCTAssertEqual(state.staleDate, Date(timeIntervalSince1970: 1700000720))
    }

    /// A desktop newer than this build can name a state it has never heard of.
    /// A card that throws on decode shows nothing at all, which is strictly
    /// worse than a row with a neutral dot.
    func testSurvivesAnUnknownRowStateAndMissingFields() throws {
        let state = try decodeState("""
        {
          "running": 1,
          "rows": [{"sessionId":"s1","title":"T","project":"p","state":"telepathy","since":1}]
        }
        """)

        XCTAssertEqual(state.rows.first?.state, .unknown)
        XCTAssertEqual(state.unread, 0)
        XCTAssertEqual(state.staleAfterMs, 12 * 60_000)
    }

    func testIsActiveMatchesTheDesktopsIdleRule() {
        XCTAssertFalse(FleetActivityAttributes.ContentState().isActive)
        // The phone is where you catch up on a session that finished while you
        // were away, which is the one thing the menu bar cannot do.
        XCTAssertTrue(FleetActivityAttributes.ContentState(unread: 1).isActive)
        XCTAssertTrue(FleetActivityAttributes.ContentState(running: 1).isActive)
    }

    func testDecodesRunningAndCompletedRowStates() throws {
        let state = try decodeState("""
        {
          "running": 1, "unread": 1,
          "rows": [
            {"sessionId":"r1","title":"Build widget","project":"stravu-editor","state":"running","since":1700000000000},
            {"sessionId":"c1","title":"Fix reconnect","project":"nimbalyst-collab","state":"completed","since":1699999800000}
          ]
        }
        """)

        XCTAssertEqual(state.rows.map(\.state), [.running, .completed])
        XCTAssertEqual(state.rows[0].reason, "running")
        XCTAssertFalse(state.rows[0].state.isUrgent)
        XCTAssertFalse(state.rows[0].state.usesRelativeTime)
        XCTAssertEqual(state.rows[1].reason, "finished")
        XCTAssertFalse(state.rows[1].state.isUrgent)
        XCTAssertTrue(state.rows[1].state.usesRelativeTime)
    }

    func testRowColorsMatchDesktopFleetPalette() {
        // Desktop semantics (fleetStripColors.ts): green = running, amber = waiting, blue = finished/unread.
        XCTAssertEqual(FleetActivityRow.State.running.color, FleetActivityPalette.running)
        XCTAssertEqual(FleetActivityRow.State.completed.color, FleetActivityPalette.completed)
        XCTAssertEqual(FleetActivityRow.State.approval.color, FleetActivityPalette.approval)
        XCTAssertEqual(FleetActivityRow.State.decision.color, FleetActivityRow.State.approval.color)
        XCTAssertEqual(FleetActivityPalette.running, Color(hex: 0x4ADE80))
        XCTAssertEqual(FleetActivityPalette.completed, Color(hex: 0x60A5FA))
        XCTAssertEqual(FleetActivityPalette.approval, Color(hex: 0xFBBF24))
    }

    func testFooterOnlyShowsOverflowBeyondVisibleRows() {
        let noOverflow = FleetActivityAttributes.ContentState(
            running: 1,
            unread: 1,
            rows: [
                FleetActivityRow(sessionId: "r1", title: "Run", project: "p", state: .running, since: 1),
                FleetActivityRow(sessionId: "c1", title: "Done", project: "p", state: .completed, since: 1),
            ]
        )
        XCTAssertEqual(noOverflow.footerSummary, "")

        let runningOverflow = FleetActivityAttributes.ContentState(
            running: 5,
            rows: [
                FleetActivityRow(sessionId: "r1", title: "1", project: "p", state: .running, since: 1),
                FleetActivityRow(sessionId: "r2", title: "2", project: "p", state: .running, since: 2),
                FleetActivityRow(sessionId: "r3", title: "3", project: "p", state: .running, since: 3),
            ]
        )
        XCTAssertEqual(runningOverflow.footerSummary, "+2 more running")

        let mixedOverflow = FleetActivityAttributes.ContentState(
            running: 2,
            needsApproval: 2,
            needsDecision: 1,
            failed: 1,
            unread: 1,
            rows: [
                FleetActivityRow(sessionId: "a1", title: "A", project: "p", state: .approval, since: 1),
                FleetActivityRow(sessionId: "d1", title: "D", project: "p", state: .decision, since: 2),
                FleetActivityRow(sessionId: "f1", title: "F", project: "p", state: .failed, since: 3),
            ]
        )
        XCTAssertEqual(mixedOverflow.footerSummary, "+1 more waiting · 2 running · 1 done")

        // Backwards compatibility with an older desktop that sends no ambient rows.
        let legacyState = FleetActivityAttributes.ContentState(
            running: 3, failed: 1, stalled: 1, unread: 2
        )
        XCTAssertEqual(
            legacyState.footerSummary,
            "1 failed · 1 gone quiet · 3 running · 2 done"
        )
    }

    func testLockScreenFooterCountsRowsPastTheHeightCap() {
        // Three rows do not fit under the lock screen's 160pt clip, so the
        // third is cut from the card and must reappear in the footer.
        let state = FleetActivityAttributes.ContentState(
            running: 1,
            unread: 2,
            rows: [
                FleetActivityRow(sessionId: "r1", title: "Run", project: "p", state: .running, since: 1),
                FleetActivityRow(sessionId: "c1", title: "Done 1", project: "p", state: .completed, since: 2),
                FleetActivityRow(sessionId: "c2", title: "Done 2", project: "p", state: .completed, since: 3),
            ]
        )
        XCTAssertEqual(state.lockScreenRows.map(\.sessionId), ["r1", "c1"])
        XCTAssertEqual(state.footerSummary(shown: state.lockScreenRows), "+1 more done")
        XCTAssertEqual(state.footerSummary, "")
    }

    func testHeaderStatsShowPrimaryAndSecondaryCounts() {
        XCTAssertEqual(
            FleetActivityFormatting.headerStats(needsYou: 0, failed: 0, stalled: 0, running: 1, unread: 1),
            [
                FleetActivityFormatting.HeaderStat(text: "1 running", tone: .running),
                FleetActivityFormatting.HeaderStat(text: "1 done", tone: .finished),
            ]
        )
        XCTAssertEqual(
            FleetActivityFormatting.headerStats(needsYou: 1, failed: 0, stalled: 0, running: 2, unread: 0),
            [
                FleetActivityFormatting.HeaderStat(text: "1 needs you", tone: .urgent),
                FleetActivityFormatting.HeaderStat(text: "2 running", tone: .running),
            ]
        )
        XCTAssertEqual(
            FleetActivityFormatting.headerStats(needsYou: 0, failed: 0, stalled: 0, running: 0, unread: 2),
            [FleetActivityFormatting.HeaderStat(text: "2 finished", tone: .finished)]
        )
    }

    func testHeadlineAnswersWhatNeedsMeFirst() {
        XCTAssertEqual(
            FleetActivityFormatting.headline(needsYou: 2, failed: 1, stalled: 0, running: 3, unread: 0),
            "2 need you"
        )
        XCTAssertEqual(
            FleetActivityFormatting.headline(needsYou: 1, failed: 0, stalled: 0, running: 0, unread: 0),
            "1 needs you"
        )
        // A blank header on a visible card reads as a card that failed to load.
        XCTAssertEqual(
            FleetActivityFormatting.headline(needsYou: 0, failed: 0, stalled: 0, running: 0, unread: 0),
            "All clear"
        )
    }

    func testFrozenElapsedLabelRollsOverIntoHours() {
        XCTAssertEqual(FleetActivityFormatting.elapsedLabel(seconds: 872), "14:32")
        XCTAssertEqual(FleetActivityFormatting.elapsedLabel(seconds: 3847), "1:04:07")
        XCTAssertEqual(FleetActivityFormatting.elapsedLabel(seconds: -5), "0:00")
    }
}

@MainActor
private final class TestFleetObserver: FleetActivityObserving {
    var areActivitiesEnabled = false
    var startCount = 0
    var stopped = false
    var pushToken: ((String) -> Void)?
    var updateToken: ((String, String) -> Void)?
    var ended: ((String) -> Void)?
    var reconcileAction: (() -> Void)?
    var liveActivityIds: Set<String> = []
    func start(pushToken: @escaping (String) -> Void, updateToken: @escaping (String, String) -> Void, ended: @escaping (String) -> Void) {
        startCount += 1
        stopped = false
        self.pushToken = pushToken
        self.updateToken = updateToken
        self.ended = ended
    }
    func reconcile() { reconcileAction?() }
    func stop() { stopped = true }
    func endAll() async {}
}

extension FleetActivityTests {
    @MainActor
    func testPermissionRecoveryRestartsObservationBeforeReassertingTokens() {
        let observer = TestFleetObserver()
        let suite = "FleetActivityTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let controller = FleetActivityController(observer: observer, defaults: defaults)
        var registered: [(String, LiveActivityTokenKind)] = []
        var invalidatedAll = 0
        controller.onTokenReceived = { registered.append(($0, $1)) }
        controller.onTokenInvalidated = { kind, _ in if kind == nil { invalidatedAll += 1 } }
        controller.start()
        XCTAssertEqual(observer.startCount, 0)
        observer.areActivitiesEnabled = true
        observer.reconcileAction = { observer.pushToken?("start-token") }
        controller.resendTokens()
        XCTAssertEqual(observer.startCount, 1)
        XCTAssertTrue(registered.contains { $0.0 == "start-token" && $0.1 == .pushToStart })
        controller.resendTokens()
        XCTAssertEqual(observer.startCount, 1, "Reconnecting must not duplicate observers")
        observer.areActivitiesEnabled = false
        controller.resendTokens()
        XCTAssertTrue(observer.stopped)
        XCTAssertNil(controller.pushToStartToken)
        XCTAssertEqual(invalidatedAll, 2)
        observer.pushToken?("late-token")
        XCTAssertNil(controller.pushToStartToken, "Cancelled observers cannot republish registration")
    }

    @MainActor
    func testOlderActivityEndingCannotInvalidateTheCurrentTokenAndReconnectDropsEndedState() throws {
        let observer = TestFleetObserver()
        observer.areActivitiesEnabled = true
        let suite = "FleetActivityTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let controller = FleetActivityController(observer: observer, defaults: defaults)
        var retired: [String] = []
        controller.onTokenInvalidated = { _, token in if let token { retired.append(token) } }
        controller.start()
        observer.updateToken?("older", "old-token")
        observer.updateToken?("newer", "new-token")
        observer.ended?("older")
        XCTAssertEqual(controller.updateToken, "new-token")
        XCTAssertTrue(retired.isEmpty)
        observer.reconcileAction = { observer.ended?("newer") }
        controller.resendTokens()
        XCTAssertNil(controller.updateToken)
        XCTAssertEqual(retired, ["new-token"])
        let message = UnregisterLiveActivityTokenMessage(deviceId: "phone", kind: "update", token: retired[0])
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(message)) as! [String: String]
        XCTAssertEqual(encoded["token"], "new-token")
        let legacy = UnregisterLiveActivityTokenMessage(deviceId: "phone", kind: nil)
        let legacyEncoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(legacy)) as! [String: String]
        XCTAssertNil(legacyEncoded["token"])
    }

    /// A card that ends while the app is suspended or killed is gone from
    /// `Activity.activities` by the next launch. The relaunched controller must
    /// still retire its token, or the server keeps updating a dead card and
    /// never starts a new one. ActivityKit may also not re-emit the
    /// push-to-start token after the first launch, so it must survive too.
    @MainActor
    func testRelaunchRetiresAnActivityThatEndedWhileTheAppWasGoneAndResendsStartToken() {
        let suite = "FleetActivityTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let firstObserver = TestFleetObserver()
        firstObserver.areActivitiesEnabled = true
        let first = FleetActivityController(observer: firstObserver, defaults: defaults)
        first.start()
        firstObserver.pushToken?("start-token")
        firstObserver.updateToken?("card", "card-token")

        let observer = TestFleetObserver()
        observer.areActivitiesEnabled = true
        let relaunched = FleetActivityController(observer: observer, defaults: defaults)
        var retired: [String] = []
        var registered: [(String, LiveActivityTokenKind)] = []
        relaunched.onTokenInvalidated = { _, token in if let token { retired.append(token) } }
        relaunched.onTokenReceived = { registered.append(($0, $1)) }
        relaunched.resendTokens()

        XCTAssertEqual(retired, ["card-token"])
        XCTAssertNil(relaunched.updateToken)
        XCTAssertTrue(registered.contains { $0.0 == "start-token" && $0.1 == .pushToStart })
        XCTAssertFalse(registered.contains { $0.1 == .update })
    }
}

extension FleetActivityTests {
    func testOnlyTheNewestOfSeveralLiveCardsSurvives() {
        // The server holds one update token per phone, so every card but one is
        // an orphan nothing can update or end.
        XCTAssertEqual(FleetActivityDuplicates.surplus([]), [])
        XCTAssertEqual(FleetActivityDuplicates.surplus([(id: "only", updatedAt: 5)]), [])
        XCTAssertEqual(
            Set(FleetActivityDuplicates.surplus([
                (id: "first", updatedAt: 100), (id: "newest", updatedAt: 300), (id: "retry", updatedAt: 200),
            ])),
            ["first", "retry"]
        )
        // Two cards from the same snapshot: either may go, but exactly one stays
        // and the choice does not depend on the order iOS lists them in.
        let tied = [(id: "b", updatedAt: 7), (id: "a", updatedAt: 7)]
        XCTAssertEqual(FleetActivityDuplicates.surplus(tied), FleetActivityDuplicates.surplus(tied.reversed()))
        XCTAssertEqual(FleetActivityDuplicates.surplus(tied).count, 1)
    }

    @MainActor
    func testDiagnosticsNameAnEnabledPhoneThatHoldsNoStartToken() {
        let suite = "FleetActivityTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let observer = TestFleetObserver()
        observer.areActivitiesEnabled = true
        let controller = FleetActivityController(observer: observer, defaults: defaults)
        controller.start()
        // Enabled everywhere and still unable to show a card: the state that
        // was invisible on a real phone until its preferences were copied off.
        XCTAssertEqual(
            controller.diagnosticsSummary,
            "app setting on, iOS allowed, start token no, update token no, live cards 0"
        )
        observer.pushToken?("start-token")
        observer.liveActivityIds = ["card"]
        observer.updateToken?("card", "secret-update-token")
        let summary = controller.diagnosticsSummary
        XCTAssertEqual(summary, "app setting on, iOS allowed, start token yes, update token yes, live cards 1")
        XCTAssertFalse(summary.contains("secret"), "The report is pasted into public issues")

        let report = DiagnosticsReport.render(DiagnosticsReport.Facts(
            appVersion: "1.3.1 (5)", osVersion: "iOS 27.2.1", device: "iPhone", sqliteVersion: "3",
            migrations: [], connected: true, signedIn: true, sessionCount: 0, errors: [], liveActivity: summary))
        XCTAssertTrue(report.contains("Live Activity: \(summary)"))
    }

    // MARK: - Background token upload (NIM-7836)

    /// ActivityKit wakes the app in the background to hand over a new card's
    /// update token, when the index socket is closed. Without an HTTP path the
    /// token never reached the server, which kept re-sending the start and
    /// stacked three cards on the Lock Screen.
    @MainActor
    func testUploadsAnUpdateTokenOverHTTPAndRefreshesAnExpiredJWTOnce() async throws {
        var jwt = "expired"
        var refreshes = 0
        var requests: [URLRequest] = []
        let uploader = LiveActivityTokenUploader(
            serverUrl: { "wss://sync.example/" },
            jwt: { jwt },
            refresh: { refreshes += 1; jwt = "fresh"; return true },
            perform: { request in
                requests.append(request)
                let status = request.value(forHTTPHeaderField: "Authorization") == "Bearer fresh" ? 200 : 401
                return (Data(), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
            }
        )

        let delivered = await uploader.register(token: "tok", kind: .update, deviceId: "phone")

        XCTAssertTrue(delivered)
        XCTAssertEqual(refreshes, 1)
        XCTAssertEqual(requests.count, 2)
        let last = try XCTUnwrap(requests.last)
        XCTAssertEqual(last.url?.absoluteString, "https://sync.example/api/live-activity/token")
        XCTAssertEqual(last.httpMethod, "POST")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(last.httpBody)) as? [String: Any])
        XCTAssertEqual(body["op"] as? String, "register")
        XCTAssertEqual(body["type"] as? String, "registerLiveActivityToken")
        XCTAssertEqual(body["kind"] as? String, "update")
        XCTAssertEqual(body["token"] as? String, "tok")
        XCTAssertEqual(body["deviceId"] as? String, "phone")
    }

    @MainActor
    func testUnregisterOverHTTPDoesNotRefreshForever() async throws {
        var refreshes = 0
        var requests: [URLRequest] = []
        let uploader = LiveActivityTokenUploader(
            serverUrl: { "wss://sync.example" },
            jwt: { "jwt" },
            refresh: { refreshes += 1; return true },
            perform: { request in
                requests.append(request)
                return (Data(), HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!)
            }
        )

        let delivered = await uploader.unregister(kind: .update, token: "old", deviceId: "phone")

        XCTAssertFalse(delivered)
        XCTAssertEqual(refreshes, 1)
        XCTAssertEqual(requests.count, 2)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(requests.last?.httpBody)) as? [String: Any])
        XCTAssertEqual(body["op"] as? String, "unregister")
        XCTAssertEqual(body["token"] as? String, "old")
    }
}
