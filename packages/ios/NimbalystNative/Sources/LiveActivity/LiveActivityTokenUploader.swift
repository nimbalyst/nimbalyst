import Foundation
import os
#if canImport(UIKit)
import UIKit
#endif

/// Delivers Live Activity tokens over HTTP when the index socket is closed.
///
/// ActivityKit wakes the app in the background to hand over the update token of
/// a card the server just started. The index socket is closed then, and is not
/// reopened outside the foreground, so a socket-only send never arrived: the
/// server, never told the card exists, re-sent the start and stacked up to
/// three cards on the Lock Screen (NIM-7836). This posts the same message the
/// socket carries to `/api/live-activity/token`, inside a background task.
@MainActor
public final class LiveActivityTokenUploader {
    typealias Perform = (URLRequest) async throws -> (Data, HTTPURLResponse)

    public static let shared = LiveActivityTokenUploader(
        serverUrl: { KeychainManager.getServerUrl() },
        jwt: { KeychainManager.getSessionJwt() },
        refresh: {
            guard let serverUrl = KeychainManager.getServerUrl() else { return false }
            return await AuthManager().refreshSession(serverUrl: serverUrl) == .success
        },
        perform: { request in
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            return (data, http)
        }
    )

    private let logger = Logger(subsystem: "com.nimbalyst.app", category: "LiveActivityUpload")
    private let serverUrl: () -> String?
    private let jwt: () -> String?
    private let refresh: () async -> Bool
    private let perform: Perform

    init(
        serverUrl: @escaping () -> String?,
        jwt: @escaping () -> String?,
        refresh: @escaping () async -> Bool,
        perform: @escaping Perform
    ) {
        self.serverUrl = serverUrl
        self.jwt = jwt
        self.refresh = refresh
        self.perform = perform
    }

    /// Wire ActivityKit token callbacks straight to HTTP when no `SyncManager`
    /// has claimed them. A background launch by push-to-start may never build
    /// the SwiftUI scene that creates one, and the token arrives only once.
    /// A `SyncManager` created later replaces these callbacks with its own.
    public static func installFallbackForwardingIfUnclaimed() {
        let controller = FleetActivityController.shared
        guard controller.onTokenReceived == nil else { return }
        controller.onTokenReceived = { token, kind in
            Task { @MainActor in
                _ = await LiveActivityTokenUploader.shared.register(
                    token: token, kind: kind, deviceId: WebSocketClient.deviceId)
            }
        }
        controller.onTokenInvalidated = { kind, token in
            Task { @MainActor in
                _ = await LiveActivityTokenUploader.shared.unregister(
                    kind: kind, token: token, deviceId: WebSocketClient.deviceId)
            }
        }
        controller.start()
    }

    @discardableResult
    func register(token: String, kind: LiveActivityTokenKind, deviceId: String) async -> Bool {
        let message = RegisterLiveActivityTokenMessage(
            token: token, kind: kind.rawValue, deviceId: deviceId,
            platform: "ios", environment: "production")
        return await post(op: "register", message: message, label: "register \(kind.rawValue)")
    }

    @discardableResult
    func unregister(kind: LiveActivityTokenKind?, token: String?, deviceId: String) async -> Bool {
        let message = UnregisterLiveActivityTokenMessage(deviceId: deviceId, kind: kind?.rawValue, token: token)
        return await post(op: "unregister", message: message, label: "unregister \(kind?.rawValue ?? "all")")
    }

    private func post<Message: Encodable>(op: String, message: Message, label: String) async -> Bool {
        guard let encoded = try? JSONEncoder().encode(message),
              var body = (try? JSONSerialization.jsonObject(with: encoded)) as? [String: Any],
              let url = endpoint() else {
            logger.warning("Live Activity \(label, privacy: .public) over HTTP skipped: no server or encoding")
            return false
        }
        body["op"] = op
        guard let data = try? JSONSerialization.data(withJSONObject: body) else { return false }

        let finish = Self.beginBackgroundTask(named: "LiveActivityToken")
        defer { finish() }
        // One refresh at most: a JWT that expired while the phone was locked is
        // the expected case; a second 401 means the session itself is gone.
        for attempt in 0..<2 {
            guard let token = jwt() else { break }
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.httpBody = data
            do {
                let (_, response) = try await perform(request)
                if (200..<300).contains(response.statusCode) {
                    logger.info("Live Activity \(label, privacy: .public) delivered over HTTP")
                    return true
                }
                logger.warning("Live Activity \(label, privacy: .public) over HTTP failed: status=\(response.statusCode)")
                guard response.statusCode == 401, attempt == 0, await refresh() else { return false }
            } catch {
                logger.warning("Live Activity \(label, privacy: .public) over HTTP failed: \(error.localizedDescription, privacy: .public)")
                return false
            }
        }
        return false
    }

    private func endpoint() -> URL? {
        guard let serverUrl = serverUrl() else { return nil }
        let base = serverUrl
            .replacingOccurrences(of: "wss://", with: "https://")
            .replacingOccurrences(of: "ws://", with: "http://")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return URL(string: "\(base)/api/live-activity/token")
    }

    /// Ask iOS for time to finish the request after a background wake. Returns
    /// the closure that ends the task; a no-op where UIKit is absent (tests).
    private static func beginBackgroundTask(named name: String) -> () -> Void {
        #if canImport(UIKit) && !os(watchOS)
        var id = UIBackgroundTaskIdentifier.invalid
        id = UIApplication.shared.beginBackgroundTask(withName: name) {
            UIApplication.shared.endBackgroundTask(id)
            id = .invalid
        }
        return {
            guard id != .invalid else { return }
            UIApplication.shared.endBackgroundTask(id)
            id = .invalid
        }
        #else
        return {}
        #endif
    }
}
