package com.nimbalyst.app.ui.sessionlist

import android.content.Context
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.nimbalyst.app.R
import com.nimbalyst.app.sync.ModelCatalog
import com.nimbalyst.app.sync.SyncedAvailableModel
import com.nimbalyst.app.ui.components.LocalModelCatalog
import com.nimbalyst.app.ui.components.ModelLabel
import com.nimbalyst.app.ui.theme.NimbalystColors
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Which model a new session uses. Mirrors iOS `ModelPreferences`: the last model picked
 * here if the desktop still offers it, else the desktop default, else the first offered.
 */
internal fun resolveModel(available: List<SyncedAvailableModel>, lastUsed: String?, desktopDefault: String?): String? {
    if (lastUsed != null && available.any { it.id == lastUsed }) return lastUsed
    if (desktopDefault != null && available.any { it.id == desktopDefault }) return desktopDefault
    return available.firstOrNull()?.id
}

/** "claude-code:opus" -> "claude-code"; an unprefixed id names no provider. */
internal fun providerFromModelId(modelId: String?): String? =
    modelId?.takeIf { ':' in it }?.substringBefore(':')?.takeIf { it.isNotEmpty() }

/**
 * The provider a create sends with [modelId]: the synced catalog entry's provider, since
 * extension ids need not carry a "provider:" prefix; the prefix only when the model is
 * not in the catalog.
 */
internal fun providerForModel(modelId: String?, available: List<SyncedAvailableModel>): String? {
    if (modelId == null) return null
    return available.firstOrNull { it.id == modelId }?.provider ?: providerFromModelId(modelId)
}

internal interface LastUsedModelStore {
    fun get(): String?
    fun set(modelId: String)
}

/** The last model chosen in the picker, kept on this device like iOS. */
internal class LastUsedModel(context: Context) : LastUsedModelStore {
    private val prefs = context.getSharedPreferences("nimbalyst_model_prefs", Context.MODE_PRIVATE)
    override fun get(): String? = prefs.getString(KEY, null)
    override fun set(modelId: String) = prefs.edit().putString(KEY, modelId).apply()
    private companion object { const val KEY = "last_used_model_id" }
}

/**
 * Which model each create entry sends. A plain "New Session" uses [currentModel]; a
 * model picked through "New Session with Model…" (or any picker) becomes the current
 * model, persisted as last used, so the next plain create sends it.
 */
internal class NewSessionModels(private val store: LastUsedModelStore) {
    private val _lastUsed = MutableStateFlow(store.get())
    val lastUsed: StateFlow<String?> = _lastUsed.asStateFlow()

    fun currentModel(available: List<SyncedAvailableModel>, desktopDefault: String?): String? =
        resolveModel(available, _lastUsed.value, desktopDefault)

    /** "New Session with Model…" shows only when the desktop has synced a model list. */
    fun offersModelChoice(available: List<SyncedAvailableModel>): Boolean = available.isNotEmpty()

    /** Records [modelId] as current and returns it as the model the create sends. */
    fun pick(modelId: String): String {
        store.set(modelId)
        _lastUsed.value = modelId
        return modelId
    }
}

/** A provider's models under its heading in the picker. */
internal data class PickerProviderGroup(val providerId: String, val label: String, val models: List<SyncedAvailableModel>)

/** Agents first, then chat (iOS `ModelPickerView`). */
internal data class PickerSections(val agents: List<PickerProviderGroup>, val chat: List<PickerProviderGroup>)

/** Providers the desktop has not described keep the pre-catalog grouping. */
private val FALLBACK_AGENT_PROVIDERS = setOf("claude-code", "openai-codex")

/**
 * Groups [models] by the synced provider `kind` and heads each provider with its synced
 * label. A provider missing from the catalog, or with a kind this build does not know,
 * falls back to the fixed agent list and its raw id. Order follows the synced provider
 * list, then unknown providers by id.
 */
internal fun pickerSections(models: List<SyncedAvailableModel>, catalog: ModelCatalog): PickerSections {
    val order = catalog.providers.mapIndexed { index, p -> p.id to index }.toMap()
    val groups = models.groupBy { it.provider }
        .entries
        .sortedWith(compareBy({ order[it.key] ?: Int.MAX_VALUE }, { it.key }))
        .map { (id, list) -> PickerProviderGroup(id, ModelLabel.providerLabel(id, catalog) ?: id, list) }
    fun isAgent(providerId: String): Boolean = when (catalog.provider(providerId)?.kind?.lowercase()) {
        "agent" -> true
        "chat" -> false
        else -> providerId in FALLBACK_AGENT_PROVIDERS
    }
    return PickerSections(groups.filter { isAgent(it.providerId) }, groups.filterNot { isAgent(it.providerId) })
}

/**
 * Model picker. With [createOnTap] ("New Session with Model…") tapping a model creates
 * the session in it; otherwise [initialModelId] is preselected and Create confirms.
 * Dismissing creates nothing.
 */
@Composable
internal fun ModelPickerDialog(
    title: String,
    models: List<SyncedAvailableModel>,
    initialModelId: String?,
    onCreate: (String) -> Unit,
    onDismiss: () -> Unit,
    createOnTap: Boolean = false,
) {
    var selectedModelId by rememberSaveable { mutableStateOf(initialModelId) }
    val catalog = LocalModelCatalog.current
    val sections = remember(models, catalog) { pickerSections(models, catalog) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            LazyColumn(modifier = Modifier.heightIn(max = 420.dp)) {
                listOf(R.string.model_picker_agents to sections.agents, R.string.model_picker_chat to sections.chat)
                    .filter { it.second.isNotEmpty() }
                    .forEach { (sectionTitle, groups) ->
                        item(key = "h-$sectionTitle") {
                            Text(
                                text = stringResource(sectionTitle),
                                style = MaterialTheme.typography.labelLarge,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(top = 12.dp, bottom = 4.dp)
                            )
                        }
                        groups.forEach { group ->
                            item(key = "p-${group.providerId}") {
                                Text(
                                    text = group.label,
                                    style = MaterialTheme.typography.labelMedium,
                                    color = NimbalystColors.textMuted,
                                    modifier = Modifier.padding(top = 6.dp, bottom = 2.dp)
                                )
                            }
                            group.models.forEach { model ->
                                item(key = model.id) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable {
                                                if (createOnTap) onCreate(model.id) else selectedModelId = model.id
                                            }
                                            .padding(vertical = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Text(model.shortName?.takeIf { it.isNotBlank() } ?: model.name, modifier = Modifier.weight(1f))
                                        if (!createOnTap && model.id == selectedModelId) {
                                            Icon(
                                                Icons.Default.Check,
                                                contentDescription = null,
                                                tint = NimbalystColors.primary,
                                                modifier = Modifier.size(18.dp)
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
            }
        },
        confirmButton = {
            if (!createOnTap) {
                TextButton(onClick = { selectedModelId?.let(onCreate) }, enabled = selectedModelId != null) {
                    Text(stringResource(R.string.model_picker_create))
                }
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.session_action_cancel)) } }
    )
}
