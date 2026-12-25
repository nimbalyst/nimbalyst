import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'unifiedQuickOpen.recentCommands';
const MAX_RECENT = 8;

/**
 * Ids of the commands run most recently. Written at once rather than debounced:
 * running a command closes the dialog, which would cancel a pending write.
 */
export function useRecentCommands(): { recentIds: string[]; remember: (id: string) => void } {
  const [recentIds, setRecentIds] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.invoke('app-settings:get', STORAGE_KEY)
      .then((stored: unknown) => {
        if (cancelled || !Array.isArray(stored)) return;
        setRecentIds(stored.filter((id): id is string => typeof id === 'string'));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const remember = useCallback((id: string) => {
    const next = [id, ...recentIds.filter((recent) => recent !== id)].slice(0, MAX_RECENT);
    setRecentIds(next);
    window.electronAPI.invoke('app-settings:set', STORAGE_KEY, next).catch(() => {});
  }, [recentIds]);

  return { recentIds, remember };
}
