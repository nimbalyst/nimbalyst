import Foundation

/// Short badge labels for a session's `(provider, model)`.
///
/// The desktop owns labels and syncs them (`SyncedAvailableModel.shortName`,
/// `SyncedSettings.modelLabels`, `SyncedSettings.providers`), so a provider's
/// new model or version labels correctly with no app release. There are no
/// per-model tables here: when the synced data does not know a model, a
/// generic prettifier derives a label from the id.
public enum ModelLabel {

    /// Lookup order:
    /// 1. Synced `shortName` of the matching available model, else
    ///    `modelLabels[id]`; exact id first, then with a trailing context-window
    ///    suffix (`-1m`, `-200k`) stripped. The model may be stored with or
    ///    without its `provider:` prefix.
    /// 2. Generic fallback from the id.
    /// 3. Synced provider label, then the raw provider id.
    ///
    /// Returns nil only when there is neither a provider nor a model.
    public static func shortLabel(provider: String?, model: String?, catalog: ModelCatalog) -> String? {
        let rawModel = model?.trimmingCharacters(in: .whitespaces) ?? ""
        let providerId = nonEmpty(provider) ?? prefix(of: rawModel)

        if !rawModel.isEmpty {
            if let synced = syncedLabel(providerId: providerId, model: rawModel, catalog: catalog) {
                return synced
            }
            if let generic = genericLabel(rawModel) {
                return generic
            }
        }
        guard let providerId else { return nil }
        return catalog.providerLabel(providerId)
    }

    // MARK: - Synced lookup

    /// All exact forms first; only when none matches, the same forms of the id
    /// with a trailing context-window suffix stripped.
    private static func syncedLabel(providerId: String?, model: String, catalog: ModelCatalog) -> String? {
        let exact = lookupForms(providerId: providerId, model: model, catalog: catalog)
        let stripped = lookupForms(providerId: providerId, model: stripContextSuffix(model), catalog: catalog)
            .filter { !exact.contains($0) }
        for id in exact + stripped {
            if let name = nonEmpty(catalog.models.first(where: { $0.id == id })?.shortName) {
                return name
            }
            if let name = nonEmpty(catalog.modelLabels[id]) {
                return name
            }
        }
        return nil
    }

    /// The ids a session model may be stored under: as stored, plus the bare
    /// id when prefixed, the prefixed id when bare, or, with no provider, the
    /// one catalog id whose tail matches.
    private static func lookupForms(providerId: String?, model: String, catalog: ModelCatalog) -> [String] {
        if model.contains(":") {
            return [model, bare(model)]
        }
        if let providerId {
            return ["\(providerId):\(model)", model]
        }
        if let match = uniqueCatalogId(bareId: model, catalog: catalog) {
            return [match, model]
        }
        return [model]
    }

    /// The one catalog id (available model or `modelLabels` key) whose
    /// id-without-prefix equals `bareId`, or nil when none or several match.
    private static func uniqueCatalogId(bareId: String, catalog: ModelCatalog) -> String? {
        let all = Set(catalog.models.map(\.id) + catalog.modelLabels.keys)
        let matches = all.filter { $0.contains(":") && bare($0) == bareId }
        return matches.count == 1 ? matches.first : nil
    }

    // MARK: - Generic fallback

    /// Derives a label from the id alone: "claude-code:opus-5-10" -> "Opus 5.10",
    /// "gpt-5.6-sol" -> "GPT-5.6 Sol", "claude-sonnet-4-5-20250929" -> "Sonnet 4.5".
    /// Aliases such as "opus" carry no version and stay "Opus" until the desktop
    /// syncs a label.
    static func genericLabel(_ model: String) -> String? {
        var id = stripContextSuffix(bare(model).lowercased())
        id = id.replacingOccurrences(of: "-[0-9]{8}$", with: "", options: .regularExpression)
        id = id.replacingOccurrences(of: "^claude-", with: "", options: .regularExpression)
        guard !id.isEmpty else { return nil }

        if id.hasPrefix("gpt-") {
            let words = prettyTokens(String(id.dropFirst(4)))
            guard let version = words.first else { return "GPT" }
            return (["GPT-\(version)"] + words.dropFirst()).joined(separator: " ")
        }
        let words = prettyTokens(id)
        return words.isEmpty ? nil : words.joined(separator: " ")
    }

    /// Splits on "-", joins adjacent integer tokens into one dotted version
    /// ("5", "10" -> "5.10"), and capitalizes words.
    private static func prettyTokens(_ id: String) -> [String] {
        var out: [String] = []
        var previousWasBareInteger = false
        for token in id.split(separator: "-").map(String.init) where !token.isEmpty {
            let isInteger = token.allSatisfy(\.isNumber)
            if isInteger, previousWasBareInteger, let last = out.popLast() {
                out.append("\(last).\(token)")
                previousWasBareInteger = false
                continue
            }
            if isInteger || token.first?.isNumber == true {
                out.append(token)
            } else {
                out.append(token.prefix(1).uppercased() + token.dropFirst())
            }
            previousWasBareInteger = isInteger
        }
        return out
    }

    // MARK: - Helpers

    private static func stripContextSuffix(_ id: String) -> String {
        id.replacingOccurrences(of: "-(?:1m|200k)$", with: "", options: [.regularExpression, .caseInsensitive])
    }

    private static func bare(_ model: String) -> String {
        guard let colon = model.firstIndex(of: ":") else { return model }
        return String(model[model.index(after: colon)...])
    }

    private static func prefix(of model: String) -> String? {
        guard let colon = model.firstIndex(of: ":") else { return nil }
        return nonEmpty(String(model[..<colon]))
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let value, !value.isEmpty else { return nil }
        return value
    }
}
