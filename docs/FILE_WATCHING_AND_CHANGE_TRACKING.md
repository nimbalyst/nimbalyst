# File Watching and AI Change Tracking

This document covers file watching, AI change tracking, and red/green diffs. See [Codex shell tracking](CODEX_SHELL_TRACKING.md) for native hooks, inferred ownership, and coverage diagnostics.
## Architecture Overview

```mermaid
flowchart BT
  Native[WorkspaceNativeWatcher] --> Bus[WorkspaceEventBus subscriptions]
  Recovery[RecoveringFileWatcher] --> Native
  Bus --> Workspace[OptimizedWorkspaceWatcher]
  Bus --> Session[SessionFileWatcher and history capture]
  Reconciler[OpenFileReconciler: registered paths only] --> IPC[Central fileChangeListeners]
  Workspace --> IPC
  IPC --> Atoms[File signal atoms]
  Atoms --> Store[DiskBackedStore and DiskChangeSubscription]
  Store --> Model[DocumentModel and DiffSession]
  Model --> UI[TabEditor and editor hosts]
```

---

## 1. File Watchers (Main Process)

Native workspace observation and independent open-file reconciliation share the renderer's ordered document pipeline. Git and session watchers have separate responsibilities.

### WorkspaceEventBus - Recoverable Native Watchers

[WorkspaceEventBus](../packages/electron/src/main/file/WorkspaceEventBus.ts) owns one logical entry per root. Its listener map survives native errors and event storms. [RecoveringFileWatcher](../packages/electron/src/main/file/RecoveringFileWatcher.ts) replaces the handle after 1, 5, 15, then 60 seconds; permission errors use 60 seconds. `ENOSPC` means the OS watch limit is exhausted, which retrying cannot change, so it has its own schedule: 1, 5, 15, then 30 minutes, with one log warning per run that names the Linux inotify limit. A handle counts as healthy only once its initial scan is ready (chokidar's `ready` event on Linux, immediately for recursive `fs.watch`); a minute of operation after ready resets both schedules. A scan that fails before it is ready keeps escalating, however long it ran. Closing a failed native handle is deferred outside its event callback. Generation checks discard retired callbacks, rename checks, and setup completions. The last unsubscribe cancels retries and closes the handle.

[WorkspaceNativeWatcher](../packages/electron/src/main/file/WorkspaceNativeWatcher.ts) uses recursive `fs.watch` on macOS/Windows and chokidar on Linux. Native events use a bounded queue: ordinary notifications deliver immediately, while bursts coalesce duplicate event/path pairs and yield after 128 deliveries or four milliseconds per batch. Native observation timestamps survive batching and rename probes; shell tool boundaries drain accepted native work before changing owners. More than 16,384 pending unique event/path pairs drops that backlog but keeps the handle, so a storm never re-crawls the tree: health goes to `recovering` (`event_queue_overflow`) with the same generation, and back to `watching` once the events that arrived after the drop are delivered and, during a first scan, the scan is ready. Subscribers recover the lost events as after any recovery. When the episode ends the bus re-reads the ignore rules from disk, because the dropped backlog can hold a `.gitignore` change. Shell tracking can still register during an episode; its command windows abstain until `watching`. A further overflow in the same episode drops again without another health change, and an overflow schedules no restart and does not count toward either retry schedule. A native failure during the episode still replaces the handle. Total callback count alone never closes a healthy watcher. Linux uses atomic writes, a 50 ms write-stability threshold, and depth 10; expanded and bypassed paths are restored onto replacement handles. While a scan runs, such a path that cannot be stat'ed (a file an agent is about to create, a deleted file whose bypass is still registered) is watched through its nearest existing parent folder, because chokidar would count it twice toward `ready` and report the scan finished early.

Health (`starting`, `watching`, `recovering`, `stopped`) travels through `file:watch-health`. A handle is `starting` while its initial scan runs and `watching` once it is ready; events seen during the scan are still delivered. The centralized renderer listener warns after ten seconds of sustained recovery; a retry's `starting` does not end the outage, and the warning names the cause when the watch limit is exhausted. "File updates resumed" appears only on `watching`. Successful recovery requests open-file reconciliation and a debounced tree refresh. Subscribers that keep derived state follow the same rule: `recovering` marks an outage and the `watching` that ends it resyncs once, while `starting` and `stopped` never do, so a first start or an unsubscribe triggers nothing. Project doc sync waits until the root has stayed `watching` for five seconds, and a new outage restarts the wait, so a storm of overflow episodes costs one resync. It then sends one fresh manifest if the room is open, one build at a time; outages that settle during a build get a single follow-up, which a new outage drops, since that outage resyncs when it settles. Project config sources clear the workflow cache when each episode ends, and republish each enabled project once the root has stayed `watching` for five seconds, per root, so a shared global root republishes every project that uses it. Action prompts rerun their change listeners; the IPC listener re-reads `ai-actions.md` once per workspace and sends the list to that workspace's window. SessionFileWatcher's `onWatcherLoss` callback hears each outage once, including a first create that fails; a callback that declines the mark hears it again until the outage ends. HooklessAgentFileWatcher records it as a `watcherLoss` coverage mark only for fuzzy-mode sessions, whose edits come from the watcher alone, and reads the mode the watcher's session has when the outage happens, including during a stop; a session switched in place to fuzzy mode while an outage is still open is marked then. Shell-window sessions are marked by ShellFileAttribution for the command windows the outage overlapped. A subscriber that joins during an episode receives `recovering` at subscribe and resyncs when it ends. Diagnostics distinguish healthy handles from registered roots and include reconciliation counts. Recovery cannot reconstruct intermediate AI history events missed during downtime.

Project doc sync ([ProjectFileSyncService](../packages/electron/src/main/services/ProjectFileSyncService.ts)) takes neither a watcher unlink nor a missing file the server offers back as a delete on its own. It looks at the path again after 250 ms, and only a confirmed absence counts ([projectFileSyncLocalState](../packages/electron/src/main/services/projectFileSyncLocalState.ts)). Any other error, a folder link whose target is missing, an iCloud placeholder (`.name.icloud`) in the file's place, or a root that cannot be listed leaves the doc unknown: nothing is deleted, written or uploaded for it. The workspace root, and each linked folder above a doc, must also be the folder the app process first saw at that path: the same inode, and the same birth time where the filesystem reports one. A new device number alone does not count, since a remount changes it. A workspace moved aside and made again at its path, or a link pointed at another folder, pauses doc sync for that workspace, logged once: no deletes, writes, uploads or manifest until the remembered folder is back or the app restarts. An upload reads the doc between two checks of the root and goes out only when both find the remembered folder; a root that cannot be checked at that moment sends nothing for it and pauses nothing. A delete planned for one version of a doc is refused while another version offered here, from the start of its first look, has not been written or found here and no version offered after it has been written. Each workspace probes at most 16 paths at once, and the folder and root checks of a burst are made once for the probes that finished before them.

### OpenFileReconciler - Independent Open-Document Checks

[OpenFileReconciler](../packages/electron/src/main/file/OpenFileReconciler.ts) checks only explicitly registered disk paths, including gitignored files and files outside workspace roots. [DiskChangeSubscription](../packages/electron/src/renderer/services/document-model/DiskChangeSubscription.ts), owned by DiskBackedStore, registers a sender-scoped token through [OpenFileHandlers](../packages/electron/src/main/ipc/OpenFileHandlers.ts). DocumentModelRegistry therefore covers Files mode, Agent mode, and hidden hosts without depending on tab visibility.

One main-process timer stats registered paths every five seconds with at most four concurrent probes. Device, inode, size, mtime, and ctime detect replacements; forced reconciliation every sixty seconds catches unchanged metadata. Registration, focus, wake, and native recovery force an immediate pass. Requests coalesce while a path is busy. With zero registrations the timer stops and no probes run.

`file:reconciled` carries a token and changed/deleted/error status. The central listener ignores disposed tokens. DiskChangeSubscription coalesces content reads, rejects stale completions, retries transient failures, and never substitutes empty content for an error. Deletion invalidates pending reads and enters the existing deletion protection. Final model disposal, rename, renderer navigation/crash, and window destruction release their own registrations. Late registration acknowledgements are released again. Open-document gitignore bypass ownership is separate from legacy/session cleanup.

The old [FileWatcher](../packages/electron/src/main/file/FileWatcher.ts) start/stop API is a compatibility no-op; it does not create per-file chokidar handles.

### OptimizedWorkspaceWatcher - Workspace Directory Watching

**File:** `packages/electron/src/main/file/OptimizedWorkspaceWatcher.ts`

Watches entire workspace directories to keep the file tree sidebar updated.

**Platform-specific strategy:**
- **macOS/Windows:** Uses `fs.watch(dir, { recursive: true })` - single file descriptor for the entire tree (FSEvents/ReadDirectoryChangesW)
- **Linux:** Falls back to chokidar with per-file inotify watches

**Ignore patterns** (hardcoded):
```
node_modules, .git, dist, build, out, coverage, .next, .nuxt,
.vscode, .idea, target, worktrees, .cache, .turbo, .svelte-kit,
.DS_Store, Thumbs.db
```

**Debouncing:** 500ms timeout before emitting file tree updates.

**Key methods:**
- `start(window, workspacePath)` - Begin watching workspace
- `addWatchedFolder(windowId, folderPath)` - Expand folder coverage (called on sidebar expand)
- `removeWatchedFolder(windowId, folderPath)` - Collapse folder coverage

**Events emitted:**
- `workspace-file-tree-updated` - File tree structure changed

### GitRefWatcher - Git Commit and Staging Detection

**File:** `packages/electron/src/main/file/GitRefWatcher.ts`

Detects commits and staging changes in real-time by watching git internals.

**Watches:**
- `.git/refs/heads/<branch>` - Detects new commits
- `.git/index` - Detects staging changes
- `.git/HEAD` - Detects branch switches, and re-points the ref watcher at the new branch
- Handles worktrees where `.git` is a file pointing to shared refs

**Key behaviors:**
- Auto-approves pending reviews for committed files
- Debounces index changes at 100ms
- Clears git status and cached git facts on changes
- A branch switch re-points the ref watcher but does NOT auto-approve: the files
  differing between two branch tips are not "files that were just committed"

**Events emitted:**
- `git:commit-detected` - Payload: `{ workspacePath, commitHash, commitMessage, committedFiles }`
- `git:status-changed` - Payload: `{ workspacePath }`

### SessionFileWatcher - Per-Session AI Change Detection

**File:** `packages/electron/src/main/file/SessionFileWatcher.ts`

Tracks file changes within a specific AI session for the change tracking pipeline.

**Architecture:** Uses ref-counted shared watchers so multiple sessions on the same workspace share a single filesystem watcher.

**Key features:**
- Gitignore-aware filtering (respects .gitignore)
- Binary file detection (excludes images, videos, archives)
- Editor save marking to exclude user saves from AI change matching
- Change deduplication (250ms threshold)
- Snapshot caching with before/after content tracking

**Key methods:**
- `start(workspacePath, sessionId, cache, onFileChanged)` - Begin tracking for a session
- `markEditorSave(filePath)` - Mark a file as user-saved (prevents false AI attribution)
- `handleChange(filePath)` / `handleAdd(filePath)` / `handleUnlink(filePath)` - Process detected changes

### WorkspaceEventBus Gitignore Bypass System

**File:** `packages/electron/src/main/file/WorkspaceEventBus.ts`

The gitignore bypass mechanism ensures that files written by AI tools to gitignored directories (e.g., `temp/` or `nimbalyst-local/`) still trigger file change events. Without this, the watcher's gitignore filter silently drops events for AI-edited files in ignored paths, so the editor never learns about the change.

#### Why It Exists

WorkspaceEventBus loads git's ignore rules (or fallback patterns) and filters all file events through them. This is correct for user-facing file tree updates (nobody wants `node_modules/` flooding the sidebar), but breaks AI change detection when Claude Code writes to a gitignored path. The bypass system lets specific paths opt out of gitignore filtering.

Each checkout's filter combines three sources in git's precedence order, lowest first: the global excludes file (`core.excludesFile` as git resolves it in the checkout, or `$XDG_CONFIG_HOME/git/ignore`, falling back to `~/.config/git/ignore`, when it is unset; a set but empty value means no global excludes file), the repository's `info/exclude` (the main repository's for a linked worktree), then the root `.gitignore`. Later rules win, so a `.gitignore` negation re-includes a path the exclude files ignore. The fallback patterns apply only when the root `.gitignore` is missing. Files inside a nested checkout are decided only by that checkout's own rules (its global excludes file, `info/exclude` and `.gitignore`), as git does; the outer rules only decide whether the nested checkout's folder itself is ignored. A workspace root that is not a checkout gets neither exclude file. Global excludes paths are resolved with `git` in the background, per checkout, once per watcher start, because chokidar's `ignored` callback is synchronous and only reads files; until a nested checkout's answer arrives it uses the workspace's, then reloads if they differ. Edits to `info/exclude` or the global excludes file therefore apply from the next watcher start, not live: they sit under `.git`, which is never watched, or outside the workspace.

On Linux, chokidar prunes ignored directories, so files created later inside one produce no events. `nimbalyst-local/` is the exception: it is always walked whichever rule ignores it, so new plans there sync and reach agent tracking; non-Markdown files inside are still filtered per event and `nimbalyst-local/attachments` is still pruned. Markdown created later in any other ignored folder is not seen on Linux. Walking every ignored folder would exhaust the inotify limit on large excluded folders. Whenever the ignore rules reload (a live `.gitignore` edit, the end of an overflow episode, or a nested checkout's excludes path resolving), any pruned directory the new rules no longer ignore is added back to the watcher, because chokidar never revisits a pruned directory on its own.

#### API

| Function | Description |
|----------|-------------|
| `addGitignoreBypass(workspacePath, absolutePath, owner = "legacy")` | Register a path to bypass gitignore. Validates the path is inside the workspace. Events for this path dispatch with `gitignoreBypassed=true`. Also replays any recently dropped events from the replay buffer. |
| `removeGitignoreBypass(workspacePath, absolutePath, owner = "legacy")` | Release only that owner; retain coverage while another owner remains. |
| `hasGitignoreBypass(workspacePath, absolutePath)` | Check if a path is in the bypass set (testing/diagnostics). |
| `clearGitignoreBypasses(workspacePath)` | Clear legacy/session bypass ownership and the replay buffer, preserving open-document owners. Called during session cleanup. Also automatically runs when the last subscriber unsubscribes. |

All paths are normalized to forward slashes internally for cross-platform consistency.

#### Replay Buffer

Because `fs.watch` events typically arrive within a few milliseconds of a file write, the bypass registration (which arrives via the AI streaming chunk) may come *after* the event has already been dropped. The replay buffer solves this race:

- **Max entries:** 50 per workspace
- **TTL:** 5 seconds (expired entries are pruned on each insertion)
- **Behavior:** When `addGitignoreBypass` is called, matching entries in the replay buffer are re-dispatched to all listeners with `gitignoreBypassed=true`
- **Rename handling:** Buffered `rename` events use a generation-guarded existence check with retries on replay to determine whether the event is an `add` or `unlink`, matching the live watcher behavior

#### Who Registers Bypasses

| Caller | When | Purpose |
|--------|------|---------|
| `ToolExecutor.executeTool()` | Before tool execution | Pre-registers the target path so the watcher bypass is in place before the file write occurs |
| `SessionFileTracker.trackSingleFile()` | After tool execution, for edited files | Ensures bypass is registered for files tracked as AI edits |
| `FileHandlers` (`start-watching-file`) | When a tab opens a file | Ensures gitignored files opened in tabs receive change events |
| `FileHandlers` (`stop-watching-file`) | When a tab closes | Removes the bypass so closed gitignored files stop generating events |

#### How OptimizedWorkspaceWatcher Handles Bypassed Events

Content changes notify editors even when gitignore was bypassed. Structural events refresh the tree and notify editors for Markdown and explicitly bypassed open files. Open-file reconciliation remains independent of these native filters.

#### Markdown Always Bypasses

Files with a `.md` extension bypass gitignore filtering regardless of whether they are in the bypass set. Hardcoded build/cache exclusions still apply; explicitly opened files in those directories are covered by reconciliation. This ensures documentation files in gitignored directories are always visible.

---

## 2. Snapshot and Before/After State

### FileSnapshotCache

**File:** `packages/electron/src/main/file/FileSnapshotCache.ts`

Maintains before/after state for AI change detection with memory management.

**Memory limits:** 100MB total cap, max 1MB per file.

**Two-tier lookup:**
1. **In-memory cache** - For files changed during the current session
2. **Git on-demand lookup** - At session start SHA, for files not yet in cache

**Key methods:**
- `startSession(workspacePath, sessionId)` - Initialize cache for a new session
- `getBeforeState(filePath)` - Get pre-change content (checks memory, then git)
- `updateSnapshot(filePath, content)` - Store current content as new "before" state
- `initGitCache(workspacePath)` - Read git status, cache dirty files
- `initFullScan(workspacePath)` - Non-git fallback (scans directory)

### HistoryManager - Persistent Snapshot Storage

**File:** `packages/electron/src/main/HistoryManager.ts`

Stores compressed file snapshots in PGLite for version history and diff baselines.

**Snapshot types:**
| Type | Description |
|------|-------------|
| `pre-edit` | Captured before AI session begins |
| `pre-apply` | Captured before AI applies a specific change |
| `ai-diff` | Captured after AI writes file |
| `ai-edit` | AI-generated edit |
| `incremental-approval` | Partial approval during review |
| `auto-save` | Periodic auto-save |
| `manual` | User-triggered save |
| `external-change` | Change from outside the app |

**Deduplication:** SHA256 hash comparison, skips if identical content within 1500ms window.

**Cleanup:** Keeps 250 most recent snapshots per file, deletes snapshots older than 30 days.

**Content compression:** All snapshots gzip-compressed before storage, decompressed on read.

---

## 3. AI Change Capture Pipeline

When Claude Code executes a tool, changes flow through a multi-step pipeline:

### Step 1: Tool Execution Capture

**File:** `packages/electron/src/main/services/SessionFileTracker.ts`

`SessionFileTracker.trackToolExecution()` extracts file paths and operation metadata from tool calls (Write, Edit, Bash, etc.):
- File path from tool arguments
- Link type: `'edited'`, `'read'`, or `'referenced'`
- Metadata: `toolName`, `operation` (create/edit/delete/bash), `linesAdded`, `linesRemoved`

### Step 2: Session-File Link Storage

**File:** `packages/electron/src/main/services/PGLiteSessionFileStore.ts`

`SessionFilesRepository.addFileLink()` stores the file-session relationship in the `session_files` table with deduplication to prevent duplicate entries when the same file is re-processed.

### Step 3: Snapshot Creation

`HistoryManager.createSnapshot()` captures before and after states:
- **Before AI changes:** `pre-apply` snapshot with original content
- **After AI changes:** `ai-diff` snapshot with new content
- Content hashed (SHA256) and compressed (gzip) before storage

### Step 4: Tool Call Matching

**File:** `packages/electron/src/main/services/ToolCallMatcher.ts`

Correlates file edits with specific AI tool calls using a scoring heuristic:
- `+100` points: toolUseId exact match
- `+40` points: filename appears in tool arguments
- `+30` points: filename appears in tool output
- Minimum score threshold: 30
- Time window: 10 seconds before/after tool call

Results stored in `ai_tool_call_file_edits` table.

### Bash edits by provider

Which mechanism links a file changed by a shell command depends on the provider's attribution mode ([providerFileTracking.ts](../packages/runtime/src/ai/server/providerFileTracking.ts)):

- `'shell-window'` (Claude Code): the hook-window tracker links any file changed inside the session's Bash window, named in the command or not. Overlapping windows of two sessions abstain and the sidebar lists the file as withheld. See [CODEX_SHELL_TRACKING.md](./CODEX_SHELL_TRACKING.md#claude-code-bash).
- `'disabled'` (Codex app-server): structured `fileChange` items plus the same hook-window tracker for shell commands. While such a session's turn runs, the fuzzy watcher path is off for `'fuzzy'` sessions in that workspace.
- `'fuzzy'` (OpenCode, Codex SDK transport, Claude CLI, others): `WorkspaceFileEditAttributionService` scores watcher events against tool calls within 10 seconds, and `trackBashEditsFromCommand` scrapes paths from the command text.

The fuzzy path's burst throttle (20 events per second per workspace) runs after exclusion and dedupe; over-budget events wait in a bounded deferred queue instead of being dropped.

---

## 4. Database Schema

### `document_history` - File Snapshots

```sql
CREATE TABLE document_history (
  id INTEGER PRIMARY KEY,
  workspace_id TEXT,
  file_path TEXT,
  content BYTEA,              -- gzip-compressed file content
  size_bytes INTEGER,         -- compressed size
  timestamp INTEGER,          -- Date.now() in milliseconds
  version INTEGER,
  metadata JSONB              -- {type, description, baseMarkdownHash, sessionId, status}
);
```

Metadata `status` values: `'pending-review'`, `'reviewed'`, `'archived'`

### `session_files` - File-Session Links

```sql
CREATE TABLE session_files (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  workspace_id TEXT,
  file_path TEXT,
  link_type TEXT,             -- 'edited', 'read', 'referenced'
  timestamp BIGINT,
  metadata JSONB              -- {operation, linesAdded, linesRemoved, toolName, bashCommand}
);
```

### `ai_tool_call_file_edits` - Tool Call Matching

```sql
CREATE TABLE ai_tool_call_file_edits (
  id INTEGER PRIMARY KEY,
  session_id TEXT,
  session_file_id TEXT,       -- references session_files.id
  message_id INTEGER,         -- references ai_agent_messages.id
  tool_call_item_id TEXT,
  tool_use_id TEXT,
  match_score INTEGER,        -- 30-100+ confidence score
  match_reason TEXT,
  file_timestamp BIGINT,
  created_at TIMESTAMPTZ
);
```

---

## 5. IPC Event Flow

### Main -> Renderer Events

| Channel | Payload | Source | Purpose |
|---------|---------|--------|---------|
| `file-changed-on-disk` | `{ path: string }` | OptimizedWorkspaceWatcher | File content changed externally |
| `file-deleted` | `{ filePath: string }` | OptimizedWorkspaceWatcher | File removed from disk |
| `file:reconciled` | `{ token, status, errorCode? }` | OpenFileReconciler | Open-document check result |
| `file:watch-health` | `{ root, state, generation, reason?, nextRetryAt? }` | WorkspaceEventBus | Native watcher health |
| `file-renamed` | `{ oldPath, newPath }` | File handlers | File renamed |
| `workspace-file-tree-updated` | `{ fileTree: any[] }` | OptimizedWorkspaceWatcher | File tree structure changed |
| `session-files:updated` | `sessionId: string` | SessionFileTracker | AI session edited files |
| `git:commit-detected` | `{ workspacePath, commitHash, commitMessage, committedFiles }` | GitRefWatcher | New git commit |
| `git:status-changed` | `{ workspacePath }` | GitRefWatcher | Git staging/index changed |
| `history:pending-count-changed` | `{ workspacePath, count }` | HistoryManager | Pending AI edit count changed |
| `history:pending-cleared` | `{ workspacePath }` | HistoryManager | Pending tags cleared |

### Central Listeners (Renderer)

**File:** `packages/electron/src/renderer/store/listeners/fileStateListeners.ts`

Follows the centralized listener pattern (see IPC_LISTENERS.md). Components never subscribe to IPC events directly.

**`initFileStateListeners(workspacePath)`** subscribes to:
1. `session-files:updated` -> fetches edits, enriches with tool call matches, updates `sessionFileEditsAtom`
2. `git:status-changed` -> refreshes `sessionGitStatusAtom`, `workspaceUncommittedFilesAtom`, `worktreeChangedFilesAtom`, `worktreeGitStatusAtom`
3. `history:pending-count-changed` -> updates `sessionPendingReviewFilesAtom`

**File:** `packages/electron/src/renderer/store/listeners/fileTreeListeners.ts`

**`initFileTreeListeners(workspacePath)`** subscribes to:
1. `workspace-file-tree-updated` -> updates `rawFileTreeAtom`

### IPC Handlers (Main Process)

**File watcher control:**
- `start-watching-file` / `stop-watching-file` - Compatibility calls and legacy bypass ownership
- `file:register-open` / `file:unregister-open` - DiskBackedStore token lifetime, scoped to the sending renderer
- `file:reconcile-open` - Force checks for the sending renderer

**Folder events (selective watching):**
- `workspace-folder-expanded` - Adds folder to OptimizedWorkspaceWatcher
- `workspace-folder-collapsed` - Removes folder from OptimizedWorkspaceWatcher

**File operations:**
- `save-file` - Saves file, marks as editor save (prevents false AI attribution)
- `create-document` - Creates new files in workspace

---

## 6. Jotai Atoms

**File:** `packages/electron/src/renderer/store/atoms/sessionFiles.ts`

### Per-Session Atoms

```typescript
sessionFileEditsAtom(sessionId)        // FileEditWithSession[] - files edited by AI
sessionGitStatusAtom(sessionId)        // Record<string, FileGitStatus> - git status per file
sessionPendingReviewFilesAtom(sessionId) // Set<string> - files with pending AI edits
```

### Derived Workstream Atoms

```typescript
workstreamFileEditsAtom(workstreamId)  // Combines edits from all child sessions
workstreamGitStatusAtom(workstreamId)  // Combines git status from all child sessions
workstreamPendingReviewFilesAtom(workstreamId) // Combines pending files from all child sessions
```

### Per-Workspace/Worktree Atoms

```typescript
workspaceUncommittedFilesAtom(workspacePath) // string[] - all uncommitted files
worktreeChangedFilesAtom(worktreeId)         // WorktreeChangedFile[] - added/modified/deleted
worktreeGitStatusAtom(worktreeId)            // ahead/behind/uncommitted counts
```

### File Tree Atoms

**File:** `packages/electron/src/renderer/store/atoms/fileTree.ts`

```typescript
rawFileTreeAtom          // Complete file tree from workspace watcher
gitStatusMapAtom         // Map<filePath, gitStatus>
fileGitStatusAtom(path)  // Derived per-file git status
expandedDirsAtom         // Directory expansion state
visibleNodesAtom         // Flattened tree for virtualized rendering
```

---

## 7. TabEditor File Change Handling

**File:** `packages/electron/src/renderer/components/TabEditor/TabEditor.tsx`

TabEditor is the central component handling file change events for open files.

### Key Refs

- `contentRef` - Current editor content
- `lastSaveTimeRef` / `lastSavedContentRef` - Last save state (for own-save detection)
- `pendingAIEditTagRef` - Current pending AI edit tag if in diff mode
- `processingFileChangeRef` - Lock to prevent concurrent file change processing

### Ordered File Change Flow

1. `fileChangeListeners` updates path or registration-token atoms.
2. DiskChangeSubscription coalesces reads and rejects stale completions before publishing content to DocumentModel.
3. DocumentModel short-circuits unchanged content before history queries, except explicit pending-tag signals. DiffSession retains ownership of unresolved AI reviews.
4. Clean editor hosts receive new bytes through verified reload/application paths. Persisted baselines advance only for applied content or a successful save.
5. A dirty host that cannot accept external bytes retains its buffer and shows the existing nonmodal conflict banner. Reload re-reads disk, verifies application, and then clears dirty state; a late result cannot apply to a different or disposed model.
6. Save verification compares the expected baseline against disk. Read errors fail before writing; rejected saves retain their last successfully persisted baseline.

### EditorHost Integration

**File:** `packages/electron/src/renderer/components/TabEditor/createEditorHost.ts`

Custom editors receive file changes via the EditorHost contract:

```typescript
onFileChanged(callback: (newContent: string) => void): () => void
```

Custom editors subscribe and decide whether to reload.

---

## 8. Red/Green Diff Display

### Diff Computation

Diffs are computed on-demand in the renderer. The algorithm varies by content type:

**File type routing (HistoryDialog.tsx):**
- **Markdown files:** Rich Lexical diff (`DiffPreviewEditor`) or line-based text diff (`TextDiffViewer`)
- **Code files:** Monaco built-in diff editor (`MonacoDiffViewer`)
- **Images:** Pixel-level comparison (`ImageDiffViewer`)
- **Other files:** `DiffPreview` with inline red/green spans

**Size-based fallback (DiffPreview.tsx):**
- Content > 500 chars: `diffLines()` (line-based)
- Content <= 500 chars: `diffWords()` (word-based)

Both use the `diff` npm package.

### UI Components

#### DiffPreview (Inline Red/Green)

**File:** `packages/electron/src/renderer/components/DiffPreview/DiffPreview.tsx`

Simple inline diff with colored spans:
- **Added:** `bg-green-500/15 text-green-500`
- **Removed:** `bg-red-500/15 text-red-500 line-through`
- **Unchanged:** `text-[var(--nim-text)] opacity-70`

#### TextDiffViewer (Side-by-Side Lines)

**File:** `packages/electron/src/renderer/components/HistoryDialog/TextDiffViewer.tsx`

Two-column view with old and new lines, synced scrolling, and change group navigation. Each line classified as `'added'`, `'removed'`, or `'unchanged'`.

#### MonacoDiffViewer (Code Files)

**File:** `packages/electron/src/renderer/components/HistoryDialog/MonacoDiffViewer.tsx`

Uses Monaco's built-in `createDiffEditor` for side-by-side code diffs with syntax highlighting. Monaco handles all diff computation and rendering internally.

#### DiffPreviewEditor (Rich Markdown)

**File:** `packages/electron/src/renderer/components/HistoryDialog/DiffPreviewEditor.tsx`

Uses the rexical package for semantic markdown diffs. Groups changes into `DiffChangeGroup` objects (removed/added/modified) and highlights them with CSS classes:
- `diff-group-highlight-removed`
- `diff-group-highlight-added`
- `diff-group-highlight-modified`

Supports navigation between change groups via `scrollToChangeGroup()`.

### Pending Review Flow (Live AI Edits)

When an AI edits a file that's currently open:

1. AI writes to disk -> WorkspaceEventBus detects change
2. TabEditor receives `file-changed-on-disk` event
3. TabEditor checks for pending tags in `document_history` (status = `'pending-review'`)
4. If pending tag found: enters diff mode (Monaco diff or Lexical diff with red/green nodes)
5. **DiffApprovalBar** appears with accept/reject controls and session info
6. A partial decision saves the accepted version and rotates the pending tag to track the remaining changes. The document model advances its expected disk contents to the bytes it just wrote.
7. A final decision saves the resolved document and retires the matching tag. A failed write leaves the draft open. If the write succeeded but the tag update failed, retry the tag update alone.
8. Session Keep All asks the windows which editor owns each draft. One edited Markdown buffer can save through the same path as the document button. Divergent drafts, unavailable windows and failed saves leave affected reviews pending. Workspace cleanup skips edited drafts.
9. A bulk `history:pending-cleared` notification identifies completed tags and their recipients. Only matching, unchanged editors may refresh after checking again at readback.

In Lexical, Keep All recursively resolves the remaining marks on a copy of the current editor state. Typing in a red deletion goes into adjacent live text. If an edit reached a deletion anyway, approval stops before export. The editor verifies a recovery snapshot in local history before replacing an edited review. A newer edit during the save stays in the editor.

If the file changes again during an edited review, the conflict banner keeps the draft open. **Keep my draft** and Cmd+S both preserve the draft and the external version in local history before asking to overwrite. The save checks that the external version still matches the one the user confirmed. Cancel leaves the file and review alone. On large documents without inline marks, Revert All asks before discarding unsaved typing.

Local wiki pages still accept agent edits automatically. If the page has unsaved typing, the editor keeps the draft visible and shows the conflict while the agent's version remains on disk.

For untouched reviews, `lexicalReviewResolution.ts` compares the export with the loaded agent and baseline versions and the original Keep All result. A match preserves the original Markdown bytes. Edited content uses the editor's Markdown export, which can normalize front matter, math and table formatting (#1734).

---

## 9. Worktree Integration

Worktrees get dedicated change tracking for isolated AI coding sessions.

### State Setup

`loadInitialWorktreeState(worktreeId, worktreePath)` in `fileStateListeners.ts`:
1. Registers worktree path
2. Fetches initial changed files and git status
3. Calls `worktree:start-watching` to enable real-time git change detection

### Change Types

```typescript
interface WorktreeChangedFile {
  path: string;                    // relative path within worktree
  status: 'added' | 'modified' | 'deleted';
  staged: boolean;
}
```

### Git Status Refresh

When `git:status-changed` fires, the listener checks if the event is for any registered worktree and refreshes `worktreeChangedFilesAtom` and `worktreeGitStatusAtom` accordingly.

### File Staging

FilesEditedSidebar provides toggle-staging UI via `worktree:stage-file` IPC. The worktree state is automatically updated by the `git:status-changed` event listener after staging completes.

---

## 10. Lifecycle Summary

### Workspace Open
1. `startWorkspaceWatcher(window, workspacePath)` creates OptimizedWorkspaceWatcher + GitRefWatcher
2. IPC handlers `workspace-folder-expanded/collapsed` enable selective watching
3. `initFileStateListeners(workspacePath)` and `initFileTreeListeners(workspacePath)` start renderer subscriptions

### File Open (Tab)
1. DocumentModelRegistry creates/reuses a model; DiskBackedStore registers an open-file token.
2. Native and reconciled changes flow through the same ordered read/model pipeline.
3. Final release disposes the store and unregisters the token; other owners retain coverage.

### AI Session Start
1. SessionFileWatcher initialized with ref-counted shared watcher
2. FileSnapshotCache captures workspace state (git baseline or full scan)
3. SessionFileTracker begins tracking tool executions

### AI Makes a Change
1. Tool execution captured by SessionFileTracker -> `session_files` record created
2. HistoryManager creates `pre-apply` + `ai-diff` snapshots in `document_history`
3. File watcher detects disk change -> `file-changed-on-disk` event
4. fileStateListeners updates `sessionFileEditsAtom`
5. TabEditor checks for pending tags -> enters diff mode if present
6. ToolCallMatcher correlates the file edit with the specific tool call

### User Reviews Change
1. DiffApprovalBar shows accept/reject controls
2. The document model saves the user's decision against the expected disk version and updates the matching review tag.
3. TabEditor exits a completed review when it is safe to apply the saved version. A conflicting version leaves the draft available for recovery.
4. GitRefWatcher auto-approves remaining pending reviews for the files in a
   detected commit -- but only for the workspace whose own branch ref moved, and
   only if the tag already existed when the sweep ran

This sweep is best-effort, not an invariant. It misses tags created after it
runs, tags in another workspace, and every git operation that moves no watched
ref. Correctness comes from reconciliation on the read path instead
(`history/pendingTagReconciler.ts`): before answering `history:get-pending-tags`
or `history:get-diff-baseline` for a file, a tag is retired if the file is gone,
if its baseline already matches disk, or if git tracks the path and reports
nothing uncommitted for it. Two liveness guards run first -- a grace period and
a check that the tag's session is not still subscribed -- because
`AgentToolHooks.tagFileBeforeEdit` records a baseline equal to current disk
content before the tool writes. Retiring flips `metadata.status` to `reviewed`;
the row and its baseline are never deleted. See GitHub #1403.

### AI Session End
1. `SessionFileWatcher.stop()` releases shared watcher reference
2. When ref count reaches 0, shared watcher is closed

### App Quit
1. OpenFileReconciler stops its timer and releases registrations; legacy `stopAllFileWatchers()` remains a no-op.
2. `stopAllWorkspaceWatchers()` closes OptimizedWorkspaceWatcher + GitRefWatcher (with 1000ms safety timeout for chokidar close)

---

## 11. Deletion Lifecycle and Four-Layer Autosave Defense

A real data-loss bug motivated this design: a file the user deleted, that an AI session later recreated with new content, was silently overwritten by an autosave from a stale editor buffer. The new content was lost.

The defense lands four independent guards. Any one missed pathway is still caught by the others.

### Layer A: Centralized `file-deleted` listener + atom family

`file-deleted` IPC events route through a single listener in `store/listeners/fileChangeListeners.ts`, which increments `fileDeletedAtomFamily(path)` (counter atom). Every tab system subscribes:

- `EditorMode` (Files mode) — closes any tab whose `filePath` matches
- `WorkstreamEditorTabsInner` (Agent mode) — closes its workstream tabs
- `HiddenTabManager` — unmounts hidden editors holding the deleted path

This is what eliminates the original bug: previously only `EditorMode` heard the deletion, leaving Agent Mode workstream tabs alive with stale buffers that could autosave a recreated file.

### Layer B: DocumentModel `deleted` flag

Each `DocumentModel` subscribes (via `DiskBackedStore.onDeletion`) to deletion events for its path. While `deleted === true`:

- `saveFromEditor` throws `FileDeletedError` without touching disk
- The autosave timer no-ops
- `lastPersistedContent` is set to `null` so a recreated file's `notifyFileChanged` does not get echo-suppressed against the pre-deletion content

The flag clears automatically on `loadContent()` or on `handleExternalChange` reading fresh content from disk. Both clear paths fire `editor:released-deleted-path` IPC so the main process can release the lifecycle entry (Layer C).

### Layer C: Lifecycle-bound `recentlyDeleted` map (no TTL)

`WindowManager` exposes `markRecentlyDeleted` / `clearRecentlyDeleted` / `isRecentlyDeleted`. The map is populated from three sources:

- `WorkspaceHandlers` `delete-file`, `rename-file`, and `move-file` IPC handlers
- `OptimizedWorkspaceWatcher.onUnlink` and OpenFileHandlers reconciliation (cover external deletions, including missed native events)

Entries are removed when the renderer fires `editor:released-deleted-path` after `loadContent` or `handleExternalChange` establishes a fresh baseline. A 5-minute absolute fallback prevents the map from growing without bound on a renderer crash. **No 10-second TTL** — that was the original (insufficient) approach.

### Layer D: Autosave `lastKnownContent` conflict detection

`TabEditor.saveWithHistory` captures `lastSavedContentRef.current` BEFORE the optimistic update and passes it to `electronAPI.saveFile(content, filePath, lastKnownContent)`. `FileHandlers.save-file` does:

1. If `recentlyDeletedFiles.has(filePath)` and the file exists on disk, return `{ success: false, conflict: true, diskContent }`. (File was deleted then recreated by something else.)
2. If `recentlyDeletedFiles.has(filePath)` and file does not exist, return `{ success: false, deleted: true }`.
3. Otherwise, if `lastKnownContent !== diskContent`, return a conflict.

For autosaves, the renderer never auto-overwrites on conflict. It surfaces a non-blocking banner: `"File changed on disk. Reload to see new content (your unsaved edits are preserved)."` with Reload / Dismiss buttons. The buffer stays dirty. Manual save retains the original prompt path.

### Deletion Sequence (ASCII)

```
User deletes file F (or external process / watcher detects unlink)
  |
  +-- WorkspaceHandlers / Watcher: markRecentlyDeleted(F)            <-- Layer C
  |
  +-- IPC file-deleted broadcast to renderer
       |
       +-- fileChangeListeners increments fileDeletedAtomFamily(F)   <-- Layer A
            |
            +-- EditorMode subscription -> tabsActions.removeTab     <-- Layer A
            +-- WorkstreamEditorTabsInner -> tabsActions.removeTab   <-- Layer A
            +-- HiddenTabManager -> unmountEditor                    <-- Layer A
            +-- DocumentModel via DiskBackedStore.onDeletion         <-- Layer B
                 |
                 +-- markDeleted(): sets deleted=true,
                                    clears lastPersistedContent
                 +-- saveFromEditor now throws FileDeletedError
                 +-- autosaveTimer ticks no-op while deleted
```

### Recreation / Reload Sequence (ASCII)

```
File reappears on disk (AI recreates, user reverts, etc.)
  |
  +-- Watcher onAdd / onChange -> file-changed-on-disk IPC
       |
       +-- DocumentModel.handleExternalChange reads fresh content
            |
            +-- if deleted: deleted=false; emit editor:released-deleted-path
                 |
                 +-- WorkspaceHandlers clears recentlyDeleted entry (Layer C)
            +-- notifyFileChanged(content) to all attachments
       |
       +-- TabEditor reload path picks up new content

OR (explicit user reload):
  User clicks Reload on the autosave-conflict-banner
  |
  +-- DocumentModel.loadContent
       |
       +-- deleted=false; editor:released-deleted-path
       +-- lastPersistedContent = freshContent
```

### Why all four layers

- **A alone** doesn't help if a future tab system forgets to subscribe.
- **B alone** doesn't help if a save bypass path skips DocumentModel (extension-defined editors writing directly).
- **C alone** doesn't help if the original 10-second TTL races a recreation more than 10 seconds later.
- **D alone** doesn't help if `lastKnownContent` is forgotten by a future caller.

Defense in depth: a missed pathway anywhere is still caught somewhere else, with telemetry visibility on which layer caught it.

---

## 12. Persistent Autosave Failure Protection

`DocumentModel` treats rejected save-request promises as a continuous autosave failure incident. It attempts the initial save, retries after 5 seconds, retries once more after 30 seconds, and then blocks automatic retries until an explicit successful save clears dirty state. Inline embedded editors use the same bounded sequence for their independent autosave timer.

The renderer preserves the dirty buffer throughout the incident. `TabEditor` shows a non-blocking, category-specific save-failure banner with a Retry action; Retry uses the manual-save path, and a successful write rearms autosave. Structured IPC failures must be converted back into rejected promises by automatic callers so they never clear dirty state after a failed write.

The `save-file` IPC carries `auto` or `manual` as the save source. Main-process analytics classifies failures only from allowlisted Node filesystem error codes, never from messages that may contain user paths. A continuous `(file, source, error code)` failure emits one `file_save_failed` event until any successful save for that file rearms telemetry.

---

## Key Files Reference

### Main Process - Watchers

| File | Purpose |
|------|---------|
| `packages/electron/src/main/file/WorkspaceEventBus.ts` | Shared logical subscriptions and filtering |
| `packages/electron/src/main/file/WorkspaceWatchCore.ts` | Per-root native watch, ignore rules, replay buffer and rename resolution, below the listener fan-out |
| `packages/electron/src/main/file/watchTransport.ts` | How the bus reaches each root's watch core; the in-process transport runs the cores in the main process |
| `packages/electron/src/main/file/watchPlatform.ts` | Whether the platform watches a tree recursively (macOS, Windows) or with chokidar (Linux) |
| `packages/electron/src/main/file/RecoveringFileWatcher.ts` | Native handle lifecycle and retry |
| `packages/electron/src/main/file/OpenFileReconciler.ts` | Independent bounded open-file probes |
| `packages/electron/src/main/file/OptimizedWorkspaceWatcher.ts` | Workspace directory watcher (platform-optimized) |
| `packages/electron/src/main/file/GitRefWatcher.ts` | Git commit and staging detection |
| `packages/electron/src/main/file/SessionFileWatcher.ts` | Per-session AI change tracking |
| `packages/electron/src/main/file/FileSnapshotCache.ts` | Before/after state cache for AI diffs |

### Main Process - Change Tracking

| File | Purpose |
|------|---------|
| `packages/electron/src/main/HistoryManager.ts` | Snapshot storage, compression, dedup, cleanup |
| `packages/electron/src/main/services/SessionFileTracker.ts` | Captures tool executions, links files to sessions |
| `packages/electron/src/main/services/PGLiteSessionFileStore.ts` | Database abstraction for session_files |
| `packages/electron/src/main/services/ToolCallMatcher.ts` | Correlates file edits with AI tool calls |

### Main Process - IPC Handlers

| File | Purpose |
|------|---------|
| `packages/electron/src/main/ipc/FileHandlers.ts` | File watcher control, save, create |
| `packages/electron/src/main/ipc/SessionFileHandlers.ts` | Session file operations |
| `packages/electron/src/main/ipc/HistoryHandlers.ts` | Snapshot and pending tag operations |

### Renderer - State

| File | Purpose |
|------|---------|
| `packages/electron/src/renderer/store/atoms/sessionFiles.ts` | Jotai atoms for file edit/git/pending state |
| `packages/electron/src/renderer/store/atoms/fileTree.ts` | File tree atoms |
| `packages/electron/src/renderer/store/listeners/fileStateListeners.ts` | Central IPC listeners for file state |
| `packages/electron/src/renderer/store/listeners/fileTreeListeners.ts` | Central IPC listeners for file tree |

### Renderer - UI Components

| File | Purpose |
|------|---------|
| `packages/electron/src/renderer/components/TabEditor/TabEditor.tsx` | File change handling, conflict resolution, diff mode |
| `packages/electron/src/renderer/components/TabEditor/createEditorHost.ts` | EditorHost contract for custom editors |
| `packages/electron/src/renderer/components/HistoryDialog/HistoryDialog.tsx` | Snapshot comparison and diff viewer routing |
| `packages/electron/src/renderer/components/HistoryDialog/TextDiffViewer.tsx` | Line-based side-by-side diff |
| `packages/electron/src/renderer/components/HistoryDialog/MonacoDiffViewer.tsx` | Monaco-powered code diff |
| `packages/electron/src/renderer/components/HistoryDialog/DiffPreviewEditor.tsx` | Rich Lexical markdown diff |
| `packages/electron/src/renderer/components/DiffPreview/DiffPreview.tsx` | Inline red/green diff spans |
| `packages/electron/src/renderer/components/AgentMode/FilesEditedSidebar.tsx` | Session file list with staging UI |
