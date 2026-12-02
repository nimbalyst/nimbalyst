import Foundation
import PostHog

/// Routes mobile analytics according to the build default or local provider override.
///
/// Privacy approach:
/// - Anonymous distinctId (or shared with desktop via QR pairing)
/// - Minimal event data (no session content, project names, or file paths)
/// - Opt-out support
/// - Email only set if user authenticates via Stytch
@MainActor
public final class AnalyticsManager: Sendable {
    public static let shared = AnalyticsManager()

    private static let posthogKey = "phc_s3lQIILexwlGHvxrMBqti355xUgkRocjMXW4LjV0ATw"
    private static let posthogHost = "https://us.i.posthog.com"
    private static let analyticsEnabledKey = "analytics_enabled"

    private let defaults: UserDefaults
    private let posthog: any PostHogAnalyticsSink
    private let readIdentity: () -> String?
    private let writeIdentity: (String) -> Void
    private let deleteIdentity: () -> Void
    private let makeUserCurrent: () -> UserCurrentSink
    private let hasUserCurrentState: () -> Bool

    private var initialized = false
    private var posthogInitialized = false
    private var distinctId = ""
    private var mobileId: String {
        if let id = defaults.string(forKey: "analytics_mobile_id") { return id }
        let existing = readIdentity()
        let id = existing?.hasPrefix("nimbalyst_mobile_") == true ? existing! : "nimbalyst_mobile_\(UUID().uuidString.lowercased())"
        defaults.set(id, forKey: "analytics_mobile_id")
        return id
    }
    private var usercurrent: UserCurrentSink?
    private lazy var router = AnalyticsRouter(provider: provider, posthog: posthog, usercurrent: DeferredSink { [weak self] event, properties in
        self?.usercurrent?.capture(event, properties: properties)
    })
    public static let providerOverrideKey = "analytics_provider"
    public var provider: AnalyticsProvider {
        defaults.string(forKey: Self.providerOverrideKey).flatMap(AnalyticsProvider.init(rawValue:)) ?? .buildDefault
    }

    public func setProviderOverride(_ provider: AnalyticsProvider?) {
        if let provider { defaults.set(provider.rawValue, forKey: Self.providerOverrideKey) }
        else { defaults.removeObject(forKey: Self.providerOverrideKey) }
        guard initialized else { return }
        router.provider = self.provider
        configureProviders()
    }

    private func configureProviders() {
        if provider != .usercurrent {
            if !posthogInitialized { setupPostHog() }
            posthog.identify(distinctId)
            if isEnabled { posthog.optIn() } else { posthog.optOut() }
        } else if posthogInitialized {
            posthog.optOut()
        }
        // Apply denial even in PostHog-only mode so a queue from an earlier
        // UserCurrent launch cannot survive an opt-out and replay on re-enable.
        if usercurrent == nil && (provider != .posthog || hasUserCurrentState()) {
            usercurrent = makeUserCurrent()
        }
        usercurrent?.setUsageConsent(isEnabled && provider != .posthog, anonymousId: distinctId)
    }

    public func flush() {
        if provider != .usercurrent && posthogInitialized { posthog.flush() }
        usercurrent?.flush()
    }

    /// Whether analytics is currently enabled.
    public private(set) var isEnabled: Bool = true

    private convenience init() {
        self.init(defaults: .standard, posthog: PostHogSink(),
                  readIdentity: { KeychainManager.getAnalyticsId() },
                  writeIdentity: { try? KeychainManager.storeAnalyticsId($0) },
                  deleteIdentity: { KeychainManager.deleteAnalyticsId() },
                  makeUserCurrent: { UserCurrentSink() }, hasUserCurrentState: { UserCurrentSink.hasStoredUsageState() })
    }

    init(defaults: UserDefaults, posthog: any PostHogAnalyticsSink,
         readIdentity: @escaping () -> String?, writeIdentity: @escaping (String) -> Void,
         deleteIdentity: @escaping () -> Void, makeUserCurrent: @escaping () -> UserCurrentSink,
         hasUserCurrentState: @escaping () -> Bool) {
        self.defaults = defaults
        self.posthog = posthog
        self.readIdentity = readIdentity
        self.writeIdentity = writeIdentity
        self.deleteIdentity = deleteIdentity
        self.makeUserCurrent = makeUserCurrent
        self.hasUserCurrentState = hasUserCurrentState
    }

    /// Initialize the selected providers with the persisted consent setting.
    /// Called from AppState.init() on app launch.
    public func initialize() {
        guard !initialized else { return }

        // Load or generate distinct ID
        var distinctId = readIdentity()
        if distinctId == nil {
            let newId = mobileId
            writeIdentity(newId)
            distinctId = newId
        }

        _ = mobileId // Preserve the mobile identity before a later pairing replaces it.

        // Load opt-out preference
        isEnabled = defaults.object(forKey: Self.analyticsEnabledKey) as? Bool ?? true

        self.distinctId = distinctId ?? "nimbalyst_mobile_\(UUID().uuidString.lowercased())"
        router.enabled = isEnabled
        configureProviders()
        initialized = true
        #if DEBUG
        capture("$set", properties: ["$set_once": ["is_dev_user": true]])
        #endif
    }

    private func setupPostHog() {
        posthog.setup(apiKey: Self.posthogKey, host: Self.posthogHost)
        posthogInitialized = true
    }

    /// Called after QR pairing to adopt desktop's analytics ID.
    /// This links mobile and desktop events to the same user in PostHog.
    ///
    /// Uses alias() to merge the mobile person with the desktop person,
    /// then identify() to switch future events to the desktop's distinct_id.
    /// Without alias(), PostHog won't merge two already-identified users.
    public func setDistinctIdFromPairing(_ analyticsId: String?) {
        guard let analyticsId, !analyticsId.isEmpty else { return }

        if initialized && provider != .usercurrent {
            // Alias merges the current mobile identity with the desktop identity
            posthog.alias(analyticsId)
        }

        writeIdentity(analyticsId)
        distinctId = analyticsId
        if initialized {
            if provider != .usercurrent { posthog.identify(analyticsId) }
            usercurrent?.setUsageConsent(isEnabled && provider != .posthog, anonymousId: analyticsId)
        }
    }

    /// Called after Stytch login to set email on PostHog profile.
    /// This provides secondary correlation between devices.
    public func setEmail(_ email: String) {
        guard !email.isEmpty, initialized else { return }
        capture("$set", properties: ["$set": ["email": email]])
    }

    /// Capture an analytics event.
    public func capture(_ event: String, properties: [String: Any]? = nil) {
        guard initialized, isEnabled else { return }
        router.capture(event, properties: properties ?? [:])
    }

    /// Opt out of analytics tracking.
    public func optOut() {
        // Send opt-out event before disabling
        if initialized && isEnabled && provider != .usercurrent {
            router.captureOptOut()
            posthog.optOut()
        }
        router.enabled = false
        usercurrent?.setUsageConsent(false, anonymousId: distinctId)
        isEnabled = false
        defaults.set(false, forKey: Self.analyticsEnabledKey)
    }

    /// Opt back in to analytics tracking.
    public func optIn() {
        if provider != .usercurrent && posthogInitialized { posthog.optIn() }
        isEnabled = true
        router.enabled = true
        usercurrent?.setUsageConsent(provider != .posthog, anonymousId: distinctId)
        defaults.set(true, forKey: Self.analyticsEnabledKey)
    }

    /// Reset analytics state (called on unpair).
    public func reset() {
        if provider != .usercurrent && posthogInitialized { posthog.reset() }
        deleteIdentity()
        defaults.removeObject(forKey: "analytics_mobile_id")
        // The old mobile id was aliased to the desktop person. Never reuse it.
        // Match the original lifecycle: captures resume at the next initialize().
        usercurrent?.setUsageConsent(false, anonymousId: distinctId)
        distinctId = ""
        initialized = false
    }
}

@MainActor
protocol PostHogAnalyticsSink: AnalyticsSink {
    func setup(apiKey: String, host: String)
    func identify(_ id: String)
    func alias(_ id: String)
    func optIn()
    func optOut()
    func reset()
    func flush()
}

@MainActor
private final class PostHogSink: PostHogAnalyticsSink {
    func setup(apiKey: String, host: String) {
        let config = PostHogConfig(apiKey: apiKey, host: host)
        config.captureScreenViews = false
        config.captureApplicationLifecycleEvents = false
        config.preloadFeatureFlags = false
        PostHogSDK.shared.setup(config)
    }
    func identify(_ id: String) { PostHogSDK.shared.identify(id) }
    func alias(_ id: String) { PostHogSDK.shared.alias(id) }
    func optIn() { PostHogSDK.shared.optIn() }
    func optOut() { PostHogSDK.shared.optOut() }
    func reset() { PostHogSDK.shared.reset() }
    func flush() { PostHogSDK.shared.flush() }
    func capture(_ event: String, properties: [String: Any]) {
        PostHogSDK.shared.capture(event, properties: properties)
    }
}

@MainActor
private final class DeferredSink: AnalyticsSink {
    let send: (String, [String: Any]) -> Void
    init(_ send: @escaping (String, [String: Any]) -> Void) { self.send = send }
    func capture(_ event: String, properties: [String: Any]) { send(event, properties) }
}
