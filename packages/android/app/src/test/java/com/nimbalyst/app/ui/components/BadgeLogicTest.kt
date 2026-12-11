package com.nimbalyst.app.ui.components

import com.nimbalyst.app.sync.ModelCatalog
import com.nimbalyst.app.sync.SyncedAvailableModel
import com.nimbalyst.app.sync.SyncedProviderInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BadgeLogicTest {
    private val catalog = ModelCatalog(
        availableModels = listOf(
            SyncedAvailableModel("claude-code:opus", "Claude Agent · Opus 5.5", "claude-code", shortName = "Opus 5.5"),
            SyncedAvailableModel("openai-codex:gpt-6-sol", "Codex · GPT-6 Sol", "openai-codex", shortName = "Codex GPT-6 Sol"),
            // Extension ids need not carry a "provider:" prefix.
            SyncedAvailableModel("m1", "Acme · Fast", "acme-agent", shortName = "Acme Fast"),
            SyncedAvailableModel("other:m1", "Other · M1", "other", shortName = "Other M1"),
        ),
        providers = listOf(
            SyncedProviderInfo("claude-code", "Claude Agent", "agent", "primary"),
            SyncedProviderInfo("copilot", "Copilot", "agent", "teal"),
        ),
        modelLabels = mapOf("claude-code:opus-4-6" to "Opus 4.6"),
    )

    @Test
    fun `labels come from the synced catalog, with or without the provider prefix and context suffix`() {
        val cases = listOf(
            Triple("claude-code", "claude-code:opus", "Opus 5.5"),
            Triple("claude-code", "opus", "Opus 5.5"),
            Triple("claude-code", "claude-code:opus-1m", "Opus 5.5"),
            Triple("claude-code", "opus-200k", "Opus 5.5"),
            Triple("claude-code", "opus-4-6", "Opus 4.6"),
            Triple("claude-code", "claude-code:opus-4-6-1m", "Opus 4.6"),
            Triple("openai-codex", "gpt-6-sol", "Codex GPT-6 Sol"),
            Triple("acme-agent", "m1", "Acme Fast"),
            Triple("acme-agent", "acme-agent:m1-1m", "Acme Fast"),
            Triple("other", "m1", "Other M1"),
            Triple(null, "gpt-6-sol", "Codex GPT-6 Sol"),
        )
        for ((provider, model, expected) in cases) {
            assertEquals("$provider / $model", expected, ModelLabel.shortLabel(provider, model, catalog))
        }
    }

    @Test
    fun `every exact form is tried before the context-window suffix is stripped`() {
        val withSuffixLabel = catalog.copy(modelLabels = catalog.modelLabels + ("claude-code:opus-1m" to "Opus 5.5 (1M)"))
        assertEquals("Opus 5.5 (1M)", ModelLabel.shortLabel("claude-code", "opus-1m", withSuffixLabel))
        assertEquals("Opus 5.5", ModelLabel.shortLabel("claude-code", "opus-200k", withSuffixLabel))
        // No provider, only a prefixed base entry: the stripped tail still resolves to it.
        assertEquals("Opus 5.5", ModelLabel.shortLabel(null, "opus-200k", withSuffixLabel))
    }

    @Test
    fun `without a synced label the id is prettified, including two-digit versions`() {
        val cases = listOf(
            Triple("claude-code", "claude-code:opus-5-10", "Opus 5.10"),
            Triple("claude-code", "claude-opus-4-7", "Opus 4.7"),
            Triple("claude", "claude-sonnet-4-5-20250929", "Sonnet 4.5"),
            Triple("claude-code", "opus-10-1", "Opus 10.1"),
            Triple("openai-codex", "gpt-5.6-sol", "GPT-5.6 Sol"),
            Triple("openai", "openai:gpt-5-mini", "GPT-5 Mini"),
        )
        for ((provider, model, expected) in cases) {
            assertEquals("$provider / $model", expected, ModelLabel.shortLabel(provider, model, catalog))
        }
        // Fresh install before any desktop broadcast: an alias has no version to show.
        assertEquals("Opus", ModelLabel.shortLabel("claude-code", "opus", ModelCatalog.EMPTY))
    }

    @Test
    fun `a session with a provider always gets a label, and the accent comes from the catalog`() {
        assertEquals("Copilot", ModelLabel.shortLabel("copilot", null, catalog))
        assertEquals("brand-new-provider", ModelLabel.shortLabel("brand-new-provider", "", catalog))
        assertEquals("Mystery Model", ModelLabel.shortLabel("brand-new-provider", "mystery-model", ModelCatalog.EMPTY))
        assertNull(ModelLabel.shortLabel(null, null, catalog))

        assertEquals(ProviderAccent.PRIMARY, providerAccent("claude-code", catalog))
        assertEquals("unknown accent token", ProviderAccent.NEUTRAL, providerAccent("copilot", catalog))
        assertEquals("provider not in the catalog", ProviderAccent.NEUTRAL, providerAccent("openai", catalog))
    }

    @Test
    fun `context usage thresholds are 70 warning and 90 critical`() {
        assertEquals(ContextUsageLevel.NORMAL, ContextUsageLevel.forPercent(69))
        assertEquals(ContextUsageLevel.WARNING, ContextUsageLevel.forPercent(70))
        assertEquals(ContextUsageLevel.WARNING, ContextUsageLevel.forPercent(89))
        assertEquals(ContextUsageLevel.CRITICAL, ContextUsageLevel.forPercent(90))
        assertEquals(1f, contextUsageFraction(140))
        assertEquals(0f, contextUsageFraction(-5))
    }
}
