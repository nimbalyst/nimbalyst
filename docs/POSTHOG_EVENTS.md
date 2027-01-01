# PostHog Events Reference

Desktop delivery uses the main-process `AnalyticsService` router. Desktop builds send enabled analytics exclusively to UserCurrent Production. Renderer events use `renderer/analytics/track.ts` over `analytics:track`, and traits use `analytics:set-traits`. Main stamps version, release channel, build type, dev-user flag and a shared session ID. UserCurrent uses the existing anonymous install ID and never receives the `email` trait.

The ingestion classifications below describe PostHog only. UserCurrent receives all client events at 100%; its path bypasses only the volume caps on tracker `field_changed` and `app_foregrounded`. Database-error, file-save-failure and daily-active guards still apply to both providers. Consent and test-environment suppression are enforced centrally in main.

### Desktop provider compatibility

PostHog keeps its separate session-start client, server-side allow-list, sampling, and volume caps. The caller's event properties override main super-properties. Explicit opt-in emits `$opt_in` to PostHog; applying the startup consent setting stays silent. Session IDs are UUIDv7, and each renderer load (including reloads) reports `analytics:renderer-loaded` so `nimbalyst_session_start` fires once for that load. A subsequent 30-minute idle rotation emits another start. Launch attribution still increments only once per process.

Remaining differences from the browser SDK: all windows share main's session instead of browser-managed storage/session state, and idle time is measured between routed events (including main events), rather than browser activity. A new main process starts a fresh session. Session-start is not emitted for a headless startup before the first renderer loads. Renderer-origin PostHog events get `$os` from Node's platform mapping and `$os_version` from the OS release, which can differ from Chromium's browser-derived version; `$lib` is `posthog-node`. Browser URL, screen, device and browser-version properties are not fabricated. There is one `$opt_in` per explicit main toggle, rather than a broadcast capture per open browser client.

This document catalogs all PostHog analytics events tracked in Nimbalyst. **This document MUST be updated whenever PostHog events are added, modified, or removed.**

## Version Tracking

Each event table includes columns tracking when events were first added and when significant changes were made. This helps understand the data available in PostHog at different points in time.

### Column Definitions

| Column | Description |
| --- | --- |
| **First Added (Public)** | The first public release version where this event was included. Events added before v0.45.25 (the first public alpha) show v0.45.25. |
| **Significant Changes** | Notable modifications to how the event is tracked (new properties, behavior changes, bug fixes). Each entry should include the version and a brief description. |

### How to Fill In These Columns

When adding or modifying events:

1. **For new events being added:**
  - If the change is not yet released publicly, use: `(pending release as of <short-commit-hash>)`
  - Example: `(pending release as of abc1234)`
  - Once released, update to the actual public version: `v0.49.14`

2. **For modifications to existing events:**
  - Add an entry to the "Significant Changes" column
  - Format: `v0.X.Y: <brief description>`
  - Multiple changes should be separated by `<br/>`
  - Example: `v0.48.13: Added slashCommandName property<br/>v0.47.2: Added hasAttachments property`

3. **Determining the public release version:**
  - Check which public release contains your commit: `git tag --contains <commit-hash> --sort=version:refname | head -1`
  - https://github.com/Nimbalyst/nimbalyst/releases)Then verify if that version is a public release (check https://github.com/Nimbalyst/nimbalyst/releases)
  - If the internal version isn't publicly released yet, find the next public release that contains it

4. **Public release versions** (as of this writing):
  - v0.45.25 (2025-11-14) - First public alpha
  - v0.45.26 (2025-11-14)
  - v0.45.34 (2025-11-19)
  - v0.46.0 (2025-11-24)
  - v0.46.1 (2025-11-25)
  - v0.47.2 (2025-12-10)
  - v0.48.13 (2025-12-17)
  - v0.49.14 (2025-12-27)
  - Check https://github.com/Nimbalyst/nimbalyst/releases for the latest list

## Overview

Nimbalyst uses PostHog for anonymous usage analytics with two tracking contexts:
- **Main Process**: Server-side events via `AnalyticsService.getInstance().sendEvent()`
- **Renderer Process**: Client-side events via `usePostHog()` hook from posthog-js/react

All events include `$session_id` property automatically. Dev users are marked with `is_dev_user: true` via `$set_once`.

### Global event properties

Stamped on every event by both processes — main in `AnalyticsService.sendEvent`, renderer via `posthog.register`. Do not add these to individual call sites.

| Property | Values | Why |
| --- | --- | --- |
| `nimbalyst_version` | app version | Release attribution |
| `release_channel` | `stable` / `alpha` | Separates alpha cohorts from stable in any funnel |
| `build_type` | `official` / `dev` / `local` | Per-event, unlike the `is_dev_user` person property, which is `$set_once` and sticky forever — once a user runs a dev build, every later official-build event of theirs is indistinguishable from a dev one unless the build type is on the event |

The renderer resolves both from the main process rather than re-deriving them from env vars, so the two sides can never disagree.

## Events Catalog

### File Operations

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `file_opened` | `FileHandlers.ts:85`<br/>`WorkspaceHandlers.ts:804` | User opens file via dialog or workspace tree | `source` (dialog/workspace)<br/>`fileType`<br/>`hasWorkspace` | v0.45.25 (2025-11-14) |  |
| `file_saved` | REMOVED | ~~File save operation succeeds~~ Removed (pending release): fired on every save including debounced autosave (650,472 events in 30 days, ~177 per user) and nothing consumed the count. `file_save_failed` remains. | — | v0.45.25 (2025-11-14) | (pending release): Removed<br/>(pending release): Propagated the real autosave/manual source through file-save IPC |
| `file_save_failed` | `FileHandlers.ts` | File save operation fails; a continuous failure is emitted once per file/source/error-code incident until a successful save rearms it | `errorType` (permission/not_found/disk_full/is_directory/resource_limit/io/invalid_path/unknown)<br/>`errorCode` (allowlisted stable Node filesystem code or UNKNOWN)<br/>`fileType`<br/>`isAutoSave` | v0.45.25 (2025-11-14) | (pending release): Classified failures from stable Node error codes, propagated autosave source, and deduplicated continuous failures |
| `file_created` | `FileHandlers.ts:399`<br/>`WorkspaceHandlers.ts:154` | User creates new file | `creationType` (new_file_menu/ai_tool)<br/>`fileType` (markdown/mockup/text/other) | v0.45.25 (2025-11-14) | v0.47.2 (2025-12-10): Added mockup fileType |
| `file_renamed` | `WorkspaceHandlers.ts:592` | User renames file in workspace | None | v0.45.25 (2025-11-14) |  |
| `file_deleted` | `WorkspaceHandlers.ts:618` | User deletes file from workspace | None | v0.45.25 (2025-11-14) |  |

### Workspace Operations

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `workspace_opened` | `SessionState.ts`<br/>`index.ts`<br/>`EmptyWindow.ts` (`reportWorkspaceOpened`) | A window is bound to a project: startup restore, CLI, the start page, a menu, a dialog, or the tutorial | `fileCount` (1-10, 11-50, 51-100, 100+)<br/>`hasSubfolders`<br/>`source` (startup_restore/cli/dialog/start_page/menu_recent/menu_open_project/tutorial)<br/>`method` (open_folder/new_project/recent/drag_drop/tutorial; only for start page and tutorial opens)<br/>`adoptedEmptyWindow` (boolean; true when the start page window became the project window; absent on startup_restore and cli)<br/>`isGitRepository`<br/>`isGitHub` | v0.45.25 (2025-11-14) | (pending release): Added isGitRepository and isGitHub properties<br/>(pending release): Added `method`, `adoptedEmptyWindow` and the start_page, menu_recent, menu_open_project and tutorial sources; now also fires for the tutorial project |
| `workspace_opened_with_filter` | `index.ts:433` | Workspace opened with git-worktree filter | `filter` (git-worktree)<br/>`$set_once: ever_opened_direct_to_worktree` | v0.45.25 (2025-11-14) |  |
| `workspace_file_tree_expanded` | `WorkspaceWatcher.ts:53` | File tree expands with new files detected | `depth`<br/>`fileCount` (0-10, 11-50, 51-100, 100+) | v0.45.25 (2025-11-14) |  |
| `workspace_search_used` | `QuickOpen.tsx:130, 230` | User searches workspace (files or content) | `resultCount` (0-4, 5-9, 10-49, 50-99, 100+)<br/>`queryLength` (1, 2-3, 4-9, 10+)<br/>`searchType` (file_name/content) | v0.45.25 (2025-11-14) |  |

### Git Worktree Operations

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `worktree_created` | `WorktreeHandlers.ts:473` | User creates a new git worktree | `duration_ms`<br/>`retry_count`<br/>`base_branch_source` (`picker` for an explicit base; otherwise where the default came from: `remote-default` \| `project-setting` \| `current-branch` \| `fallback`; `default` only from builds before the resolver) | (pending release) | (pending release): Added base_branch_source (#264); (pending release): default-base values replace `default` (#1958) |
| `worktree_archived` | `WorktreeHandlers.ts:897` | User archives a worktree (sessions archived immediately, cleanup queued) | `session_count`<br/>`worktree_age_days`<br/>`failed_sessions`<br/>`has_uncommitted_changes`<br/>`has_unmerged_changes` | (pending release as of 6d0b51b5) | (pending release): Added has_uncommitted_changes and has_unmerged_changes |
| `worktree_archive_completed` | `WorktreeHandlers.ts:921` | Worktree cleanup completes successfully | `session_count`<br/>`duration_ms` | (pending release as of 6d0b51b5) |  |
| `worktree_archive_failed` | `WorktreeHandlers.ts:937, 961` | Worktree archive fails | `error_type`<br/>`stage` (archiving-sessions/removing-worktree) | (pending release as of 6d0b51b5) |  |
| `worktree_rebase_attempted` | `WorktreeHandlers.ts:804` | User initiates rebase of worktree from base branch | `success`<br/>`had_conflicts`<br/>`had_untracked_files_conflict` | (pending release) |  |
| `worktree_merge_attempted` | `WorktreeHandlers.ts:756` | User initiates merge of worktree to main branch | `success`<br/>`had_conflicts` | (pending release) |  |

### Theme Management

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `theme_changed` | `ApplicationMenu.ts:848, 877, 906, 937` | User selects theme from Window > Theme menu | `theme` (light/dark/crystal-dark/system) | v0.45.25 (2025-11-14) |  |

### Navigation & Editor Mode

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `content_mode_switched` | `NavigationGutter.tsx` | User switches between primary content modes via the navigation gutter | `fromMode` / `toMode` (`files`, `agent`, `tracker`, `collab`, `pr-review`, `settings`) | v0.48.13 (2025-12-17) | (pending release): Documented Tracker, Shared Docs, and PR Review values |
| `editor_type_opened` | `TabEditor.tsx:277` | User opens a file in an editor tab | `editorCategory` (markdown/monaco/image or extension name like "Spreadsheet Editor", "PDF Viewer", "Excalidraw Editor", "Data Model Editor")<br/>`fileExtension` (e.g., .md, .csv, .prisma, .mockup.html)<br/>`hasMermaid` (boolean, for markdown)<br/>`hasDataModel` (boolean, for markdown) | v0.48.13 (2025-12-17) | (pending release): Renamed editorType to editorCategory; editorCategory now uses extension displayName for custom editors; fileExtension contains actual extension<br/>(pending release): Defer emit until the editor type settles and re-arm on registry changes, so late-registering extension editors (e.g. .mockup.html, .calc.md) report their compound key/displayName instead of the fallback (.html/.md/monaco) |
| `markdown_view_mode_switched` | `TabEditor.tsx:1556, 1606` | User switches between rich text (lexical) and raw markdown (monaco) view modes | `fromMode` (lexical/monaco)<br/>`toMode` (lexical/monaco) | v0.48.13 (2025-12-17) |  |
| `session_view_mode_switched` | `SessionHistory.tsx` | User switches between list and kanban views for session history | `fromMode` (list/card/kanban)<br/>`toMode` (list/card/kanban) | (pending release) |  |
| `session_list_filter_applied` | `SessionHistory.tsx` | User applies a tag filter or searches in the sessions list panel | `filterType` (tag/search)<br/>`activeTagCount` (number of active tag filters) | (pending release) |  |

### Contextual Tips

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `tip_shown` | `TipProvider.tsx:169, 289`<br/>`FilesEmptyTipDisplay.tsx` | A contextual tip card is displayed (floating card, developer menu, or Files empty state) | `tip_id`<br/>`tip_name`<br/>`source` (developer_menu, when triggered manually)<br/>`surface` (files_empty, when shown on the Files empty state) | v0.56.8 (2026-03-23) | (pending release as of 6ddf1d7): Added files_empty surface |
| `tip_action_clicked` | `TipProvider.tsx:185, 200`<br/>`InlineTipDisplay.tsx:111, 127`<br/>`FilesEmptyTipDisplay.tsx` | User clicks a tip's primary or secondary action button | `tip_id`<br/>`tip_name`<br/>`action_label`<br/>`action_type` (secondary, when applicable)<br/>`surface` (inline_empty_transcript / files_empty) | v0.56.8 (2026-03-23) | (pending release as of 6ddf1d7): Added files_empty surface |
| `tip_all_tips_opened` | `InlineTipDisplay.tsx:143`<br/>`FilesEmptyTipDisplay.tsx` | User opens the All Tips dialog from an inline tip card | `from_tip_id`<br/>`surface` (inline_empty_transcript / files_empty) | v0.56.8 (2026-03-23) | (pending release as of 6ddf1d7): Added files_empty surface |
| `tip_navigated` | `FilesEmptyTipDisplay.tsx` | User clicks "Next tip" on the Files empty-state tip card | `from_tip_id`<br/>`to_tip_id`<br/>`direction` (next)<br/>`reason` (next_button)<br/>`surface` (files_empty) | (pending release as of 6ddf1d7) |  |

### Tracker Quick Create

The three outcomes are instrumented together so the duplicate thresholds can be tuned from evidence: how often the strip appears, how often it is acted on, and how often an item is created anyway with suggestions on screen (`duplicatesShown > 0`).

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `tracker_quick_create_duplicates_shown` | `TrackerQuickCreatePopup.tsx` | The duplicate strip surfaces at least one match during a quick-create run (once per run) | `matchCount`<br/>`semanticAvailable` (whether the memory engine contributed) | (pending release) |  |
| `tracker_quick_create_duplicate_opened` | `TrackerQuickCreatePopup.tsx` | User opens a suggested existing item instead of creating a new one | `matchCount` | (pending release) |  |
| `tracker_quick_create_item_created` | `TrackerQuickCreatePopup.tsx` | User creates a tracker item from the quick-create popup | `trackerType`<br/>`sharing` (personal/team)<br/>`duplicatesShown` (matches on screen at create time)<br/>`closedAfterCreate` (Cmd+Enter vs Enter) | (pending release) |  |

### Session Kanban Board

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `kanban_card_phase_changed` | `SessionKanbanBoard.tsx` | Card moved between phase columns via drag-drop or Cmd+Arrow keyboard shortcut | `method` (drag/keyboard)<br/>`toPhase` (backlog/planning/implementing/validating/complete/unphased)<br/>`cardCount` (number of cards moved)<br/>`cardType` (session/workstream/worktree/mixed) | (pending release) |  |
| `kanban_card_opened` | `SessionKanbanBoard.tsx` | User opens a session from the kanban board (Enter key or double-click) | `cardType` (session/workstream/worktree) | (pending release) |  |
| `kanban_card_peeked` | `SessionKanbanBoard.tsx` | User toggles transcript peek on a kanban card (Space key or hover) | `action` (opened/closed) | (pending release) |  |
| `kanban_card_archived` | `SessionKanbanBoard.tsx` | User archives card(s) from the kanban board via drag to archive gutter or context menu | `cardCount` (number of cards archived)<br/>`cardType` (session/workstream/worktree/mixed) | (pending release) |  |
| `kanban_filter_applied` | `SessionKanbanBoard.tsx` | User applies a tag filter or searches on the kanban board | `filterType` (tag/search)<br/>`activeTagCount` (number of active tag filters) | (pending release) |  |
| `kanban_column_collapsed` | `SessionKanbanBoard.tsx` | User collapses or expands a kanban phase column | `action` (collapsed/expanded)<br/>`column` (backlog/planning/implementing/validating/complete) | (pending release) |  |

### File History

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `file_history_opened` | `HistoryDialog.tsx:103` | User opens the file history dialog (Cmd+Y) | `fileType` (markdown/code/image) | v0.48.13 (2025-12-17) |  |
| `file_history_restored` | `HistoryDialog.tsx:260` | User restores a previous version from history | `fileType` (markdown/code/image) | v0.48.13 (2025-12-17) |  |

### AI Chat & Sessions

#### Session launch context

`create_ai_session` carries where a session came from. The union lives in `packages/electron/src/shared/analytics/sessionLaunch.ts`; `initiator` is derived from `launchSource` through one exhaustive map rather than passed alongside it, so the two can never disagree.

| `initiator` | `launchSource` values |
| --- | --- |
| `app` | `app_startup`, `tab_restore`, `workstream_convert`, `unknown` |
| `user` | `new_session_button`, `launch_popup`, `session_history`, `tray`, `workspace_welcome`, `starter_prompt`, `slash_command`, `worktree`, `commit_flow`, `issue_panel`, `pull_request_panel`, `canvas`, `mobile`, `cli` |
| `agent` | `meta_agent`, `workstream_child`, `blitz`, `automation` |

`unknown` maps to `app`, not `user`. An uninstrumented path is far more likely to be one the app took on its own, and under-counting deliberate launches is the honest failure.

**Not yet wired, so they will read zero:** `app_startup`, `tab_restore`, `workspace_welcome`, `starter_prompt`, `slash_command`, `blitz`, `automation`, `mobile`, `cli`. The mobile worktree path in `AIService` writes through `AISessionsRepository.create` directly and emits no `create_ai_session` at all, which is pre-existing.

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `create_ai_session` | `sessionLaunchAnalytics.ts` (single emitter; called from `AIService.ts` and `SessionHandlers.ts`) | An agent session is created | `provider`<br/>`is_worktree_session` (boolean)<br/>`is_workstream_child` (boolean)<br/>`is_meta_agent_session` (boolean)<br/>`launchSource` (enum, see below)<br/>`initiator` (`user` \| `app` \| `agent`, derived from `launchSource`)<br/>`isFirstEverSession` (boolean)<br/>`sessionOrdinalBucket` (`1` \| `2-4` \| `5-9` \| `10+`)<br/>`hadPrefilledPrompt` (boolean) | v0.45.25 (2025-11-14) | v0.52.14: Added is_worktree_session and is_workstream_child properties<br/>(pending release): Also emitted from SessionHandlers so Files and Agent mode session creation paths are tracked<br/>(pending release): Added is_meta_agent_session property<br/>(pending release): Added launch context; consolidated the two drifted emitters into one |
| `ai_message_sent` | `AIService.ts:1822` | User sends message in AI chat | `provider`<br/>`hasDocumentContext`<br/>`hasAttachments`<br/>`contentMode` (files/agent/unknown)<br/>`sessionMode` (optional, planning/agent)<br/>`fileExtension` (optional, when document open)<br/>`usedSlashCommand` (optional)<br/>`slashCommandName` (optional)<br/>`slashCommandPackageId` (optional) | v0.45.25 (2025-11-14) | v0.47.2 (2025-12-10): Added usedSlashCommand, slashCommandName, slashCommandPackageId properties<br/>(pending release as of 5698aa25): Added fileExtension property<br/>(pending release): Added sessionMode property |
| `ai_message_submit_attempted` | `SessionTranscript.tsx`<br/>`SessionLaunchPopup.tsx` | User presses send. Fires at the composer **before every guard**, so it is the denominator for the send funnel — including the Claude CLI path, which returns before `ai:sendMessage` | `surface` (transcript/launch_popup)<br/>`provider`<br/>`promptLengthBucket` (short/medium/long, same scale as `ai_message_sent`)<br/>`isFirstMessageInSession`<br/>`sessionMode` | (pending release as of 9e36920c2) |  |
| `ai_send_blocked` | `SessionTranscript.tsx`<br/>`SessionLaunchPopup.tsx`<br/>`MessageStreamingHandler.ts` | A send terminated without reaching a provider. One emitter per call path: main reports everything downstream of `ai:sendMessage`, the renderer reports its own guards and stays silent on IPC rejection so blocks are never double-counted | `surface`<br/>`reason` (closed enum: empty_draft, no_session_data, queued_cli_not_ready, cli_submit_failed, submission_record_failed, queued_while_loading, steered_mid_turn, mode_switch_failed, slash_command_only, slash_command_clear, slash_command_btw: a `/btw` side question that never becomes a turn, ipc_error, duplicate_prompt, no_session_id, no_workspace, session_not_found, session_mismatch, no_provider, no_api_key, trust_not_confirmed: the trust notice is holding the draft until the user clicks)<br/>`provider` | (pending release as of 9e36920c2) |  |
| `composer_state_reported` | `SessionTranscript.tsx` | What the composer offered when a session opened. Once per session, not per render | `surface`<br/>`sendEnabled`<br/>`disabledReason` (none/no_provider_selected/no_models_available/session_loading/workspace_untrusted/unknown)<br/>`providerSelected`<br/>`modelSelected`<br/>`provider` | (pending release as of 9e36920c2) |  |
| `composer_viewed` | `composerReach.ts` | A message box is first visible on screen. Once per window load and placement. Unlike `composer_state_reported`, a composer mounted out of sight does not count | `placement` (agent_session/files_chat/launch_popup) | (pending release) |  |
| `composer_typed` | `composerReach.ts` | The user first types something in a message box. Once per window load and placement; always preceded by `composer_viewed` for that placement | `placement` (agent_session/files_chat/launch_popup) | (pending release) |  |
| `ai_message_queued` | `AIService.ts:2517, 640` | User queues message while AI is busy processing | `provider`<br/>`source` (local/mobile)<br/>`hasDocumentContext`<br/>`hasAttachments`<br/>`fileExtension` (optional, local only when document open) | (pending release as of f891af91) | (pending release as of 5698aa25): Added fileExtension property |
| `ai_response_received` | `MessageStreamingHandler.ts:1913, 2477` | AI provider returns response | `provider`<br/>`responseType` (text/tool_use/error)<br/>`toolsUsed`<br/>`usedChartTool`<br/>`responseTime`<br/>`chunkCount` (0-9, 10-49, 50-99, 100+, success only)<br/>`totalLength` (0-99, 100-499, 500-999, 1000+, success only) | v0.45.25 (2025-11-14) | (pending release): Merged `ai_response_streamed` fields (`chunkCount`, `totalLength`) into this event to remove the 1:1 duplicate |
| `ai_stream_interrupted` | `AIService.ts:1024, 1483` | AI streaming stops prematurely | `provider`<br/>`chunksReceived`<br/>`reason` (error/user_cancel)<br/>`errorCategory` (a fixed cause from `FAILURE_CAUSES` in `failureCause.ts`, only when reason=error)<br/>`httpStatus` (optional, an HTTP error status the failure named)<br/>`hadOutput` (boolean, whether the turn had produced text; only when reason=error) | v0.45.25 (2025-11-14) | (pending release): Added `errorCategory` so NIM-838 resume-mismatch and other Claude Code failures can be separated from the generic error bucket<br/>(pending release): Added causes split out of `unknown`, `httpStatus` and `hadOutput`; a slash command's stderr now reports `command_stderr`; user cancels report the session's provider instead of `unknown` |
| `ai_request_failed` | `AIService.ts:1319` | AI API request fails | `provider`<br/>`errorType` (a fixed cause from `FAILURE_CAUSES` in `failureCause.ts`)<br/>`httpStatus` (optional)<br/>`retryAttempt` | v0.45.25 (2025-11-14) | (pending release): Added `resume_mismatch` and `stream_closed` buckets to `errorType`<br/>(pending release): Added causes split out of `unknown` and `httpStatus`; now also sent for `claude-code-cli` when an upstream failure is shown in the transcript |
| `ai_provider_start_failed` | `failureTelemetry.ts`, from `MessageStreamingHandler.ts` and `claudeCliLauncherSingleton.ts` | A provider could not start, so the prompt was never sent to it | `provider`<br/>`stage` (initialize/cli_not_installed/cli_launch)<br/>`errorCategory` (a fixed cause from `FAILURE_CAUSES` in `failureCause.ts`)<br/>`httpStatus` (optional) | (pending release) |  |
| `ai_session_resumed` | `AIService.ts:2016` | User intentionally opens session from history (not app startup, tab switching, or session reload) | `provider`<br/>`messageCount` (0, 1, 2-4, 5-9, 10+)<br/>`ageInDays` (today/1-day/2-6-days/1-4-weeks/1-3-months/3-months-plus) | v0.45.25 (2025-11-14) | v0.48.13 (2025-12-17): Fixed to no longer fire on app startup, tab switching, or session reload |
| `cancel_ai_request` | `AIService.ts:1491` | User cancels active AI request | `provider` | v0.45.25 (2025-11-14) | (pending release): `provider` is the session's provider; most providers reported `unknown` before |
| `ai_diff_accepted` | `DiffApprovalBar.tsx:315, 436`<br/>`TabEditor.tsx:1382` | User accepts diff or all diffs (markdown/code/mockup) | `acceptType` (partial/all)<br/>`replacementCount`<br/>`fileType` (mockup, optional) | v0.45.25 (2025-11-14) |  |
| `ai_diff_rejected` | `DiffApprovalBar.tsx:380, 450`<br/>`TabEditor.tsx:1442` | User rejects diff or all diffs (markdown/code/mockup) | `rejectType` (partial/all)<br/>`replacementCount`<br/>`fileType` (mockup, optional) | v0.45.25 (2025-11-14) |  |
| `session_reparented` | `SessionListItem.tsx:290` | User drags session to change parent (workstream reassignment) | `had_previous_parent`<br/>`workspace_path` | (pending release) |  |
| `ai_effort_level_changed` | `SessionTranscript.tsx` | User changes effort level for Opus 4.6 adaptive reasoning | `effort_level` (low/medium/high/max)<br/>`previous_level` (low/medium/high/max) | (pending release) |  |
| `ai_thinking_mode_changed` | `SessionTranscript.tsx` | User changes Claude Agent extended thinking mode | `thinking_mode` (enabled/disabled)<br/>`previous_mode` (enabled/disabled)<br/>`model` | (pending release) |  |
| `ai_mode_changed` | `SessionTranscript.tsx` | User switches session mode via ModeTag or Shift+Tab | `from` (planning/agent)<br/>`to` (planning/agent)<br/>`provider` (string)<br/>`session_id` (string) | (pending release) | Auto mode is no longer user-selectable; it activates transparently via the "Allow All" trust level for supported providers |
| `exit_plan_mode_response` | `SessionTranscript.tsx:923, 943, 974, 1060` | User responds to plan completion confirmation | `decision` (approved/denied/start_new_session/cancelled)<br/>`has_feedback` (boolean, for denied only)<br/>`is_worktree` (boolean, for start_new_session only) | (pending release) |  |
| `ask_user_question_answered` | `SessionTranscript.tsx:1081` | User answers an AskUserQuestion prompt from Claude | `numQuestions` (number of questions answered) | (pending release) |  |
| `mobile_push_requested` | `mobilePushRequest.ts` | Desktop asks the sync server to notify the user's phone, and the server acknowledges | `reason` (session_complete/cli_turn_complete/agent_error/awaiting_human/notify_urgent/unspecified)<br/>`forced` (boolean)<br/>`accepted` (boolean)<br/>`attemptedCount`<br/>`deliveredCount`<br/>`rejection` (no_registered_tokens/rate_limited/suppressed_active_device/unknown_session/provider_error/no_ack/null) | (pending release) |  |
| `ask_user_question_cancelled` | `SessionTranscript.tsx:1087` | User cancels an AskUserQuestion prompt | None | (pending release) |  |
| `git_commit_proposal_response` | `GitCommitConfirmationWidget.tsx:600, 672` | User responds to AI-generated git commit proposal | `action` (committed/cancelled/error)<br/>`file_count` (1-5/6-10/11-20/20+)<br/>`success` (boolean, for committed only)<br/>`partial_files` (count of files staged as a hunk subset)<br/>`hunks_deselected` (count of hunks left out across those files) | (pending release) | (pending release): Added partial_files and hunks_deselected for hunk-level staging |

### Claude Code (MCP)

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `claude_code_session_started` | `AIService.ts:2579` | Claude Code provider initializes session | `mcpServerCount`<br/>`slashCommandCount`<br/>`agentCount`<br/>`skillCount`<br/>`pluginCount`<br/>`toolCount`<br/>`helperMethod` (electron/standalone)<br/>`configuredProvider` (optional: anthropic/aws-bedrock/google-vertex/xai/openai/azure-openai/gemini/mistral/groq/cohere) | v0.45.25 (2025-11-14) | (pending release): Added helperMethod property to track which executable method is used for spawning Claude Code subprocess<br/>(pending release): Added configuredProvider property to track which AI provider is configured via environment variables |
| `slash_command_suggestion_clicked` | `SlashCommandSuggestions.tsx:117` | User clicks a slash command suggestion pill in empty session | `commandName`<br/>`packageId` | v0.47.2 (2025-12-10) |  |
| `action_prompt_inserted` | `ActionPromptsDropdown.tsx` | User picks an action from the composer Actions dropdown, inserting its body into the AI draft | `actionCount` (number of actions in the workspace's ai-actions.md)<br/>`bodyLength` (length of the inserted prompt body) | (pending release) |  |
| `action_prompt_launched_new_session` | `ActionPromptsDropdown.tsx` | User picks an action that launches a new session from the composer Actions dropdown | `actionCount` (number of actions in the workspace's ai-actions.md)<br/>`bodyLength`<br/>`model` (the model the action pins, or null)<br/>`foreground`<br/>`autoSubmit`<br/>`worktree`<br/>`source` (`builtin` for a generated "Review with <agent>" action, `file` for one from ai-actions.md) | (pending release) |  |
| `mobile_action_prompt_launched_new_session` | `SessionDetailView.swift` | User picks a `launch: new-session` action from the mobile Actions picker | `model` (the model the action pins, or `inherit`) | (pending release) |  |

### OpenAI Codex

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `codex_session_started` | `AIService.ts` | Codex provider initializes session (first message) | `model` (e.g., gpt-5.3-codex)<br/>`mcpServerCount`<br/>`isResumedThread` (boolean)<br/>`permissionMode` (optional: allow-all/bypass-all) | (pending release) |  |

### Blitz Mode

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `blitz_created` | `BlitzHandlers.ts:275` | User creates a blitz (parallel worktree sessions) | `worktree_count`<br/>`model_count`<br/>`prompt_length`<br/>`duration_ms`<br/>`error_count` | (pending release) |  |

### Session/File Sharing

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `content_shared` | `ShareHandlers.ts` | User shares a session or file as an encrypted link | `content_type` (session/file)<br/>`is_update` (boolean) | (pending release as of c28302ea) |  |
| `share_deleted` | `ShareHandlers.ts` | User deletes (unshares) a shared session or file | None | (pending release as of c28302ea) |  |

### Nimbalyst Teams and Collaboration

The canonical property allowlists live in `packages/electron/src/shared/analytics/teamAnalytics.ts`. Renderer and main-process emitters use the shared adapters, which validate every event at runtime and reject unknown properties, identifying value shapes, raw paths, URLs, and emails. Counts, durations, retry counts, and query lengths use bounded category helpers.

| Event family | Events | Authoritative success seam |
| --- | --- | --- |
| Organization and membership | `team_surface_opened`, `team_organization_created`, `team_organization_switched`, `team_invitation_sent`, `team_invitation_accepted`, `team_sign_in_completed`, `team_member_role_changed`, `team_member_removed`, `team_organization_merged`, `team_organization_deleted`, `team_operation_failed` | Organization service response, resolved invitation deep link, completed sign-in, or explicit surface transition |
| Invitation landing | `invite_landing_viewed`, `invite_landing_failed`, `invite_first_open`, `invite_deep_link_followed`, `invite_download_clicked` | Web-console invitation callback, the invitee's first opened document/tracker item/request, or an explicit desktop-offer action |
| Project walk | `team_project_walk_presented`, `team_project_walk_completed` | Visible desktop project-walk dialog or its completed/skipped outcome |
| Project sharing and access | `team_project_added`, `team_project_identity_changed`, `team_project_moved`, `team_project_access_changed` | Project-sharing service response |
| Shared-document discovery | `collab_home_opened`, `collab_home_searched` | Visible Shared Docs home and debounced committed search |
| Shared-document lifecycle | `collab_document_created`, `collab_document_opened`, `collab_document_first_edited`, `collab_document_action`, `collab_operation_failed` | Creation orchestrator, successful tab open/reuse, first local Yjs mutation, or accepted document action |
| Shared-folder lifecycle | `collab_folder_created`, `collab_folder_renamed`, `collab_folder_moved`, `collab_folder_deleted`, `collab_folder_link_copied` | Accepted folder mutation or successful link copy |
| Shared trackers | `tracker_item_clicked`, `tracker_table_sort`, `tracker_item_mutated`, `tracker_item_scope_changed`, `tracker_mutation_rejected` | Tracker service mutation, explicit view interaction, or sync-rejection seam |
| Collaboration health | `collab_sync_attempt_completed`, `collab_outbox_replay_completed`, `collab_share_asset_migration_completed`, `collab_server_mutation_rejected`, `tracker_drain_aborted` | Coalesced client-observed terminal attempt or replay/migration/rejection outcome; the drain abort fires when the reconnect drain refuses to run on an unresolved sharing policy |

Common Teams properties are low-cardinality subsets of `surface`, `entryPoint`, `source`, `outcome`, `errorCategory`, `actorType`, `callerRole` (`owner`, `admin`, `member`, `viewer`, or `unknown`), `documentType`, `editorCategory`, `collaborationScope`, `resourceType`, `connectionPath`, `encryptionMode`, `durationCategory`, and the defined count/retry buckets. Event-specific enums and permitted fields are enforced by the shared contract.

The signup funnel uses these bounded properties: `team_invitation_accepted` adds `entryPoint=deep_link`, the exact bounded `status` from invite resolution (`accepted`, `already-member`, `sign-in-required`, `not-found`, or `error`), and `projectMatched`; `team_sign_in_completed` records `membershipState` (`pending`, `active`, or `mixed`) plus `organizationCountBucket`; `team_project_walk_completed` records `folderSource` (`clone`, `bind`, or `not_applicable`) and `skipped`. Console events always set `surface=web_console`. `invite_first_open` adds `kind` (`document`, `tracker`, or `request`) and fires at most once per browser session; the desktop-offer events add `placement` (`welcome`, `empty_org`, or `gutter`). Both are enum-validated by `invitationAnalyticsContract.ts`, which rejects any value outside its declared set — a free string is exactly the shape an email address or org id would arrive as. No console event identifies the Stytch member or includes callback URL data.

`invite_handoff_shown` and `invite_browser_instead_chosen` were retired with the desktop interstitial they measured: once the browser is the default landing, "chose the browser instead" can only ever be zero. `invite_deep_link_followed` lost its `auto` property at the same time — nothing navigates to `nimbalyst://` on the invitee's behalf any more, so every follow is a deliberate click. Historical data for the retired events predates that change and is not comparable to the current funnel.

Never add organization, project, document, folder, member, account, room, or session IDs to these events. Also forbidden are names, email addresses, titles, filenames, paths, git remotes, raw errors, URLs, tokens, content, payloads, and exact values where a bucket exists.

#### Volume rules

Several of these seams are reached by debounced autosave or by a retrying transport rather than by a discrete user action. Emitting one event per occurrence would both distort the metrics and cost real money, so the following caps are part of the contract — do not remove them when adding a call site:

| Seam | Cap | Why |
| --- | --- | --- |
| `tracker_item_mutated` with `action=field_changed` | One per item per 10 minutes, shared across the IPC and MCP paths (`trackerMutationAnalytics.ts`) | Field saves arrive on a 500ms typing debounce. Discrete actions (`created`, `status_changed`, `assigned`, `commented`, `deleted`) are never throttled. |
| Tracker body content saves | Not instrumented at all | The body editor autosaves every 800ms. First-edit intent is already covered by `collab_document_first_edited`. |
| `collab_sync_attempt_completed` | One per resource per 60 seconds (`collaborationHealth.ts`) | A flapping socket can restart an attempt in a tight loop. |
| `collab_outbox_replay_completed` | One per document per 5 minutes (`CollaborativeTabEditor.tsx`) | Every local edit enqueues an outbox entry, so cycles complete continuously while typing. |
| `collab_document_first_edited` | Once per open lifecycle | Fired from the Yjs local-update callback, which fires per keystroke. |
| `tutorial_progressed` | Once per milestone per tutorial workspace per app run (`tutorialAnalytics.ts`) | `prompt_sent` sits on the send path, which a user in the tutorial hits repeatedly. The question is "did they ever get this far", not how often. |

Health-event caps apply to **every outcome equally**. Suppressing only successes (or only failures) would bias the failure-rate alerts these events feed.

### Session Export

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `session_exported` | `ExportHandlers.ts` | User exports a session as HTML file or copies to clipboard | `format` (html/clipboard/pdf) | (pending release as of c28302ea) |  |

### Claude Code Session Import

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `claude_code_import_dialog_opened` | `ApplicationMenu.ts` | User opens the Import Claude Code Sessions dialog from the File menu | `source` (file_menu) | (pending release) |  |
| `claude_code_import_completed` | `ClaudeCodeSessionHandlers.ts` | Sync of selected Claude Code sessions finishes | `successCount`<br/>`failureCount`<br/>`messagesAdded`<br/>`sessionsRequested` | (pending release) |  |

### Feature Toggles

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `beta_feature_toggled` | `BetaFeaturesPanel.tsx` | User toggles a beta feature or "Enable All" | `feature_tag` (e.g., blitz/codex or 'all')<br/>`enabled` (boolean) | (pending release as of c28302ea) |  |
| `alpha_feature_toggled` | `AdvancedPanel.tsx` | User toggles an alpha feature, "Enable All", or switches release channel | `feature_tag` (e.g., sync/voice-mode/super-loops or 'all')<br/>`enabled` (boolean)<br/>`source` (toggle/channel_switch) | (pending release as of c28302ea) |  |
| `auto_commit_toggled` | `AdvancedPanel.tsx` | User toggles auto-approve commits setting | `enabled` (boolean) | (pending release as of c28302ea) |  |

### MCP Server Configuration

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `mcp_server_added` | `MCPServersPanel.tsx:1003` | User successfully saves an MCP server configuration (add or edit) | `templateId` (null if custom)<br/>`scope` (user/workspace)<br/>`isCustom`<br/>`authType` (oauth/api-key/none)<br/>`transportType` (stdio/sse/http)<br/>`isNew` (true if adding, false if editing) | (pending release as of 4734f601) | (pending release as of 8a7a1220): Renamed from mcp_server_configured, added isNew property, added http transportType |
| `mcp_server_test_result` | `MCPServersPanel.tsx:1134` | User tests MCP server connection | `templateId` (null if custom)<br/>`success`<br/>`errorType` (command_not_found/timeout/auth_failure/network/other/exception, only on failure)<br/>`durationMs` | (pending release as of 4734f601) |  |
| `mcp_oauth_authorize` | `MCPServersPanel.tsx`<br/>`mcpOAuthAnalytics.ts` | OAuth authorization attempt completes (success or failure) | `templateId` (known built-in template ID or null)<br/>`success`<br/>`outcome` (authorized/rejected/timed_out/failed)<br/>`errorType` (invalid_config/timeout/browser_launch/stale_pending_auth/port_conflict/command_unavailable/provider_rejected/dynamic_registration_unsupported/callback_validation/token_exchange/network/process_error/process_exit/issuer_mismatch/resource_mismatch/insecure_endpoint/authorization_server_changed/credential_storage_unavailable/cancelled/ipc_error/unknown, only on failure)<br/>`retryAfterCacheClear` (true only for cache-clear retries) | (pending release as of 4734f601) | (pending release as of 8a7a1220): Renamed from mcp_oauth_result, added stale_port errorType<br/>(pending release): Replaced the catch-all auth_rejected/exception values with bounded observable outcome/error categories; added an analytics allowlist that excludes raw OAuth errors, provider text, URLs, codes, tokens, state values, and paths; cache-clear retry failures are now captured as well as successes<br/>(pending release): Added issuer_mismatch/resource_mismatch/insecure_endpoint/authorization_server_changed/credential_storage_unavailable/cancelled for Nimbalyst's own OAuth client; the process_* categories now come only from stored npx mcp-remote commands the gateway does not reproduce |

### Terminal

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `terminal_created` | `TerminalHandlers.ts:118` | User creates a new terminal session | `shell` (zsh/bash/fish/unknown)<br/>`source` (panel/worktree) | (pending release as of 9830e6b0) | (pending release): Added source property |

### AI Tool Execution

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `apply_diff_tool` | `ToolExecutor.ts:55` | AI applies diff/code replacement via tool | None | v0.45.25 (2025-11-14) |  |
| `ai_stream_content_used` | `ToolExecutor.ts:115` | AI streams content to document via tool | None | v0.45.25 (2025-11-14) |  |
| `create_document_tool` | `ToolExecutor.ts:245` | AI creates new document via tool | None | v0.45.25 (2025-11-14) |  |
| `execute_custom_tool` | `ToolExecutor.ts:358` | AI executes custom MCP tool | None | v0.45.25 (2025-11-14) |  |

### AI Configuration

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `ai_provider_configured` | `GlobalSettingsScreen.tsx:276` | User enables/disables AI provider in settings | `provider`<br/>`modelCount`<br/>`action` (enabled/disabled) | v0.45.25 (2025-11-14) |  |
| `ai_model_selected` | `GlobalSettingsScreen.tsx:377` | User selects specific AI model | `provider`<br/>`modelName` | v0.45.25 (2025-11-14) |  |

### Attachments

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `add_attachment` | `AttachmentService.ts:112` | User attaches file to AI chat message | None | v0.45.25 (2025-11-14) |  |
| `delete_attachment` | `AttachmentService.ts:148` | User removes attachment from message | None | v0.45.25 (2025-11-14) |  |

### Project Settings & Packages

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `project_settings_opened` | `ProjectSettingsScreen.tsx:55` | User opens project settings screen | `isFirstTime`<br/>`totalPackages`<br/>`installedPackages` | v0.45.25 (2025-11-14) |  |
| `package_installed` | `ProjectSettingsScreen.tsx:79` | User successfully installs package | `packageId`<br/>`packageName` | v0.45.25 (2025-11-14) |  |
| `package_install_failed` | `ProjectSettingsScreen.tsx:91` | Package installation fails | `packageId`<br/>`error` | v0.45.25 (2025-11-14) |  |
| `package_uninstalled` | `ProjectSettingsScreen.tsx:116` | User successfully uninstalls package | `packageId`<br/>`packageName` | v0.45.25 (2025-11-14) |  |
| `package_uninstall_failed` | `ProjectSettingsScreen.tsx:128` | Package uninstallation fails | `packageId`<br/>`error` | v0.45.25 (2025-11-14) |  |

### Extensions

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `extension_toggled` | `InstalledExtensionsPanel.tsx:81` | User enables or disables an extension | `action` (enabled/disabled) | v0.45.25 (2025-11-14) |  |

### Menu & Application

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `menu_action_used` | `ApplicationMenu.ts:476, 968` | User clicks certain menu items | Varies by menu item | v0.45.25 (2025-11-14) |  |
| `global_settings_opened` | `ApplicationMenu.ts:517, 1282`<br/>`AIModelsWindow.ts:50` | User opens global settings or AI models window | None | v0.45.25 (2025-11-14) |  |
| `help_accessed` | `ApplicationMenu.ts:1336, 1348, 1363, 1381, 1396, 1408, 1423`<br/>`helpMenuActions.ts:16` | User clicks help menu items | Varies by help item (`helpType: 'tutorial'` for Launch Tutorial) | v0.45.25 (2025-11-14) |  |
| `keyboard_shortcut_used` | `AnalyticsHandlers.ts:29` | User triggers keyboard shortcut (reported from renderer) | `shortcut`<br/>`context` | v0.45.25 (2025-11-14) |  |
| `toolbar_button_clicked` | `AnalyticsHandlers.ts:37` | User clicks toolbar button (reported from renderer) | `button`<br/>`isFirstUse` | v0.45.25 (2025-11-14) |  |
| `social_link_clicked` | `DiscordInvitation.tsx:99` | User clicks a social media link or Discord link in the community popup | `channel` (discord/linkedin/youtube/x/tiktok/instagram) | (pending release) |  |

### System & Database

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `uncaught_error` | `ErrorNotificationService.ts:210, 242` | Uncaught exception or unhandled promise rejection in renderer | `errorType` (exception/unhandled_rejection)<br/>`errorCategory` (TypeError/ReferenceError/Error/etc) | v0.47.2 (2025-12-10) | (pending release): Added `errorSource` (our bundle name without its hash, `external` or `unknown`), `errorLine` and `errorColumn` |
| `main_process_error` | `uncaughtException.ts` | Uncaught exception in the main process. Once per app run for each distinct error. A native crash of the main process sends nothing | `errorCategory` (standard error class or `other`)<br/>`errorCode` (Node or SQLite code, or `none`)<br/>`errorSource`<br/>`errorLine`<br/>`errorColumn`<br/>`uptimeBucket` (under_1m/under_10m/under_1h/over_1h) | (pending release) |  |
| `window_process_gone` | `WindowManager.ts`<br/>`MenuBarIslandWindow.ts` | A window's renderer process died. At most five per app run for each window kind and reason | `window` (main/menu_bar_island)<br/>`reason` (Electron's reason, such as `crashed` or `oom`)<br/>`exitCode`<br/>`crashNumber` (1-5)<br/>`uptimeBucket` | (pending release) |  |
| `window_unresponsive` | `unresponsiveHandler.ts` | The "window is not responding" dialog opens. At most five per app run | `window`<br/>`uptimeBucket` | (pending release) |  |
| `extension_start_failed` | `extensionHostWiring.ts` (backend)<br/>`registerExtensionSystem.ts` (renderer) | An extension did not load, or its backend module crashed. Once per run for each extension, runtime and phase | `extensionId` (only `com.nimbalyst.*`, otherwise `third_party`)<br/>`runtime` (backend/renderer)<br/>`phase` (start/running)<br/>`errorCategory` (a fixed cause from `FAILURE_CAUSES` in `failureCause.ts`)<br/>`exitCode` (optional) | (pending release) |  |
| `mcp_server_start_failed` | `MessageStreamingHandler.ts` | A Claude Agent session first reports an MCP server as failed, including one that had connected. Once per run for each server. Other agents do not report server status | `provider`<br/>`serverKind` (nimbalyst/claude_connector/user)<br/>`errorCategory` (a fixed cause from `FAILURE_CAUSES` in `failureCause.ts`)<br/>`httpStatus` (optional) | (pending release) |  |
| `database_error` | `PGLiteDatabaseWorker.ts`<br/>`DatabaseErrorTelemetry.ts` | PGLite or SQLite database operation fails; identical backend/operation/category/code/sqlState/table signatures are emitted at most once per minute, with the occurrences in between counted, while every occurrence remains in local logs | `backend` (pglite/sqlite)<br/>`operation` (read/write)<br/>`errorCategory` (availability/concurrency/constraint/corruption/permission/query/resource/schema/storage/timeout/unknown)<br/>`errorCode` (fixed enum documented in `DatabaseErrorTelemetry.ts`)<br/>`sqlState` (engine code such as `42P01`/`SQLITE_BUSY`, or `none`)<br/>`tableName` (allowlisted core table/`transaction`/system_catalog/unknown)<br/>`suppressedSinceLastReport` | v0.45.25 (2025-11-14) | (pending release): Replaced raw heuristic `errorType` and unconstrained SQL identifier extraction with privacy-safe categories/codes, backend attribution, allowlisted table names, and rate limiting, after a single session emitted ~62k events on 2026-08-03 that were all `errorType: unknown`; added SQLite coverage<br/>(pending release): `tableName` covers the tables added since the list was written, and no longer reports `unknown` for core queries that use `EXTRACT(... FROM ...)` |
| `local_wiki_export` | `personalPagesExportIpc.ts` (phases from `personalPagesExport.ts`) | User runs Export on the Wiki's Local section to copy database Personal pages into the Local wiki folder; sent before copying (`started`) and when it ends (`completed`/`failed`). Not yet on the server-side allow-list, so it is dropped at ingestion until added there | `phase` (started/completed/failed)<br/>`pageCount`, `typePlacementCount`, `itemPlacementCount` (started)<br/>`exported` (completed/failed)<br/>`alreadyInWiki`, `skipped`, `typePlacementsExported` (completed) | (pending release) |  |
| `database_corruption_detected` | `PGLiteDatabaseWorker.ts:131` | Database corruption detected during initialization | `hasBackups` | v0.45.25 (2025-11-14) |  |
| `database_corruption_recovery_choice` | `PGLiteDatabaseWorker.ts:153, 215, 222, 272` | User makes a choice in database corruption recovery dialog | `choice` (restore_from_backup/start_fresh/auto_fresh)<br/>`confirmed` (for start_fresh)<br/>`reason` (for auto_fresh) | v0.45.25 (2025-11-14) |  |
| `database_corruption_restore_result` | `PGLiteDatabaseWorker.ts:165, 185, 232, 253` | Result of attempting to restore from backup | `success`<br/>`source` (current/previous)<br/>`errorType` (verification_failed/restore_failed)<br/>`trigger` (cancel_start_fresh) | v0.45.25 (2025-11-14) |  |
| `database_init_failed_with_backups` | `PGLiteDatabaseWorker.ts:333` | Database initialization failed but backups are available | `hasBackups` (always true) | (pending release) |  |
| `database_init_failed_recovery_choice` | `PGLiteDatabaseWorker.ts:343, 399, 408` | User makes a choice in init failure recovery dialog | `choice` (restore_from_backup/start_fresh)<br/>`confirmed` (for start_fresh) | (pending release) |  |
| `known_error` | Various (see Known Error IDs below) | A recognized error condition occurs that we want to track and monitor | `errorId` (see Known Error IDs)<br/>`context` (where the error occurred)<br/>fixed categorical properties documented per error ID; never raw error text | (pending release as of c597008b) | (pending release): Removed raw `errorMessage` because truncation does not prevent usernames and filesystem paths from reaching PostHog |
| `feature_first_use` | `AIService.ts:406`<br/>`WindowManager.ts:230`<br/>`AnalyticsHandlers.ts:45` | User uses a feature for the first time | `feature`<br/>`daysSinceInstall` | v0.45.25 (2025-11-14) |  |
| `database_backend_active` | `database/initialize.ts` | Unconditional per-launch heartbeat naming the active storage backend. This is the only event that measures the whole fleet: `database_error` carries a backend but fires only on failure, and `pglite_legacy_dir_present` fires only after a migration. `pglite_dir_size_bytes` sizes the heavy tail of a forced migration | `active_backend` (pglite/sqlite)<br/>`reason` (flag-file-sqlite/flag-file-pglite-rollback/fresh-install-defaults-sqlite/existing-pglite-migration-due)<br/>`pglite_dir_size_bytes` (0 when absent)<br/>`migration_attempts` (consecutive auto-migration failures)<br/>`migration_blocked_reason` (the durable refusal reason code, or `none`)<br/>`cutover_reconcile` (what startup did about an interrupted cutover: `none`/`nothing_moved_yet`/`source_preserved_target_ready`/`source_preserved_no_target`/`source_preserved_live_source_intact`/`backend_committed_target_ready`/`backend_committed_target_missing`/`already_finished`/`source_missing_everywhere`/`live_source_would_be_clobbered`/`reconcile_attempts_exhausted`/`journal_unreadable`/`source_fingerprint_mismatch`) | (pending release) | (pending release): Added `migration_blocked_reason` so a durably-blocked install stays visible after the launch that emitted `migration_refused`; added `cutover_reconcile` so an install stuck on an unfinishable cutover is visible from the next launch onward rather than only in local logs. `cutover_reconcile` also covers the two fail-closed verdicts: `journal_unreadable` (a cutover was running and its journal cannot be parsed, so startup refused to infer a backend) and `source_fingerprint_mismatch` (the preserved copy is no longer the directory the journal recorded, so it was not moved back). Both are bounded reason codes; no path or byte count travels |
| `remote_host_list_migration` | `remoteHosts/hostListSettings.ts` | The host list of an earlier version (`remote-hosts.json`, never written) is turned into the current one (`remote-hosts-v2.json`). Sent before anything is written and again when it ended. Read in UserCurrent; PostHog drops it | `phase` (starting/ended)<br/>starting: `records`, `hosts`, `stores`, `storesWithoutHost` (counts; -1 when the folders could not be listed)<br/>ended: `ok`, `reason` (fixed text, when not ok) | (pending release) |  |
| `remote_host_list_opened` | `remoteHosts/hostListSettings.ts` | Once per launch of an install that has, or had, a remote host: which list was used. Read in UserCurrent; PostHog drops it | `plan` (current/backup/takeIn/none/refuse)<br/>`problem` (none/notSaved/copyUsed/copyNotSaved/unreadable/notTakenIn/newer)<br/>`hosts`, `unreadHosts` (counts)<br/>`previousFile` (absent/unreadable/records)<br/>`newFile` (absent/unread/invalid/newer/list) | (pending release) |  |
| `migration_completed` | `database/sqlite/migrationEventMapper.ts` | A PGLite → SQLite cutover finished successfully, whether by full migration or by adopting a dry-run. Emitted once per operation id by the main-owned mapper; the worker returns a typed domain result and never names an event | `operation` (migrate/adopt)<br/>`trigger` (auto/manual)<br/>`source_bytes_bucket` (none/lt_32mib/lt_256mib/lt_1gib/lt_3gib/lt_8gib/gte_8gib)<br/>`target_rows_bucket` (unknown/zero/1_9/10_99/100_999/1000_plus)<br/>`duration_ms`<br/>`tables_migrated`<br/>`spot_check_count`<br/>`foreign_key_violations`<br/>`integrity_check` ("ok")<br/>`attempt` / `gave_up` (auto only) | (pending release) | (pending release): Replaced the raw `pglite_dir_size_bytes` with `source_bytes_bucket`; absorbed `migration_adopted_dry_run` via `operation` |
| `migration_refused` | `database/sqlite/migrationEventMapper.ts` | The product looked at the install and declined to migrate or adopt: the source is missing, unreadable, contradicted by a larger copy on disk, or there is not enough free space. A refusal is a durable verdict recorded in the backend state — it does **not** consume one of the three transient auto-migration attempts, and it clears when the user retries from Settings or the measured facts move to a different bucket. Sizes and counts are bucketed here; the exact figures stay in `main.log` | `operation` (migrate/adopt)<br/>`trigger` (auto/manual)<br/>`reason_code` (backup_dwarfs_live/projects_without_sessions/source_unreadable/source_missing/insufficient_disk)<br/>`live_bytes_bucket`<br/>`largest_backup_bytes_bucket`<br/>`configured_projects_bucket` (unknown/zero/1_9/10_99/100_999/1000_plus)<br/>`source_sessions_bucket`<br/>`free_disk_bytes_bucket` (insufficient_disk only) | (pending release) | (pending release): Replaces `migration_refused_implausible_source` and `migration_auto_preflight_failed`; dropped the free-form `reason` string |
| `migration_failed` | `database/sqlite/migrationEventMapper.ts` | A migration or adoption broke before cutover. Distinct from `migration_refused`: this one counts against the three auto-migration attempts | `operation` (migrate/adopt)<br/>`trigger` (auto/manual)<br/>`phase` (optional: closing-pglite/opening-pglite/opening-sqlite/migrating/catching-up*/verifying-*/cutover)<br/>`errorCategory` (fixed enum)<br/>`errorCode` (fixed enum)<br/>`sqlState` (engine code or `none`)<br/>`attempt` (1-3, auto only)<br/>`gave_up` (auto only) | (pending release) | (pending release): Absorbed `migration_auto_failed` and `migration_adopt_failed`; added `operation`/`trigger` |
| `migration_rollout_decision` | `database/sqlite/migrationEventMapper.ts` | The automatic-migration exposure decision for one PGLite install, emitted once per install per rollout `configVersion` before any destructive step. This is the denominator for the SQLite ramp gates. An install whose analytics client is not up or is opted out sends nothing and retries on a later launch | `configVersion` (an accepted ramp version, or `none`)<br/>`evaluated_channel` (alpha/stable)<br/>`source_bytes_bucket` (none/lt_32mib/lt_256mib/lt_1gib/lt_3gib/lt_8gib/gte_8gib)<br/>`decision` (attempt_auto/stay_pglite/offer_consent/offer_recovery)<br/>`skip_reason` (none/rollout_disabled/authorization_unavailable/authorization_expired/authorization_invalid/channel_mismatch/unsupported_config_version/source_above_ceiling/source_missing/source_unreadable/durably_blocked/insufficient_disk/recovery_recommended/rollback_selected/migration_in_progress/attempts_exhausted/preflight_unavailable) | (pending release) |  |
| `migration_consent_prompt_shown` | `renderer/hooks/useOnboarding.ts` | The launch dialog offering to migrate a PGLite database above the automatic SQLite ceiling was shown. At most once per launch, to the first window, and never after the user answered it | `source_bytes_bucket` (lt_8gib/gte_8gib) | (pending release) |  |
| `migration_consent_prompt_answered` | `renderer/hooks/useOnboarding.ts` | The user answered the migration consent dialog. Accepting starts a manual migration, whose outcome arrives as `migration_completed` / `migration_failed` with `trigger: manual` | `answer` (accepted/dismissed)<br/>`source_bytes_bucket` (lt_8gib/gte_8gib) | (pending release) |  |
| `pglite_legacy_dir_present` | `database/initialize.ts` | Heartbeat fired at startup when a `pglite-db.migrated-*` directory still exists; gates the decision to retire the PGLite reader | `active_backend` (sqlite/pglite) | (pending release) |  |
| `session_task_history_trimmed` | `services/RepositoryManager.ts` | Once per install, after the one-time trim of oversized session task lists exported and verified the removed entries, and before any row is written. Measures how much task history installs had accumulated | `sessions` (rows trimmed)<br/>`entries` (task entries removed)<br/>`agentReports` (subagent reports exported) | (pending release) |  |
| `database_init_failure_dialog` | `main/database/showDatabaseStartupFailure.ts` | The database-failure dialog was shown, and what the user did with it. Previously this dialog was invisible in telemetry, so there was no way to see how many users it sent to delete their database | `backup_count` (restorable copies found on disk)<br/>`largest_backup_bytes`<br/>`action` (restore_succeeded/restore_failed/show_backups/copy_diagnostics/retry_startup/quit) | (pending release) | (pending release): `action` gained the two restore outcomes — the Restore button previously performed a reveal, so `restore_*` could never be reported |
| `database_recovery_started` | `database/recovery/recoveryEventMapper.ts` | A selected-artifact recovery began, emitted **before** the first destructive operation so a process that dies mid-recovery has still reported that it started. This is the gap that hid #1347 for nine months: the old recovery event was only computed if the same process finished initialization | `trigger` (settings/failure-dialog/backup-restore)<br/>`backend` (pglite/sqlite)<br/>`candidate_size_bucket` / `live_size_bucket` (empty/under-32mb/under-256mb/under-1gb/under-3gb/over-3gb)<br/>`reason_code` (assessment reason, or `none` on the rolling-backup path) | (pending release) |  |
| `database_recovery_succeeded` | `database/recovery/recoveryEventMapper.ts` | A recovery completed: the replacement was staged, fully verified, swapped in by rename, reopened, and read back the expected content through the production proxy | `trigger`<br/>`backend`<br/>`candidate_size_bucket` | (pending release) |  |
| `database_recovery_failed` | `database/recovery/recoveryEventMapper.ts` | A recovery refused or broke. Every value is a closed union; no message text or path travels. `rolled_back` distinguishes "the swap was undone and the old database is back" from "both copies are on disk and startup will reconcile from the journal" | `trigger`<br/>`backend`<br/>`code` (unknown_candidate/not_eligible/facts_changed/quiesce_failed/snapshot_failed/stage_failed/verification_failed/candidate_empty/swap_failed/reopen_failed/final_verify_failed)<br/>`failed_step` (reassess/quiesce/snapshot/stage/verify/swap-displace/swap-promote/reopen/final-verify/none)<br/>`rolled_back` | (pending release) |  |
| `pglite_corruption_backup_present` | `database/initialize.ts` | Heartbeat fired at startup when a `pglite-db.backup-*` directory exists — the worker renamed a database aside as corrupt. Previously this recovery had no fleet signal, so an install could run indefinitely on an empty database unnoticed. A large `backup_dir_bytes` next to a near-empty `live_pglite_dir_bytes` is the fingerprint of a silent wipe with data still recoverable | `active_backend` (pglite/sqlite)<br/>`reason` (backend selector reason)<br/>`backup_dir_count`<br/>`backup_dir_bytes` (largest renamed-aside dir)<br/>`live_pglite_dir_bytes` (0 when absent) | (pending release) |  |
| `migration_dry_run_completed` | `ipc/MigrationHandlers.ts` | Alpha-grade preview: migration ran against a live PGLite to a throwaway SQLite dir without cutover | `target_rows_bucket` (unknown/zero/1_9/10_99/100_999/1000_plus)<br/>`duration_ms`<br/>`tables_migrated`<br/>`sqlite_file_bytes_bucket` (estimated post-cutover footprint; none/lt_32mib/lt_256mib/lt_1gib/lt_3gib/lt_8gib/gte_8gib)<br/>`pglite_dir_bytes_bucket` (current PGLite footprint; same buckets)<br/>`foreign_key_violations`<br/>`integrity_check` | (pending release) |  |
| `migration_dry_run_failed` | `ipc/MigrationHandlers.ts` | Dry-run aborted before completion (schema open / read / verification failure); cancellations are not reported | `errorCategory` (fixed enum)<br/>`errorCode` (fixed enum)<br/>`sqlState` (engine code or `none`) | (pending release) | (pending release): Replaced raw error message with privacy-safe category/code |

#### Known Error IDs

The `known_error` event uses an `errorId` property to identify specific error conditions. This allows us to track patterns of known issues without creating a separate event for each one.

| Error ID | File(s) | Description | Additional Properties |
| --- | --- | --- | --- |
| `pglite_wasm_runtime_crash` | `index.ts` | PGLite WASM runtime crashed during database initialization (often resolved by restarting computer). Selected by the same check that routes the recovery dialog, so it also covers `DATABASE_INIT_FAILED` | `context`: database_initialization<br/>`backend` (pglite/sqlite)<br/>`errorCategory` (fixed enum)<br/>`errorCode` (fixed enum)<br/>`sqlState` (engine code or `none`) |
| `database_initialization_failed` | `index.ts` | PGLite or SQLite database initialization failed for any other reason | `context`: database_initialization<br/>`backend` (pglite/sqlite)<br/>`errorCategory` (fixed enum)<br/>`errorCode` (fixed enum)<br/>`sqlState` (engine code or `none`); raw error text remains in local logs only |
| `image_compression_failed` | `AttachmentService.ts:136` | Image compression failed when saving attachment (original image is used as fallback) | `context`: attachment_save<br/>`errorType`: heic_decode_failed/unsupported_format/compression_failed/unexpected<br/>`mimeType`: original image mime type |
| `share_upload_failed` | `ShareHandlers.ts` | Share upload failed (session or file) | `context`: share<br/>`content_type`: session/file |
| `share_not_signed_in` | `ShareHandlers.ts` | User attempted to share but is not signed in | `context`: share<br/>`content_type`: session/file |

### Onboarding & Walkthrough

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `developer_mode_changed` | `onboardingAnalytics.ts` (initial)<br/>`AdvancedPanel.tsx` (settings) | User changes developer mode setting (initial or subsequent) | `developer_mode` (boolean)<br/>`source` (onboarding/settings)<br/>`is_initial` (boolean) | (pending release) |  |
| ~~`unified_onboarding_skipped`~~ | ~~`App.tsx`~~ | ~~User skips the unified onboarding flow~~ | ~~None~~ | (pending release) | **REMOVED**: the onboarding overlay is gone; first-run setup on the start page cannot be skipped separately, and `onboarding_completed` fires for every install |
| ~~`feature_walkthrough_completed`~~ | ~~`FeatureWalkthrough.tsx`~~ | ~~User completes or skips the feature walkthrough~~ | ~~`total_time_ms`<br/>`slide_times` (object with editor/mockup/agent keys)<br/>`skipped` (boolean)<br/>`skipped_at_slide` (editor/mockup/agent, only if skipped)~~ | v0.45.25 (2025-11-14) | **DEPRECATED**: No longer sent; walkthrough slides removed in unified onboarding |
| ~~`onboarding_completed`~~ | ~~`OnboardingDialog.tsx`~~ | ~~User completes the role/email onboarding dialog~~ | ~~`user_role`<br/>`custom_role_provided`<br/>`custom_role_text`<br/>`email_provided`~~ | v0.45.25 (2025-11-14) | **DEPRECATED**: Replaced by `unified_onboarding_completed`, then re-used (see below) |
| `onboarding_completed` | `onboardingAnalytics.ts` (via `onboardingCompletion.ts`) | Once per install, when the first project window mounts, whether or not the first-run setup on the start page was touched | `developer_mode` (boolean)<br/>`mode_changed_from_default` (boolean; Developer is preselected)<br/>`referral_source` (raw value: `search`, `social`, `friend`, `ai`, `ad`, `youtube`, `github`, `course_training`, `podcast`, `newsletter_article`, or `other`; absent when not answered)<br/>`referral_search_detail`, `referral_ai_detail`, `referral_other_detail`, `referral_social_detail` (only for the matching referral) | (pending release) | Replaces programmatic `survey sent` for the Onboarding Profile Survey.<br/>(pending release): Added YouTube, GitHub, Course/Training, Podcast, and Newsletter/Article referral sources and search query details.<br/>(pending release): Now fires for every install at first project open instead of only when the onboarding form was completed; `user_role`, `custom_role_text` and `email_provided` removed with the role and email questions; `mode_changed_from_default` added. Not sent under Playwright. |
| ~~`onboarding_deferred`~~ | ~~`App.tsx`~~ | ~~User clicks "Ask me later" on onboarding dialog~~ | ~~None~~ | v0.45.25 (2025-11-14) | **DEPRECATED**: Removed in unified onboarding |
| ~~`onboarding_skipped`~~ | ~~`App.tsx`~~ | ~~User clicks "Never ask again" on onboarding dialog~~ | ~~None~~ | v0.45.25 (2025-11-14) | **DEPRECATED**: Replaced by `unified_onboarding_skipped` |
| `start_page_shown` | `startPageAnalytics.ts` | The window with no project renders the start page | `setupPending` (boolean; first-run setup still showing)<br/>`recentCountBucket` (0, 1-3, 4-10, 11+) | (pending release) |  |
| `project_open_started` | `startPageAnalytics.ts` | The user starts opening a project from the start page | `method` (open_folder/new_project/recent/drag_drop/tutorial) | (pending release) |  |
| `project_open_cancelled` | `startPageAnalytics.ts` | A folder picker or create dialog opened from the start page is dismissed | `method` (as above) | (pending release) |  |
| `agent_readiness_reported` | `agentReadiness.ts` (main) | Once per install, when every agent probe has settled or 3 s after the first window is shown, whichever comes first | `<agent>_installed` (boolean) and `<agent>_signed_in` (`true`/`false`/`unknown`) for claude_code, openai_codex, opencode, copilot_cli, grok_build, cursor_agent and antigravity_gemini_agent<br/>`readyCount` (number of agents installed, enabled and signed in)<br/>`settled` (boolean; false when the 3 s deadline fired first) | (pending release) |  |
| `first_session_agent_switched` | `AgentReadinessStrip.tsx` | Once per install, the first time the composer says it is using Codex because Claude Agent is not signed in | `from` (`claude-code`)<br/>`to` (`openai-codex`) | (pending release) |  |
| `agent_sign_in_started` | `claudeSignIn.ts` (Claude)<br/>`agentReadinessRuntime.ts` (Codex) | The user clicks Sign in for an agent | `provider` (`claude-code`/`openai-codex`)<br/>`surface` (start_page/agent_session/files_chat/transcript_login_widget) | (pending release) |  |
| `agent_sign_in_completed` | `claudeSignIn.ts` (Claude)<br/>`agentReadiness.ts` (others) | Claude: the status re-check after the sign-in process exits reads signed in. Others: the agent reads signed in on a refresh within 15 minutes of a noted start | `provider`<br/>`surface` | (pending release) |  |
| `agent_sign_in_failed` | `claudeSignIn.ts`<br/>`agentReadinessRuntime.ts` | A sign-in ends without the agent signed in. Cancel does not fire it | `provider`<br/>`surface`<br/>`reason` (Claude: runtime_missing/env_failed/spawn_failed/timeout/exit_nonzero/still_signed_out/status_unknown; Codex: start_failed) | (pending release) |  |
| `tutorial_started` | `TutorialProjectService.ts` (via `tutorialAnalytics.ts`) | Tutorial project is opened, from any entry point (fires only when the open succeeds) | `entryPoint` (start_page/help_menu/unknown; onboarding, welcome_pane and project_manager_sidebar come only from older versions)<br/>`reused` (boolean — false the first time, when the project is materialized) | (pending release) |  |
| `tutorial_progressed` | `tutorialAnalytics.ts`, called from `AIService.ts` and `MessageStreamingHandler.ts` | User does something inside the tutorial project — separates "opened it" from "used it" | `milestone` (session_opened/prompt_sent) | (pending release) |  |
| `claude_commands_toast_shown` | `App.tsx:894` | Claude commands install toast is displayed | None | v0.47.2 (2025-12-10) |  |
| `claude_commands_toast_install_all` | `App.tsx:1654` | User clicks "Install All" on commands toast | None | v0.47.2 (2025-12-10) |  |
| `claude_commands_toast_settings` | `App.tsx:1663` | User clicks "Settings" on commands toast | None | v0.47.2 (2025-12-10) |  |
| `claude_commands_toast_skip` | `App.tsx:1673` | User clicks "Skip" on commands toast | None | v0.47.2 (2025-12-10) |  |
| ~~`windows_claude_code_warning_shown`~~<br/>~~`windows_claude_code_warning_closed`~~<br/>~~`windows_claude_code_warning_dismissed_forever`~~ | ~~`useOnboarding.ts`~~ | ~~Windows Claude Code warning dialog~~ | ~~None~~ | (pending release) | **REMOVED** with the dialog: the default agent runs a binary bundled with the app |

### Surveys & Feedback

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `feedback_intake_launched` | `FeedbackIntakeDialog.tsx` | User picks a path in the feedback intake dialog (bug or feature). Spawns a guided agent session. | `kind` (`'bug' \ | 'feature'`)<br/>`mayGatherLogs` (boolean — whether the user opted in to log gathering on the intake screen) | (pending release) | (pending release): Replaces the legacy PostHog `survey shown/dismissed/sent` events. |
| `feedback_external_link_clicked` | `FeedbackIntakeDialog.tsx` | User clicks one of the secondary links in the feedback dialog footer (existing issues, discussions, support email). | `target` (`'issues' \ | 'discussions' \ | 'email'`) | (pending release) |  |

### Permissions

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `agent_permissions_opened` | `ProjectPermissionsPanel.tsx:75` | User opens the agent permissions settings panel | `isTrusted`<br/>`permissionMode`<br/>`allowedPatternsCount`<br/>`additionalDirectoriesCount` | (pending release as of d00c15df) |  |
| `permission_setting_changed` | `ProjectPermissionsPanel.tsx` | User changes any permission setting | `action` (trust_workspace/revoke_trust/change_mode/remove_pattern/reset_to_defaults/add_directory/remove_directory/add_inbound_project/remove_inbound_project/add_url_pattern/remove_url_pattern/allow_all_domains/revoke_all_domains)<br/>`mode` (only for change_mode action) | (pending release as of d00c15df) |  |
| `tool_permission_responded` | `SessionTranscript.tsx:1112` | User responds to tool permission request via widget | `decision` (allow/deny)<br/>`scope` (once/session/always/always-all) | (pending release as of d00c15df) | (pending release): Migrated to widget-based tracking in SessionTranscript; removed toolCategory property |
| `trust_dialog_saved` | `ProjectTrustNotice.tsx` (`TrustChoicesDialog`) | User saves a trust choice in the choices dialog, opened from the trust notice | `permissionMode` (ask/allow-all/bypass-all)<br/>`isChangingMode` | (pending release as of d00c15df) | (pending release): the dialog now opens only from the notice's Change or Choose link |
| `trust_notice_shown` | `ProjectTrustNotice.tsx` | The bottom trust notice appears for a project | `kind` (default_applied: Agent-verified was applied by default; needs_click: the project needs one click before a send; unchecked_agent: the selected agent has no verifier) | (pending release) |  |
| `trust_notice_confirmed` | `ProjectTrustNotice.tsx` | Click on "Use Agent-verified" or "Allow" in the notice; saves Agent-verified as the user's own choice | `kind` | (pending release) |  |
| `trust_notice_change_clicked` | `ProjectTrustNotice.tsx` | Click on "Change..." or "Choose..." in the notice | `kind` | (pending release) |  |
| `trust_notice_dismissed` | `ProjectTrustNotice.tsx` | Click on the notice's dismiss button | `kind` | (pending release) |  |

### Auto-Update

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `update_toast_shown` | `updateListeners.ts` -> `AnalyticsHandlers.ts` | Update available toast actually displayed to user (after suppression checks pass). Fires at most once per distinct `newVersion` per app run -- not on every electron-updater 'update-available' callback, which re-fires hourly. | `release_channel` (stable/alpha)<br/>`new_version` | (pending release) | (pending release): Moved fire site from `autoUpdater.ts` (main) to `updateListeners.ts` (renderer); (pending release): Tightened dedup to once-per-version-per-run because the prior state-based guard still re-fired after the toast dismissed back to 'idle'. |
| `update_toast_action` | `UpdateToast.tsx` | User clicks button on update toast | `action` (download_clicked/release_notes_clicked/remind_later_clicked)<br/>`new_version` | (pending release) |  |
| `update_download_started` | `autoUpdater.ts` | User initiates update download | `release_channel` (stable/alpha)<br/>`new_version` | (pending release) |  |
| `update_download_completed` | `autoUpdater.ts` | Update download finishes successfully | `release_channel` (stable/alpha)<br/>`new_version`<br/>`duration_category` (fast/medium/slow) | (pending release) |  |
| `update_install_initiated` | `autoUpdater.ts` | User clicks relaunch to install update | `new_version` | (pending release) |  |
| `update_error` | `autoUpdater.ts` | Error during update check, download, or install. Background-check path is deduped to once per distinct (`stage`, `error_type`) per app run; the key resets on a successful `update-available` or `update-not-available` so a transient error that recurs after the network heals is still captured. The download-failure branch in the manual toast flow is not deduped. | `stage` (check/download/install)<br/>`error_type` (network/permission/disk_space/signature/unknown/not_applied)<br/>`release_channel` (stable/alpha)<br/>With `stage` install and `error_type` not_applied only: `platform`, `install_mode` (silent/interactive), `install_trigger` (relaunch/quit), `attempts` (1/2/3+), `since_attempt` (under_5m/under_1h/over_1h) | (pending release) | (pending release): Added (`stage`, `error_type`) dedup on the background path because hourly auto-checks were re-firing the same network/check error every poll.<br/>(pending release): Added `stage` install with `error_type` not_applied, sent at most once per launch when the app starts on the same version it handed to the installer (#2059). `since_attempt` under_5m can be a user reopening the app while the installer is still running. |

### Special System Events

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `user_created` | `index.ts:736` | Very first app launch only (launchCount === 1) - fires once per user | `$set_once: first_seen_version` | (pending release) |  |
| `nimbalyst_session_start` | `AnalyticsService.ts:154` | Application starts (sent even for opted-out users) | `$session_id`<br/>`has_git_installed`<br/>`nimbalyst_version`<br/>`release_channel`<br/>`build_type`<br/>`launch_number` (1/2/3-5/6-20/20+)<br/>`days_since_install` (0/1/2-7/8-30/31-90/90+)<br/>`$set: nimbalyst_version`<br/>`$set: cpu_arch`<br/>`$set_once: is_dev_user`<br/>`$set_once: is_dev_install` | v0.45.25 (2025-11-14) | (pending release as of 9e36920c2): Stamped `nimbalyst_version` as an **event** property (it was `$set`-only, so this event could not be attributed to a release), and added `release_channel`, `build_type`, `launch_number`, `days_since_install` |
| `analytics_opt_out` | `AnalyticsService.ts:89` | User opts out of analytics in settings | None | v0.45.25 (2025-11-14) |  |
| `first_launch_claude_check` | `index.ts:114` | Very first app launch only - checks if Claude Code is installed | `hasClaudeInstalled` (boolean) | v0.47.2 (2025-12-10) |  |
| `quit_confirmation_shown` | `index.ts:757` | User attempts quit with active AI session | `reason` (active_ai_session) | v0.45.25 (2025-11-14) |  |
| `quit_confirmation_result` | `index.ts:774, 783` | User responds to quit confirmation dialog | `result` (quit_anyway/cancelled) | v0.45.25 (2025-11-14) |  |
| `app_foregrounded` | `WindowHandlers.ts:172` | Any window gains focus (throttled to once per 30 minutes). Used for DAU tracking - counts users who actively bring Nimbalyst to the foreground, not those who leave it running in the background. | None | (pending release) |  |
| `daily_active` | `dailyActiveHeartbeat.ts`<br/>`AnalyticsService.ts`<br/>`WindowHandlers.ts` | **The DAU metric.** At most once per install per *local* calendar day, on window focus or on a 10-minute tick while a window is focused. Deduped against a persisted local date, so a restart mid-day does not re-emit. | `nimbalyst_version`<br/>`platform`<br/>`days_since_install` (0/1/2-7/8-30/31-90/90+)<br/>`local_date`<br/>`release_channel`<br/>`build_type`<br/>`$set: nimbalyst_version`<br/>`$set: cpu_arch`<br/>`$set: last_session_at`<br/>`$set: has_nimbalyst_session` | (pending release) |  |

#### Counting daily active users

**Count `daily_active`, not "any event".** Two things make the naive definition wrong, and both were measured on the pre-allow-list data:

- **It over-counts.** Roughly a third of weekday "DAU" — and *more than half* on weekends — were installs whose only events that day came from the auto-updater polling in the background. Nobody was at the machine. `daily_active` is gated on window focus for exactly this reason.
- **It under-counts now.** Since the ingestion allow-list landed, most events never arrive, and `nimbalyst_session_start` reaches barely half the active population because it fires on launch and people leave Nimbalyst running for days.

`daily_active` is on `INGESTED_ALWAYS` and **must never be sampled** — a sampled heartbeat makes DAU a scaled estimate again, which is the thing it exists to replace. `app_foregrounded` remains a separate, throttled engagement signal and is currently dropped at ingestion; it is not a DAU source.

Because the dedup key is the user's *local* date, a user far from the project timezone still emits exactly one heartbeat per day of their own; only which project-timezone bucket it lands in shifts.

### Account & Sync

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `sync_sign_in_started` | `SyncPanel.tsx` | User clicks Google sign-in or sends magic link | `method` (google/magic_link) | (pending release) |  |
| `sync_sign_in_completed` | `SyncPanel.tsx` | Auth state transitions from unauthenticated to authenticated | None | (pending release) |  |
| `sync_sign_out` | `SyncPanel.tsx` | User clicks sign out | None | (pending release) |  |
| `sync_enabled` | `useMobileProjectSync.ts`, `MobilePairingSteps.tsx` | Mobile sync goes from off to on: the first project is selected, All projects is chosen, or a new setup starts in All projects | `projectCount` (exact number of selected projects; 0 in All projects mode), `mode` (`all`, `selected`) | (pending release) | `mode` added with the All projects option |
| `sync_disabled` | `useMobileProjectSync.ts` | Mobile sync goes from on to off: the last selected project is removed | `projectCount` (exact number), `mode` (`all`, `selected`) | (pending release) | `mode` added with the All projects option |
| `sync_qr_pairing_opened` | `MobilePairingCode.tsx` | The mobile pairing QR code is first shown, once per mount. Before the guided setup this fired on the Pair Device click; `settings-setup` now fires when the code appears on the Mobile App page without a click, so compare across that change by `surface` | `surface` (`settings-setup`, `settings-pair-another`, `dialog`) | (pending release) |  |
| `sync_phone_paired` | `MobileApp/` (desktop) | A phone connects while the pairing code is showing, once per pairing. The desktop-side counterpart of `mobile_pairing_completed`, so QR shown to paired can be measured on one install id | `surface` (`settings-setup`, `settings-pair-another`, `dialog`) | (pending release) |  |
| `sync_auth_callback_completed` | `StytchAuthService.ts` | Any auth callback completes: first sign-in, add account, or re-auth, for personal sync or Teams. Not a step in the mobile setup funnel | None | (pending release) |  |

### Voice Mode

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `voice_mode_enabled` | `appSettings.ts:135` | User enables voice mode in settings | None | (pending release) |  |
| `voice_mode_disabled` | `appSettings.ts:135` | User disables voice mode in settings | None | (pending release) |  |
| `voice_session_started` | `VoiceModeService.ts:479` | User starts a voice session (clicks mic button) | None | (pending release) |  |
| `voice_session_ended` | `VoiceModeService.ts:36` | Voice session ends | `reason` (user_stopped/timeout/error)<br/>`durationCategory` (short < 1min / medium 1-5min / long > 5min) | (pending release) |  |
| `voice_prompt_submitted` | `RealtimeAPIClient.ts` | Voice agent calls submit_agent_prompt | None (no content for privacy) | (pending release) |  |
| `voice_model_fallback` | `RealtimeAPIClient.ts` | gpt-realtime-2 unavailable; fell back to gpt-realtime | `from`, `to` | (pending release) |  |
| `voice_voice_mismatch` | `RealtimeAPIClient.ts` | Server output voice diverged from requested voice (drift guardrail) | `requested`, `server`, `model` | (pending release) |  |

### Dictation

Speech-to-text into the agent input and document editors. No event carries dictated text. Not yet on the server-side allow-list, so these are dropped at ingestion until added there.

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `dictation_enabled` | `store/atoms/dictation.ts` | User turns Dictation on in Settings | None | (pending release) |  |
| `dictation_disabled` | `store/atoms/dictation.ts` | User turns Dictation off in Settings | None | (pending release) |  |
| `dictation_started` | `dictation/dictationController.ts` | A dictation started recording (engine accepted it and the microphone opened) | `engine` (on-device/openai)<br/>`surface` (agent-input/markdown/code)<br/>`trigger` (button/shortcut) | (pending release) |  |
| `dictation_inserted` | `dictation/dictationController.ts` | A dictation ended after inserting at least one committed segment; not sent for cancelled or empty dictations | `engine`<br/>`surface`<br/>`durationMs` (recording time, start to stop)<br/>`segments` (committed segments inserted) | (pending release) |  |

### Mobile App

| Event Name | File(s) | Trigger | Properties | First Added (Public) | Significant Changes |
| --- | --- | --- | --- | --- | --- |
| `mobile_app_opened` | `main.tsx:15, 24` | App launches or returns to foreground | `platform` (ios)<br/>`$set: nimbalyst_mobile_version` | (pending release) |  |
| `mobile_session_viewed` | `SessionDetailScreen.tsx:252` | User opens a session | None (privacy - no session details) | (pending release) |  |
| `mobile_session_load_error` | `SessionDetailView.swift`, `SessionListWindowModel.swift` | Session load error banner appears (decryption, sync, display, or 15s timeout), or the session list's local query fails | `errorType` (decryptionFailed/syncFailed/webViewFailed/noMessages/timeout/sessionList)<br/>`stage` (query/projection), `sqliteResultCode`, `detail` (SQLite message, no statement) for sessionList<br/>`localMessageCount`<br/>`decryptedCount`, `serverMessageCount` (decryptionFailed only)<br/>`webViewReady`, `transcriptReady` (timeout only)<br/>No session ids or error text | (pending release) |  |
| `mobile_sync_error` | `SyncErrorAnalytics.swift` (via `SyncManager.report` and `IndexRowDiagnostics`) | A sync failure is reported (the "Sync paused" banner path, plus incomplete large-message downloads); at most once per `kind`+`code` per 10 minutes | `kind` (transport/decrypt/storage/requestTimeout/presence)<br/>`code` (optional stable id, e.g. payloadIncomplete/payloadPartRejected; `indexRowSkipped.<field>` when a synced session was hidden as unreadable, `clientMetadataField.<field>` when one display field was dropped and the session kept; `kind` decrypt)<br/>No message text, error detail, or session ids | (pending release) | On the ingestion allow-list at 100% since 2026-10-12 (with `mobile_session_load_error`, which was dropped before then) |
| `mobile_project_selected` | `ProjectListScreen.tsx:74` | User taps on a project | None (privacy - no project names) | (pending release) |  |
| `mobile_ai_message_sent` | `SessionDetailScreen.tsx:648` | User sends a message to AI from mobile | `hasAttachments` (boolean) | (pending release) |  |
| `mobile_pairing_completed` | `SettingsScreen.tsx:134` | QR code scan successful | None | (pending release) |  |
| `mobile_login_started` | `LoginScreen.kt` | User initiates sign-in (Google or magic link) | `method` (google/magic_link) | (pending release) |  |
| `mobile_login_completed` | `SettingsScreen.tsx:63` | User completes Stytch authentication | None | (pending release) |  |
| `mobile_analytics_opt_out` | `AnalyticsService.ts:93` | User opts out of analytics | None | (pending release) |  |
| `mobile_meta_agent_created` | `SessionListView.swift` | User creates a Meta Agent from the create menu (alpha-gated) | `model` (string) | (pending release) |  |

### Mobile App (Capacitor)

Events from the iOS companion app. These events share the same PostHog project and analytics ID (via QR pairing) as the desktop app.


## Catalog Verification

The event catalog is verified by focused tests instead of a manually maintained total, which previously drifted from the implementation. The Teams contract test requires every contract event name to appear in this document.

## Super Properties (on every event)

These properties are attached to every event automatically.

| Property | Type | Set By | Description |
| --- | --- | --- | --- |
| `nimbalyst_version` | `string` | `AnalyticsService.ts` (main router, including renderer events) | App version (e.g., `0.53.1`). Available on all events from both processes. |

## Person Properties

Person properties are attached to user profiles in PostHog via renderer `setTraits()` or main `$set`/`$set_once` event properties. These persist across sessions and allow segmentation and filtering.

| Property | Type | Set By | Description |
| --- | --- | --- | --- |
| `email` | `string` | `useOnboarding.ts` | User's email address (if provided during onboarding) |
| `user_role` | `string` | `useOnboarding.ts` | User's role as raw enum value (`developer`, `product_manager`, `designer`, `writer`, `researcher`, `marketing`, `sales`, `finance`, `student`, `hobbyist`, `other`). Cohorts and breakdowns filter on these exact values. |
| `custom_role_text` | `string` | `useOnboarding.ts` | Free-text role typed by the user when they picked "Other" (only set in that case) |
| `referral_source` | `string` | `useOnboarding.ts` | How user heard about Nimbalyst as raw enum value (`search`, `social`, `friend`, `ai`, `ad`, `youtube`, `github`, `course_training`, `podcast`, `newsletter_article`, `other`) |
| `referral_search_detail` | `string` | `useOnboarding.ts` | Search terms entered when `referral_source = 'search'` |
| `referral_ai_detail` | `string` | `useOnboarding.ts` | Specific AI tool when `referral_source = 'ai'` |
| `referral_other_detail` | `string` | `useOnboarding.ts` | Free-text detail when `referral_source = 'other'` |
| `referral_social_detail` | `string` | `useOnboarding.ts` | Specific platform when `referral_source = 'social'` |
| `developer_mode` | `boolean` | `App.tsx` (onboarding)<br/>`AdvancedPanel.tsx` (settings) | Whether developer mode is enabled |
| `first_seen_version` | `string` | `index.ts` (first launch) | Set via `$set_once` - the app version when user first launched |
| `is_dev_user` | `boolean` | `AnalyticsService.ts` | Set via `$set_once` - true for development/non-official builds |
| `is_dev_install` | `boolean` | `AnalyticsService.ts` | Set via `$set_once` - true if installed from dev build |
| `cpu_arch` | `string` | `AnalyticsService.ts` | `process.arch` value (`arm64`, `x64`, `ia32`, etc.) - set on each session start via `$set` |
| `nimbalyst_mobile_version` | `string` | Mobile `main.tsx` | Mobile app version (iOS/Android) |
| `has_used_teams` | `boolean` | Teams analytics adapter | Set once after a meaningful shared-document or shared-tracker action |
| `has_created_team_organization` | `boolean` | Teams analytics adapter | Set once after successful organization creation |
| `has_opened_shared_document` | `boolean` | Teams analytics adapter | Set once after an explicit shared-document open; restart restoration is excluded |
| `has_edited_shared_document` | `boolean` | Teams analytics adapter | Set once after the first local edit in a shared-document open lifecycle |
| `has_used_shared_tracker` | `boolean` | Teams analytics adapter | Set once after a successful shared tracker mutation |

## Surveys

Surveys are configured in PostHog and can be either popover (shown in-app) or API (programmatically submitted).

| Survey ID | Name | Type | Questions | Submitted From |
| --- | --- | --- | --- | --- |
| ~~`019becdc-8139-0000-0946-e76c18c36ef7`~~ | ~~Onboarding Profile Survey~~ | ~~API~~ | ~~1. What best describes your role?<br/>2. How did you hear about Nimbalyst?~~ | ~~`useOnboarding.ts`~~ — **REMOVED**: replaced by `onboarding_completed` custom event |

## Privacy Requirements

All events MUST follow these privacy rules:

1. **Never include PII**: No usernames, emails, IP addresses, or identifying information
2. **No file paths**: Use categories/buckets instead of actual paths
3. **No API keys**: Never include authentication tokens or credentials
4. **Anonymous distinctId**: Use auto-generated anonymous ID, never override
5. **Categorical properties**: Use bucketed values (small/medium/large) instead of exact values

## Development vs Production

- **Dev users**: Automatically marked with `is_dev_user: true` property (via `$set_once`)
- **Dev builds**: Any non-official build (local builds, development mode)
- **Official builds**: Created by GitHub release workflow with `OFFICIAL_BUILD=true`
- **Filtering**: Use `WHERE is_dev_user != true` in PostHog to exclude dev users

## A server-side allow-list drops unknown events

**Capturing an event in code is not enough to get data. Read this before adding one.**

Since 2026-09-04, PostHog project 234047 runs an ingestion transformation named **`Cost control allow-list`** (hog function `01a06d5f-4e7f-0000-e72c-e157df4146b8`, execution order 1) that **drops every event whose name is not on an explicit allow-list, before ingestion**. A new `sendEvent('my_event')` will be constructed, serialized, sent, and then silently discarded at the far end. Nothing errors, nothing logs, and the event simply never appears in PostHog.

It exists because the org was ingesting ~6.5M events/month against a 1M/month free tier. The allow-list is the reason the bill is zero, so it is not going away — but it means the source of truth for "will this event arrive" lives in PostHog, not in this repo.

**When adding an event you must also add its name to the allow-list**, at Data pipeline → Transformations → `Cost control allow-list` in project 234047. The repo-side mirror is `packages/electron/src/shared/analytics/posthogIngestAllowList.ts`; keep the two in sync and run `npm run check:analytics-allowlist` to verify.

Two further behaviours worth knowing:

- **High-volume events are sampled onto a 12.5% distinct-id panel**, not dropped. The panel is `sha256Hex(distinct_id)` first hex character in `['0','1']`, so the *same* users are kept across every sampled event and per-user rates stay exact — but absolute totals must be multiplied by 8. See `SAMPLED_EVENTS` in the mirror file for the current list.
- **Transformations run before person resolution**, so they cannot read person properties such as `is_dev_user`. Any future filter on dev traffic has to put the flag on the event payload itself.
- **`$set` is kept conditionally, on its payload rather than its name.** The event is ~19,000/day in full and stays dropped, but **person properties ride on it**, so blanket-dropping the name silently zeroed several of them on 2026-09-04. Signup email went unnoticed for five days, until the PM asked why there were no signups. The transformation keeps a `$set` carrying any of `email`, `user_role`, `referral_source`, `referral_search_detail`, `has_ios_signin` — ~320/day, under 2% of the event's volume. See `INGESTED_CONDITIONALLY` in the mirror.

#### Person properties are invisible to an event allow-list

This is the trap the allow-list cannot warn you about: person properties arrive as `$set` payloads, not as their own named events, so no amount of reading the event-name list reveals them. What the 2026-09-04 cut actually cost, measured Aug 31–Sep 3 against Sep 5–8:

| Property | Retained | Now carried by |
| --- | --- | --- |
| `email`, `user_role`, `referral_source`, `referral_search_detail`, `has_ios_signin` | 0% | conditional `$set` rule (restored 2026-09-09) |
| `nimbalyst_version`, `cpu_arch` | ~10% — only carrier was the **sampled** `nimbalyst_session_start`, so fleet version became a 12.5% estimate | `daily_active` `$set` |
| `last_session_at`, `has_nimbalyst_session` | 0% | `daily_active` `$set` |
| `session_count`, `has_opened_markdown`, `has_opened_visual_editor`, `has_tracker_activity` | 0% | **still dropped** — ~22,000/day of per-action counters; no owner has asked for them back |

The `utm_*` and ad-click keys (`gclid`, `fbclid`, `msclkid`, …) *look* like they were lost too — 3,530 people to 6 — but every value was empty before the cut as well. The desktop app's `$pageview` has no marketing URL, so those keys were always null placeholders. Nothing was lost there.

**Before dropping any event wholesale, check what rides on it.** A name can be almost worthless by volume and still be the sole carrier of something the business counts on.

If an event you expected is missing, check the transformation before you debug the client.

#### The gate only sees the seams it knows about

`check-analytics-allowlist.mjs` finds event names by scanning for quoted literals at known emission seams. The `track(` renderer seam is included. Four live events previously slipped past it and were dropped at ingestion for days while the gate reported OK, because their names never appear at one of those seams:

- `create_ai_session` — passed to a `validateSessionLaunchEvent(...)` wrapper
- `ai_message_submit_attempted`, `composer_state_reported`, `ai_send_blocked` — declared as *keys* of `SEND_WALL_EVENT_SCHEMAS` in `sendOutcomes.ts`, with the emitter taking the name as a generic parameter

Both seams are now scanned (`SCHEMA_MAP_FILES` in the gate). **If you add a new schema map keyed by event name, or a new wrapper that takes the name as a string literal, add it to the gate in the same commit** — otherwise the gate's failure mode is silence, not a red build. All four are currently classified `INTENTIONALLY_DROPPED` because that is what is factually happening; promote any of them if the data is wanted.

#### An SDK-default capture can be killed twice and reported nowhere

`$pageview`, `$pageleave` and `$autocapture` come from the PostHog SDK's own defaults, so they have no call site and the scan above can never find them. On 2026-09-04 they were switched off in two independent places on the same day — `capture_pageview: false` in the renderer's `posthog.init` (commit `0dda71958`), and omission from the `Cost control allow-list` transformation. Either alone would have been enough.

That blanked the saved **Users by Version over Time** insight, which counted `$pageview` DAU broken down by `nimbalyst_version`. The last `$pageview` landed 2026-09-04 13:00 ET and the report showed nothing for five days. The commit's stated rationale was "241,643 events in 30 days that nothing consumed" — the consumer existed, nobody checked for it.

Two things came out of this:

- The report now reads `daily_active`, which is a better basis anyway: unsampled, one per install per local day, emitted only when a human is present, and carrying `nimbalyst_version` on 100% of events. Its history starts 2026-09-09 and coverage ramps as installs update, so a companion insight on the sampled `nimbalyst_session_start` (×8) carries version *share* across the break.
- `SDK_DISABLED_AT_CLIENT` in the mirror names these captures explicitly, and `checkInitConfigDisables` validates those options if a browser SDK is present. Desktop now removes the browser SDK entirely, so these automatic captures cannot run. Re-enabling one is now a deliberate edit in two places.

**Before switching off an SDK-default capture, search the PostHog project for saved insights built on it.** A name with no call site in this repo can still be load-bearing for a dashboard.

### `update_toast_shown` is currently unreachable in production

Verified 2026-09-04. The renderer only emits it from the `update-toast:show-available` handler, and the sole sender of that channel is inside the `NODE_ENV === 'test' || PLAYWRIGHT === '1'` block at the bottom of `autoUpdater.ts`. In production the "Update Available" toast was deliberately removed (per maintainer direction on #327, `autoDownload = true` means only the "Ready to install" toast is shown), and nothing in the renderer listens to the production `update-available` broadcast at all.

Two consequences:

- The 201,350 events measured in the 30 days to 2026-09-04 came from **older shipped builds**, where the event fired from `autoUpdater.ts` in main on every hourly `update-available` callback. The move to the renderer is still marked "(pending release)" below. Once it ships, this event goes to zero.
- The toast users *do* see (`update-toast:show-ready` → `handleUpdateReady`) has **no instrumentation**, so `update_toast_action` currently has no denominator. If a shown/acted conversion rate is wanted, that is where the event needs to move — and it would need adding to the ingestion allow-list, since `update_toast_shown` is currently in `INTENTIONALLY_DROPPED`.

The per-window duplication has been fixed regardless: dedup now lives in `AnalyticsHandlers.ts` (main), because `initUpdateListeners()` runs once per window and each renderer window is a separate JS context, so no renderer-side guard can dedup across windows.

### Accepted cost: the hourly updater re-hash

`update_download_completed` fires once per `update-downloaded` event, and `electron-updater` re-emits that from cache on every hourly poll while an update is downloaded but not yet installed. The event is now deduped per version, but the underlying poll still calls `hashFile()` on the cached installer each hour (`DownloadedUpdateHelper.js`), a full sha512 read of a ~150–250MB file. This is a **known and accepted cost** — skipping the poll would stop the app noticing a newer version superseding the pending one until restart. Do not re-file it as a bug.

## Adding New Events

When adding new events:

1. **Add the event name to the server-side allow-list** — see the section above. Without this the event is silently dropped and you will collect nothing.
2. **Choose the right context**: Main process (`AnalyticsService.sendEvent`) or renderer (`track` from `renderer/analytics/track`)
3. **Follow naming conventions**: Use `snake_case`, `noun_verb` pattern
4. **Use categorical properties**: Bucket values instead of exact numbers
5. **Budget the volume**: a single user should not emit more than a few hundred events in a day across *all* events. If your event can fire on autosave, a poll, a render, or a websocket callback, throttle it through `AnalyticsEmissionThrottle` (`packages/electron/src/shared/analytics/analyticsThrottle.ts`) before shipping it.
6. **Update this document**: Add the event to the appropriate table with version columns:
  - Set "First Added (Public)" to `(pending release as of <commit-hash>)` until publicly released
  - Leave "Significant Changes" empty for new events
7. **Document in code**: Add comment explaining what the event tracks
8. **When modifying events**: Add entry to "Significant Changes" column (see Version Tracking section)

## Reference Documentation

- Analytics implementation guide: `docs/ANALYTICS_GUIDE.md`
- AnalyticsService: `packages/electron/src/main/services/analytics/AnalyticsService.ts`
- Privacy requirements: See ANALYTICS_GUIDE.md "Critical Privacy Requirements"
