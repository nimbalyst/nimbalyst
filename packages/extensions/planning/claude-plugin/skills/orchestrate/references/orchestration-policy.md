# Default orchestration policy

Used when the project has no `nimbalyst-local/agent-policy/orchestration.md`. The operator's instructions in the conversation override anything here, and a project policy replaces this file entirely.

## Models and effort

- Pass `model` and `effortLevel` on every `spawn_session`. An omitted model uses the app default and an omitted effort does not inherit, so the result is otherwise whatever happens to be configured.
- Use the models the operator has named. If none are named, list the available models with the host tool and ask once which to use for implementation and which for review, rather than guessing.
- Effort: `medium` for bounded implementation, `low` for mechanical work, `high` for hard reasoning and for independent review. Raise it for a concrete reason, not by default.
- Keep an existing session on its current model.

## How many workers

- Start with at most three active workers, not counting the coordinator. Count running workers, not sessions launched so far.
- Prefer fewer, larger slices. Every new session rebuilds context and every handoff has to be read, so two or three substantial disjoint slices beat six small ones. A feature-sized batch usually needs three to six sessions in total, including review.
- The coordinator does small work itself: a constant, a one-line fix, an export entry, rerunning a check, assembling a commit.
- Independent per-unit content work (one document, page or record per worker, with nothing shared) may fan out wider on small models, followed by one session that reconciles anything shared between units.

## Ownership

- One writer per area for the whole run. Before sending new work, check worker briefs and active sessions for the current owner and send it there.
- Send fix rounds to the original writer. Start a fresh session with a self-contained brief only when the writer's context has grown very large or its model is wrong for the new work.

## Review

- Run one independent review per batch, once the writers settle, covering the whole integrated diff.
- The reviewer is a different model from the writer. A fresh session on the same model gives independent context but not an independent model. For a batch written by several models, each portion is reviewed by a model that did not write it, and the seams between portions are reviewed explicitly.
- Findings go back to the original writer. The reviewer verifies the fixes by finding id.
- Skip review for trivial changes (a constant, a comment, a one-file mechanical edit) and mention the skipped review in the handoff.
