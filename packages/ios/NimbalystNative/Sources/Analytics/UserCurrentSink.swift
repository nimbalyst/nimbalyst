import Foundation
import CryptoKit
import UserCurrent

/// The task chain preserves invocation order across actor suspension points.
@MainActor
final class UserCurrentSink: AnalyticsSink {
    static let productionKey = "uc_pub_production_mW-YxfEhdfItGtxStR8FkCna" // Nimbalyst project, production environment.
    static let developmentKey = "uc_pub_dev_MzfRRJIbzW0wsUV9qNItRibY" // Nimbalyst project, dev environment.
    private var pending: [String: EventProperty] = [:]
    private var pendingOnce: [String: EventProperty] = [:]
    private var identity: String?
    private var enabled = false
    private var tail: Task<Void, Never>?
    private let send: @MainActor (String, [String: EventProperty], String?, [String: EventProperty], [String: EventProperty]) async throws -> Void
    private let consent: @MainActor (Bool, String) async throws -> Void
    private let flushClient: @MainActor () async throws -> Void

    private static let endpoint = URL(string: "https://edge.usercurrent.com")!
    private static var publicKey: String {
        #if DEBUG
        developmentKey
        #else
        productionKey
        #endif
    }

    /// Read-only probe matching the pinned SDK's endpoint/key-scoped queue path.
    /// Keep this in sync when changing SDK versions; no client or timer is created.
    static func hasStoredUsageState() -> Bool {
        guard !publicKey.isEmpty,
              let root = try? FileManager.default.url(for: .applicationSupportDirectory,
                  in: .userDomainMask, appropriateFor: nil, create: false) else { return false }
        let scope = SHA256.hash(data: Data((endpoint.absoluteString + "|" + publicKey).utf8))
            .map { String(format: "%02x", $0) }.joined()
        return hasStoredUsageState(at: root.appendingPathComponent("UserCurrent/" + scope + "/queue.json"))
    }

    static func hasStoredUsageState(at file: URL) -> Bool {
        guard FileManager.default.fileExists(atPath: file.path) else { return false }
        // An unreadable or unfamiliar queue is left for the SDK to handle safely.
        guard let data = try? Data(contentsOf: file),
              let state = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let events = state["events"] as? [Any],
              let withdrawals = state["withdrawals"] as? [Any] else { return true }
        return state["identity"] as? String != nil || !events.isEmpty || !withdrawals.isEmpty
    }

    convenience init() {
        let key = Self.publicKey
        let client = key.isEmpty ? nil : try? UserCurrent(endpoint: Self.endpoint, publicKey: key)
        self.init(send: { name, properties, sessionId, set, setOnce in
            try await client?.track(name, properties: properties, sessionId: sessionId, set: set, setOnce: setOnce)
        }, consent: { enabled, id in
            try await client?.setUsageConsent(enabled, anonymousId: id)
        }, flush: { try await client?.flush() })
    }

    init(send: @escaping @MainActor (String, [String: EventProperty], String?, [String: EventProperty], [String: EventProperty]) async throws -> Void,
         consent: @escaping @MainActor (Bool, String) async throws -> Void,
         flush: @escaping @MainActor () async throws -> Void) {
        self.send = send
        self.consent = consent
        self.flushClient = flush
    }

    func setUsageConsent(_ grant: Bool, anonymousId: String) {
        if !grant || identity != anonymousId {
            pending.removeAll()
            pendingOnce.removeAll()
        }
        enabled = grant
        identity = anonymousId
        enqueue { [consent] in try await consent(grant, anonymousId) }
    }

    func capture(_ event: String, properties: [String: Any]) {
        guard enabled else { return }
        var props = AnalyticsRouter.withoutEmail(properties)
        let set = Self.values(props.removeValue(forKey: "$set") as? [String: Any] ?? [:])
        let once = Self.values(props.removeValue(forKey: "$set_once") as? [String: Any] ?? [:])
        if event == "$set" || event == "$set_once" {
            pending.merge(set) { _, latest in latest }
            pendingOnce.merge(once) { first, _ in first }
            return
        }
        guard !event.hasPrefix("$") else { return }
        let sessionId = props.removeValue(forKey: "$session_id") as? String
        let merged = pending.merging(set) { _, latest in latest }
        let mergedOnce = pendingOnce.merging(once) { first, _ in first }
        pending.removeAll()
        pendingOnce.removeAll()
        let values = Self.values(props)
        enqueue { [send] in try await send(event, values, sessionId, merged, mergedOnce) }
    }

    func flush() { enqueue { [flushClient] in try await flushClient() } }
    func waitForPendingOperations() async { await tail?.value }

    private func enqueue(_ operation: @escaping @MainActor () async throws -> Void) {
        let previous = tail
        tail = Task { @MainActor in
            await previous?.value
            do { try await operation() }
            catch { NSLog("[Analytics] UserCurrent operation failed: %@", String(describing: type(of: error))) }
        }
    }

    private static func values(_ properties: [String: Any]) -> [String: EventProperty] {
        guard JSONSerialization.isValidJSONObject(properties),
              let data = try? JSONSerialization.data(withJSONObject: properties),
              let values = try? JSONDecoder().decode([String: EventProperty].self, from: data) else { return [:] }
        return values
    }
}
