# CLAUDE.md

## Git and commits

- Commit your own finished work at coherent checkpoints without asking, staging only your files by explicit path. Never push, release, restart the app, or run `pnpm run dev` unless asked. Edit `CHANGELOG.md` only as part of preparing a commit; see [/commit](./.claude/commands/commit.md).
- One-sentence commit subject. One CHANGELOG bullet per feature, user-facing, no internal names. `Fixes #123` and `Fixes NIM-123` trailers close issues and tracker items.
- The only push is `git push origin main`. Land contributions with [/land-contribution](./.claude/commands/land-contribution.md). Never push to a contributor branch, approve or merge a PR on GitHub, force-push, or use `--no-verify`.
- No `git stash`, `git reset`, `git add -A`, or amend without asking. No `Co-Authored-By` lines.

## Tests and the gate

- Every runtime behavior change ships with a unit test. For sync, main-process init, IPC, and restart-to-verify bugs the failing test comes first; see [end-to-end-verification](./.claude/rules/end-to-end-verification.md).
- The gate is `pnpm typecheck && pnpm test:prepush`. The orchestrating session runs it once per batch; slices never run it. The pre-push hook runs it too.
- Never run the suite twice to see what failed, and never pipe it through `tail`. Read `pnpm run test:last`.
- A failing test on main is yours to fix. "Pre-existing" is not a reason to push.
- Tests catch what a reader cannot see: no presentation-only tests, no asserting on component source text, no injecting CSS and asserting on it, no `expect(getBy*()).toBeTruthy()`.
- Mock the narrowest module and import deep paths. Never mock or import the `@nimbalyst/runtime` barrel in a test. When you move an import, grep the tests for the old specifier in the same commit.
- Put `// @vitest-environment node` first in any test that never touches the DOM. Extend an existing test file before creating one.
- Run one Electron E2E spec per invocation. See [E2E_TESTING.md](./docs/E2E_TESTING.md).

## Data and safety

- Never open the database files from another process. Query through `mcp__nimbalyst-extension-dev__database_query`.
- Local database state is not server state. Shared trackers and documents live in Durable Objects in the `nimbalyst-collab` repository. Verify the server side with `wrangler tail` or the wrangler-backed collab E2E specs before closing a sync bug.
- Any path that renames, moves, truncates, overwrites, or deletes user data retries first, verifies real damage, emits its event before acting, and leaves a recoverable artifact. See [destructive-data-paths](./.claude/rules/destructive-data-paths.md).
- API keys come only from Nimbalyst settings. Never read them from `process.env`.

## Verification and observation

- Do not say "fixed" or "verified" until you observed it: a test that went red to green, a screenshot, or a log line showing the failing step succeed. End the task with that evidence, or say plainly that it is unverified.
- Run your own observation commands. Logs: `get_main_process_logs` and `get_renderer_debug_logs`. HTTP, `wrangler tail`, and `gh` run from Bash. Live renderer state: `renderer_eval`. Never ask the user to run a command or paste output. See [DEBUGGING_LOGS.md](./docs/DEBUGGING_LOGS.md).
- Check dev mode with `get_environment_info` before changing code. Ask before `restart_nimbalyst`.

## Parallel sessions

- No whole-file `Write` on a file you did not create, and stage only your own changes by path. Otherwise edit whatever the task needs and list the files in your handoff; there are no per-file permissions to ask for. Coordinators sequence concurrent writers that would land in the same file instead of handing out file lists. See [parallel-sessions](./.claude/rules/parallel-sessions.md).

## Domain rules

- Apply the path-specific rules in [.claude/rules](./.claude/rules) for the files you change.
- `NIM-###` keys are tracker-scoped. Code comments and log strings cite GitHub `#123`; commit trailers may use both. Strip a contributor's `NIM-###` from a PR before merging.
- Alpha is a label (badge plus "(alpha)" in the CHANGELOG), never a release-channel gate.
- No emojis. No enthusiastic filler. No time or effort estimates. No hard line wraps in markdown.

## Product records

- When a notable capability is added, expanded, or removed, update [FEATURE_INVENTORY.md](./docs/FEATURE_INVENTORY.md) during implementation and report "Feature inventory updated" or "No inventory impact" before handoff. In a parallel batch the integrator owns it. Polish and fixes need no entry.
- Record a decision where it is read. In a project with a Wiki, follow its "How we write this wiki" page. A bug fix needs a bug tracker item before the fix. See [TRACKER_WORKFLOWS.md](./docs/TRACKER_WORKFLOWS.md).
- Finished work is `in-review` and the session is `validating` until it is committed and verified. Put `Fixes NIM-123` in the commit message and the item closes itself.
- Shortcut changes update `KeyboardShortcutsDialog.tsx`. PostHog event changes update [POSTHOG_EVENTS.md](./docs/POSTHOG_EVENTS.md).

Package-specific rules live alongside the code. The collaboration server and web console live in the sibling `nimbalyst-collab` repository. For work across that boundary, inspect both implementations.
