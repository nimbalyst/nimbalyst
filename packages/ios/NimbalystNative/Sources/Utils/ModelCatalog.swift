import SwiftUI

/// The model and provider labels the desktop last synced. One catalog, replaced
/// by the freshest settings broadcast from any desktop (last desktop wins).
public struct ModelCatalog: Equatable, Sendable {
    public var models: [SyncedAvailableModel]
    public var providers: [SyncedProviderInfo]
    public var modelLabels: [String: String]

    public init(
        models: [SyncedAvailableModel] = [],
        providers: [SyncedProviderInfo] = [],
        modelLabels: [String: String] = [:]
    ) {
        self.models = models
        self.providers = providers
        self.modelLabels = modelLabels
    }

    public static let empty = ModelCatalog()

    public func provider(_ id: String?) -> SyncedProviderInfo? {
        guard let id, !id.isEmpty else { return nil }
        return providers.first { $0.id == id }
    }

    /// Synced provider label, else the raw id.
    public func providerLabel(_ id: String) -> String {
        provider(id)?.label ?? id
    }

    /// Accent token for a provider's badge; neutral when unknown.
    public func accent(forProvider id: String?) -> SyncedProviderInfo.Accent {
        provider(id)?.accent ?? .neutral
    }

    // MARK: - Picker grouping

    public struct ProviderGroup: Equatable, Sendable {
        public let providerId: String
        public let label: String
        public let models: [SyncedAvailableModel]
    }

    /// Picker sections. A provider the desktop calls `agent` goes under Agents;
    /// everything else, including a provider missing from the synced list,
    /// goes under Chat. Synced providers keep the desktop's order; unknown ones
    /// follow, sorted by id.
    public func pickerGroups() -> (agents: [ProviderGroup], chat: [ProviderGroup]) {
        let byProvider = Dictionary(grouping: models, by: \.provider)
        let known = providers.map(\.id).filter { byProvider[$0] != nil }
        let unknown = byProvider.keys.filter { id in !providers.contains { $0.id == id } }.sorted()
        var agents: [ProviderGroup] = []
        var chat: [ProviderGroup] = []
        for id in known + unknown {
            let group = ProviderGroup(providerId: id, label: providerLabel(id), models: byProvider[id] ?? [])
            if provider(id)?.kind == .agent { agents.append(group) } else { chat.append(group) }
        }
        return (agents, chat)
    }
}

private struct ModelCatalogKey: EnvironmentKey {
    static let defaultValue = ModelCatalog.empty
}

extension EnvironmentValues {
    /// Injected from `AppState` by the session list and detail views so rows
    /// relabel when a settings broadcast lands without observing all of AppState.
    public var modelCatalog: ModelCatalog {
        get { self[ModelCatalogKey.self] }
        set { self[ModelCatalogKey.self] = newValue }
    }
}

/// Which model the "+" menu's session entries create with.
///
/// "New Session" sends the current model. "New Session with Model…" sends the
/// picked model and makes it current (written as last used), so the next plain
/// "New Session" uses it too.
public struct NewSessionModelChoice {
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    /// The model a plain "New Session" sends. Nil when nothing is synced; the
    /// desktop then picks its default.
    public func currentModel(available: [SyncedAvailableModel], desktopDefault: String?) -> String? {
        ModelPreferences.resolveModel(available: available, desktopDefault: desktopDefault, defaults: defaults)
    }

    /// Records a model picked through "with Model…" and returns the model the
    /// session is created in.
    @discardableResult
    public func pick(_ modelId: String) -> String {
        ModelPreferences.saveLastUsedModel(modelId, defaults: defaults)
        return modelId
    }

    /// The provider a create request sends with `modelId`: the synced catalog
    /// entry's provider, else the id's `provider:` prefix when the model is not
    /// in the catalog.
    public static func provider(for modelId: String?, available: [SyncedAvailableModel]) -> String? {
        guard let modelId else { return nil }
        if let entry = available.first(where: { $0.id == modelId }) { return entry.provider }
        return ModelPreferences.providerFromModelId(modelId)
    }

    /// "New Session with Model…" only appears when there is something to pick.
    public static func offersModelPicker(available: [SyncedAvailableModel]) -> Bool {
        !available.isEmpty
    }
}
