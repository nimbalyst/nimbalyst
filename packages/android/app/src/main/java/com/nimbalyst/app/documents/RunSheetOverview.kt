package com.nimbalyst.app.documents

import com.nimbalyst.app.data.SpawnEdge
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/**
 * The session screen's "Overview" entry: the run sheet that covers a session,
 * and how a sheet opened from it may be saved. Mirrors iOS `RunSheetOverview.swift`.
 *
 * Same rule as `resolveRunSheetForSession` in
 * `packages/electron/src/main/services/runSheet/runSheetDiscovery.ts`: start
 * with the session itself and follow the spawn edge (`createdBySessionId`)
 * upward until a session id names a synced file at
 * `nimbalyst-local/orchestration/<id>.md` whose frontmatter has `runSheet:`.
 * A same-named file without it (an older ledger) is not a sheet, and the walk
 * goes on. The phone only sees the files synced for the session's project, so
 * a sheet kept in a worktree is not found here. The desktop also follows a
 * moved session's original spawner, which the phone does not receive.
 */
object RunSheetOverview {
    const val DIRECTORY = "nimbalyst-local/orchestration"
    /** The desktop walk's runaway bound. */
    const val MAX_WALK = 256

    /** What the walk needs from one session row. */
    data class SessionLink(val createdBySessionId: String?)

    data class Found(val coordinatorSessionId: String, val relativePath: String)

    fun sheetRelativePath(coordinatorSessionId: String) = "$DIRECTORY/$coordinatorSessionId.md"

    /** True when [text] starts with frontmatter that has a top-level `runSheet` key. */
    fun hasRunSheetFrontmatter(text: String): Boolean {
        val lines = text.removePrefix("﻿").split('\n').map { it.removeSuffix("\r") }
        if (lines.isEmpty() || !isDelimiter(lines[0])) return false
        var sawKey = false
        for (line in lines.drop(1)) {
            if (isDelimiter(line)) return sawKey
            if (line.startsWith("runSheet") && line.removePrefix("runSheet").trimStart(' ', '\t').startsWith(":")) sawKey = true
        }
        // Never closed: not frontmatter.
        return false
    }

    private fun isDelimiter(line: String) = line.trimEnd(' ', '\t') == "---"

    /**
     * The sheet covering [sessionId], or null. [spawnerOf] answers null for a
     * session this device does not have, which ends the walk (as on the
     * desktop). [sheetContent] answers the synced, decrypted text of a
     * project-relative path, or null when it is not on this device. Bounded by
     * [MAX_WALK] and a visited set, so a cycle in the spawn edges ends it.
     */
    inline fun findSheet(
        sessionId: String,
        spawnerOf: (String) -> SessionLink?,
        sheetContent: (String) -> String?,
    ): Found? {
        val seen = HashSet<String>()
        var current: String? = sessionId
        while (current != null && current.isNotEmpty() && current !in seen && seen.size < MAX_WALK) {
            seen.add(current)
            val link = spawnerOf(current) ?: return null
            val path = sheetRelativePath(current)
            val content = sheetContent(path)
            if (content != null && hasRunSheetFrontmatter(content)) return Found(current, path)
            current = link.createdBySessionId
        }
        return null
    }

    /**
     * The sheet covering [sessionId], re-found whenever a spawn edge in the
     * project changes (a missing ancestor arriving, `createdBySessionId`
     * moving) or a file under [DIRECTORY] changes (review P5). [sheets] is the
     * folder's summaries; only paths in it are read through [sheetContent].
     */
    fun observe(
        sessionId: String,
        edges: Flow<List<SpawnEdge>>,
        sheets: Flow<List<DocumentSummary>>,
        sheetContent: suspend (String) -> String?,
    ): Flow<Found?> =
        combine(
            edges.map { list -> list.associate { it.id to it.createdBySessionId } }.distinctUntilChanged(),
            sheets.map { list -> list.associate { it.relativePath to it.contentHash } }.distinctUntilChanged(),
        ) { spawners, files ->
            // The walk is inline, so it decrypts only the candidates it reaches.
            findSheet(
                sessionId,
                spawnerOf = { id -> if (id in spawners) SessionLink(spawners[id]) else null },
                sheetContent = { path -> if (path in files) sheetContent(path) else null },
            )
        }.distinctUntilChanged()
}

/** How an open document may be written from the phone. */
enum class DocumentEditMode {
    /** Ordinary documents: every edit saves. */
    EDITABLE,
    /** Nothing saves. */
    READ_ONLY,
    /**
     * A run sheet opened from the session's Overview entry: nothing in it
     * saves except a decision block's answer, which the bundle sends as its
     * own message with the whole file sealed at that one block.
     */
    ANSWER_ONLY,
}

/**
 * The two facts an answer-only editor keeps, without Compose so they are
 * testable. Answers are saved exactly as ordinary edits are (last write
 * wins); the stored row is the only authority for what the editor shows.
 * Mirrors iOS `AnswerOnlyEditor`. Used on the main thread.
 */
class AnswerOnlyEditor {
    /**
     * The text native last loaded into the editor. Never advanced by a save:
     * the stored-row observer loads the saved answer because it differs.
     */
    var lastLoadedInWebView: String? = null
        private set
    /** The newest answer revision taken from the bundle; a replay is ignored. */
    private var lastAnswerRevision = 0L

    /** The bundle (re)started: its revisions number from 1 again. */
    fun ready() {
        lastAnswerRevision = 0
    }

    fun loaded(text: String) {
        lastLoadedInWebView = text
    }

    fun shouldLoad(stored: String?): Boolean = stored != null && stored != lastLoadedInWebView

    /** False for a replayed revision: no second save, no reply of its own. */
    fun admit(revision: Long): Boolean {
        if (revision <= lastAnswerRevision) return false
        lastAnswerRevision = revision
        return true
    }
}
