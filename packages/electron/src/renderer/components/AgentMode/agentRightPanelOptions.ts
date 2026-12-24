import type { AgentRightPanelMode } from "../../store/atoms/workstreamState";
import type { RunSheetLookup } from "../../store/atoms/runSheet";
import type { WindowTopBarPanelOption } from "../WindowTopBar/WindowTopBar";
import type { LoadedAgentPanel } from "@nimbalyst/runtime/extensions/ExtensionLoader";

type AgentPanelOption = Pick<LoadedAgentPanel, "id" | "contribution">;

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
];

export function agentRightPanelModeTitle(mode: AgentRightPanelMode): string {
  return AGENT_RIGHT_PANEL_MODES.find((entry) => entry.id === mode)?.title ?? mode;
}

export function agentRightPanelEntries(
  modes: AgentRightPanelMode[],
  extensionPanels: readonly AgentPanelOption[],
) {
  return [
    ...AGENT_RIGHT_PANEL_MODES,
    ...extensionPanels.map(({ id, contribution: { title, icon } }) => ({ id, label: title, title, icon })),
  ].filter((entry) => modes.includes(entry.id));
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
  extensionPanels = [],
}: {
  selected: AgentRightPanelMode;
  filesOnRight: boolean;
  lookup: RunSheetLookup;
  extensionPanels?: readonly AgentPanelOption[];
}): AgentRightPanelMode[] {
  const progress = lookup.status === "found"
    || (selected === "overview" && (lookup.status === "pending" || lookup.status === "error" || !!lookup.stale));
  const builtIns = AGENT_RIGHT_PANEL_MODES.map((entry) => entry.id).filter((id) =>
    id === "overview" ? progress : id === "file-viewer" ? filesOnRight : true
  );
  return [...builtIns, ...extensionPanels.map(panel => panel.id)];
}

/** Window menu entries, by full name, plus the placement command while files live above. */
export function agentRightPanelOptions(
  modes: AgentRightPanelMode[],
  selected: AgentRightPanelMode,
  onSelect: (mode: AgentRightPanelMode) => void,
  { filesOnRight, extensionPanels = [] }: { filesOnRight: boolean; extensionPanels?: readonly AgentPanelOption[] },
): WindowTopBarPanelOption[] {
  const options: WindowTopBarPanelOption[] = agentRightPanelEntries(modes, extensionPanels)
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
