import { atom } from "jotai";
import { store } from "@nimbalyst/runtime/store";

export const AGENT_RIGHT_PANEL_VISIBLE_KEY = "agentRightPanelVisible";
const normalizeVisible = (value: unknown): boolean => value !== false;

/**
 * Whether the Agent right panel starts open in a session with no saved layout:
 * the user's last choice in any session. Sessions with a saved layout keep it.
 */
export const agentRightPanelVisibleAtom = atom(true);

/** Record a choice the user made, never a panel opened or hidden on their behalf. */
export const rememberAgentRightPanelVisibleAtom = atom(
  null,
  (get, set, visible: boolean) => {
    if (get(agentRightPanelVisibleAtom) === visible) return;
    set(agentRightPanelVisibleAtom, visible);
    if (typeof window !== "undefined" && window.electronAPI) {
      void window.electronAPI
        .invoke("app-settings:set", AGENT_RIGHT_PANEL_VISIBLE_KEY, visible)
        .catch((error: unknown) => {
          console.error(
            "[agentRightPanelVisibility] Failed to save visibility:",
            error
          );
        });
    }
  }
);

let unsubscribe: (() => void) | undefined;
let initialization: Promise<void> | undefined;

/** Seed before rendering; other windows update the same personal preference without echoing writes. */
export function initAgentRightPanelVisibility(): Promise<void> {
  if (initialization) return initialization;
  initialization = (async () => {
    if (typeof window === "undefined" || !window.electronAPI) return;
    let receivedUpdate = false;
    unsubscribe = window.electronAPI.onAppSettingsChanged?.(
      ({ key, value }) => {
        if (key !== AGENT_RIGHT_PANEL_VISIBLE_KEY) return;
        receivedUpdate = true;
        store.set(agentRightPanelVisibleAtom, normalizeVisible(value));
      }
    );
    try {
      const value = await window.electronAPI.invoke(
        "app-settings:get",
        AGENT_RIGHT_PANEL_VISIBLE_KEY
      );
      if (!receivedUpdate)
        store.set(agentRightPanelVisibleAtom, normalizeVisible(value));
    } catch (error) {
      console.error(
        "[agentRightPanelVisibility] Failed to load visibility:",
        error
      );
    }
  })();
  return initialization;
}

if (import.meta.hot) import.meta.hot.dispose(() => unsubscribe?.());
