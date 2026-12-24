import { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  offerProgressAtom,
  workstreamRunSheetAtom,
} from '../../../store/atoms/runSheet';
import {
  setWorkstreamRightPanelModeAtom,
  workstreamRightPanelModeAtom,
  workstreamStatesLoadedAtom,
} from '../../../store/atoms/workstreamState';

/** The workstream's selected session and its sheet lookup, shared with the panel and window menu. */
export function useWorkstreamRunSheet(workspacePath: string, workstreamId: string) {
  return useAtomValue(workstreamRunSheetAtom(workspacePath + '\0' + workstreamId));
}

/**
 * Act on confirmed lookups only, after persisted layout loads: the first
 * found sheet uses the workstream's one Progress opportunity
 * (`offerProgressAtom`), and a confirmed absence moves a saved Progress back
 * to Changes. A pending, stale or failed lookup changes nothing. Child
 * sessions alone never count.
 */
export function useProgressActivation(workstreamId: string, workspacePath: string, active: boolean): void {
  const statesLoaded = useAtomValue(workstreamStatesLoadedAtom);
  const { sessionId, lookup } = useWorkstreamRunSheet(workspacePath, workstreamId);
  const mode = useAtomValue(workstreamRightPanelModeAtom(workstreamId));
  const offer = useSetAtom(offerProgressAtom);
  const setMode = useSetAtom(setWorkstreamRightPanelModeAtom);

  const confirmed = active && statesLoaded && !!sessionId
    && (lookup.status === 'found' || lookup.status === 'none') && !lookup.stale;
  const found = confirmed && lookup.status === 'found';
  const absent = confirmed && lookup.status === 'none' && mode === 'overview';
  useEffect(() => {
    if (found) offer(workstreamId);
  }, [found, offer, workstreamId]);
  useEffect(() => {
    if (absent) setMode({ workstreamId, mode: 'edited-files' });
  }, [absent, setMode, workstreamId]);
}
