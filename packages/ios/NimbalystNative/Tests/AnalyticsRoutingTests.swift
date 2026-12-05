import XCTest
import UserCurrent
@testable import NimbalystNative

@MainActor
final class AnalyticsRoutingTests: XCTestCase {
    final class Sink: AnalyticsSink {
        var events: [(String, [String: Any])] = []
        func capture(_ event: String, properties: [String: Any]) { events.append((event, properties)) }
    }

    func testBuildDefaultRoutesOnlyToUserCurrent() {
        XCTAssertEqual(AnalyticsProvider.buildDefault, .usercurrent)
    }

    func testBuildUsesSharedProductionEnvironment() {
        XCTAssertEqual(UserCurrentSink.publicKey, "uc_pub_production_t-jBGYkhcQe2GA62FKjGWUfv")
    }

    func testBothRoutesExactlyOnce() {
        let p = Sink(), u = Sink()
        AnalyticsRouter(provider: .both, posthog: p, usercurrent: u).capture("event")
        XCTAssertEqual(p.events.count, 1)
        XCTAssertEqual(u.events.count, 1)
    }

    func testUserCurrentNeverCallsPostHog() {
        let p = Sink(), u = Sink()
        AnalyticsRouter(provider: .usercurrent, posthog: p, usercurrent: u).capture("event")
        XCTAssertEqual(p.events.count, 0)
        XCTAssertEqual(u.events.count, 1)
    }

    func testEmailIsRemovedBeforeUserCurrentSink() {
        let p = Sink(), u = Sink()
        AnalyticsRouter(provider: .both, posthog: p, usercurrent: u).capture("event", properties: [
            "email": "private@example.com", "$set": ["email": "private@example.com", "role": "dev"]
        ])
        XCTAssertEqual(u.events.count, 1)
        XCTAssertNil(u.events.first?.1["email"])
        XCTAssertNil((u.events.first?.1["$set"] as? [String: Any])?["email"])
        XCTAssertEqual(p.events.first?.1["email"] as? String, "private@example.com")
    }

    func testConsentOffSendsNothing() {
        let p = Sink(), u = Sink()
        let router = AnalyticsRouter(provider: .both, posthog: p, usercurrent: u)
        router.enabled = false
        router.capture("event")
        XCTAssertTrue(p.events.isEmpty)
        XCTAssertTrue(u.events.isEmpty)
    }
    func testPendingTraitsMergeStripEmailAndClearAfterTrack() async throws {
        var calls: [String] = []
        var payloads: [[String: EventProperty]] = []
        var oncePayloads: [[String: EventProperty]] = []
        let sink = UserCurrentSink(send: { name, _, _, set, once in
            calls.append(name); payloads.append(set); oncePayloads.append(once)
        }, consent: { _, id in
            await Task.yield()
            calls.append("consent:" + id)
        }, flush: { calls.append("flush") })
        sink.setUsageConsent(true, anonymousId: "mobile")
        sink.capture("$set", properties: ["$set": ["role": "old", "email": "secret"], "$set_once": ["first": "original"]])
        sink.capture("$set_once", properties: ["$set": ["role": "new"], "$set_once": ["first": "replacement"]])
        sink.capture("$identify", properties: [:])
        sink.capture("event", properties: [:])
        sink.capture("next", properties: [:])
        sink.flush()
        await sink.waitForPendingOperations()
        XCTAssertEqual(calls, ["consent:mobile", "event", "next", "flush"])
        let traits = try JSONSerialization.jsonObject(with: JSONEncoder().encode(payloads[0])) as? [String: String]
        let once = try JSONSerialization.jsonObject(with: JSONEncoder().encode(oncePayloads[0])) as? [String: String]
        XCTAssertEqual(traits, ["role": "new"])
        XCTAssertEqual(once, ["first": "original"])
        XCTAssertTrue(payloads[1].isEmpty)
        XCTAssertTrue(oncePayloads[1].isEmpty)
    }

    func testConsentAndIdentityChangesDiscardPendingTraitsInOrder() async {
        var calls: [String] = []
        var traits: [[String: EventProperty]] = []
        let sink = UserCurrentSink(send: { name, _, _, set, _ in calls.append(name); traits.append(set) },
            consent: { grant, id in await Task.yield(); calls.append("\(grant):\(id)") }, flush: {})
        sink.setUsageConsent(true, anonymousId: "mobile")
        sink.capture("$set", properties: ["$set": ["role": "mobile"]])
        sink.setUsageConsent(true, anonymousId: "desktop")
        sink.capture("paired", properties: [:])
        sink.capture("$set", properties: ["$set": ["role": "desktop"]])
        sink.setUsageConsent(false, anonymousId: "desktop")
        sink.capture("denied", properties: [:])
        sink.setUsageConsent(true, anonymousId: "mobile")
        sink.capture("unpaired", properties: [:])
        await sink.waitForPendingOperations()
        XCTAssertEqual(calls, ["true:mobile", "true:desktop", "paired", "false:desktop", "true:mobile", "unpaired"])
        XCTAssertTrue(traits.allSatisfy(\.isEmpty))
    }

    func testPostHogModePreservesPropertiesAndDoesNotCallUserCurrent() {
        let p = Sink(), u = Sink()
        AnalyticsRouter(provider: .posthog, posthog: p, usercurrent: u).capture("$set", properties: ["$set": ["email": "kept"]])
        XCTAssertEqual(p.events.first?.0, "$set")
        XCTAssertEqual((p.events.first?.1["$set"] as? [String: String])?["email"], "kept")
        XCTAssertTrue(u.events.isEmpty)
    }

    func testOptOutEventIsPostHogOnly() {
        for provider in AnalyticsProvider.allCases {
            let p = Sink(), u = Sink()
            let router = AnalyticsRouter(provider: provider, posthog: p, usercurrent: u)
            router.captureOptOut()
            XCTAssertEqual(p.events.map(\.0), provider == .usercurrent ? [] : ["mobile_analytics_opt_out"])
            XCTAssertTrue(u.events.isEmpty)
            router.enabled = false
            router.captureOptOut()
            XCTAssertEqual(p.events.count, provider == .usercurrent ? 0 : 1)
        }
    }

    func testSinkFailureDoesNotBreakOrderedQueue() async {
        enum Failure: Error { case expected }
        var names: [String] = []
        let sink = UserCurrentSink(send: { name, _, _, _, _ in
            names.append(name)
            if name == "failed" { throw Failure.expected }
        }, consent: { _, _ in }, flush: { names.append("flush") })
        sink.setUsageConsent(true, anonymousId: "mobile")
        sink.capture("failed", properties: [:])
        sink.capture("next", properties: [:])
        sink.flush()
        await sink.waitForPendingOperations()
        XCTAssertEqual(names, ["failed", "next", "flush"])
    }

    func testEmailFilterRecursesThroughArrays() throws {
        let cleaned = AnalyticsRouter.withoutEmail(["nested": [[["Email": "secret", "role": "dev"]]]])
        let data = try JSONSerialization.data(withJSONObject: cleaned)
        let json = String(decoding: data, as: UTF8.self)
        XCTAssertFalse(json.contains("secret"))
        XCTAssertTrue(json.contains("dev"))
    }

    final class PostHogSpy: PostHogAnalyticsSink {
        var ids: [String] = []
        var aliases: [String] = []
        var events: [String] = []
        var resets = 0
        func setup(apiKey: String, host: String) {}
        func identify(_ id: String) { ids.append(id) }
        func alias(_ id: String) { aliases.append(id) }
        func optIn() {}
        func optOut() {}
        func reset() { resets += 1 }
        func flush() {}
        func capture(_ event: String, properties: [String: Any]) { events.append(event) }
    }

    func testManagerResetDiscardsAliasedMobileIdentityUntilReinitialization() async throws {
        let name = "AnalyticsResetTests-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set("both", forKey: AnalyticsManager.providerOverrideKey)
        let original = "nimbalyst_mobile_original"
        var stored: String? = original
        let posthog = PostHogSpy()
        var grants: [String] = []
        let sink = UserCurrentSink(send: { _, _, _, _, _ in }, consent: { grant, id in
            if grant { grants.append(id) }
        }, flush: {})
        let manager = AnalyticsManager(defaults: defaults, posthog: posthog,
            readIdentity: { stored }, writeIdentity: { stored = $0 }, deleteIdentity: { stored = nil },
            makeUserCurrent: { sink }, hasUserCurrentState: { false })
        manager.initialize()
        manager.setDistinctIdFromPairing("desktop")
        manager.reset()
        XCTAssertNil(stored)
        XCTAssertNil(defaults.string(forKey: "analytics_mobile_id"))
        manager.capture("after_reset_before_initialize")
        XCTAssertFalse(posthog.events.contains("after_reset_before_initialize"))
        manager.initialize()
        let fresh = try XCTUnwrap(stored)
        XCTAssertTrue(fresh.hasPrefix("nimbalyst_mobile_"))
        XCTAssertNotEqual(fresh, original)
        XCTAssertNotEqual(fresh, "desktop")
        XCTAssertTrue(posthog.ids.isEmpty)
        XCTAssertTrue(posthog.aliases.isEmpty)
        XCTAssertEqual(posthog.resets, 0)
        await sink.waitForPendingOperations()
        XCTAssertEqual(grants, [original, "desktop", fresh])
    }

    func testLegacyPostHogPreferenceUsesUserCurrent() throws {
        let name = "AnalyticsStartupTests-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set("posthog", forKey: AnalyticsManager.providerOverrideKey)
        var constructions = 0
        let manager = AnalyticsManager(defaults: defaults, posthog: PostHogSpy(),
            readIdentity: { "nimbalyst_mobile_test" }, writeIdentity: { _ in }, deleteIdentity: {},
            makeUserCurrent: {
                constructions += 1
                return UserCurrentSink(send: { _, _, _, _, _ in }, consent: { _, _ in }, flush: {})
            }, hasUserCurrentState: { false })
        manager.initialize()
        manager.capture("event")
        manager.optOut()
        manager.optIn()
        manager.flush()
        XCTAssertEqual(constructions, 1)
    }

    func testLegacyPostHogPreferenceHonorsAnalyticsOptOut() async throws {
        let name = "AnalyticsPurgeTests-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set("posthog", forKey: AnalyticsManager.providerOverrideKey)
        defaults.set(false, forKey: "analytics_enabled")
        var choices: [Bool] = []
        var captures = 0
        let sink = UserCurrentSink(send: { _, _, _, _, _ in captures += 1 },
            consent: { grant, _ in choices.append(grant) }, flush: {})
        let manager = AnalyticsManager(defaults: defaults, posthog: PostHogSpy(),
            readIdentity: { "nimbalyst_mobile_test" }, writeIdentity: { _ in }, deleteIdentity: {},
            makeUserCurrent: { sink }, hasUserCurrentState: { true })
        manager.initialize()
        manager.capture("event")
        await sink.waitForPendingOperations()
        XCTAssertEqual(choices, [false])
        XCTAssertEqual(captures, 0)
    }

    func testStoredUsageProbeDistinguishesEmptyStateFromIdentityAndWithdrawals() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("queue.json")
        XCTAssertFalse(UserCurrentSink.hasStoredUsageState(at: file))
        func save(_ state: [String: Any]) throws {
            try JSONSerialization.data(withJSONObject: state).write(to: file)
        }
        try save(["events": [], "withdrawals": []])
        XCTAssertFalse(UserCurrentSink.hasStoredUsageState(at: file))
        try save(["identity": "previous-grant", "events": [], "withdrawals": []])
        XCTAssertTrue(UserCurrentSink.hasStoredUsageState(at: file))
        try save(["events": [], "withdrawals": [["name": "$consent"]]])
        XCTAssertTrue(UserCurrentSink.hasStoredUsageState(at: file))
        try Data("incomplete".utf8).write(to: file)
        XCTAssertTrue(UserCurrentSink.hasStoredUsageState(at: file))
    }

}
