import React, { createRef, useEffect, useState } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentWorkstreamLayout } from "../AgentWorkstreamLayout";
import { AgentRightPanelSwitcher, visibleSwitcherModes } from "../AgentRightPanelSwitcher";

afterEach(cleanup);

it("keeps the editor DOM and local editing state through placement, hiding, and maximize/restore", () => {
  const mounted = vi.fn();
  const unmounted = vi.fn();
  function Editor() {
    const [text, setText] = useState("saved");
    useEffect(() => {
      mounted();
      return unmounted;
    }, []);
    return (
      <textarea
        aria-label="Editor"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
    );
  }
  const props = {
    panelRef: createRef<HTMLDivElement>(),
    editorRef: createRef<HTMLDivElement>(),
    sessionRef: createRef<HTMLDivElement>(),
    rightPanelRef: createRef<HTMLDivElement>(),
    placement: "above" as const,
    layoutMode: "split" as const,
    editorVisible: true,
    sidebarVisible: true,
    viewerSelected: false,
    sidebarWidth: 300,
    splitRatio: 0.5,
    draggingVertical: false,
    draggingSidebar: false,
    onVerticalResize: vi.fn(),
    onSidebarResize: vi.fn(),
    header: <span>Header</span>,
    editor: <Editor />,
    transcript: <span>Transcript</span>,
    sidebar: <span>Review</span>,
    switcher: <span>Mode tabs</span>,
  };
  const view = render(<AgentWorkstreamLayout {...props} />);
  const input = view.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "unsaved edit" } });
  input.setSelectionRange(2, 7);
  for (const state of [
    { placement: "right" as const, viewerSelected: true },
    {
      placement: "right" as const,
      viewerSelected: false,
      editorVisible: false,
    },
    {
      placement: "right" as const,
      viewerSelected: true,
      editorVisible: false,
      sidebarVisible: false,
    },
    {
      placement: "right" as const,
      viewerSelected: true,
      layoutMode: "editor" as const,
      sidebarVisible: false,
    },
    { placement: "right" as const, viewerSelected: true },
    { placement: "above" as const },
  ]) {
    view.rerender(
      <AgentWorkstreamLayout {...props} {...state} editor={<Editor />} />
    );
    expect(view.container.querySelector("textarea")).toBe(input);
    expect(input.value).toBe("unsaved edit");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 7]);
  }
  expect(mounted).toHaveBeenCalledTimes(1);
  expect(unmounted).not.toHaveBeenCalled();
});

it("keeps the selection, then Progress, when the pane is too narrow for every tab", () => {
  const modes = ["edited-files", "review", "session-chat", "overview", "file-viewer"] as const;
  const widths = { "edited-files": 60, review: 50, "session-chat": 40, overview: 60, "file-viewer": 40 };
  expect([...visibleSwitcherModes([...modes], "review", widths, 400, 40)].length).toBe(5);
  expect(visibleSwitcherModes([...modes], "review", widths, 160, 40)).toEqual(new Set(["review", "overview"]));
  // The selection stays even when nothing else fits.
  expect(visibleSwitcherModes([...modes], "session-chat", widths, 30, 40)).toEqual(new Set(["session-chat"]));
});

it("switcher selects with click, moves focus with arrow keys, and hides the pane", () => {
  const onSelect = vi.fn();
  const onHide = vi.fn();
  const view = render(
    <AgentRightPanelSwitcher
      modes={["edited-files", "review", "overview"]}
      selected="edited-files"
      onSelect={onSelect}
      onHide={onHide}
    />
  );
  const tabs = view.getAllByRole("tab");
  expect(tabs.map((tab) => tab.textContent)).toEqual(["Changes", "Review", "Progress"]);
  tabs[0].focus();
  fireEvent.keyDown(tabs[0], { key: "ArrowLeft" });
  expect(document.activeElement).toBe(tabs[2]);
  fireEvent.click(tabs[2]);
  expect(onSelect).toHaveBeenCalledWith("overview");
  fireEvent.click(view.getByRole("button", { name: "Hide right pane" }));
  expect(onHide).toHaveBeenCalled();
});
