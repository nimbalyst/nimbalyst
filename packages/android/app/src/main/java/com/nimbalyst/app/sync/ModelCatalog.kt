package com.nimbalyst.app.sync

/**
 * The model and provider catalog the desktop last synced: what the picker offers,
 * provider labels and kinds, and short labels for models it no longer offers.
 * Labels come from here so a new model or version needs no app release.
 */
data class ModelCatalog(
    val availableModels: List<SyncedAvailableModel> = emptyList(),
    val providers: List<SyncedProviderInfo> = emptyList(),
    val modelLabels: Map<String, String> = emptyMap(),
) {
    fun provider(id: String?): SyncedProviderInfo? =
        id?.let { pid -> providers.firstOrNull { it.id.equals(pid, ignoreCase = true) } }

    companion object {
        val EMPTY = ModelCatalog()
    }
}
