import React, { createRef, useEffect, useState } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentPanelProps } from "@nimbalyst/extension-sdk";
import { store } from "@nimbalyst/runtime/store";
import { AgentWorkstreamLayout } from "../AgentWorkstreamLayout";
import { AgentRightPanelSwitcher, visibleSwitcherModes } from "../AgentRightPanelSwitcher";
import { ExtensionAgentPanel } from "../ExtensionAgentPanel";
import { extensionAgentPanelsAtom } from "../../../store/atoms/extensionAgentPanels";

afterEach(cleanup);

it("binds the extension host to the session supplied to each panel render", async () => {
  const invoke = vi.fn().mockResolvedValue({ queuedPromptId: "prompt" });
  const rendered = vi.fn();
  const panel = {
    id: "ext:com.example.inspector:inspector" as const,
    extensionId: "com.example.inspector",
    contribution: { id: "inspector", title: "Inspector", icon: "dashboard", component: "Inspector" },
    component: (props: AgentPanelProps) => {
      rendered(props);
      return null;
    },
  };
  const scope = { extensionId: panel.extensionId, panelId: "inspector", workspacePath: "/project" };
  vi.stubGlobal("electronAPI", { invoke });
  store.set(extensionAgentPanelsAtom, [panel]);
  try {
    const view = render(<ExtensionAgentPanel panel={panel} sessionId="first" workspacePath="/project" />);
    const first = rendered.mock.lastCall![0] as AgentPanelProps;
    expect(first).toMatchObject({ sessionId: "first", workspacePath: "/project" });
    view.rerender(<ExtensionAgentPanel panel={panel} sessionId="second" workspacePath="/project" />);
    const second = rendered.mock.lastCall![0] as AgentPanelProps;
    await expect(first.host.sendMessage("First panel after session switch")).rejects.toThrow("This extension panel is unavailable.");
    await expect(second.host.sendMessage("Second panel")).resolves.toEqual({ queuedPromptId: "prompt" });
    expect(invoke.mock.calls).toEqual([
      ["ai:queueExtensionPanelMessage", "second", scope, "Second panel"],
    ]);

    view.rerender(<ExtensionAgentPanel key="new-session-mount" panel={panel} sessionId="third" workspacePath="/project" />);
    const third = rendered.mock.lastCall![0] as AgentPanelProps;
    await expect(second.host.sendMessage("Unmounted on session switch")).rejects.toThrow("This extension panel is unavailable.");
    view.rerender(<></>);
    await expect(third.host.sendMessage("Hidden panel")).rejects.toThrow("This extension panel is unavailable.");

    view.rerender(<ExtensionAgentPanel panel={panel} sessionId="third" workspacePath="/project" />);
    const reopened = rendered.mock.lastCall![0] as AgentPanelProps;
    store.set(extensionAgentPanelsAtom, []);
    await expect(reopened.host.sendMessage("Disabled panel")).rejects.toThrow("This extension panel is unavailable.");
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    store.set(extensionAgentPanelsAtom, []);
    vi.unstubAllGlobals();
  }
});

it("lets the panel send from its own mount effect under StrictMode", async () => {
  const invoke = vi.fn().mockResolvedValue({ queuedPromptId: "mount-prompt" });
  const receipts: Array<ReturnType<AgentPanelProps["host"]["sendMessage"]>> = [];
  function Panel({ host }: AgentPanelProps) {
    useEffect(() => {
      receipts.push(host.sendMessage("Panel opened"));
    }, [host]);
    return null;
  }
  const panel = {
    id: "ext:com.example.mount:inspector" as const,
    extensionId: "com.example.mount",
    contribution: { id: "inspector", title: "Inspector", icon: "dashboard", component: "Panel" },
    component: Panel,
  };
  vi.stubGlobal("electronAPI", { invoke });
  store.set(extensionAgentPanelsAtom, [panel]);
  try {
    render(
      <React.StrictMode>
        <ExtensionAgentPanel panel={panel} sessionId="mount-session" workspacePath="/project" />
      </React.StrictMode>
    );
    const message = ["ai:queueExtensionPanelMessage", "mount-session", {
      extensionId: panel.extensionId, panelId: "inspector", workspacePath: "/project",
    }, "Panel opened"];
    expect(await Promise.all(receipts)).toEqual([
      { queuedPromptId: "mount-prompt" }, { queuedPromptId: "mount-prompt" },
    ]);
    expect(invoke.mock.calls).toEqual([message, message]);
  } finally {
    store.set(extensionAgentPanelsAtom, []);
    vi.unstubAllGlobals();
  }
});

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
