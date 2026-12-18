// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { agentRightPanelOptions, availableAgentRightPanelModes } from '../../../components/AgentMode/agentRightPanelOptions';
import { selectAgentRightPanelModeAtom } from '../agentFileViewer';
import { setAgentFilePlacementAtom } from '../agentFilePlacement';
import { extensionAgentPanelsAtom, syncExtensionAgentPanelsAtom } from '../extensionAgentPanels';
import {
  initWorkstreamState,
  loadWorkstreamState,
  loadWorkstreamStates,
  normalizeRightPanelMode,
  overviewPanelAvailableAtom,
  recordRightPanelPickAtom,
  transferSessionStateToWrapperAtom,
  setWorkstreamRightPanelModeAtom,
  workstreamRightPanelModeAtom,
  workstreamStateAtom,
} from '../workstreamState';
import { clampAgentRightPanelWidth } from '../agentMode';
import { fileChangedOnDiskAtomFamily } from '../fileWatch';
import { workspaceUncommittedFilesAtom } from '../sessionFiles';
import {
  offerProgressAtom,
  retryRunSheetLookup,
  overviewWidthAtom,
  runSheetLookupAtom,
} from '../runSheet';

const WS = '/ws';
const SHEET = '/ws/nimbalyst-local/orchestration/coord.md';

let savedWorkspaceState: Record<string, unknown> = {};
// Debounced workstream persistence can share the IPC bridge with a lookup.
// Only a request on the discovery channel should consume its next response.
const resolveSheet = vi.fn<() => Promise<unknown>>();
const invoke = vi.fn(async (channel: string, ...args: any[]) => {
  if (channel === 'run-sheet:resolve') return resolveSheet();
  if (channel === 'workspace:get-state') return savedWorkspaceState;
  return undefined;
});

beforeEach(() => {
  invoke.mockClear();
  resolveSheet.mockReset();
  savedWorkspaceState = {};
  (globalThis as any).window = {
    electronAPI: {
      invoke,
    },
  };
  initWorkstreamState(WS);
  store.set(overviewPanelAvailableAtom, true);
});

afterEach(() => {
  store.set(extensionAgentPanelsAtom, []);
  delete (globalThis as any).window;
});

describe('Extension Agent right-panel modes', () => {
  const mode = 'ext:com.example.inspector:inspector' as const;
  const panel = {
    id: mode,
    extensionId: 'com.example.inspector',
    contribution: { id: 'inspector', title: 'Inspector', icon: 'dashboard', component: 'Inspector' },
    component: () => null,
  };

  it('publishes changes to extension panels only when the list or an entry changes', () => {
    const changed = vi.fn();
    const unsubscribe = store.sub(extensionAgentPanelsAtom, changed);
    try {
      store.set(syncExtensionAgentPanelsAtom, []);
      expect(changed).not.toHaveBeenCalled();
      store.set(syncExtensionAgentPanelsAtom, [panel]);
      store.set(syncExtensionAgentPanelsAtom, [{ ...panel, contribution: { ...panel.contribution } }]);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(store.get(extensionAgentPanelsAtom)[0]).toBe(panel);

      const renamed = { ...panel, contribution: { ...panel.contribution, title: 'New title' } };
      const reloaded = { ...renamed, component: () => null };
      store.set(syncExtensionAgentPanelsAtom, [renamed]);
      expect(store.get(extensionAgentPanelsAtom)[0]).toBe(renamed);
      store.set(syncExtensionAgentPanelsAtom, [reloaded]);
      expect(store.get(extensionAgentPanelsAtom)[0]).toBe(reloaded);
      store.set(syncExtensionAgentPanelsAtom, []);
      expect(changed).toHaveBeenCalledTimes(4);
    } finally {
      unsubscribe();
    }
  });

  it.each([true, false])('restores a saved extension selection when the bundle loads first: %s', async bundleFirst => {
    const workstreamId = `restored-panel-${bundleFirst}`;
    savedWorkspaceState = {
      workstreamStates: { [workstreamId]: { rightPanelMode: mode, lastAuxiliaryPanelMode: mode } },
    };
    if (bundleFirst) store.set(extensionAgentPanelsAtom, [panel]);
    await loadWorkstreamStates(WS);
    const selected = workstreamRightPanelModeAtom(workstreamId);
    expect(store.get(selected)).toBe(bundleFirst ? mode : 'edited-files');

    store.set(extensionAgentPanelsAtom, [panel]);
    expect(store.get(selected)).toBe(mode);
    // The per-workstream restore path can also run before an extension reload.
    store.set(extensionAgentPanelsAtom, []);
    await loadWorkstreamState(workstreamId);
    expect(store.get(selected)).toBe('edited-files');
    expect(store.get(workstreamStateAtom(workstreamId))).toMatchObject({
      rightPanelMode: mode, lastAuxiliaryPanelMode: mode,
    });
    store.set(extensionAgentPanelsAtom, [panel]);
    expect(store.get(selected)).toBe(mode);
  });

  it('offers registered panels after the built-ins and falls back when they are withdrawn', () => {
    const workstreamId = 'panel-menu-workstream';
    const select = vi.fn();
    store.set(extensionAgentPanelsAtom, [panel]);
    store.set(selectAgentRightPanelModeAtom, { workstreamId, mode });
    const menu = () => {
      const selected = store.get(workstreamRightPanelModeAtom(workstreamId));
      const extensionPanels = store.get(extensionAgentPanelsAtom);
      const modes = availableAgentRightPanelModes({ selected, filesOnRight: true, lookup: { status: 'none' }, extensionPanels });
      return agentRightPanelOptions(modes, selected, select, { filesOnRight: true, extensionPanels });
    };
    expect(menu().map(option => option.id)).toEqual(['edited-files', 'review', 'session-chat', 'file-viewer', mode]);
    const entry = menu().find(option => option.id === mode);
    expect(entry).toMatchObject({ label: 'Inspector', icon: 'dashboard', selected: true });
    entry?.onSelect();
    expect(select).toHaveBeenCalledWith(mode);

    store.set(extensionAgentPanelsAtom, []);
    expect(menu().some(option => option.id === mode)).toBe(false);
    expect(menu().find(option => option.selected)?.id).toBe('edited-files');
  });
});

describe('Overview mode in workstream state', () => {
  it('normalizes the overview mode and falls back for unknown values', () => {
    expect(normalizeRightPanelMode('overview')).toBe('overview');
    expect(normalizeRightPanelMode('bogus')).toBe('edited-files');
  });

  it('selecting Overview persists as the mode', () => {
    store.set(setWorkstreamRightPanelModeAtom, { workstreamId: 'w-mode', mode: 'overview' });
    expect(store.get(workstreamRightPanelModeAtom('w-mode'))).toBe('overview');
    expect(store.get(workstreamStateAtom('w-mode')).lastAuxiliaryPanelMode).toBe('overview');
  });

  it('restores the Overview fields on load, and old state without them gets defaults', async () => {
    savedWorkspaceState = {
      workstreamStates: {
        'w-load': { rightPanelMode: 'overview', overviewWidth: 40, overviewAutoSelected: true },
        'w-old': { rightPanelMode: 'review' },
      },
    };
    await loadWorkstreamState('w-load');
    await loadWorkstreamState('w-old');
    const loaded = store.get(workstreamStateAtom('w-load'));
    expect(loaded.rightPanelMode).toBe('overview');
    // A stored width below the panel minimum is raised to it.
    expect(loaded.overviewWidth).toBe(150);
    expect(loaded.overviewAutoSelected).toBe(true);
    const old = store.get(workstreamStateAtom('w-old'));
    expect(old.overviewWidth).toBeNull();
    expect(old.overviewAutoSelected).toBe(false);
  });

  it('offers Progress only for a sheet, keeps a saved Progress while unsettled, and Files only on the right', () => {
    const modes = (lookup: any, selected: any = 'edited-files', filesOnRight = true) =>
      availableAgentRightPanelModes({ selected, filesOnRight, lookup });
    const found = { status: 'found', filePath: SHEET, coordinatorSessionId: 'coord' };
    expect(modes(found)).toEqual(['edited-files', 'review', 'session-chat', 'overview', 'file-viewer']);
    expect(modes({ status: 'none' })).toEqual(['edited-files', 'review', 'session-chat', 'file-viewer']);
    expect(modes({ status: 'pending' })).not.toContain('overview');
    expect(modes({ status: 'pending' }, 'overview')).toContain('overview');
    expect(modes({ status: 'error' }, 'overview')).toContain('overview');
    expect(modes({ status: 'none', stale: true }, 'overview')).toContain('overview');
    expect(modes({ status: 'none' }, 'overview')).not.toContain('overview');
    expect(modes(found, 'edited-files', false)).not.toContain('file-viewer');
  });

  it('window menu lists full names and offers moving files right as a separate command', () => {
    const select = vi.fn();
    const options = agentRightPanelOptions(['edited-files', 'review', 'overview'], 'overview', select, { filesOnRight: false });
    expect(options.map((option) => option.label)).toEqual(['Edited Files', 'Review', 'Progress', 'Move files to right']);
    expect(options.find((option) => option.selected)?.id).toBe('overview');
    options[3].onSelect();
    expect(select).toHaveBeenCalledWith('file-viewer');
    expect(agentRightPanelOptions(['edited-files'], 'edited-files', select, { filesOnRight: true }).map((o) => o.id))
      .toEqual(['edited-files']);
  });

  it('a pick from either list is recorded, shows a hidden pane, and Files moves the editor right', () => {
    store.set(workstreamStateAtom('w-pick'), { filesSidebarVisible: false });
    store.set(selectAgentRightPanelModeAtom, { workstreamId: 'w-pick', mode: 'review' });
    expect(store.get(workstreamStateAtom('w-pick'))).toMatchObject({ rightPanelMode: 'review', filesSidebarVisible: true, rightPanelModePicked: true });
    store.set(setAgentFilePlacementAtom, 'above');
    store.set(selectAgentRightPanelModeAtom, { workstreamId: 'w-pick', mode: 'file-viewer' });
    expect(store.get(workstreamRightPanelModeAtom('w-pick'))).toBe('file-viewer');
  });

  it('reads a persisted overview mode as edited-files while disabled, without rewriting it', () => {
    store.set(setWorkstreamRightPanelModeAtom, { workstreamId: 'w-off', mode: 'overview' });
    store.set(overviewPanelAvailableAtom, false);
    expect(store.get(workstreamRightPanelModeAtom('w-off'))).toBe('edited-files');
    expect(store.get(workstreamStateAtom('w-off')).rightPanelMode).toBe('overview');
    store.set(overviewPanelAvailableAtom, true);
    expect(store.get(workstreamRightPanelModeAtom('w-off'))).toBe('overview');
  });

  it('clamps a dragged width so the transcript keeps its minimum', () => {
    const width = clampAgentRightPanelWidth(5000, 900);
    store.set(workstreamStateAtom('w-width'), { overviewWidth: width });
    expect(store.get(overviewWidthAtom('w-width'))).toBe(900 - 96);
  });

  it('never selects Progress over a mode the operator picked before the session qualified (V4)', () => {
    store.set(setWorkstreamRightPanelModeAtom, { workstreamId: 'w-picked', mode: 'review' });
    store.set(recordRightPanelPickAtom, 'w-picked');
    expect(store.set(offerProgressAtom, 'w-picked')).toBe(false);
    expect(store.get(workstreamRightPanelModeAtom('w-picked'))).toBe('review');
  });

  it('switches only an open pane on untouched Changes, and the first sheet uses the chance either way', () => {
    store.set(workstreamStateAtom('w-hidden'), { filesSidebarVisible: false });
    expect(store.set(offerProgressAtom, 'w-hidden')).toBe(false);
    store.set(workstreamStateAtom('w-hidden'), { filesSidebarVisible: true });
    expect(store.set(offerProgressAtom, 'w-hidden')).toBe(false);
    expect(store.get(workstreamRightPanelModeAtom('w-hidden'))).toBe('edited-files');

    store.set(setWorkstreamRightPanelModeAtom, { workstreamId: 'w-chat', mode: 'session-chat' });
    expect(store.set(offerProgressAtom, 'w-chat')).toBe(false);
    expect(store.get(workstreamStateAtom('w-chat')).overviewAutoSelected).toBe(true);
  });

  it('keeps the recorded pick through convert and load (V4)', async () => {
    store.set(recordRightPanelPickAtom, 'w-src');
    store.set(transferSessionStateToWrapperAtom, { sessionId: 'w-src', parentId: 'w-parent' });
    expect(store.get(workstreamStateAtom('w-parent')).rightPanelModePicked).toBe(true);
    expect(store.get(workstreamStateAtom('w-src')).rightPanelModePicked).toBe(false);
    savedWorkspaceState = { workstreamStates: { 'w-picked-load': { rightPanelModePicked: true } } };
    await loadWorkstreamState('w-picked-load');
    expect(store.get(workstreamStateAtom('w-picked-load')).rightPanelModePicked).toBe(true);
  });

  it('selects Progress once and never after the operator picks another mode', () => {
    expect(store.set(offerProgressAtom, 'w-auto')).toBe(true);
    expect(store.get(workstreamRightPanelModeAtom('w-auto'))).toBe('overview');
    store.set(setWorkstreamRightPanelModeAtom, { workstreamId: 'w-auto', mode: 'review' });
    expect(store.set(offerProgressAtom, 'w-auto')).toBe(false);
    expect(store.get(workstreamRightPanelModeAtom('w-auto'))).toBe('review');
  });
});

describe('live run sheet discovery', () => {
  it('keeps the sheet visible when returning to a known session in the same workspace', async () => {
    const select = (workspacePath: string) => runSheetLookupAtom({ workspacePath, sessionId: 'returning-child' });
    resolveSheet.mockResolvedValueOnce({ filePath: SHEET, coordinatorSessionId: 'coord', candidatePaths: [SHEET] });
    const lookup = select(WS);
    const leave = store.sub(lookup, () => {});
    await vi.waitFor(() => expect(store.get(lookup).status).toBe('found'));
    leave();
    // Kept for the return, but marked unconfirmed until the next look refreshes it.
    expect(store.get(select(WS))).toMatchObject({ status: 'found', filePath: SHEET, stale: true });
    expect(store.get(select('/other')).status).toBe('pending');
    resolveSheet.mockResolvedValueOnce({ filePath: SHEET, coordinatorSessionId: 'coord', candidatePaths: [SHEET] });
    const back = store.sub(lookup, () => {});
    await vi.waitFor(() => expect(store.get(lookup)).not.toHaveProperty('stale'));
    back();
  });

  it('reports a failed lookup as an error and retries on request', async () => {
    const request = { workspacePath: WS, sessionId: 'erroring' };
    const lookup = runSheetLookupAtom(request);
    resolveSheet.mockRejectedValueOnce(new Error('boom'));
    const leave = store.sub(lookup, () => {});
    await vi.waitFor(() => expect(store.get(lookup).status).toBe('error'));
    resolveSheet.mockResolvedValueOnce({ filePath: SHEET, coordinatorSessionId: 'coord', candidatePaths: [SHEET] });
    retryRunSheetLookup(request);
    await vi.waitFor(() => expect(store.get(lookup).status).toBe('found'));
    leave();
  });

  it('reuses an external candidate registration through discovery and releases it with the last viewer', async () => {
    const outside = '/worktrees/one/nimbalyst-local/orchestration/coordinator.md';
    const lookup = runSheetLookupAtom({ workspacePath: WS, sessionId: 'external' });
    const candidatePaths = [SHEET, outside];
    const registrations = () => invoke.mock.calls.filter(([name]) => name === 'file:register-open');
    resolveSheet.mockResolvedValueOnce({ filePath: null, candidatePaths });
    const leave = store.sub(lookup, () => {});
    const leaveSecond = store.sub(lookup, () => {});
    try {
      await vi.waitFor(() => expect(store.get(lookup).status).toBe('none'));
      expect(registrations()).toEqual([['file:register-open', expect.any(String), outside, 'observe']]);
      resolveSheet.mockResolvedValueOnce({ filePath: outside, coordinatorSessionId: 'coordinator', candidatePaths });
      store.set(fileChangedOnDiskAtomFamily(outside), n => n + 1);
      await vi.waitFor(() => expect(store.get(lookup).status).toBe('found'));
      expect(registrations()).toHaveLength(1);
      leave();
      expect(invoke.mock.calls.some(([name]) => name === 'file:unregister-open')).toBe(false);
    } finally {
      leave();
      leaveSecond();
    }
    expect(invoke).toHaveBeenCalledWith('file:unregister-open', registrations()[0][1]);
  });

  it('listens only to the selected session and its candidate ancestors until the last viewer leaves', async () => {
    const resolves = () => invoke.mock.calls.filter(([channel]) => channel === 'run-sheet:resolve').length;
    const child = SHEET.replace('coord.md', 'child.md');
    const lookup = runSheetLookupAtom({ workspacePath: WS, sessionId: 'child' });
    const changed = (path: string) => store.set(fileChangedOnDiskAtomFamily(path), n => n + 1);
    resolveSheet.mockResolvedValueOnce({ filePath: null, candidatePaths: [child, SHEET] });
    vi.useFakeTimers();
    const leave = store.sub(lookup, () => {});
    const leaveSecond = store.sub(runSheetLookupAtom({ workspacePath: WS, sessionId: 'child' }), () => {});
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get(lookup).status).toBe('none');
      leaveSecond();
      changed(SHEET.replace('coord.md', 'notes.md'));
      await vi.advanceTimersByTimeAsync(200);
      expect(resolves()).toBe(1);
      resolveSheet.mockResolvedValueOnce({ filePath: SHEET, coordinatorSessionId: 'coord', candidatePaths: [child, SHEET] });
      changed(SHEET);
      changed(SHEET);
      await vi.advanceTimersByTimeAsync(200);
      expect(store.get(lookup)).toMatchObject({ status: 'found', filePath: SHEET });
      // Progress can be unmounted here. Removing the marker still removes the choice.
      resolveSheet.mockResolvedValueOnce({ filePath: null, candidatePaths: [child, SHEET] });
      changed(SHEET);
      await vi.advanceTimersByTimeAsync(200);
      expect(store.get(lookup).status).toBe('none');
      expect(resolves()).toBe(3);
      changed(child);
      leave();
      changed(child);
      await vi.advanceTimersByTimeAsync(200);
      expect(resolves()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
