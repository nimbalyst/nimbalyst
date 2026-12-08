package com.nimbalyst.app.ui.components

import com.nimbalyst.app.sync.ModelCatalog
import com.nimbalyst.app.sync.SyncedAvailableModel

/**
 * Short-form display labels for a session's (provider, model). The desktop owns the
 * labels and syncs them in [ModelCatalog], so a new model or version needs no app
 * release. Mirrors iOS `ModelLabel.swift`. There are deliberately no per-model tables.
 *
 * Order:
 * 1. Synced: the matching available model's `shortName`, else `modelLabels[id]`, each
 *    also tried with a context-window suffix (`-1m`, `-200k`) stripped.
 * 2. Generic fallback: prettify the bare model id ("opus-5-10" -> "Opus 5.10").
 * 3. The synced provider label, then the raw provider id.
 *
 * Returns null only when there is neither a provider nor a model.
 */
object ModelLabel {

    fun shortLabel(provider: String?, model: String?, catalog: ModelCatalog = ModelCatalog.EMPTY): String? {
        val providerId = provider?.trim()?.takeIf { it.isNotEmpty() }
        val modelId = model?.trim()?.takeIf { it.isNotEmpty() }
        if (modelId != null) {
            syncedLabel(providerId, modelId, catalog)?.let { return it }
            prettify(modelId)?.let { return it }
        }
        return providerLabel(providerId, catalog)
    }

    /** Synced provider label, else the raw id. */
    fun providerLabel(provider: String?, catalog: ModelCatalog = ModelCatalog.EMPTY): String? {
        val id = provider?.takeIf { it.isNotBlank() } ?: return null
        return catalog.provider(id)?.label?.takeIf { it.isNotBlank() } ?: id
    }

    private val contextSuffix = Regex("-(?:1m|200k)$", RegexOption.IGNORE_CASE)
    private val dateSuffix = Regex("-\\d{8}$")
    private val numeric = Regex("^\\d+(?:\\.\\d+)*$")

    private fun syncedLabel(provider: String?, model: String, catalog: ModelCatalog): String? {
        // The session model may be stored with or without the "provider:" prefix, and an
        // extension's catalog id need not carry one, so try the stored, prefixed and bare
        // forms; only when none matches exactly, the same forms with the context-window
        // suffix stripped (so a synced "opus-1m" label wins over the base "opus" entry).
        val bare = model.substringAfter(':')
        val forms = listOfNotNull(model, provider?.let { "$it:$bare" }, bare)
        val candidates = (forms + forms.map { it.replace(contextSuffix, "") }).distinct()
        for (id in candidates) {
            matchingModel(id, provider, catalog)?.shortName?.takeIf { it.isNotBlank() }?.let { return it }
            (catalog.modelLabels[id] ?: catalog.modelLabels.entries.firstOrNull { it.key.equals(id, ignoreCase = true) }?.value)
                ?.takeIf { it.isNotBlank() }?.let { return it }
        }
        return null
    }

    /**
     * Exact id first, from the session's provider; a fully qualified id or a session with
     * no provider accepts any exact entry. A bare id also matches a prefixed catalog id by
     * its tail from the session's provider; with no provider, a single tail match is accepted.
     */
    private fun matchingModel(id: String, provider: String?, catalog: ModelCatalog): SyncedAvailableModel? {
        val exact = catalog.availableModels.filter { it.id.equals(id, ignoreCase = true) }
        exact.firstOrNull { provider != null && it.provider.equals(provider, ignoreCase = true) }?.let { return it }
        // A "provider:model" id names its own provider; a bare id belongs to the session's provider only.
        if (':' in id || provider == null) exact.firstOrNull()?.let { return it }
        if (':' in id) return null
        val byTail = catalog.availableModels.filter { it.id.substringAfter(':').equals(id, ignoreCase = true) }
        val sameProvider = byTail.firstOrNull { provider != null && it.provider.equals(provider, ignoreCase = true) }
        if (sameProvider != null) return sameProvider
        return if (provider == null && byTail.size == 1) byTail.single() else null
    }

    /**
     * "claude-code:claude-opus-4-7-1m" -> "Opus 4.7", "opus-5-10" -> "Opus 5.10",
     * "gpt-5.6-sol" -> "GPT-5.6 Sol". Adjacent numeric tokens join as a version.
     */
    internal fun prettify(model: String): String? {
        val bare = model.substringAfter(':')
            .lowercase()
            .replace(contextSuffix, "")
            .replace(dateSuffix, "")
            .removePrefix("claude-")
        val tokens = bare.split('-').filter { it.isNotEmpty() }
        if (tokens.isEmpty()) return null

        // Join runs of numeric tokens: ["opus", "5", "10"] -> ["opus", "5.10"].
        val merged = mutableListOf<String>()
        for (token in tokens) {
            val last = merged.lastOrNull()
            if (last != null && numeric.matches(last) && numeric.matches(token)) {
                merged[merged.lastIndex] = "$last.$token"
            } else {
                merged += token
            }
        }

        val words = mutableListOf<String>()
        var i = 0
        while (i < merged.size) {
            val token = merged[i]
            if (token == "gpt") {
                val next = merged.getOrNull(i + 1)
                if (next != null && numeric.matches(next)) {
                    words += "GPT-$next"
                    i += 2
                    continue
                }
                words += "GPT"
            } else {
                words += if (numeric.matches(token)) token else token.replaceFirstChar { it.uppercase() }
            }
            i++
        }
        return words.joinToString(" ").takeIf { it.isNotBlank() }
    }
}
