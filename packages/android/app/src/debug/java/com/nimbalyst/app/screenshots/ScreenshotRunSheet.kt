package com.nimbalyst.app.screenshots

import com.nimbalyst.app.documents.RunSheetOverview
import com.nimbalyst.app.documents.sha256Hex

/**
 * The run sheet for `--es screenshot_screen runsheet`: a sheet named after the
 * showcase session, served by the in-process room, so the session screen shows
 * its Overview entry. Pushes the room receives are logged decrypted under
 * [PUSH_LOG_TAG] (`adb logcat -s RunSheetFixturePush`). Debug only.
 */
internal object ScreenshotRunSheet {
    const val PUSH_LOG_TAG = "RunSheetFixturePush"

    val relativePath = RunSheetOverview.sheetRelativePath(ScreenshotDemoData.SHOWCASE_SESSION_ID)

    val markdown = listOf(
        "---",
        "runSheet:",
        "  tracker: NIM-1",
        "  allowed: [Commit own files by path]",
        "---",
        "# Effort 1: fixture",
        "",
        "Check that a run sheet renders and can be answered from the phone.",
        "",
        "## Plan",
        "",
        "```steps",
        "stages: [built, reviewed, gated, committed]",
        "items:",
        "  - { id: 1, title: Runtime blocks, owner: this, stage: committed }",
        "  - id: 2",
        "    title: Phone overview",
        "    stage: built",
        "    steps:",
        "      - { title: Bundles, done: true }",
        "      - { title: Answer-only mode }",
        "```",
        "",
        "## Review",
        "",
        "```findings",
        "items:",
        "  - { id: R1, round: 1, step: 2, severity: blocker, state: open, text: A failed push must not be lost silently }",
        "  - { id: R2, round: 1, severity: nit, state: closed, by: user, text: Wording of the menu entry }",
        "```",
        "",
        "## Ship state",
        "",
        "```ship",
        "repos:",
        "  - repo: main-app",
        "    gate: { result: green, at: \"2026-12-15T19:58\", summary: \"175 files\" }",
        "    commit: \"34015fe\"",
        "    deploy: n/a",
        "```",
        "",
        "## Questions and decisions",
        "",
        "```decision",
        "id: deploy-scope",
        "ask: Deploy both fixes?",
        "description: Blocks step 2.",
        "options: [Deploy both, Hold the deploy]",
        "```",
        "",
        "```decision",
        "id: release-notes",
        "ask: Publish the release notes?",
        "options: [Publish now, Wait for review]",
        "```",
        "",
    ).joinToString("\n")

    fun document() = ScreenshotDemoData.DemoDocument(
        syncId = sha256Hex(relativePath),
        relativePath = relativePath,
        markdown = markdown,
        modifiedAgo = 60_000L,
    )
}
