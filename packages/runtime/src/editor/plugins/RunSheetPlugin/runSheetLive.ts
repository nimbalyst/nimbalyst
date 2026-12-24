/**
 * React hooks over the run sheet host. With no host set (web console, tests,
 * headless) they return null and the blocks draw the written content only.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { LexicalEditor } from 'lexical';

import { pagePathOf } from '../ActionButtonPlugin/actionButtonHost';
import { getRunSheetHost, subscribeRunSheetHost, type RunSheetHost, type RunSheetSessionLive } from './runSheetHost';

const noopSubscribe = () => () => {};
const nothing = () => null;

/** The page this editor shows, as the host's tabs name it; null until mounted or when unknown. */
export function usePagePath(editor: LexicalEditor): string | null {
  const [path, setPath] = useState<string | null>(() => pagePathOf(editor.getRootElement()));
  useEffect(
    () => editor.registerRootListener((root) => setPath(pagePathOf(root))),
    [editor],
  );
  return path;
}

/** The current host; re-renders when it is set or cleared. */
export function useRunSheetHost(): RunSheetHost | null {
  return useSyncExternalStore(subscribeRunSheetHost, getRunSheetHost, getRunSheetHost);
}

export function useRunSheetSession(owner: string | undefined, filePath: string | null): RunSheetSessionLive | null {
  const host = useRunSheetHost();
  const active = host !== null && owner !== undefined;
  const path = filePath ?? '';
  const subscribe = useCallback(
    (onChange: () => void) => (active ? host.subscribeSession(owner, path, onChange) : () => {}),
    [active, host, owner, path],
  );
  const snapshot = useCallback(() => (active ? host.getSession(owner, path) : null), [active, host, owner, path]);
  return useSyncExternalStore(active ? subscribe : noopSubscribe, active ? snapshot : nothing);
}
