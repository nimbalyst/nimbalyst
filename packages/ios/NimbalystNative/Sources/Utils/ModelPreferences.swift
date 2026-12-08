import Foundation

/// Manages the user's AI model selection preferences.
/// Persists the last-used model in UserDefaults and resolves which model to use
/// based on availability, falling back to the desktop default.
public enum ModelPreferences {
    private static let lastUsedModelKey = "lastUsedModelId"
    private static let availableModelsKey = "syncedAvailableModels"
    private static let defaultModelKey = "syncedDefaultModel"

    private static let providersKey = "syncedProviders"
    private static let modelLabelsKey = "syncedModelLabels"

    public static func saveLastUsedModel(_ modelId: String, defaults: UserDefaults = .standard) {
        defaults.set(modelId, forKey: lastUsedModelKey)
    }

    public static func lastUsedModel(defaults: UserDefaults = .standard) -> String? {
        defaults.string(forKey: lastUsedModelKey)
    }

    /// Persist every model-catalog field a settings broadcast carries. Each
    /// field is independent: present replaces, omitted keeps what was stored.
    /// Callers must have already rejected stale broadcasts.
    public static func saveSyncedCatalog(from settings: SyncedSettings, defaults: UserDefaults = .standard) {
        if let models = settings.availableModels, let data = try? JSONEncoder().encode(models) {
            defaults.set(data, forKey: availableModelsKey)
        }
        if let defaultModel = settings.defaultModel {
            defaults.set(defaultModel, forKey: defaultModelKey)
        }
        if let providers = settings.providers, let data = try? JSONEncoder().encode(providers) {
            defaults.set(data, forKey: providersKey)
        }
        if let labels = settings.modelLabels {
            defaults.set(labels, forKey: modelLabelsKey)
        }
    }

    /// Load persisted available models (from last desktop sync).
    public static func loadAvailableModels(defaults: UserDefaults = .standard) -> [SyncedAvailableModel] {
        guard let data = defaults.data(forKey: availableModelsKey),
              let models = try? JSONDecoder().decode([SyncedAvailableModel].self, from: data) else {
            return []
        }
        return models
    }

    public static func loadProviders(defaults: UserDefaults = .standard) -> [SyncedProviderInfo] {
        guard let data = defaults.data(forKey: providersKey),
              let providers = try? JSONDecoder().decode([SyncedProviderInfo].self, from: data) else {
            return []
        }
        return providers
    }

    public static func loadModelLabels(defaults: UserDefaults = .standard) -> [String: String] {
        (defaults.dictionary(forKey: modelLabelsKey) as? [String: String]) ?? [:]
    }

    public static func loadCatalog(defaults: UserDefaults = .standard) -> ModelCatalog {
        ModelCatalog(
            models: loadAvailableModels(defaults: defaults),
            providers: loadProviders(defaults: defaults),
            modelLabels: loadModelLabels(defaults: defaults)
        )
    }

    /// Load persisted desktop default model.
    public static func loadDefaultModel(defaults: UserDefaults = .standard) -> String? {
        defaults.string(forKey: defaultModelKey)
    }

    /// Resolve which model to use for new sessions.
    /// Priority: last-used (if still available) > desktop default (if available) > first available.
    public static func resolveModel(
        available: [SyncedAvailableModel],
        desktopDefault: String?,
        defaults: UserDefaults = .standard
    ) -> String? {
        // 1. Last used model, if it's still in the available list
        if let lastUsed = lastUsedModel(defaults: defaults),
           available.contains(where: { $0.id == lastUsed }) {
            return lastUsed
        }
        // 2. Desktop default, if it's in the available list
        if let defaultModel = desktopDefault,
           available.contains(where: { $0.id == defaultModel }) {
            return defaultModel
        }
        // 3. First available model
        return available.first?.id
    }

    /// Extract the provider prefix from a model ID (e.g., "claude-code:opus" -> "claude-code").
    public static func providerFromModelId(_ modelId: String?) -> String? {
        guard let id = modelId else { return nil }
        let parts = id.split(separator: ":", maxSplits: 1)
        return parts.first.map(String.init)
    }
}
