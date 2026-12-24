## Parallel sessions share one checkout

Several sessions run against this checkout at once. Three habits keep them from damaging each other, and they apply to every session:

- Never `Write` a whole file you did not create. Use `Edit`; a whole-file write silently reverts another session's uncommitted changes.
- Commit only your own changes, staged by explicit path. If a file you edited also holds another session's uncommitted hunks, say so instead of committing it.
- Never edit `CHANGELOG.md` outside of preparing a commit, even when working alone; see [/commit](../commands/commit.md). An entry written early describes code not yet in the tree and puts every concurrent session into the same file.

Edit whatever files the task needs. There is no per-file permission, and a worker never stops to ask whether it may touch a file. List every file you changed in your handoff.

The one real conflict is two writers in the same effort editing the same file at the same time. A coordinator avoids it by sequencing that work, not by handing out file lists: when two concurrent workers will clearly land in the same file (often `package.json`, a barrel `index.ts`, a shared type module, or a registry such as `KeyboardShortcutsDialog.tsx`), make it one worker or run them one after the other. If a worker finds that a sibling named in its brief is editing a file it needs at that moment, it tells the coordinator and works on something else meanwhile.

Coordinator duties:

- Run the gate once for the batch. Workers run only their own targeted vitest files; concurrent full runs produce false failures.
- In each brief, name the other writers that are live in this effort and the area each is working in. Do not list allowed or forbidden files.
- Re-grep anchors after a long wait; line numbers move.
- Decide the commit split: either workers report back and the coordinator commits, or each worker commits its own changes on a green targeted test.
- The coordinator owns `docs/FEATURE_INVENTORY.md`; workers report capability changes in their handoff.
