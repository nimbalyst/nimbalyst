// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { store } from "@nimbalyst/runtime/store";
import {
  AGENT_RIGHT_PANEL_VISIBLE_KEY,
  agentRightPanelVisibleAtom,
  initAgentRightPanelVisibility,
  rememberAgentRightPanelVisibleAtom,
} from "../agentRightPanelVisibility";

afterEach(() => vi.unstubAllGlobals());

it("loads the personal preference, saves a change, and follows other windows without echoing writes", async () => {
  let listener: (payload: { key: string; value: unknown }) => void = () => {};
  const invoke = vi.fn().mockResolvedValue(false);
  const subscribe = vi.fn((fn: typeof listener) => {
    listener = fn;
    return vi.fn();
  });
  vi.stubGlobal("electronAPI", undefined);
  window.electronAPI = {
    invoke,
    onAppSettingsChanged: subscribe,
  } as unknown as typeof window.electronAPI;

  await initAgentRightPanelVisibility();
  await initAgentRightPanelVisibility();
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(store.get(agentRightPanelVisibleAtom)).toBe(false);

  store.set(rememberAgentRightPanelVisibleAtom, true);
  expect(invoke).toHaveBeenCalledWith(
    "app-settings:set",
    AGENT_RIGHT_PANEL_VISIBLE_KEY,
    true
  );

  invoke.mockClear();
  listener({ key: AGENT_RIGHT_PANEL_VISIBLE_KEY, value: false });
  expect(store.get(agentRightPanelVisibleAtom)).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
  listener({ key: AGENT_RIGHT_PANEL_VISIBLE_KEY, value: "invalid" });
  expect(store.get(agentRightPanelVisibleAtom)).toBe(true);
});
