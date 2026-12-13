// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Provider } from 'jotai';
import { store } from '@nimbalyst/runtime/store';

vi.mock('../../../../analytics/track', () => ({ track: vi.fn(), setTraits: vi.fn(), analyticsClient: { capture: vi.fn(), people: { set: vi.fn() } } }));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));
vi.mock('../../../../help', () => ({ HelpTooltip: () => null }));
vi.mock('../../../../store/atoms/appSettings', async () => {
  const { atom } = await import('jotai');
  return {
    advancedSettingsAtom: atom({ customPathDirs: '', releaseChannel: 'alpha', alphaFeatures: {} }),
    setAdvancedSettingsAtom: atom(null, () => {}),
    aiDebugSettingsAtom: atom({ showToolCalls: false, chatShowToolCalls: false, aiDebugLogging: false, showPromptAdditions: false }),
    setAIDebugSettingsAtom: atom(null, () => {}),
    resetWalkthroughsAtom: atom(null, () => {}),
    developerFeatureSettingsAtom: atom({ developerMode: true, developerFeatures: {} }),
    setDeveloperFeatureSettingsAtom: atom(null, () => {}),
    customPathDirsAtom: atom(''),
    externalEditorSettingsAtom: atom({ editorType: 'system', customPath: '' }),
    setExternalEditorSettingsAtom: atom(null, () => {}),
    EXTERNAL_EDITOR_NAMES: {}, DEVELOPER_FEATURES: [],
    areAllDeveloperFeaturesEnabled: () => false,
    enableAllDeveloperFeatures: () => ({}), disableAllDeveloperFeatures: () => ({}),
  };
});
vi.mock('../../../../store/atoms/trackerAutomationAtoms', async () => {
  const { atom } = await import('jotai');
  return { trackerAutomationAtom: atom({ enabled: false }), setTrackerAutomationAtom: atom(null, () => {}) };
});
vi.mock('../../../../store/atoms/openProjects', async () => {
  const { atom } = await import('jotai');
  return { multiProjectModeAtom: atom(false), allowUnlimitedProjectsAtom: atom(false), openProjectsAtom: atom([]), activeWorkspacePathAtom: atom(''), restorePreviousProjectsAtom: atom(false) };
});

vi.mock('../../../../store/atoms/autoCommitAtoms', async () => {
  const { atom } = await import('jotai');
  return { autoCommitEnabledAtom: atom(false), setAutoCommitEnabledAtom: atom(null, () => {}) };
});
vi.mock('../../../common/AlphaBadge', () => ({ AlphaBadge: () => null, SETTINGS_ALPHA_TOOLTIP: '' }));

import { AgentFeaturesPanel } from '../../../Settings/AgentFeaturesPanel';
import { AdvancedPanel } from '../AdvancedPanel';
import { registerSettingsChangeListener } from '../../../../store/atoms/settingAtomFamily';

afterEach(cleanup);

it('persists child reporting and external following in Agent Features via main-process broadcasts, not in Advanced', async () => {
  const settingsSet = vi.fn().mockResolvedValue(undefined);
  let changed!: (event: { key: string; value: unknown }) => void;
  const originalApi = window.electronAPI;
  window.electronAPI = { ...originalApi, settingsSet,
    terminal: { ...originalApi?.terminal, getAvailableShells: vi.fn().mockResolvedValue([]) },
    claudeCode: { ...originalApi?.claudeCode, getSettings: vi.fn().mockResolvedValue({}) },
    agentWorkflows: { ...originalApi?.agentWorkflows, getSettings: vi.fn().mockResolvedValue({
      sourceSettings: { workspaceClaudeCompatibilityEnabled: false, includeProjectClaudeSources: false, includeUserClaudeSources: false, extensionWorkflowsEnabled: false },
      exportSettings: { codexEnabled: false, claudeGeneratedExtensionWorkflowsEnabled: false },
    }) },
    invoke: vi.fn(async (channel: string) => channel === 'attachment-staging:get-settings' ? { mode: 'temp' } : null), onSettingsChanged: (callback: typeof changed) => { changed = callback; return () => {}; } } as typeof window.electronAPI;
  try {
    registerSettingsChangeListener();
    const advanced = render(<Provider store={store}><AdvancedPanel /></Provider>);
    expect(screen.queryByTestId('external-session-follow-setting')).toBeNull();
    expect(screen.queryByText('Follow external agent sessions')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Child Session Reporting' })).toBeNull();
    advanced.unmount();
    await act(async () => { render(<Provider store={store}><AgentFeaturesPanel /></Provider>); });
    const reporting = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Child Session Reporting' });
    expect(reporting.value).toBe('automatic');
    fireEvent.change(reporting, { target: { value: 'manual' } });
    expect(settingsSet).toHaveBeenLastCalledWith('ai.childReportingMode', 'manual');
    expect(reporting.value).toBe('automatic');
    act(() => changed({ key: 'ai.childReportingMode', value: 'manual' }));
    expect(reporting.value).toBe('manual');
    act(() => changed({ key: 'ai.childReportingMode', value: 'automatic' }));
    settingsSet.mockClear();
    const checkbox = within(screen.getByTestId('external-session-follow-setting')).getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(settingsSet).not.toHaveBeenCalled();
    fireEvent.click(checkbox);
    expect(settingsSet).toHaveBeenLastCalledWith('app.externalSessionFollowEnabled', true);
    expect(checkbox.checked).toBe(false);
    act(() => changed({ key: 'app.externalSessionFollowEnabled', value: true }));
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(settingsSet).toHaveBeenLastCalledWith('app.externalSessionFollowEnabled', false);
    act(() => changed({ key: 'app.externalSessionFollowEnabled', value: false }));
    expect(checkbox.checked).toBe(false);
    expect(settingsSet).toHaveBeenCalledTimes(2);
  } finally {
    window.electronAPI = originalApi;
  }
});
