// @vitest-environment node
import { createStore } from "jotai";
import { beforeEach, describe, expect, it } from "vitest";
import { agentRightPanelVisibleAtom } from "../agentRightPanelVisibility";
import {
  revealWorkstreamEditorAtom,
  selectAgentRightPanelModeAtom,
} from "../agentFileViewer";
import { setAgentFilePlacementAtom } from "../agentFilePlacement";
import {
  initWorkstreamState,
  setTreeExpandedForAtom,
  toggleWorkstreamFilesSidebarAtom,
  workstreamStateAtom,
} from "../workstreamState";

describe("Agent right panel visibility for new sessions", () => {
  let store: ReturnType<typeof createStore>;
  const isOpen = (id: string) =>
    store.get(workstreamStateAtom(id)).filesSidebarVisible;

  beforeEach(() => {
    store = createStore();
    initWorkstreamState("/right-panel-visibility-test");
  });

  it("opens the panel until the user has closed it", () => {
    expect(isOpen("new")).toBe(true);
  });

  it("starts a new session closed after the user closes the panel", () => {
    store.set(toggleWorkstreamFilesSidebarAtom, "a");
    expect(isOpen("new")).toBe(false);
  });

  it("starts a new session open after the user reopens the panel", () => {
    store.set(toggleWorkstreamFilesSidebarAtom, "a");
    store.set(toggleWorkstreamFilesSidebarAtom, "a");
    expect(isOpen("new")).toBe(true);
  });

  it("starts a new session open after the user picks a panel mode", () => {
    store.set(toggleWorkstreamFilesSidebarAtom, "a");
    store.set(selectAgentRightPanelModeAtom, {
      workstreamId: "a",
      mode: "review",
    });
    expect(isOpen("new")).toBe(true);
  });

  it("keeps each session's saved visibility when the choice changes elsewhere", () => {
    store.set(workstreamStateAtom("saved"), { splitRatio: 0.4 });
    store.set(toggleWorkstreamFilesSidebarAtom, "a");
    expect(isOpen("saved")).toBe(true);
  });

  it("saves the remembered choice with a new session's first state write", () => {
    store.set(agentRightPanelVisibleAtom, false);
    store.set(workstreamStateAtom("written"), { splitRatio: 0.4 });
    store.set(setTreeExpandedForAtom, { ids: ["expanded"], expanded: true });
    store.set(agentRightPanelVisibleAtom, true);
    expect(isOpen("written")).toBe(false);
    expect(isOpen("expanded")).toBe(false);
  });

  it("does not treat opening a file in the panel as a choice", () => {
    store.set(toggleWorkstreamFilesSidebarAtom, "a");
    store.set(setAgentFilePlacementAtom, "right");
    store.set(revealWorkstreamEditorAtom, "a");
    expect(isOpen("a")).toBe(true);
    expect(isOpen("new")).toBe(false);
  });
});
