import React, { createRef, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Provider, createStore } from "jotai";
import { afterEach, expect, it, vi } from "vitest";
import {
  WorkstreamEditorTabs,
  type WorkstreamEditorTabsRef,
} from "../WorkstreamEditorTabs";
import {
  initWorkstreamState,
  workstreamStateAtom,
  workstreamStatesProjectAtom,
} from "../../../store/atoms/workstreamState";
import { setAgentFilePlacementAtom } from "../../../store/atoms/agentFilePlacement";
import { setWorkstreamRightPanelModeAtom, workstreamRightPanelModeAtom } from "../../../store/atoms/workstreamState";
import { revealEditorPosition } from "../../TabEditor/editorRevealCommand";
import { DocumentContextService } from "@nimbalyst/runtime/ai/services/DocumentContextService";
import { mcpAppTabId } from "../../../../shared/mcpAppDisplay";
import { errorNotificationService } from "../../../services/ErrorNotificationService";

const { actions, tabs, active, openDialog } = vi.hoisted(() => ({
  openDialog: vi.fn(),
  actions: {
    addTab: vi.fn(),
    switchTab: vi.fn(),
    findTabByPath: vi.fn(),
    removeTab: vi.fn(),
    getTabState: vi.fn(),
  },
  tabs: [],
  active: { id: null as string | null },
}));
vi.mock("../../../contexts/DialogContext", () => ({
  useDialog: () => ({ open: openDialog, close: vi.fn(), activeDialogs: [] }),
}));
vi.mock("../../../contexts/TabsContext", () => ({
  TabsProvider: ({ children }: { children: ReactNode }) => children,
  useTabs: () => ({ tabs, activeTabId: active.id }),
  useTabsActions: () => actions,
  useTabNavigationShortcuts: () => {},
}));
vi.mock("../../TabManager/TabManager", () => ({ TabManager: () => null }));
vi.mock("../../TabContent/TabContent", () => ({ TabContent: () => null }));
vi.mock("../FilePlacementControl", () => ({
  FilePlacementControl: () => null,
  FilePlacementNotice: () => null,
}));
vi.mock("../../TabEditor/editorRevealCommand", () => ({
  revealEditorPosition: vi.fn(),
}));
afterEach(() => {
  cleanup();
  active.id = null;
  vi.clearAllMocks();
  delete (window as { electronAPI?: unknown }).electronAPI;
});

it("omits MCP App tabs from typed prompt document context and keeps file context", () => {
  const ref = createRef<WorkstreamEditorTabsRef>();
  const view = () => <WorkstreamEditorTabs ref={ref} workstreamId="prompt" workspacePath="/project" />;
  const contextService = new DocumentContextService();
  const prepare = () => contextService.prepareContext(ref.current?.getActiveTab() ?? undefined, "prompt", "claude-code");
  active.id = "app";
  actions.getTabState.mockReturnValue({ kind: "mcpApp", filePath: mcpAppTabId({ sessionId: "prompt", callId: "call" }), content: "" });
  const { rerender } = render(view());
  expect(prepare().documentContext.filePath).toBeUndefined();
  expect(prepare().userMessageAdditions.documentContextPrompt ?? "").not.toContain("ACTIVE_DOCUMENT");

  active.id = "file";
  actions.getTabState.mockReturnValue({ kind: "file", filePath: "/project/source.ts", content: "export {}" });
  rerender(view());
  const filePrompt = prepare();
  expect(filePrompt.documentContext.filePath).toBe("/project/source.ts");
  expect(filePrompt.userMessageAdditions.documentContextPrompt).toContain("<ACTIVE_DOCUMENT>/project/source.ts</ACTIVE_DOCUMENT>");
});

it("opens file quick open in the worktree and routes the selection into this viewer", async () => {
  initWorkstreamState("/project");
  const store = createStore();
  const id = "quick-open-editor";
  render(
    <Provider store={store}>
      <WorkstreamEditorTabs
        workstreamId={id}
        workspacePath="/project"
        basePath="/project-worktree"
      />
    </Provider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Open file…" }));
  expect(openDialog).toHaveBeenCalledWith("unified-quick-open", expect.objectContaining({
    initialTab: "files",
    workspacePath: "/project-worktree",
    onFileSelect: expect.any(Function),
  }));
  expect(actions.addTab).not.toHaveBeenCalled();
  const check = vi.fn(async () => ({ success: true }));
  (window as { electronAPI?: unknown }).electronAPI = { checkFileOpensInEditor: check };
  await act(async () => openDialog.mock.calls[0][1].onFileSelect("/project-worktree/source.ts"));
  expect(check).toHaveBeenCalledWith("/project-worktree/source.ts");
  expect(actions.addTab).toHaveBeenCalledWith("/project-worktree/source.ts");
  expect(store.get(workstreamStateAtom(id)).layoutMode).toBe("split");
});

it("refuses a binary file from quick open with the Files-mode warning instead of a text tab", async () => {
  initWorkstreamState("/project");
  const store = createStore();
  const id = "quick-open-binary";
  const error = "Cannot open blob.bin. It is a binary file, which Nimbalyst cannot show as text.";
  const check = vi.fn(async () => ({ success: false, error }));
  (window as { electronAPI?: unknown }).electronAPI = { checkFileOpensInEditor: check };
  const showWarning = vi.spyOn(errorNotificationService, "showWarning");
  render(
    <Provider store={store}>
      <WorkstreamEditorTabs workstreamId={id} workspacePath="/project" basePath="/project" />
    </Provider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Open file…" }));
  await act(async () => openDialog.mock.calls[0][1].onFileSelect("/project/blob.bin"));
  expect(check).toHaveBeenCalledWith("/project/blob.bin");
  expect(actions.addTab).not.toHaveBeenCalled();
  expect(showWarning).toHaveBeenCalledWith("Cannot Open File", error, { duration: 5000 });
  expect(store.get(workstreamStateAtom(id)).layoutMode).not.toBe("split");
});

it("does not mirror an empty hidden editor before hydration, forwards file locations, and acknowledges hidden tracker opens", () => {
  initWorkstreamState("/placement-test");
  const store = createStore();
  const id = "hidden-editor";
  const saved = [
    {
      resource: {
        kind: "file" as const,
        resourceId: "/saved.md",
        filePath: "/saved.md",
      },
    },
  ];
  store.set(workstreamStateAtom(id), { openResources: saved });
  const ref = createRef<WorkstreamEditorTabsRef>();
  render(
    <Provider store={store}>
      <WorkstreamEditorTabs
        ref={ref}
        workstreamId={id}
        workspacePath="/placement-test"
        isActive={false}
      />
    </Provider>
  );
  expect(store.get(workstreamStateAtom(id)).openResources).toEqual(saved);
  act(() => store.set(workstreamStatesProjectAtom, "/placement-test"));
  expect(actions.addTab).toHaveBeenCalledWith("/saved.md");
  act(() => ref.current?.openFile("/source.ts", { line: 37, column: 4 }));
  expect(revealEditorPosition).toHaveBeenCalledWith("/source.ts", {
    line: 37,
    column: 4,
  });
  const event = new CustomEvent("nimbalyst:workstream-open-tracker", {
    detail: { workstreamId: id, trackerItemId: "tracker-1" },
    cancelable: true,
  });
  act(() => {
    window.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
  expect(actions.addTab).toHaveBeenCalledWith("tracker://tracker-1");
  expect(store.get(workstreamStateAtom(id)).layoutMode).toBe("split");
});

it("lets the user return from the empty right-side file viewer to edited files", () => {
  initWorkstreamState("/project");
  const store = createStore();
  const id = "empty-viewer";
  store.set(setAgentFilePlacementAtom, "right");
  store.set(setWorkstreamRightPanelModeAtom, { workstreamId: id, mode: "file-viewer" });
  render(
    <Provider store={store}>
      <WorkstreamEditorTabs workstreamId={id} workspacePath="/project" basePath="/project" />
    </Provider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Show edited files" }));
  expect(store.get(workstreamRightPanelModeAtom(id))).toBe("edited-files");
});

it("adds agent browser tabs in the background without revealing, and focuses/reveals on foreground", () => {
  initWorkstreamState("/project");
  const store = createStore();
  const id = "agent-browser-ws";
  const bgUri =
    "virtual://com.nimbalyst.browser/agent-42?url=https%3A%2F%2Fexample.com&title=Test&agent=1&session=agent-browser-ws";
  const fgUri = `${bgUri}&foreground=1`;
  render(
    <Provider store={store}>
      <WorkstreamEditorTabs workstreamId={id} workspacePath="/project" basePath="/project" />
    </Provider>
  );

  const bgEvent = new CustomEvent("nimbalyst:workstream-open-browser", {
    detail: { workstreamId: id, filePath: bgUri, foreground: false },
    cancelable: true,
  });
  act(() => {
    window.dispatchEvent(bgEvent);
  });
  expect(bgEvent.defaultPrevented).toBe(true);
  expect(actions.addTab).toHaveBeenCalledWith(bgUri, "", false);
  expect(store.get(workstreamStateAtom(id)).layoutMode).toBe("transcript");

  const fgEvent = new CustomEvent("nimbalyst:workstream-open-browser", {
    detail: { workstreamId: id, filePath: fgUri, foreground: true },
    cancelable: true,
  });
  act(() => {
    window.dispatchEvent(fgEvent);
  });
  expect(fgEvent.defaultPrevented).toBe(true);
  expect(actions.addTab).toHaveBeenCalledWith(fgUri, "", true);
  expect(store.get(workstreamStateAtom(id)).layoutMode).toBe("split");
});
