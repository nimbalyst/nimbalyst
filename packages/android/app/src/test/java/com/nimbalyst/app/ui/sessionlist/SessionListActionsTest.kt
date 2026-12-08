package com.nimbalyst.app.ui.sessionlist

import com.nimbalyst.app.data.SessionEntity
import com.nimbalyst.app.sync.ModelCatalog
import com.nimbalyst.app.sync.SyncedAvailableModel
import com.nimbalyst.app.sync.SyncedProviderInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionListActionsTest {

    private val models = listOf(
        SyncedAvailableModel("claude-code:opus", "Opus", "claude-code"),
        SyncedAvailableModel("openai-codex:gpt", "GPT", "openai-codex"),
    )

    @Test
    fun `model choice prefers last used, then the desktop default, then the first offered`() {
        assertEquals("openai-codex:gpt", resolveModel(models, lastUsed = "openai-codex:gpt", desktopDefault = "claude-code:opus"))
        assertEquals("claude-code:opus", resolveModel(models, lastUsed = "gone:model", desktopDefault = "claude-code:opus"))
        assertEquals("claude-code:opus", resolveModel(models, lastUsed = null, desktopDefault = "gone:model"))
        assertNull(resolveModel(emptyList(), lastUsed = null, desktopDefault = "claude-code:opus"))
    }

    @Test
    fun `a model picked through New Session with Model is what the next plain New Session sends`() {
        val store = object : LastUsedModelStore {
            var value: String? = null
            override fun get() = value
            override fun set(modelId: String) { value = modelId }
        }
        val choice = NewSessionModels(store)
        assertEquals("claude-code:opus", choice.currentModel(models, desktopDefault = "claude-code:opus"))

        val picked = choice.pick("openai-codex:gpt")
        assertEquals("openai-codex:gpt", creationOptions(CreateKind.SESSION, "p", picked, null).model)

        val plain = creationOptions(CreateKind.SESSION, "p", choice.currentModel(models, "claude-code:opus"), null)
        assertEquals("openai-codex:gpt", plain.model)
        assertEquals("openai-codex", plain.provider)
        assertEquals("persisted as last used", "openai-codex:gpt", NewSessionModels(store).currentModel(models, "claude-code:opus"))

        assertTrue(choice.offersModelChoice(models))
        assertFalse("no synced models: only plain New Session", choice.offersModelChoice(emptyList()))
    }

    @Test
    fun `picker groups by the synced provider kind, and an unknown provider keeps the fallback grouping`() {
        val catalog = ModelCatalog(
            providers = listOf(
                SyncedProviderInfo("openai-codex", "Codex", "chat"),
                SyncedProviderInfo("copilot", "Copilot", "agent"),
            )
        )
        val all = models + SyncedAvailableModel("copilot:gpt", "GPT", "copilot")
        val sections = pickerSections(all, catalog)
        assertEquals(listOf("copilot", "claude-code"), sections.agents.map { it.providerId })
        assertEquals(listOf("Copilot", "claude-code"), sections.agents.map { it.label })
        assertEquals(listOf("openai-codex"), sections.chat.map { it.providerId })
    }

    @Test
    fun `an unprefixed extension model sends its catalog provider`() {
        val available = models + SyncedAvailableModel("m1", "Acme Fast", "acme-agent")
        val choice = NewSessionModels(object : LastUsedModelStore {
            var value: String? = null
            override fun get() = value
            override fun set(modelId: String) { value = modelId }
        })
        val picked = choice.pick("m1")
        assertEquals("acme-agent", creationOptions(CreateKind.SESSION, "p", picked, null, available = available).provider)
        val plain = creationOptions(CreateKind.SESSION, "p", choice.currentModel(available, null), null, available = available)
        assertEquals("acme-agent", plain.provider)
        // Not in the catalog: the prefix decides, and an unprefixed id names no provider.
        assertEquals("grok", creationOptions(CreateKind.SESSION, "p", "grok:x", null, available = available).provider)
        assertNull(creationOptions(CreateKind.SESSION, "p", "loose", null, available = available).provider)
    }

    @Test
    fun `create options carry the kind, model provider and chosen machine`() {
        val meta = creationOptions(CreateKind.META_AGENT, "p", "claude-code:opus", targetDeviceId = "desk")
        assertEquals("meta-agent", meta.agentRole)
        assertNull(meta.sessionType)
        assertEquals("claude-code", meta.provider)
        assertEquals("desk", meta.targetDeviceId)

        val ws = creationOptions(CreateKind.WORKSTREAM, "p", null, targetDeviceId = null)
        assertEquals("workstream", ws.sessionType)
        assertNull(ws.provider)
    }

    @Test
    fun `long-press actions follow the row kind and group actions cover every member`() {
        fun s(id: String, archived: Boolean = false, worktreeId: String? = null) =
            SessionEntity(id = id, projectId = "p", isArchived = archived, worktreeId = worktreeId, createdAt = 0, updatedAt = 0)
        val filter = SessionListFilter(includeArchived = true)

        val standalone = SessionListGrouping.buildGroups(listOf(s("a", archived = true)), filter).single()
        assertEquals(
            listOf(RowAction.START_WORKSTREAM, RowAction.UNARCHIVE, RowAction.DELETE),
            rowActions(standalone, hasWorkstreams = false)
        )

        val worktree = SessionListGrouping.buildGroups(listOf(s("w1", worktreeId = "wt"), s("w2", worktreeId = "wt")), filter).single()
        assertEquals(listOf(RowAction.ARCHIVE, RowAction.DELETE), rowActions(worktree, hasWorkstreams = true))
        assertEquals(setOf("w1", "w2"), actionTargets(worktree).toSet())
    }
}
