---
runSheetTemplate:
  guidance: |
    Start a new sheet at nimbalyst-local/orchestration/<your session id>.md. Copy this template and remove the runSheetTemplate key and its guidance. Keep runSheet: {}. Replace the placeholders. See docs/RUN_SHEET.md for optional blocks.

    Write for the person following the work. Use their words for the goal. List outcomes they can recognize and change, in priority order. Give each deliverable the person named (a PR, issue, page or file) its own step and fold its review, fixes and verification into that step. Never group steps by worker batch. Keep each title short, e.g. "Keep folders in the export". Use planned, started, then done once the outcome is verified. Follow the project’s review, live verification and gate rules before marking work done.

    For a long step, add progress: 70 if you can estimate it. Update at milestones, usually by 10 points or more. Omit uncertain estimates. Use stage: blocked when stuck. Reserve 100 for verified completion.

    Lead with status. Keep the checklist directly under the goal and put open questions immediately below the checklist. Explain the effect of the choice in one sentence. If work cannot continue, ask interactively. Keep decisions and corrections beside the affected work. Preserve the person's words, answers and edits.

    Leave out anything that only helps you manage workers or reconstruct a run. Include a detail only if it helps the person understand the result, try it, or make a choice.
runSheet: {}
---
# <Effort N: goal>

```steps
stages: [started, done]
items:
  - id: 1
    title: "<Short outcome>"
    stage: planned
```
