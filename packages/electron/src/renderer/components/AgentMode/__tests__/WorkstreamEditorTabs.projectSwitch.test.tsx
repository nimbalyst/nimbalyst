// @vitest-environment jsdom
import React, { createRef, useLayoutEffect } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Provider } from "jotai";
import { store } from "@nimbalyst/runtime/store";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTabs } from "../../../contexts/TabsContext";
import {
  loadWorkstreamStates,
  workstreamStateAtom,
  workstreamStatesProjectAtom,
} from "../../../store/atoms/workstreamState";
import {
  WorkstreamEditorTabs,
  type WorkstreamEditorTabsRef,
} from "../WorkstreamEditorTabs";

/**
 * One AgentMode serves every project in the rail and re-reads the saved
 * workstream states on each switch. The strip of the new project mounts while
 * that read is in flight. If it restores from the not-yet-loaded state it ends
 * up with no tabs, while the loaded state says "split, one file open": half of
 * the window is an empty file pane and nothing ever collapses it.
 */

vi.mock("../../../contexts/DialogContext", () => ({
  useDialog: () => ({ open: vi.fn(), close: vi.fn(), activeDialogs: [] }),
}));
vi.mock("../../TabManager/TabManager", () => ({
  TabManager: () => (
    <ul>
      {useTabs().tabs.map((tab) => (
        <li key={tab.id}>{tab.filePath}</li>
      ))}
    </ul>
  ),
}));
vi.mock("../../TabContent/TabContent", () => ({ TabContent: () => null }));
vi.mock("../FilePlacementControl", () => ({
  FilePlacementControl: () => null,
  FilePlacementNotice: () => null,
}));

const savedState = (id: string, filePath: string) => ({
  workstreamStates: {
    [id]: {
      id,
      layoutMode: "split",
      openResources: [
        { resource: { kind: "file", resourceId: filePath, filePath } },
      ],
      activeResourceId: filePath,
    },
  },
});

let reads: Record<string, Array<(state: unknown) => void>>;

beforeEach(() => {
  reads = {};
  Object.assign(window, {
    electronAPI: {
      invoke: vi.fn((channel: string, workspacePath: string) =>
        channel === "workspace:get-state"
          ? new Promise((resolve) => {
              (reads[workspacePath] ??= []).push(resolve);
            })
          : Promise.resolve({ success: true })
      ),
      on: vi.fn(() => () => {}),
    },
  });
});
afterEach(cleanup);

const strip = createRef<WorkstreamEditorTabsRef>();

/** Loads in a layout effect, before the strip's own effects, as AgentMode does. */
function Project({ path, workstreamId }: { path: string; workstreamId: string }) {
  useLayoutEffect(() => {
    void loadWorkstreamStates(path);
  }, [path]);
  return (
    <WorkstreamEditorTabs
      key={workstreamId}
      ref={strip}
      workstreamId={workstreamId}
      workspacePath={path}
    />
  );
}

const view = (path: string, workstreamId: string) => (
  <Provider store={store}>
    <Project path={path} workstreamId={workstreamId} />
  </Provider>
);
const answer = (path: string, state: unknown) =>
  act(async () => reads[path].shift()!(state));

it("restores the saved tab after switching to a project whose states are still loading", async () => {
  const { rerender } = render(view("/a", "ws-a"));
  await answer("/a", savedState("ws-a", "/a/one.md"));
  expect(screen.getByText("/a/one.md")).toBeTruthy();

  rerender(view("/b", "ws-b"));
  await answer("/b", savedState("ws-b", "/b/two.md"));

  expect(store.get(workstreamStateAtom("ws-b")).layoutMode).toBe("split");
  expect(screen.getByText("/b/two.md")).toBeTruthy();
  expect(screen.queryByText("Open a file to view it here")).toBeNull();

  // And back: the first project is read again, not taken as already loaded.
  rerender(view("/a", "ws-a"));
  await answer("/a", savedState("ws-a", "/a/one.md"));
  expect(screen.getByText("/a/one.md")).toBeTruthy();
});

it("keeps a file opened while the project's states are still loading", async () => {
  const { rerender } = render(view("/c", "ws-c"));
  await answer("/c", {});

  rerender(view("/d", "ws-d"));
  act(() => strip.current!.openFile("/d/new.md"));
  await answer("/d", {});

  expect(screen.getByText("/d/new.md")).toBeTruthy();
  // The panel collapses and the layout buttons enable from this list.
  expect(
    store
      .get(workstreamStateAtom("ws-d"))
      .openResources.map((tab) => tab.resource.resourceId)
  ).toEqual(["/d/new.md"]);
});

it("ignores a late answer for the project the user already left", async () => {
  const { rerender } = render(view("/e", "ws-e"));
  rerender(view("/f", "ws-f"));
  await answer("/f", savedState("ws-f", "/f/one.md"));
  await answer("/e", savedState("ws-e", "/e/one.md"));
  expect(screen.getByText("/f/one.md")).toBeTruthy();

  // Another session of the same project still finds its project loaded.
  rerender(view("/f", "ws-f2"));
  rerender(view("/f", "ws-f"));
  expect(screen.getByText("/f/one.md")).toBeTruthy();
  expect(store.get(workstreamStateAtom("ws-f")).layoutMode).toBe("split");
});

it("keeps a file opened after a quick switch away and back when the first read answers last", async () => {
  const { rerender } = render(view("/m", "ws-m"));
  rerender(view("/n", "ws-n"));
  rerender(view("/m", "ws-m"));
  const [first, second] = reads["/m"].splice(0);
  await act(async () => second(savedState("ws-m", "/m/one.md")));
  act(() => strip.current!.openFile("/m/two.md"));
  await act(async () => first(savedState("ws-m", "/m/one.md")));

  expect(
    store
      .get(workstreamStateAtom("ws-m"))
      .openResources.map((tab) => tab.resource.resourceId)
  ).toEqual(["/m/one.md", "/m/two.md"]);
});

/** Saves of one workstream, as [project, open files]. */
const savesOf = (id: string) =>
  vi
    .mocked(window.electronAPI.invoke)
    .mock.calls.filter(
      ([channel, arg]) =>
        channel === "workspace:set-workstream-state" && arg.workstreamId === id
    )
    .map(([, arg]) => [
      arg.workspacePath,
      arg.state.openResources.map((tab: any) => tab.resource.resourceId),
    ]);

it("saves tabs opened just before a switch, not the next project's empty state", async () => {
  vi.useFakeTimers();
  try {
    const { rerender } = render(view("/g", "ws-g"));
    await answer("/g", savedState("ws-g", "/g/one.md"));
    act(() => strip.current!.openFile("/g/two.md"));

    rerender(view("/h", "ws-h"));
    await answer("/h", savedState("ws-h", "/h/one.md"));
    await act(async () => vi.advanceTimersByTimeAsync(1000));

    expect(savesOf("ws-g").at(-1)).toEqual(["/g", ["/g/one.md", "/g/two.md"]]);
  } finally {
    vi.useRealTimers();
  }
});

it("does not save a session's default state while its project is still loading", async () => {
  vi.useFakeTimers();
  try {
    const { rerender } = render(view("/i", "ws-i"));
    await answer("/i", {});
    rerender(view("/j", "ws-j"));
    // Loading the session's children writes to its state before the read answers.
    act(() => store.set(workstreamStateAtom("ws-j"), { childSessionIds: ["x"] }));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(savesOf("ws-j")).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("does not save defaults when the user leaves before the window's first load answers", async () => {
  store.set(workstreamStatesProjectAtom, null);
  const { rerender } = render(view("/k", "ws-k"));
  act(() => store.set(workstreamStateAtom("ws-k"), { childSessionIds: ["x"] }));
  rerender(view("/l", "ws-l"));
  await answer("/l", {});
  expect(savesOf("ws-k")).toEqual([]);
});
