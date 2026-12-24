<!-- Source of packages/extensions/planning/claude-plugin/skills/orchestrate/references/run-sheet-format.md, which ships with the planning extension. After editing, copy this file there below its first comment line. -->

# Run sheet format

Progress is a shared Markdown document. Use it to show the user what they will get, what is ready and where their input matters. The user can change priorities, correct a requirement or answer a question in the same file.

## Where it lives

`nimbalyst-local/orchestration/<coordinator-session-id>.md`, one file per effort. To find the sheet for a selected session, the app walks up from that session to the session that spawned it, and so on, until a session id matches a file name. A worker three levels down therefore shows its coordinator's sheet. The coordinator and operator edit the same Markdown document. Open Progress to work on the run sheet beside the conversation without rearranging the file tabs. The normal editor also opens it in Files.

Progress appears alongside Changes, Review and Chat when the selected session or an ancestor has a sheet with a top-level `runSheet` marker. On first discovery per workstream, an open pane still on the untouched default Changes view switches to Progress once. A hidden pane stays hidden and any previous choice is respected. Child sessions alone do not enable Progress.

If Beads or another tracker is the project's sole task record, skip the sheet. Where explicitly permitted, a companion sheet can contain decisions and verification evidence without steps. Use plain text for external issue IDs and omit the tracker field.

## Planning extension

The Progress pane, live session links and orchestration skill require Planning. With Planning disabled, the Markdown blocks and the progress strip still work in Files. A sheet without steps needs no progress strip.

## Example

Show status directly under the goal. Use the checklist to show what’s done, underway and next. Add a question only when there is a real choice. Here the user can redirect the export while the coordinator works on folder support.

````markdown
---
runSheet: {}
---
# Export my notes for offline reading

```steps
stages: [started, done]
items:
  - { id: 1, title: Export selected notes, stage: done }
  - { id: 2, title: Keep the folder structure, stage: started, progress: 60 }
  - { id: 3, title: Make links work offline, stage: planned }
```

```decision
id: export-images
ask: Include images in the download?
description: I'll include images so they work offline unless you prefer a smaller download.
options: [Include images, Text only]
```
````

If the user writes “Keep private notes out of the export,” preserve the note, adjust the work and update the checklist to reflect that decision. Leave worker assignments, routine test results and commit history in the relevant sessions. Include a detail when it changes what the user should expect, try or decide.

## Format

- Keep the top-level `runSheet` marker. Its value can be an empty mapping. Optional `tracker` and `plan` fields link to existing records. The optional `allowed` and `ask` lists do not grant permissions.
- The first heading names the goal. Add a sentence only if the title needs clarification. Skip empty sections.
- Block bodies use YAML. Quote timestamps, commit IDs and text containing a colon followed by a space.

## Checklist

Use a `steps` block. Keep future work at `planned`, use `started` for work underway and mark an outcome `done` once verified. Write one step per outcome. Each deliverable the user named (a PR, issue, page or file) gets its own step, and its review, repairs and verification count toward that step instead of becoming separate steps. Never group steps by worker batch or slice; batching belongs in the sessions.

Estimate how much of a longer outcome is ready. Update only at milestones, usually by 10 points or more. Skip estimates when uncertain. An active step then reads “In progress”. A blocker, request for input or unresolved finding takes priority over the estimate.

Use 100 only after verification. On the default checklist it shows a checkmark, just like `stage: done`. The header counts completed outcomes regardless of their size. Custom workflows still require their acceptance stage.

Projects can customize stages and completion in `.nimbalyst/templates/run-sheet.md`. For example, a project can set `stages: [built, reviewed, gated, committed]` and `acceptedAt: gated`.

| Field | Meaning |
| --- | --- |
| `stages` | Ordered stage names from the template, shown in step details. |
| `acceptedAt` | The stage that counts as accepted in the header rollup. Defaults to the last stage. |
| `items[].id` | Stable id. Read as a string. Findings and change markers refer to it. |
| `items[].title` | One line. |
| `items[].owner` | Optional session link. Use a session id or `this` for the coordinator when the user would want to open that conversation. |
| `items[].stage` | The highest stage reached. Use `planned` before starting or `blocked` when work cannot continue. |
| `items[].progress` | Optional whole percentage from 0 to 100. For example, `progress: 60` shows a partially filled checkbox and 60%. |
| `items[].evidence` | Optional short result that helps the user verify the outcome. |
| `items[].files` | Optional paths or globs for the user to inspect, relative to the folder that holds `nimbalyst-local/` (the worktree, when the sheet lives in one). A sibling repository is `../name/...`. |
| `items[].steps` | Child steps, one level only: `title` and `done`. |

Stages are cumulative. Verify the outcome even when the sheet omits the evidence.

## Optional findings

Use a `findings` block when the user needs to assess a risk or resolve an issue. Keep routine review exchanges in the review session.

```findings
items:
  - { id: R1, step: 3, state: open, text: Links to excluded notes still open the online copy }
```

`reviewer` is an optional review session id. Each item has `id`, `state` and `text`; `round`, `step` (the step id it is against), `severity` (free text), `by` (`user` when a person set the state) and `reason` (one line saying why) are optional.

| State | Meaning | Unresolved |
| --- | --- | --- |
| `open` | Reported, not yet triaged | yes |
| `accepted` | Will be fixed; sent to the owner | yes |
| `fixed` | Owner reports a fix; not yet verified | yes |
| `verified` | Reviewer confirmed the fix | no |
| `closed` | Settled without a change | no |
| `wont-fix` | Rejected, with the reason in `text` | no |

If used, `round` is the first round that reported the finding. Unresolved findings keep the affected step out of the completed count. Expand resolved findings to see their history or reopen one.

## Optional release status

Use a `ship` block when the user is following a release. Include only relevant repositories and fields.

```ship
repos:
  - repo: notes
    deploy: Available in preview
```

`commit` and `deploy` are free text. An optional `gate` can include `result` (green or red for color), `at` (quoted ISO date-time), `summary` and `log`.

## Questions

Put open `decision` blocks immediately below the status checklist. Leave answered decisions intact.

- Give every question an `id`: a short word or phrase, unique in the sheet. It is how an answer finds its block. Without one the app derives an id from the question's wording and writes it when the question is answered; the block is then found by its wording, and an answer is refused when two blocks in the sheet have the same wording.
- A question is something the operator should decide at some point. Put what it blocks, or the assumption the coordinator proceeds on meanwhile, in `description` as one sentence.
- A session that is blocked right now asks through the interactive question tool, not the sheet.
- Do not write `resolved`, `resolvedAt`, `resolvedBy` or `votes`; the app writes them when the operator answers, and the block collapses to its one-line sealed form.
- Keep other corrections or decisions in plain language near the affected step.

Answering a question changes the decision in the editor. The collapsed answer is part of the draft until the document reports Saved. Reopen the decision to answer again. A changed question needs a fresh answer. Phones can still answer from Overview using sync. No answer sends a session prompt.

## Editing together

Use the same Markdown commands in Progress and Files. Tick child steps, change a finding's status, answer a question or type a note in the body. The progress strip shows completed steps and unanswered questions. Choose a segment to jump to a step or the question count to jump to the next open question.

Progress and Files show agent edits to a run sheet immediately, including edits made while the document was closed. No approval is required. If an incoming change conflicts with typing, the editor keeps the draft and shows a conflict notice. Reload takes the disk version. Save manually to review an overwrite. Check document history for preserved versions.

The coordinator re-reads the file at the start of each turn, after compaction, before editing and before acting on a decision. Keep the user's notes, checkbox changes and answers intact. Reflect their direction in the work and the checklist.

## Live session state

When a step has an owner, expand it to open the linked session. Hover over the session name for the model and effort level.
