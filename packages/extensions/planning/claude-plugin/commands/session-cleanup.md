---
description: Tidy your Sessions board -- fix each session's phase, mark finished work complete, and flag old sessions to archive
---

# /session-cleanup Command

Audit your AI sessions and tidy the Sessions board. **Read-only by default**: produce a short report grouped by recommended action, then wait for your approval before changing anything.

## Goal

Keep the Sessions board honest:
- Sessions whose work is done and committed should move toward `validating` / `complete`.
- Sessions in the wrong column (e.g. `planning` but code already shipped) should be re-phased.
- Sessions that are already `complete` are candidates to archive.
- Sessions that are uncommitted or only have a plan written are **left alone** -- they are not done.

## Step 1 -- gather the inventory

Call `list_recent_sessions` with a high `limit` and `includeArchived: false`. Page with `offset` if there are more. Each session gives you:
- `phase` (`backlog` | `planning` | `implementing` | `validating` | `complete`, or none)
- `tags` (free-form; common ones: `committed`, `uncommitted`, `review`, plus area tags)
- title and last activity

## Step 2 -- classify from phase + tags

Most sessions can be classified from the metadata alone, without reading the transcript:

| Current phase | Tags / signal | Recommendation |
| --- | --- | --- |
| `validating` or `implementing` | has `committed`, no `uncommitted`, and the title/activity looks finished | **move to `complete`** |
| `planning` | has `committed` or implementation activity | **move to `implementing`** (or `validating` if also reviewed/committed) |
| `implementing` | reviewed and `committed` | **move to `validating`** |
| any non-complete | has `uncommitted` (and no `committed`) | **leave alone** -- not ready |
| `planning` | only design/plan work, no `committed` | **leave alone** -- still planning |
| any non-complete | no tags and an uninformative title | inspect with `get_session_summary` before deciding |

**Rules of thumb:**
- A session with only `uncommitted` work is never a `complete` or archive candidate.
- A `planning` session with no committed/implementation work is never a `complete` candidate.
- `committed` + `validating` is the strongest "ready for `complete`" signal -- still surface it for approval.

## Step 3 -- inspect only the ambiguous ones

When tags are missing, contradictory, or the title is uninformative, call `get_session_summary` with that `sessionId`. Use its files-edited list and last response:
- Files edited and the last message reads like sign-off ("looks good", "ship it") -> candidate for `complete`.
- Files edited but the assistant is mid-task or asking a question -> still `implementing` / `validating`.
- No files edited, only discussion -> leave in `planning`.

Keep these calls bounded -- only for genuinely ambiguous sessions, not every one.

## Step 4 -- report, then collect approval

Print a terse summary first (counts per group, plus the full "leave alone" and "inspected" lists so they have context):

```
## Session cleanup audit

- Move to `complete`: {N}
- Move to `validating`: {N}
- Wrong-phase corrections: {N}
- Leave alone: {N}
- Inspected: {N}

### Leave alone -- {N}
- {title} -- {brief reason}
```

Then call `PromptForUserInput` with one `multiSelect` field per non-empty actionable group, every recommended session pre-checked (`defaultChecked: true`) so the user only unchecks what they want to skip. Skip empty groups. If nothing is actionable, say "Nothing to clean up" and stop -- do not show the prompt.

```
PromptForUserInput({
  title: "Apply session cleanup",
  intro: "Uncheck anything you don't want applied. Submit to apply the rest.",
  submitLabel: "Apply changes",
  cancelLabel: "Skip",
  fields: [
    {
      type: "multiSelect",
      id: "moveToComplete",
      label: "Move to complete",
      items: [
        { id: "{sessionId}", title: "{title}", subtitle: "phase: {phase} -> complete | why: {one sentence}", defaultChecked: true }
      ]
    },
    {
      type: "multiSelect",
      id: "moveToValidating",
      label: "Move to validating",
      items: [ /* { id: sessionId, title, subtitle, defaultChecked: true } */ ]
    },
    {
      type: "multiSelect",
      id: "wrongPhase",
      label: "Wrong-phase corrections",
      items: [ /* { id: sessionId, title, subtitle: "phase: {current} -> {proposed} | ...", defaultChecked: true } */ ]
    }
  ]
})
```

Each item's `id` MUST be the `sessionId` so Step 6 can apply changes directly from the response. If the user cancels, make no changes -- print "No changes applied." and stop.

## Step 5 -- archiving old sessions (offer, don't auto-do)

After the phase pass, find sessions whose phase is `complete` (re-run `list_recent_sessions` if needed) and offer them as archive candidates.

1. List the `complete` sessions as archive candidates and ask which to archive (a `PromptForUserInput` multiSelect whose item ids are the `sessionId`s).
2. Archive the approved ones in one `update_session_boards` call with `archived: true` per entry. Archiving also stops the session's children.

Never archive a session the user did not approve.

## Step 6 -- apply approved phase/tag changes

Read the `PromptForUserInput` response (keyed by field id: `moveToComplete`, `moveToValidating`, `wrongPhase`; each value is the array of still-checked session IDs). Apply every approved change in **one** `update_session_boards` call, one entry per session: `{ sessionId, phase, addTags?, removeTags? }`. It takes up to 500 entries, applies each independently, and returns `ok` or the error per session. Use `update_session_board` only for a single session.

- **Never** use `update_session_meta` here -- it has no `sessionId` and silently edits the *current* session instead of the target, mis-flagging this cleanup session itself.
- Use `addTags` / `removeTags` to change tags. `tags` replaces the whole list; do not use it here.
- Only set `phase: "complete"` for sessions the user left checked under `moveToComplete`.
- **Never** pass `phase: null` -- that removes the session from the board, which is not what was asked.

Report the tool's `Updated N of M` line and list every failed entry with its error.

## Constraints

- Read-only until the user approves. Default behavior is report-then-stop.
- Don't call `get_session_summary` for every session -- only the ambiguous ones.
- Never mark a session `complete` while it has uncommitted work or is only a plan.
- Never archive from this command -- archiving is a UI action the user performs.
