// @vitest-environment node
import { createStore } from 'jotai';
import { expect, it } from 'vitest';
import { gitStateAtomsFor, isCommittingAtom } from '../gitOperations';
import { activeWorkspacePathAtom } from '../openProjects';

const PROJECT_A = '/projects/a';
const PROJECT_B = '/projects/b';

it("finishes a commit in its own project's slot after a switch to another project", () => {
  const store = createStore();
  const slotsA = gitStateAtomsFor(PROJECT_A);
  store.set(activeWorkspacePathAtom, PROJECT_A);
  store.set(slotsA.isCommitting, true);
  expect(store.get(isCommittingAtom)).toBe(true);

  // The user switches projects while the commit is still running.
  store.set(activeWorkspacePathAtom, PROJECT_B);
  store.set(slotsA.status, { branch: 'main', ahead: 1, behind: 0, hasUncommitted: false });
  store.set(slotsA.isCommitting, false);

  expect(store.get(isCommittingAtom)).toBe(false);
  expect(store.get(gitStateAtomsFor(PROJECT_B).status)).toBeNull();
  store.set(activeWorkspacePathAtom, PROJECT_A);
  expect(store.get(isCommittingAtom)).toBe(false);
  expect(store.get(slotsA.status)).toMatchObject({ ahead: 1 });
});
