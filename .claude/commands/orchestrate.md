---
description: Coordinate Nimbalyst sibling sessions with explicit model routing, sequencing of overlapping work, independent review, and run retrospectives.
---
# /orchestrate

Coordinate the requested work through Nimbalyst sibling sessions. Optimize for time to accepted output, including review, fixes, and integration. Keep the scope and authorization supplied by the user; orchestration does not itself authorize commits, deployments, restarts, or messages to people.

## Usage

- `/orchestrate <task or plan>` — implement or investigate the requested task with managed siblings.
- `/orchestrate retrospect <run or workstream>` — analyze an existing run and propose workflow or preference changes. Do not launch workers or apply those changes.
- `/orchestrate experiment <bounded task and models>` — compare implementations against the same brief and acceptance criteria, using separate artifacts. This mode authorizes only the specified comparison.

The text after the command is the task. When omitted, use an unambiguous task from the conversation; otherwise ask through Nimbalyst's interactive input tool. Do not interpret an investigation request as implementation approval.

This file is the canonical source. Nimbalyst exports it to provider skills; do not edit generated copies. Resolve the links below relative to `.claude/commands/orchestrate.md`, even when reading an exported skill.

## Preferences and run setup

Read the [local orchestration policy](../../nimbalyst-local/agent-policy/orchestration.md) if present. It is the single source for model choices, effort, and concurrency defaults. Current user instructions override it. If it is absent, use preferences explicitly supplied in the conversation; ask once for missing routing choices rather than inventing them. Do not silently substitute a model that is unavailable or change an existing session's model.

Read the governing plan and applicable repository instructions. For work linked to the Nimbalyst tracker, use `work_radar` when available, then link the session. For plan implementation, follow the progress conventions in [implement](implement.md), with the orchestrator owning the plan edits. Inspect `get_workstream_overview` and relevant active sessions before assigning work.

Follow the project's tracking policy first. If Beads or another system is the sole task record, skip the run sheet and all sheet updates below. Do not infer this from a folder or create a second task list. Only if the project explicitly permits a companion document, use a sheet with decisions and verification evidence only. Put external issue IDs in ordinary text, never in the Nimbalyst tracker field or a tracker lookup. Omit steps and mirrored statuses.

Otherwise, keep a run sheet at `nimbalyst-local/orchestration/<orchestrator-session-id>.md`. The user and coordinator share this Markdown file in the Progress pane. The format is in [RUN_SHEET.md](../../docs/RUN_SHEET.md).

- Start it from the template: [.nimbalyst/templates/run-sheet.md](../../.nimbalyst/templates/run-sheet.md) if present, else the planning extension's default. Read the template's `runSheetTemplate.guidance` first and follow it; copy the rest and delete that key.
- Use Progress to agree on the goal, show what is done, underway and next, and invite corrections. Write one short step per outcome the user cares about. When the request names separate deliverables (PRs, issues, pages, files), give each one its own step; never group steps by worker batch or slice. Combine only the internal tasks behind one outcome, such as its review, repairs, tests and verification. Update the checklist in place when the outcome, priority, risk or next decision changes.
- For longer steps, estimate how much of the outcome is ready (e.g. `progress: 70`). Omit the estimate when unsure. Update at meaningful milestones, usually by 10 points or more. Avoid counting checkboxes or updating after every tool call. Use `stage: blocked` when stuck and reserve 100 for verified completion.
- Show current status first. Place the `steps` checklist directly under the goal, followed by any open `decision` blocks. Give each a stable, unique `id` and describe what changes with the answer or what you assume meanwhile. Ask interactively if you cannot continue. Avoid asking twice.
- Re-read the document at the start of each turn, after compaction, before editing and before acting on a choice. Edits send no prompt. Preserve the user's wording, notes, answers and checkbox changes. Apply changes of direction to the work and update the affected steps. If a note could mean two different things, clarify it before changing scope. Only the coordinator and user edit the sheet.
- Keep assignments, file lists, revision IDs, review rounds, test counts and routine release details in briefs, session history or the project's work record. Keep doing the required reviews and checks. Include a result, limitation, link or blocker only when it helps the user decide, verify or redirect the work. Omit empty sections.

## Decompose and launch

Follow the [parallel-session rules](../rules/parallel-sessions.md). Assign each worker an outcome and an area, not a file list; the worker edits whatever the outcome needs and reports the files it changed. When two concurrent workers would clearly land in the same file, make them one worker or run them in sequence. The orchestrator does not edit files a running worker is editing.

Establish one minimal real user journey before expanding a large batch: entry point, actual production callers, persistence/authority where relevant, and the result arriving at its intended user or agent. Give each transition an owner. A response component that is never mounted, or a notification pointing to an unavailable read API, is not a working journey.

Launch only ready work that helps completion. Use the policy's concurrency limit as a starting point, not a quota; count active workers, not lifetime launches. Sequential phases need no coordination beyond the previous phase's handoff. Do not create another session for a trivial local action or spawn recursively without an agreed outcome. Investigators may disprove the brief's suspected cause with evidence.

Use Nimbalyst `spawn_session`, not provider-native subagents as a substitute for visible managed siblings. Pass `model`, `effortLevel`, and `notifyOnComplete: true` explicitly. Omitted model uses the app default; omitted effort does not inherit; notifications default off. Discover the current tool schema and supported models rather than guessing aliases. Record effective settings when observable, including clamping. Do not set `isolated` for work that belongs in this workstream; inherit the working directory unless the user requests a separate worktree.

Each brief must be self-contained and include:

```text
Task ID / role / contract revision:
Orchestrator session ID / plan / relevant prior decisions:
Goal and observable acceptance:
Repository / area / other live writers in this effort and their areas:
Integration contract and current artifact revision:
Focused checks; no broad gate, commit, or changelog edits:
Edit any file the goal needs; do not stop to ask permission for a file.
Report blockers or contract changes immediately. Otherwise finish with one
concise handoff: changed files, evidence, findings, remaining work.
Completion is delivered automatically; do not send a duplicate final prompt.
```

## Communicate and hand off work

Use `send_prompt` for actionable changes, blockers, decisions, or a request for work. Keep messages readable and concise; link detailed evidence. Do not send repeated status requests, FYIs to closed workers, or acknowledgement-only replies. An explicit follow-up to an idle worker starts another provider turn, even when it says “no further work.”

Queued messages reach a session only between its turns. After dispatching, end the turn; never sleep, poll, or loop waiting for workers, and do not schedule wakeup heartbeats while workers run. Completion notifications and queued reports start the next turn. If a decision inside the current turn depends on a report, call `consume_session_inbox` once. Spawn workers with `reporting: "final"` unless a worker must hand a contract to another session mid-run.

Automatic child updates report provider state, not accepted completion. Read every message in a delivered batch before acting; later reports can supersede earlier ones. Confirm current source before applying a stale handoff. Prefer completion notifications over polling; inspect status/result when making a dependency decision or resolving an actual stall.

When two live workers turn out to be editing the same file, pause one of them. Before handing its work to another session, get the old writer's terminal handoff and establish that its turn has settled, and inspect the current files. A sent stop message is not proof that editing has stopped. Use `interrupt: true` only when the old task is obsolete; interruption drives the existing FIFO queue and does not give the new prompt priority.

## Review, fix, and verify

Select independent reviewers using the model policy. A fresh session on the same model is independent context, not cross-model review. For a mixed-model batch, cover each model's authored portions with the opposite reviewer and explicitly review integrated seams. Give reviewers the requirements, exact artifact revision/diff, production paths, and test evidence, without dictating the desired verdict.

Reviewers report findings without opportunistic edits. Owners fix accepted findings; reviewers verify those changes against the finding IDs. Review stable revisions, or state what changed underneath a review and recheck affected conclusions. Do not relaunch a broad review merely to seek another green response. If successive fix cycles repeat the same blocker without reducing it, identify the failed assumption and escalate the strategy with concrete evidence.

Workers run focused behavioral checks. Once writers settle, the orchestrator runs the integrated gate once, including the packages and repositories actually affected. Rerun only when changes or failures require it; inspect saved failure output before repeating a suite. State gate coverage and exclusions: packages without a test/typecheck script were not verified. Respect repository-specific validation rules.

For main-process, IPC or sync fixes, exercise the change in the running app before committing. Read the logs and keep the observation in the handoff. Get permission before restarting the app.

For risky persistence, authority, startup, or lifecycle changes, exercise real production callers and relevant transitions. Do not turn a failing first-open flow green by adding an extra mutation or other test-only workaround. Distinguish component tests, live runtime proof, human visual acceptance, and deployment. No amount of peer review substitutes for a missing acceptance check.

When a commit is requested, inspect the selected diff's dependency closure, including imports, exports, shared types, generated output, and registration. In a mixed checkout, validate the selected snapshot when those dependencies are in doubt; a green working tree can hide a broken commit. Coordinate missing dependencies with their owner instead of silently bundling unrelated work. Use Nimbalyst's commit proposal tool. Report commit and deployment status separately per repository in the final handoff. An app commit cannot close a server-enforced criterion.

## Finish and learn

Summarize accepted behavior, unresolved findings, proof and its limits, and the exact ownership/repository state. Keep plan and session metadata honest; idle, handed off, reviewed, committed, and deployed are different facts. End settled workers without acknowledgement loops. Do not claim acceptance while awaiting a required human decision.

For a retrospective, read the sheet for goals and user decisions. Use the plan, handoffs and review reports for execution details. Derive timings, models, and communication volume from Nimbalyst session tools and read-only database MCP queries; never open the live database directly. Report time to accepted output when recorded, provider-turn time and coverage, queue delay, communication volume, review/fix cycles, integration escapes, and human UX ratings. Separate human-origin prompts from agent notifications. Queue rows can be superseded/deleted; stored model selection can change; absent completion timing is unknown, not zero. Do not infer model speed from session age, task-agnostic medians, raw token totals, or unverified finding counts.

For an experiment, keep the task, starting artifact, constraints, and acceptance rubric comparable. Record model and effort per variant. Evaluate visual fit/usability with the human separately from correctness, accessibility, and code quality; use blind artifact selection when practical. Include review and rework in the outcome. Do not expand a bounded comparison into production implementation without authorization.

Close with a short, evidence-backed retrospective and proposed preference changes only when warranted. Use an interactive editable prompt before applying policy changes; never automatically rewrite the policy, this command, or persistent memory based on one run.
