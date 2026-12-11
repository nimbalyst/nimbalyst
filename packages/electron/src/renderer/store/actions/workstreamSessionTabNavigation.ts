import { atom } from 'jotai';
import { setActiveSessionInWorkstreamAtom, workstreamSessionsAtom } from '../atoms/sessions';
import { workstreamActiveChildAtom } from '../atoms/workstreamState';

/**
 * View > Next Tab / Previous Tab for a workstream's session tab strip in Agent
 * mode (#1671). Steps one tab in the strip's order and stops at either end,
 * like the editor tab strips. Does nothing while no tab is active, which is the
 * strip's loading state.
 */
export const stepWorkstreamSessionTabAtom = atom(
  null,
  (get, set, { workstreamId, offset }: { workstreamId: string; offset: -1 | 1 }) => {
    const sessions = get(workstreamSessionsAtom(workstreamId));
    const activeId = get(workstreamActiveChildAtom(workstreamId));
    if (!activeId || sessions.length < 2) return;
    const index = sessions.indexOf(activeId);
    const target = index >= 0 ? sessions[index + offset] : undefined;
    if (target) set(setActiveSessionInWorkstreamAtom, { workstreamId, sessionId: target });
  },
);
