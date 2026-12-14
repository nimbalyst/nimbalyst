package com.nimbalyst.app.sync

import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.nimbalyst.app.crypto.CryptoManager
import com.nimbalyst.app.data.NimbalystDatabase
import com.nimbalyst.app.data.NimbalystRepository
import com.nimbalyst.app.data.ProjectEntity
import com.nimbalyst.app.data.SessionEntity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * A draft push resends the stored client-metadata blob, so the blob's legacy
 * `transcriptSyncDisabled` key must follow the resolved column rather than
 * whatever the blob last said. The top-level wire field is never sent.
 */
@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE)
class SessionStatePublisherTest {
    private val crypto = CryptoManager.fromSeed("seed", "user-1")
    private val gson = Gson()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    private val sent = mutableListOf<String>()
    private lateinit var db: NimbalystDatabase
    private lateinit var repository: NimbalystRepository
    private lateinit var publisher: SessionStatePublisher

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        db = Room.inMemoryDatabaseBuilder(context, NimbalystDatabase::class.java).allowMainThreadQueries().build()
        db.openHelper.writableDatabase
        repository = NimbalystRepository(db)
        val requests = SyncRequestRegistry(scope, { _, json -> sent += json; true }, SyncErrors())
        publisher = SessionStatePublisher(repository, SessionEntryDecoder(gson), SessionIndexUpdates(gson), { crypto }, requests, scope)
    }

    @After
    fun tearDown() {
        scope.cancel()
        db.close()
    }

    private suspend fun pushDraft(blob: String, marked: Boolean): Pair<JsonObject, JsonObject> {
        repository.replaceIndexSnapshot(
            listOf(ProjectEntity("/p", "p")),
            listOf(SessionEntity(id = "s1", projectId = "/p", createdAt = 1, updatedAt = 1, clientMetadataJson = blob, transcriptSyncDisabled = marked)),
            1L
        )
        sent.clear()
        publisher.updateDraft("s1", "typed")
        val patch = sent.map { JsonParser.parseString(it).asJsonObject }
            .filter { it.get("type").asString == "indexClientMetadataPatch" && it.getAsJsonObject("patch").has("encryptedClientMetadata") }
            .last().getAsJsonObject("patch")
        val pushed = JsonParser.parseString(
            crypto.decrypt(patch.get("encryptedClientMetadata").asString, patch.get("clientMetadataIv").asString)
        ).asJsonObject
        return patch to pushed
    }

    private val unrelated = """"phase":"planning","hasBeenNamed":true,"currentContext":{"tokens":1200,"contextWindow":200000},"futureField":{"a":[1,2]}"""

    private fun assertUnrelatedPreserved(pushed: JsonObject) {
        val expected = JsonParser.parseString("{$unrelated}").asJsonObject
        for ((key, value) in expected.entrySet()) assertEquals(key, value.toString(), pushed.get(key).toString())
    }

    @Test
    fun `column false drops a stale legacy blob key from the draft push`() = runBlocking<Unit> {
        val (patch, pushed) = pushDraft("""{$unrelated,"transcriptSyncDisabled":true}""", marked = false)
        assertFalse(pushed.has("transcriptSyncDisabled"))
        assertEquals("typed", pushed.get("draftInput").asString)
        assertUnrelatedPreserved(pushed)
        assertFalse("the top-level field is never sent", patch.has("transcriptSyncDisabled"))
    }

    @Test
    fun `column true adds the legacy blob key to the draft push`() = runBlocking<Unit> {
        val (patch, pushed) = pushDraft("""{$unrelated}""", marked = true)
        assertTrue(pushed.get("transcriptSyncDisabled").asBoolean)
        assertEquals("typed", pushed.get("draftInput").asString)
        assertUnrelatedPreserved(pushed)
        assertFalse("the top-level field is never sent", patch.has("transcriptSyncDisabled"))
    }
}
