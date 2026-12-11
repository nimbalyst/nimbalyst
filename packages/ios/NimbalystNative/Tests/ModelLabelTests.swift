import XCTest
@testable import NimbalystNative

/// `ModelLabel` takes labels from what the desktop synced and falls back to a
/// generic prettifier, so a provider's new model or version needs no app
/// release. Also covers the model-catalog persistence behind the settings
/// freshness guard and the "+" menu's model choice.
final class ModelLabelTests: XCTestCase {

    private let catalog = ModelCatalog(
        models: [
            SyncedAvailableModel(id: "claude-code:opus", name: "Claude Agent · Opus 5.5", provider: "claude-code", shortName: "Opus 5.5"),
            SyncedAvailableModel(id: "openai:gpt-5.6-sol", name: "GPT-5.6 Sol", provider: "openai", shortName: "GPT-5.6 Sol"),
            SyncedAvailableModel(id: "openai-codex:gpt-6.2", name: "Codex GPT-6.2", provider: "openai-codex", shortName: nil),
        ],
        providers: [
            SyncedProviderInfo(id: "claude-code", label: "Claude Agent", kind: .agent, accent: .primary),
            SyncedProviderInfo(id: "openai", label: "OpenAI", kind: .chat, accent: .green),
            SyncedProviderInfo(id: "openai-codex", label: "OpenAI Codex", kind: .agent, accent: nil),
        ],
        modelLabels: [
            "claude-code:opus-4-6": "Opus 4.6",
            "claude-code:opus-1m": "Opus 5.5 (1M)",
        ]
    )

    private func label(_ provider: String?, _ model: String?, _ catalog: ModelCatalog? = nil) -> String? {
        ModelLabel.shortLabel(provider: provider, model: model, catalog: catalog ?? self.catalog)
    }

    // MARK: - Synced lookup

    func testSyncedShortNameWinsOverGenericFallback() {
        // An alias carries no version; only the desktop knows "opus" is 5.5.
        XCTAssertEqual(label("claude-code", "claude-code:opus"), "Opus 5.5")
        XCTAssertEqual(label("claude-code", "claude-code:opus", .empty), "Opus")
    }

    func testModelLabelsCoverModelsNotOffered() {
        XCTAssertEqual(label("claude-code", "claude-code:opus-4-6"), "Opus 4.6")
    }

    func testSessionModelWithOrWithoutProviderPrefix() {
        XCTAssertEqual(label("claude-code", "opus"), "Opus 5.5")
        XCTAssertEqual(label("claude-code", "opus-4-6"), "Opus 4.6")
        // Provider derived from the prefix when the session has none.
        XCTAssertEqual(label(nil, "claude-code:opus"), "Opus 5.5")
    }

    func testContextSuffixStrippedOnlyAfterExactMiss() {
        // Exact id first: a label the desktop sent for the 1M variant is used.
        XCTAssertEqual(label("claude-code", "claude-code:opus-1m"), "Opus 5.5 (1M)")
        // No exact entry: strip the suffix and look again.
        XCTAssertEqual(label("claude-code", "claude-code:opus-4-6-1m"), "Opus 4.6")
        XCTAssertEqual(label("claude-code", "claude-code:opus-200k"), "Opus 5.5")
    }

    func testAvailableModelWithoutShortNameFallsThrough() {
        XCTAssertEqual(label("openai-codex", "openai-codex:gpt-6.2"), "GPT-6.2")
    }

    func testExactFormsBeforeSuffixStrippedForms() {
        // Nil provider: the unique-tail match is tried again after stripping.
        let onlyOpus = ModelCatalog(models: [
            SyncedAvailableModel(id: "claude-code:opus", name: "Opus", provider: "claude-code", shortName: "Opus 5.5"),
        ])
        XCTAssertEqual(label(nil, "opus-200k", onlyOpus), "Opus 5.5")
        XCTAssertEqual(label(nil, "opus-1m", onlyOpus), "Opus 5.5")
        // An exact modelLabels entry beats a stripped available-model match.
        XCTAssertEqual(label("claude-code", "opus-1m"), "Opus 5.5 (1M)")
        XCTAssertEqual(label(nil, "opus-1m"), "Opus 5.5 (1M)")
    }

    func testNilProviderBareIdUsesUniqueCatalogMatch() {
        XCTAssertEqual(label(nil, "opus"), "Opus 5.5")
        XCTAssertEqual(label(nil, "opus-4-6"), "Opus 4.6")
        // Ambiguous across providers: no guess, generic fallback.
        var ambiguous = catalog
        ambiguous.models.append(SyncedAvailableModel(id: "claude-code-cli:opus", name: "CLI Opus", provider: "claude-code-cli", shortName: "Opus 9"))
        XCTAssertEqual(label(nil, "opus", ambiguous), "Opus")
    }

    // MARK: - Generic fallback

    func testGenericFallbackHandlesMultiDigitVersions() {
        XCTAssertEqual(label("claude-code", "claude-code:opus-5-10", .empty), "Opus 5.10")
        XCTAssertEqual(label("claude-code", "claude-code:opus-10-1", .empty), "Opus 10.1")
        XCTAssertEqual(label("claude-code", "claude-code:opus-5-10-1m", .empty), "Opus 5.10")
        XCTAssertEqual(label("claude", "claude:claude-sonnet-4-5-20250929", .empty), "Sonnet 4.5")
        XCTAssertEqual(label("claude", "claude:claude-opus-5", .empty), "Opus 5")
    }

    func testGenericFallbackGptCasing() {
        XCTAssertEqual(label("openai", "openai:gpt-5.6-sol", .empty), "GPT-5.6 Sol")
        XCTAssertEqual(label("openai", "openai:gpt-5-mini", .empty), "GPT-5 Mini")
        XCTAssertEqual(label("openai", "openai:gpt-6.10", .empty), "GPT-6.10")
    }

    // MARK: - Provider fallback

    func testProviderWithoutModelUsesSyncedLabelThenRawId() {
        XCTAssertEqual(label("claude-code", nil), "Claude Agent")
        XCTAssertEqual(label("claude-code", ""), "Claude Agent")
        XCTAssertEqual(label("claude-code", "claude-code:"), "Claude Agent")
        XCTAssertEqual(label("claude-code", nil, .empty), "claude-code")
    }

    func testUnknownProviderStillGetsABadge() {
        XCTAssertEqual(label("some-future-provider", nil), "some-future-provider")
        XCTAssertEqual(label("some-future-provider", "some-future-provider:nova-2"), "Nova 2")
        XCTAssertNil(label(nil, nil))
        XCTAssertNil(label("", ""))
    }

    func testAccentFromSyncedProviderElseNeutral() {
        XCTAssertEqual(catalog.accent(forProvider: "openai"), .green)
        XCTAssertEqual(catalog.accent(forProvider: "openai-codex"), .neutral)
        XCTAssertEqual(catalog.accent(forProvider: "unknown"), .neutral)
        XCTAssertEqual(catalog.accent(forProvider: nil), .neutral)
    }

    // MARK: - Picker grouping

    func testPickerGroupsUseSyncedKindAndUnknownProvidersGoToChat() {
        var withUnknown = catalog
        withUnknown.models.append(SyncedAvailableModel(id: "grok:grok-5", name: "Grok 5", provider: "grok"))
        let groups = withUnknown.pickerGroups()
        XCTAssertEqual(groups.agents.map(\.providerId), ["claude-code", "openai-codex"])
        XCTAssertEqual(groups.agents.map(\.label), ["Claude Agent", "OpenAI Codex"])
        XCTAssertEqual(groups.chat.map(\.providerId), ["openai", "grok"])
        XCTAssertEqual(groups.chat.last?.label, "grok")
    }

    func testUnknownKindAndAccentDecode() throws {
        let json = #"[{"id":"x","label":"X","kind":"workflow","accent":"teal"}]"#
        let decoded = try JSONDecoder().decode([SyncedProviderInfo].self, from: Data(json.utf8))
        XCTAssertEqual(decoded.first?.kind.rawValue, "workflow")
        let catalog = ModelCatalog(models: [SyncedAvailableModel(id: "x:m", name: "M", provider: "x")], providers: decoded)
        XCTAssertEqual(catalog.accent(forProvider: "x").rawValue, "teal")
        XCTAssertEqual(catalog.pickerGroups().chat.map(\.providerId), ["x"])
    }

    // MARK: - Catalog persistence behind the freshness guard

    func testStaleBroadcastDoesNotReplaceNewerProvidersOrModelLabels() throws {
        let crypto = CryptoManager(seed: "model-label-tests", userId: "user-1")
        let versions = AppliedSettingsVersionStore(defaults: UserDefaults(suiteName: "versions-\(UUID().uuidString)")!)
        let defaults = UserDefaults(suiteName: "catalog-\(UUID().uuidString)")!

        func broadcast(version: Int, timestamp: Int, providerLabel: String, opusLabel: String) throws -> Data {
            let settings: [String: Any] = [
                "version": version,
                "providers": [["id": "claude-code", "label": providerLabel, "kind": "agent"]],
                "modelLabels": ["claude-code:opus-4-6": opusLabel],
            ]
            let plaintext = String(decoding: try JSONSerialization.data(withJSONObject: settings), as: UTF8.self)
            let encrypted = try crypto.encrypt(plaintext: plaintext)
            return try JSONSerialization.data(withJSONObject: [
                "type": "settingsSyncBroadcast",
                "settings": [
                    "encryptedSettings": encrypted.encrypted, "settingsIv": encrypted.iv,
                    "deviceId": "desktop-1", "timestamp": timestamp, "version": version,
                ],
            ])
        }

        let newer = SettingsSyncApplier.receive(
            try broadcast(version: 5, timestamp: 2_000, providerLabel: "Claude Agent", opusLabel: "Opus 4.6"),
            crypto: crypto, versions: versions, defaults: defaults)
        XCTAssertNoThrow(try newer.get())

        let stale = SettingsSyncApplier.receive(
            try broadcast(version: 9, timestamp: 1_000, providerLabel: "Replayed", opusLabel: "Replayed"),
            crypto: crypto, versions: versions, defaults: defaults)
        guard case .failure(.stale) = stale else { return XCTFail("an older broadcast must be rejected as stale") }

        let stored = ModelPreferences.loadCatalog(defaults: defaults)
        XCTAssertEqual(stored.providers.map(\.label), ["Claude Agent"])
        XCTAssertEqual(stored.modelLabels, ["claude-code:opus-4-6": "Opus 4.6"])
    }

    func testDefaultModelAndModelListPersistIndependently() throws {
        let defaults = UserDefaults(suiteName: "catalog-fields-\(UUID().uuidString)")!
        func settings(_ json: String) throws -> SyncedSettings {
            try JSONDecoder().decode(SyncedSettings.self, from: Data(json.utf8))
        }
        let model = #"{"id":"claude-code:opus","name":"Opus","provider":"claude-code"}"#

        try ModelPreferences.saveSyncedCatalog(from: settings(#"{"version":1,"availableModels":[\#(model)],"defaultModel":"claude-code:opus"}"#), defaults: defaults)
        // Models present, default omitted: the stored default stays.
        try ModelPreferences.saveSyncedCatalog(from: settings(#"{"version":2,"availableModels":[\#(model)]}"#), defaults: defaults)
        XCTAssertEqual(ModelPreferences.loadDefaultModel(defaults: defaults), "claude-code:opus")
        // Default only: it is stored, and the model list stays.
        try ModelPreferences.saveSyncedCatalog(from: settings(#"{"version":3,"defaultModel":"openai:gpt-5.6-sol"}"#), defaults: defaults)
        XCTAssertEqual(ModelPreferences.loadDefaultModel(defaults: defaults), "openai:gpt-5.6-sol")
        XCTAssertEqual(ModelPreferences.loadAvailableModels(defaults: defaults).map(\.id), ["claude-code:opus"])
    }

    // MARK: - "+" menu model choice

    func testModelPickedWithModelEntryIsWhatTheNextPlainCreateSends() {
        let defaults = UserDefaults(suiteName: "new-session-\(UUID().uuidString)")!
        let choice = NewSessionModelChoice(defaults: defaults)
        let available = catalog.models

        XCTAssertEqual(choice.currentModel(available: available, desktopDefault: "claude-code:opus"), "claude-code:opus")
        XCTAssertEqual(choice.pick("openai:gpt-5.6-sol"), "openai:gpt-5.6-sol")
        XCTAssertEqual(choice.currentModel(available: available, desktopDefault: "claude-code:opus"), "openai:gpt-5.6-sol")

        // A picked model the desktop stops offering no longer wins.
        XCTAssertEqual(choice.currentModel(available: [available[0]], desktopDefault: "claude-code:opus"), "claude-code:opus")
        XCTAssertNil(choice.currentModel(available: [], desktopDefault: "claude-code:opus"))
        XCTAssertFalse(NewSessionModelChoice.offersModelPicker(available: []))
    }

    func testCreateSendsTheCatalogProviderForAnUnprefixedModel() {
        let available = [SyncedAvailableModel(id: "m1", name: "M1", provider: "acme-agent")]
        XCTAssertEqual(NewSessionModelChoice.provider(for: "m1", available: available), "acme-agent")
        // Not in the catalog: fall back to the id prefix.
        XCTAssertEqual(NewSessionModelChoice.provider(for: "openai:gpt-5.6-sol", available: available), "openai")
        XCTAssertNil(NewSessionModelChoice.provider(for: nil, available: available))
    }

    func testPickedModelRemovedByLaterCatalogIsNotSent() {
        let defaults = UserDefaults(suiteName: "new-session-removed-\(UUID().uuidString)")!
        let choice = NewSessionModelChoice(defaults: defaults)
        let opus = catalog.models[0], gpt = catalog.models[1], codex = catalog.models[2]

        choice.pick(gpt.id)
        XCTAssertEqual(choice.currentModel(available: [opus, gpt], desktopDefault: opus.id), gpt.id)
        // Desktop stops offering the picked model: desktop default, else first offered.
        XCTAssertEqual(choice.currentModel(available: [opus, codex], desktopDefault: opus.id), opus.id)
        XCTAssertEqual(choice.currentModel(available: [codex, opus], desktopDefault: "gone"), codex.id)
        // Explicitly empty list: nothing is sent; the desktop picks its default.
        XCTAssertNil(choice.currentModel(available: [], desktopDefault: opus.id))
        // Offered again later: the pick is still the current model.
        XCTAssertEqual(choice.currentModel(available: [opus, gpt], desktopDefault: opus.id), gpt.id)
    }
}
