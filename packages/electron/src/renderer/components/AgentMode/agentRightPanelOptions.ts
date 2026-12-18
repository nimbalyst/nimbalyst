import type { AgentRightPanelMode } from "../../store/atoms/workstreamState";
import type { RunSheetLookup } from "../../store/atoms/runSheet";
import type { WindowTopBarPanelOption } from "../WindowTopBar/WindowTopBar";

/**
 * The right-panel modes, shared by the pane switcher (short label) and the
 * window menu and tooltips (full name).
 */
export const AGENT_RIGHT_PANEL_MODES: ReadonlyArray<{
  id: AgentRightPanelMode;
  label: string;
  title: string;
  icon: string;
}> = [
  { id: "edited-files", label: "Changes", title: "Edited Files", icon: "description" },
  { id: "review", label: "Review", title: "Review", icon: "rate_review" },
  { id: "session-chat", label: "Chat", title: "Chat with Session", icon: "forum" },
  { id: "overview", label: "Progress", title: "Progress", icon: "space_dashboard" },
  { id: "file-viewer", label: "Files", title: "File viewer", icon: "tab" },
  { id: "terminal", label: "Terminal", title: "Terminal", icon: "terminal" },
];

export function agentRightPanelModeTitle(mode: AgentRightPanelMode): string {
  return AGENT_RIGHT_PANEL_MODES.find((entry) => entry.id === mode)?.title ?? mode;
}

/**
 * The modes both lists offer. Files only while files already live on the
 * right (moving them is a separate layout command). Progress only for a found
 * sheet, or while it is the selection and its lookup has not settled
 * (pending keeps the selection; a read error shows the retry).
 */
export function availableAgentRightPanelModes({
  selected,
  filesOnRight,
  lookup,
}: {
  selected: AgentRightPanelMode;
  filesOnRight: boolean;
  lookup: RunSheetLookup;
}): AgentRightPanelMode[] {
  const progress = lookup.status === "found"
    || (selected === "overview" && (lookup.status === "pending" || lookup.status === "error" || !!lookup.stale));
  return AGENT_RIGHT_PANEL_MODES.map((entry) => entry.id).filter((id) =>
    id === "overview" ? progress : id === "file-viewer" ? filesOnRight : true
  );
}

/** Window menu entries, by full name, plus the placement command while files live above. */
export function agentRightPanelOptions(
  modes: AgentRightPanelMode[],
  selected: AgentRightPanelMode,
  onSelect: (mode: AgentRightPanelMode) => void,
  { filesOnRight }: { filesOnRight: boolean },
): WindowTopBarPanelOption[] {
  const options: WindowTopBarPanelOption[] = AGENT_RIGHT_PANEL_MODES
    .filter((entry) => modes.includes(entry.id))
    .map((entry) => ({
      id: entry.id,
      label: entry.title,
      icon: entry.icon,
      selected: entry.id === selected,
      onSelect: () => onSelect(entry.id),
    }));
  if (!filesOnRight) {
    options.push({
      id: "move-files-right",
      label: "Move files to right",
      icon: "dock_to_left",
      selected: false,
      separated: true,
      onSelect: () => onSelect("file-viewer"),
    });
  }
  return options;
}
