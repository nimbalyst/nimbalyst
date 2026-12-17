import { atom } from "jotai";
import { atomFamily } from "../debug/atomFamilyRegistry";
import {
  agentFilePlacementAtom,
  setAgentFilePlacementAtom,
  type AgentFilePlacement,
} from "./agentFilePlacement";
import { rememberAgentRightPanelVisibleAtom } from "./agentRightPanelVisibility";
import {
  workstreamStateAtom,
  setWorkstreamRightPanelModeAtom,
  recordRightPanelPickAtom,
  type AgentRightPanelMode,
} from "./workstreamState";

export const fileViewerWidthAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).fileViewerWidth)
);

/** Reveal only on deliberate navigation, never when background file changes arrive. */
export const revealWorkstreamEditorAtom = atom(
  null,
  (get, set, workstreamId: string) => {
    const state = get(workstreamStateAtom(workstreamId));
    if (
      get(agentFilePlacementAtom) === "right" &&
      state.layoutMode !== "editor"
    ) {
      set(setWorkstreamRightPanelModeAtom, {
        workstreamId,
        mode: "file-viewer",
      });
      set(workstreamStateAtom(workstreamId), {
        filesSidebarVisible: true,
        layoutMode: "split",
      });
    } else if (state.layoutMode === "transcript") {
      set(workstreamStateAtom(workstreamId), { layoutMode: "split" });
    }
  }
);

export const moveWorkstreamEditorAtom = atom(
  null,
  (
    _get,
    set,
    {
      workstreamId,
      placement,
    }: {
      workstreamId: string;
      placement: AgentFilePlacement;
    }
  ) => {
    set(setAgentFilePlacementAtom, placement);
    if (placement === "right") {
      set(setWorkstreamRightPanelModeAtom, {
        workstreamId,
        mode: "file-viewer",
      });
      set(workstreamStateAtom(workstreamId), {
        layoutMode: "split",
        filesSidebarVisible: true,
      });
    } else {
      set(workstreamStateAtom(workstreamId), { layoutMode: "split" });
    }
  }
);

/**
 * The operator chose a right-panel mode, in the pane switcher or the window
 * menu. Recorded as a pick so the one-time Progress selection never overrides
 * it, and shows the panel. Files goes through the placement move.
 */
export const selectAgentRightPanelModeAtom = atom(
  null,
  (
    get,
    set,
    { workstreamId, mode }: { workstreamId: string; mode: AgentRightPanelMode }
  ) => {
    set(recordRightPanelPickAtom, workstreamId);
    set(rememberAgentRightPanelVisibleAtom, true);
    if (mode === "file-viewer") {
      set(moveWorkstreamEditorAtom, { workstreamId, placement: "right" });
      return;
    }
    set(setWorkstreamRightPanelModeAtom, { workstreamId, mode });
    if (!get(workstreamStateAtom(workstreamId)).filesSidebarVisible) {
      set(workstreamStateAtom(workstreamId), { filesSidebarVisible: true });
    }
  }
);
