package com.nimbalyst.app.documents

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import kotlinx.coroutines.launch
import org.junit.Test

/** Finding the run sheet that covers a session (the Overview entry), and the save rule for it. */
class RunSheetOverviewTest {
    private val sheet = "---\nrunSheet:\n  tracker: NIM-1\n---\n# Effort 1: example\n"

    private fun find(start: String, sessions: Map<String, String?>, files: Map<String, String>): RunSheetOverview.Found? =
        RunSheetOverview.findSheet(
            start,
            spawnerOf = { id -> if (sessions.containsKey(id)) RunSheetOverview.SessionLink(sessions[id]) else null },
            sheetContent = { files[it] },
        )

    @Test
    fun aWorkerTwoLevelsDownFindsItsCoordinatorsSheet() {
        val found = find(
            "worker",
            mapOf("worker" to "reviewer", "reviewer" to "coord", "coord" to null),
            mapOf("nimbalyst-local/orchestration/coord.md" to sheet),
        )
        assertEquals(RunSheetOverview.Found("coord", "nimbalyst-local/orchestration/coord.md"), found)
    }

    @Test
    fun aSameNamedFileWithoutRunSheetFrontmatterIsSkipped() {
        val found = find(
            "worker",
            mapOf("worker" to "mid", "mid" to "coord", "coord" to null),
            mapOf("nimbalyst-local/orchestration/mid.md" to "# An older ledger\n", "nimbalyst-local/orchestration/coord.md" to sheet),
        )
        assertEquals("coord", found?.coordinatorSessionId)
    }

    @Test
    fun theSessionItselfIsCheckedFirst() {
        val found = find(
            "coord",
            mapOf("coord" to "outer", "outer" to null),
            mapOf("nimbalyst-local/orchestration/coord.md" to sheet, "nimbalyst-local/orchestration/outer.md" to sheet),
        )
        assertEquals("coord", found?.coordinatorSessionId)
    }

    @Test
    fun aCycleInSpawnEdgesEndsTheWalk() {
        var lookups = 0
        val found = RunSheetOverview.findSheet(
            "a",
            spawnerOf = { id -> lookups++; RunSheetOverview.SessionLink(if (id == "a") "b" else "a") },
            sheetContent = { null },
        )
        assertNull(found)
        assertEquals(2, lookups)
    }

    @Test
    fun aLongChainStopsAtTheBound() {
        var lookups = 0
        val found = RunSheetOverview.findSheet(
            "s0",
            spawnerOf = { id -> lookups++; RunSheetOverview.SessionLink("s${id.drop(1).toInt() + 1}") },
            sheetContent = { null },
        )
        assertNull(found)
        assertEquals(RunSheetOverview.MAX_WALK, lookups)
    }

    @Test
    fun aSessionMissingOnThisDeviceEndsTheWalk() {
        assertNull(find("worker", mapOf("worker" to "gone"), mapOf("nimbalyst-local/orchestration/gone.md" to sheet)))
    }

    @Test
    fun runSheetFrontmatter() {
        assertTrue(RunSheetOverview.hasRunSheetFrontmatter(sheet))
        assertTrue(RunSheetOverview.hasRunSheetFrontmatter("\uFEFF---\r\ntitle: x\r\nrunSheet:\r\n---\r\n"))
        assertTrue(RunSheetOverview.hasRunSheetFrontmatter("---\nrunSheet: {}\n---"))
        assertFalse("nested key", RunSheetOverview.hasRunSheetFrontmatter("---\nother:\n  runSheet: x\n---\n"))
        assertFalse("never closed", RunSheetOverview.hasRunSheetFrontmatter("---\nrunSheet:\n"))
        assertFalse("not at the start", RunSheetOverview.hasRunSheetFrontmatter("# Title\n---\nrunSheet:\n---\n"))
        assertFalse(RunSheetOverview.hasRunSheetFrontmatter("---\nrunSheets: x\n---\n"))
    }

    @Test
    fun aReplayedAnswerRevisionIsIgnored() {
        val editor = AnswerOnlyEditor()
        assertTrue(editor.admit(1))
        assertFalse("a replay is ignored", editor.admit(1))
        assertFalse(editor.admit(0))
        assertTrue("a retry comes with the next revision", editor.admit(2))
        editor.ready()
        assertTrue("a new editor numbers from 1 again", editor.admit(1))
    }

    @Test
    fun aStoredCopyIsLoadedOnlyWhenItDiffersFromWhatWasLoaded() {
        val editor = AnswerOnlyEditor()
        editor.loaded("A")
        assertFalse(editor.shouldLoad("A"))
        assertFalse(editor.shouldLoad(null))
        // The phone's own saved answer comes back through the stored row.
        assertTrue(editor.shouldLoad("A1"))
        editor.loaded("A1")
        assertFalse(editor.shouldLoad("A1"))
    }

    @Test
    fun theBridgeParsesADecisionAnswer() {
        assertEquals(
            EditorBridgeMessage.DecisionAnswered("A", 3),
            EditorBridgeMessage.parse("{\"type\":\"decisionAnswered\",\"content\":\"A\",\"revision\":3}"),
        )
        assertNull(EditorBridgeMessage.parse("{\"type\":\"decisionAnswered\",\"content\":\"A\"}"))
    }

    // Review P5: the entry follows the session facts the walk reads, not only
    // the orchestration folder's files.
    @Test
    fun theEntryFollowsSessionsArrivingAndSpawnEdgesChanging() = kotlinx.coroutines.test.runTest {
        val sheet = "---\nrunSheet: 1\n---\n# Run\n"
        val edges = kotlinx.coroutines.flow.MutableStateFlow(listOf(com.nimbalyst.app.data.SpawnEdge("worker", "lead")))
        val path = RunSheetOverview.sheetRelativePath("coord")
        val sheets = kotlinx.coroutines.flow.MutableStateFlow(
            listOf(DocumentSummary("p", "s1", path, "coord", "h1", 1L, hasYjs = false, yjsSeq = 0L)),
        )
        val seen = mutableListOf<RunSheetOverview.Found?>()
        val job = launch(kotlinx.coroutines.test.UnconfinedTestDispatcher(testScheduler)) {
            RunSheetOverview.observe("worker", edges, sheets) { if (it == path) sheet else null }.collect { seen += it }
        }
        // "lead" has not synced yet: the walk ends there.
        edges.value = edges.value + com.nimbalyst.app.data.SpawnEdge("lead", "coord")
        edges.value = edges.value + com.nimbalyst.app.data.SpawnEdge("coord", null)
        // The worker is moved under another spawner with no sheet.
        edges.value = listOf(com.nimbalyst.app.data.SpawnEdge("worker", "other"), com.nimbalyst.app.data.SpawnEdge("other", null))
        assertEquals(listOf(null, RunSheetOverview.Found("coord", path), null), seen)
        job.cancel()
    }
}
