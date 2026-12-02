import Foundation

public enum AnalyticsProvider: String, CaseIterable, Sendable {
    case posthog, both, usercurrent

    public static var buildDefault: Self {
        #if DEBUG
        .both
        #else
        .posthog
        #endif
    }
}

@MainActor
protocol AnalyticsSink: AnyObject {
    func capture(_ event: String, properties: [String: Any])
}

@MainActor
final class AnalyticsRouter {
    var provider: AnalyticsProvider
    var enabled = true
    private let posthog: any AnalyticsSink
    private let usercurrent: any AnalyticsSink

    init(provider: AnalyticsProvider, posthog: any AnalyticsSink, usercurrent: any AnalyticsSink) {
        self.provider = provider
        self.posthog = posthog
        self.usercurrent = usercurrent
    }

    func captureOptOut() {
        guard enabled, provider != .usercurrent else { return }
        posthog.capture("mobile_analytics_opt_out", properties: [:])
    }

    func capture(_ event: String, properties: [String: Any] = [:]) {
        guard enabled else { return }
        if provider != .usercurrent { posthog.capture(event, properties: properties) }
        if provider != .posthog { usercurrent.capture(event, properties: Self.withoutEmail(properties)) }
    }
}

@MainActor
extension AnalyticsRouter {
    static func withoutEmail(_ properties: [String: Any]) -> [String: Any] {
        properties.reduce(into: [:]) { result, item in
            guard item.key.lowercased() != "email", item.key.lowercased() != "$email" else { return }
            result[item.key] = removingEmail(from: item.value)
        }
    }

    private static func removingEmail(from value: Any) -> Any {
        if let object = value as? [String: Any] { return withoutEmail(object) }
        if let array = value as? [Any] { return array.map(removingEmail) }
        return value
    }

}
