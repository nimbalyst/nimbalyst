---
description: Prepare and execute an alpha release (patch/minor/major)
---
**Arguments**: `{{arg1}}`
- First word: release type (`patch`, `minor`, `major`)
- If second word is `auto`: skip approval prompts and automatically push `main` and the release tag

Prepare an alpha release following this workflow.

**Inventory check (both auto and interactive modes):** Before running the release script, reconcile the release's notable Added/Changed/Removed capabilities and relevant commits against `docs/FEATURE_INVENTORY.md`, following the root `CLAUDE.md` feature-inventory rule. Update missing, incomplete, or obsolete entries; verify unclear scope against current code. Report the updated sections or a short "No inventory impact" reason. Preserve unrelated pending edits, and do not treat uncommitted or planned work as shipped.

## AUTO MODE DETECTION

If `{{arg1}}` contains `auto` (for example `patch auto`), run the full process without stopping for approval:
1. Find the last **successful** alpha release build.
2. Collect all commits since that successful release.
3. Generate two note sets:
   - developer changelog notes for `CHANGELOG.md`
   - public-facing draft notes for later use with `/promote-public-release`
4. Update `CHANGELOG.md`.
5. Run `./scripts/release.sh [type]`.
6. Push `main` and the new `v*` tag automatically.
7. Monitor the GitHub Actions release build until it completes.
8. On success, show the public draft notes for reference.

Otherwise, follow the interactive workflow below.

## MONITOR THE BUILD (auto mode)

After pushing the tag, babysit the run instead of handing it back to the user:

1. Find the run ID for the tag that was just pushed:
   ```bash
   gh run list --limit=5 --json databaseId,headBranch,status,conclusion,event \
     | jq '[.[] | select(.event == "push" and .headBranch == "v[VERSION]")][0]'
   ```
2. Watch the run to completion, in **bounded foreground segments** — never one long
   background watcher. A release build runs 15-30 minutes; a single `gh run watch`
   exceeds the Bash timeout, gets auto-backgrounded, and is then killed when the turn
   tears down (GitHub #1355). The grace timer is only armed *after* a turn ends, so a
   foreground wait is never affected. Repeat this until `status` is `completed`:
   ```bash
   gh run watch [RUN_ID] --exit-status --interval 30
   ```
   Call it with the Bash tool's own `timeout` set to `480000` (8 minutes) so the segment
   returns well inside the ceiling rather than auto-backgrounding. On timeout, check
   where the run stands and issue another segment if it is still going:
   ```bash
   gh run view [RUN_ID] --json status,conclusion -q '.status + " " + (.conclusion // "")'
   ```
   Do not use `run_in_background` for this, and do not raise the Bash timeout past the
   ceiling — segmenting is the point.
3. On success, announce that the alpha release shipped and show the public draft notes.
4. On failure:
   - Pull failed logs: `gh run view [RUN_ID] --log-failed`
   - Diagnose the root cause and fix it on `main`
   - Re-run `/release-alpha patch auto`

Do **not** run `/promote-public-release` until the alpha prerelease build is green.

## ALPHA RELEASE WORKFLOW

1. **Find the last successful alpha release**:
   - Run:
     ```bash
     gh run list --limit=20 --json headBranch,conclusion,displayTitle,event \
       | jq '[.[] | select(.event == "push" and (.headBranch | startswith("v0.")))]'
     ```
   - Find the most recent tag where `conclusion == "success"`.
   - Use commits since that successful tag:
     ```bash
     git log [successful-tag]..HEAD --oneline
     ```

2. **Generate release notes**:
   - Create two versions:

   **A. Developer changelog notes (for `CHANGELOG.md`)**
   - **One short line per change. Hard cap: ~150 characters per bullet, single sentence, no sub-bullets.**
   - Derive bullets from the commit `--oneline` shortlog, not from full commit message bodies. The body is for the PR; the changelog is for skim-reading.
   - Technical language is fine, but do NOT include: root-cause analysis, file paths, function names, line / test counts, "previously X, now Y" before/after pairs, multi-sentence explanations, parenthetical "(closes #N)" trailers unless the issue is the most useful identifier.
   - Categorize as `Added`, `Changed`, `Fixed`, `Removed`. Drop sections that have nothing.
   - Squash near-duplicate commits (multiple "fix typecheck", multiple follow-ups to the same PR) into a single bullet.
   - Skip purely internal noise: typecheck fixes, test-only changes, doc reshuffles, agent-instruction tweaks, lint, formatting, dependency bumps without behavior change. If it doesn't change behavior for any user (end-user or agent author), it doesn't belong in the changelog.

   **B. Public release draft notes (for `/promote-public-release`)**
   - Only include user-facing changes.
   - Use user-friendly, product-facing language.
   - Answer "what can I now do?" or "what problem is fixed?"
   - Exclude internal refactors, tooling changes, and non-user-visible maintenance.

3. **Update `CHANGELOG.md`**:
   - Add the developer notes to `[Unreleased]`.
   - Use the standard `###` section headings.
   - Only include categories that actually have entries.

4. **Show both versions to the user**:
   - Display the developer changelog block.
   - Display the public draft notes separately.
   - Ask for approval before proceeding.

5. **Execute the alpha release**:
   - Run:
     ```bash
     ./scripts/release.sh [type]
     ```
   - The script will:
     - bump `packages/electron/package.json`
     - update `pnpm-lock.yaml`
     - move `[Unreleased]` into a new versioned section
     - create the release commit
     - create the annotated `v*` tag

6. **Push `main` and the tag**:
   - Push:
     ```bash
     git push origin main
     git push origin v[VERSION]
     ```
   - Run them as two separate commands. Push the tag only after `git push origin main` exits 0 and `git rev-parse origin/main` equals `HEAD`. Never pipe a push through `tail` or `head` or chain the tag after it: the pipe hides the hook's exit code, and a tag pushed ahead of a blocked `main` builds a release from a commit that is not on `origin/main` (v0.87.1, 2026-12-20).
   - If the pre-push gate fails, read `.vitest/last-prepush.json` and the hook output to find the failing stage. Do not push the tag until `main` lands.
   - Provide the Actions URL:
     `https://github.com/nimbalyst/nimbalyst/actions`

7. **Done**:
   - Remind the user that the tag push publishes a GitHub prerelease for alpha users.
   - Show the public draft notes for later refinement with `/promote-public-release`.

Valid release types: `patch`, `minor`, `major`

## Changelog entry style

Aim for the original Nimbalyst changelog voice (see `[0.42.60]`, `[0.43.0]`, `[0.45.x]`): one short bullet per change, no paragraphs.

### Good (target style)

```markdown
## [Unreleased]

### Added
- Shareable deep links for tracker items via "Copy Link" menu.
- Shareable deep links for team documents via "Copy Link" menu.
- Programmable actions can launch a new sibling session instead of prefilling.

### Changed
- File-based plan trackers now share the kanban with DB-backed items.
- Stytch auth state centralized; gutter icon flips on signed-out sync.
- Removed ~970k/wk of low-value PostHog events (file-edit / update-poll storms).

### Fixed
- Database lock dialog instead of false-positive lockout on recent locks (#272 follow-up).
- AI-edit review diff preserved in CSV / datamodel custom editors (#328).
- Auto-update toast no longer fires on transient DNS failures (#387).
- Tracker "Updated" widget shows all field changes, not just the hardcoded set.
- Dragging files into AI input inserts absolute-path markdown links.
- Shared tracker bodies sync end-to-end through the collab Y.Doc.
- Pasted Google-Docs-style images stored as assets instead of inline base64.
- iOS Codex on app-server transport now renders messages.
```

### Bad (what we have been doing — do not repeat)

```markdown
### Fixed
- AI edits to a file open in a custom diff-mode editor (csv-spreadsheet) no longer
  skip the red/green pending-review diff. Custom editors get file changes through
  `EditorHost.subscribeToFileChanges`, and that path did not carry the in-flight-diff
  guard the built-in Lexical/Monaco file-change handler already applies. So the AI
  edit's own file-watcher echo reached the editor's external-change handler and
  discarded the pending diff before it could render, and the pre-edit review tag
  flipped to reviewed within milliseconds. [...] (#328)
```

That's a PR description, not a changelog entry. Cut to one line.
