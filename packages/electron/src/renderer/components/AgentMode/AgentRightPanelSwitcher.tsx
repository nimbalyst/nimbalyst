import React, { useLayoutEffect, useRef, useState } from "react";
import { useFloatingMenu } from "../../hooks/useFloatingMenu";
import type { AgentRightPanelMode } from "../../store/atoms/workstreamState";
import type { LoadedAgentPanel } from "@nimbalyst/runtime/extensions/ExtensionLoader";
import { PanelOptionsMenu } from "../WindowTopBar/WindowTopBar";
import { agentRightPanelEntries, agentRightPanelOptions } from "./agentRightPanelOptions";

/**
 * Which modes keep a tab in `room` px: all when they fit, else the selection,
 * then Progress, then the rest in order while they fit beside More.
 */
export function visibleSwitcherModes(
  modes: AgentRightPanelMode[],
  selected: AgentRightPanelMode,
  widths: Partial<Record<AgentRightPanelMode, number>>,
  room: number,
  moreWidth: number,
): Set<AgentRightPanelMode> {
  const width = (mode: AgentRightPanelMode) => widths[mode] ?? 0;
  if (modes.reduce((sum, mode) => sum + width(mode), 0) <= room) return new Set(modes);
  const order = [
    selected,
    ...modes.filter((mode) => mode === "overview" && mode !== selected),
    ...modes.filter((mode) => mode !== "overview" && mode !== selected),
  ];
  const keep = new Set<AgentRightPanelMode>();
  let used = 0;
  for (const mode of order) {
    if (keep.size > 0 && used + width(mode) > room - moreWidth) break;
    keep.add(mode);
    used += width(mode);
  }
  return keep;
}

/**
 * The Agent right pane's mode tabs. Mounted by the shared layout above the
 * panel content and the Files editor, so switching never remounts either.
 * Modes that do not fit go under More, which opens the window control's menu.
 */
export function AgentRightPanelSwitcher({
  modes,
  extensionPanels = [],
  selected,
  onSelect,
  onHide,
}: {
  modes: AgentRightPanelMode[];
  extensionPanels?: readonly LoadedAgentPanel[];
  selected: AgentRightPanelMode;
  onSelect: (mode: AgentRightPanelMode) => void;
  onHide: () => void;
}) {
  const tabsRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(Number.POSITIVE_INFINITY);
  const [visible, setVisible] = useState<Set<AgentRightPanelMode>>(() => new Set(modes));
  const menu = useFloatingMenu({ placement: "bottom-end" });
  const entries = agentRightPanelEntries(modes, extensionPanels);

  useLayoutEffect(() => {
    const element = tabsRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setRoom(element.clientWidth));
    observer.observe(element);
    setRoom(element.clientWidth);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const measure = measureRef.current;
    if (!measure) return;
    const widths: Partial<Record<AgentRightPanelMode, number>> = {};
    let moreWidth = 0;
    measure.querySelectorAll<HTMLElement>("[data-measure]").forEach((node) => {
      const id = node.dataset.measure!;
      if (id === "more") moreWidth = node.offsetWidth;
      else widths[id as AgentRightPanelMode] = node.offsetWidth;
    });
    // Without a layout (zero room) show everything rather than nothing.
    const next = room > 0 ? visibleSwitcherModes(modes, selected, widths, room, moreWidth) : new Set(modes);
    setVisible((previous) =>
      previous.size === next.size && [...next].every((mode) => previous.has(mode)) ? previous : next
    );
  }, [modes, selected, room, extensionPanels]);

  const overflow = modes.filter((mode) => !visible.has(mode));
  const shown = entries.filter((entry) => visible.has(entry.id));

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const tabs = Array.from(tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
    const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    const next = event.key === "ArrowRight" ? index + 1
      : event.key === "ArrowLeft" ? index - 1
      : event.key === "Home" ? 0
      : event.key === "End" ? tabs.length - 1
      : null;
    if (next === null) return;
    event.preventDefault();
    tabs[(next + tabs.length) % tabs.length]?.focus();
  };

  const tabClass = "agent-right-panel-switcher-tab shrink-0 h-full px-2.5 text-xs whitespace-nowrap bg-transparent border-0 border-b-2 cursor-pointer";

  return (
    <div className="agent-right-panel-switcher relative flex items-stretch h-full min-w-0 pl-1.5 pr-1 border-b border-[var(--nim-border)] bg-nim-secondary">
      <div
        ref={tabsRef}
        className="agent-right-panel-switcher-tabs flex flex-1 items-stretch min-w-0 overflow-hidden"
        role="tablist"
        aria-label="Right pane modes"
        onKeyDown={onTabKeyDown}
      >
        {shown.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={entry.id === selected}
            tabIndex={entry.id === selected ? 0 : -1}
            title={entry.title}
            data-testid={`agent-right-panel-tab-${entry.id}`}
            className={`${tabClass} ${
              entry.id === selected
                ? "text-nim font-semibold border-[var(--nim-primary)]"
                : "text-nim-muted border-transparent hover:text-nim"
            }`}
            onClick={() => onSelect(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>
      {overflow.length > 0 && (
        <button
          ref={menu.refs.setReference}
          {...menu.getReferenceProps()}
          type="button"
          className="agent-right-panel-switcher-more shrink-0 px-2 text-xs text-nim-muted bg-transparent border-0 cursor-pointer hover:text-nim"
          aria-haspopup="menu"
          aria-expanded={menu.isOpen}
          data-testid="agent-right-panel-more"
          onClick={() => menu.setIsOpen(!menu.isOpen)}
        >
          More
        </button>
      )}
      <button
        type="button"
        className="agent-right-panel-switcher-hide shrink-0 w-7 flex items-center justify-center text-base text-nim-faint bg-transparent border-0 cursor-pointer hover:text-nim"
        title="Hide right pane"
        aria-label="Hide right pane"
        data-testid="agent-right-panel-hide"
        onClick={onHide}
      >
        &#8722;
      </button>
      {menu.isOpen && overflow.length > 0 && (
        <PanelOptionsMenu
          menu={menu}
          options={agentRightPanelOptions(overflow, selected, onSelect, { filesOnRight: true, extensionPanels })}
          testId="agent-right-panel-more-menu"
        />
      )}
      {/* Off-screen copies of every tab and More, measured to decide what fits. */}
      <div ref={measureRef} className="absolute invisible pointer-events-none flex whitespace-nowrap" aria-hidden="true">
        {entries.map((entry) => (
          <span key={entry.id} data-measure={entry.id} className={`${tabClass} font-semibold`}>{entry.label}</span>
        ))}
        <span data-measure="more" className="px-2 text-xs">More</span>
      </div>
    </div>
  );
}
