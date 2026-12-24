// @vitest-environment node

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '../../store';
import { DIALOG_IDS } from '../../dialogs/registry';
import { dialogRef } from '../../contexts/DialogContext';
import { windowModeAtom } from '../../store/atoms/windowMode';
import { openSettingsCommandAtom } from '../../store/atoms/settingsNavigation';
import { syncConfigAtom } from '../../store/atoms/appSettings';
import { autoCommitEnabledAtom } from '../../store/atoms/autoCommitAtoms';
import { FEATURE_USAGE_KEYS, type FeatureUsageKey, type FeatureUsageRecord } from '../../../shared/featureUsage';
import { tipCreateWorktreeSessionRequestAtom } from '../atoms';
import { agentDiagramTip } from '../definitions/agent-diagram';
import { animationDiscoverTip } from '../definitions/animation-discover';
import { canvasDiscoverTip } from '../definitions/canvas-discover';
import { datamodelDiscoverTip } from '../definitions/datamodel-discover';
import { commitProposalTip } from '../definitions/commit-proposal';
import { reviewWithAnotherAgentTip } from '../definitions/review-with-another-agent';
import { agentReadinessSnapshotAtom } from '../../store/atoms/agentReadiness';
import { keyboardShortcutsTip } from '../definitions/keyboard-shortcuts';
import { mockupDiscoverTip } from '../definitions/mockup-discover';
import { spreadsheetDiscoverTip } from '../definitions/spreadsheet-discover';
import { nimbalystCoachTip } from '../definitions/nimbalyst-coach';
import { sessionCleanupTip } from '../definitions/session-cleanup';
import { sessionLaunchShortcutTip } from '../definitions/session-launch-shortcut';
import { githubStarTip } from '../definitions/github-star';
import { filesAgentContextTip } from '../definitions/files-agent-context';
import { filesVisualEditorsTip } from '../definitions/files-visual-editors';
import { themeExploreTip } from '../definitions/theme-explore';
import { trackerModeTip } from '../definitions/tracker-mode';
import { mobilePairedTip } from '../definitions/mobile-paired';
import { mobileKeepAwakeTip } from '../definitions/mobile-keep-awake';
import { TIP_BAND } from '../definitions/bands';
import { tips } from '../definitions';
import { tipTargetsScreen } from '../filesEmptyTipSelection';
import { worktreeSessionTip } from '../definitions/worktree-session';
import { yearInReviewTip } from '../definitions/year-in-review';
import type { TipTriggerContext } from '../types';

// No DOM here; some tip actions reach `window.electronAPI` through atoms.
(globalThis as any).window ??= {};

function createFeatureUsage(
  counts: Partial<Record<FeatureUsageKey, number>> = {},
): Record<string, FeatureUsageRecord> {
  const timestamp = '2026-05-22T00:00:00.000Z';

  return Object.fromEntries(
    Object.entries(counts).map(([feature, count]) => [
      feature,
      {
        count,
        firstUsed: timestamp,
        lastUsed: timestamp,
      },
    ]),
  );
}

function createContext(
  overrides: Partial<TipTriggerContext> = {},
): TipTriggerContext {
  const featureUsage = overrides.featureUsage ?? createFeatureUsage();
  const toolUsage = overrides.toolUsage ?? {};

  return {
    currentMode: 'files',
    workspacePath: '/repo',
    isGitRepo: false,
    isWorktreesAvailable: false,
    featureUsage,
    hasBeenUsed: (feature) => (featureUsage[feature]?.count ?? 0) > 0,
    hasReachedCount: (feature, threshold) => (featureUsage[feature]?.count ?? 0) >= threshold,
    toolUsage,
    hasUsedTool: (toolKey) => (toolUsage[toolKey]?.count ?? 0) > 0,
    toolUseCount: (toolKey) => toolUsage[toolKey]?.count ?? 0,
    ...overrides,
  };
}

describe('contextual tip definitions', () => {
  beforeEach(() => {
    store.set(windowModeAtom, 'files');
    store.set(openSettingsCommandAtom, null);
    store.set(tipCreateWorktreeSessionRequestAtom, 0);
    dialogRef.current = {
      open: vi.fn(),
      close: vi.fn(),
      isOpen: vi.fn(),
      activeDialogs: [],
      confirm: vi.fn(),
      registerDialog: vi.fn(),
    };
  });

  it('shows the tracker tip only to an active user who has not opened the tracker', () => {
    const eligible = createContext({
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED]: 20,
      }),
    });
    const alreadyUsedTracker = createContext({
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED]: 40,
        [FEATURE_USAGE_KEYS.TRACKER_USED]: 1,
      }),
    });

    expect(trackerModeTip.trigger.condition(eligible)).toBe(true);
    expect(trackerModeTip.trigger.condition(alreadyUsedTracker)).toBe(false);
  });

  it('opens tracker mode from the tracker tip action', () => {
    trackerModeTip.content.action?.onClick?.();

    expect(store.get(windowModeAtom)).toBe('tracker');
  });

  it('opens the keyboard shortcuts dialog from the shortcuts tip action', () => {
    keyboardShortcutsTip.content.action?.onClick?.();

    expect(dialogRef.current?.open).toHaveBeenCalledWith(DIALOG_IDS.KEYBOARD_SHORTCUTS, {});
  });

  it('shows the session launcher tip from the second session on', () => {
    const sessions = (count: number) =>
      createContext({
        currentMode: 'agent',
        featureUsage: createFeatureUsage({ [FEATURE_USAGE_KEYS.SESSION_CREATED]: count }),
      });

    expect(sessionLaunchShortcutTip.trigger.screen).toBe('agent');
    expect(sessionLaunchShortcutTip.trigger.condition(sessions(2))).toBe(true);
    expect(sessionLaunchShortcutTip.trigger.condition(sessions(1))).toBe(false);
  });

  it('shows the theme tip only after repeated launches without a theme change', () => {
    const eligible = createContext({
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.APP_LAUNCH]: 5,
      }),
    });
    const alreadyChangedTheme = createContext({
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.APP_LAUNCH]: 9,
        [FEATURE_USAGE_KEYS.THEME_CHANGED]: 1,
      }),
    });

    expect(themeExploreTip.trigger.condition(eligible)).toBe(true);
    expect(themeExploreTip.trigger.condition(alreadyChangedTheme)).toBe(false);
  });

  it('opens themes settings from the theme tip action', () => {
    themeExploreTip.content.action?.onClick?.();

    expect(store.get(openSettingsCommandAtom)).toMatchObject({
      category: 'themes',
    });
  });

  it('shows the worktree tip only for established git workspaces outside an existing worktree', () => {
    const eligible = createContext({
      currentMode: 'agent',
      workspacePath: '/repo',
      isGitRepo: true,
      isWorktreesAvailable: true,
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS]: 10,
      }),
    });
    const alreadyInWorktree = createContext({
      currentMode: 'agent',
      workspacePath: '/repo/_worktrees/topic-branch',
      isGitRepo: true,
      isWorktreesAvailable: true,
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS]: 12,
      }),
    });

    expect(worktreeSessionTip.trigger.condition(eligible)).toBe(true);
    expect(worktreeSessionTip.trigger.condition(alreadyInWorktree)).toBe(false);
  });

  it('requests a worktree session from the worktree tip action', () => {
    worktreeSessionTip.content.action?.onClick?.();

    expect(store.get(windowModeAtom)).toBe('agent');
    expect(store.get(tipCreateWorktreeSessionRequestAtom)).toBe(1);
  });

  it('shows the session cleanup tip only once the board has accumulated many sessions', () => {
    const fewSessions = createContext({
      currentMode: 'agent',
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.SESSION_CREATED]: 10,
      }),
    });
    const manySessions = createContext({
      currentMode: 'agent',
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.SESSION_CREATED]: 20,
      }),
    });

    expect(sessionCleanupTip.trigger.condition(fewSessions)).toBe(false);
    expect(sessionCleanupTip.trigger.condition(manySessions)).toBe(true);
  });

  it('inserts every slash command under its plugin namespace', () => {
    // Extension commands and skills only resolve as `/<plugin>:<name>`. A bare
    // name is sent as literal text, which is how the session cleanup tip
    // shipped a button that did nothing outside this repository.
    const slashPrompts = tips
      .map((tip) => tip.content.action?.insertPrompt)
      .filter((prompt): prompt is string => !!prompt && prompt.startsWith('/'));

    expect(slashPrompts).toContain('/planning:session-cleanup ');
    expect(slashPrompts).toContain('/wiki:setup ');
    // Each must name a command or skill that a bundled extension really ships.
    const extensionsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../extensions');
    const pluginDirs = new Map<string, string>();
    for (const extension of fs.readdirSync(extensionsDir)) {
      const pluginDir = path.join(extensionsDir, extension, 'claude-plugin');
      const manifest = path.join(pluginDir, '.claude-plugin', 'plugin.json');
      if (fs.existsSync(manifest)) pluginDirs.set(JSON.parse(fs.readFileSync(manifest, 'utf8')).name, pluginDir);
    }
    for (const prompt of slashPrompts) {
      expect(prompt).toMatch(/^\/[a-z-]+:[a-z-]+ $/);
      const [plugin, name] = prompt.trim().slice(1).split(':');
      const pluginDir = pluginDirs.get(plugin);
      const shipped = !!pluginDir && (
        fs.existsSync(path.join(pluginDir, 'commands', `${name}.md`)) ||
        fs.existsSync(path.join(pluginDir, 'skills', name, 'SKILL.md'))
      );
      expect({ prompt, shipped }).toEqual({ prompt, shipped: true });
    }
  });

  it('offers the coach only to established users still missing a major feature', () => {
    const agent = (featureUsage: Record<string, number>) =>
      createContext({ currentMode: 'agent', featureUsage: createFeatureUsage(featureUsage) });

    // Too little history for the coach to have evidence to work from.
    expect(
      nimbalystCoachTip.trigger.condition(
        agent({ [FEATURE_USAGE_KEYS.SESSION_CREATED]: 10 }),
      ),
    ).toBe(false);

    // Real history, and trackers never touched.
    expect(
      nimbalystCoachTip.trigger.condition(
        agent({
          [FEATURE_USAGE_KEYS.SESSION_CREATED]: 25,
          [FEATURE_USAGE_KEYS.WORKTREE_CREATED]: 3,
        }),
      ),
    ).toBe(true);

    // Already using trackers and worktrees -- they know the product; don't
    // spend their one tip slot telling them to go find out what they're missing.
    expect(
      nimbalystCoachTip.trigger.condition(
        agent({
          [FEATURE_USAGE_KEYS.SESSION_CREATED]: 40,
          [FEATURE_USAGE_KEYS.TRACKER_USED]: 5,
          [FEATURE_USAGE_KEYS.WORKTREE_CREATED]: 2,
        }),
      ),
    ).toBe(false);
  });

  it('inserts the coach command under its plugin namespace', () => {
    // Extension commands only resolve as `/<plugin>:<command>`; the bare name
    // silently does nothing when the user submits it.
    expect(nimbalystCoachTip.content.action?.insertPrompt).toBe('/planning:nimbalyst-coach ');
  });

  it('targets the welcome tips to the files-empty surface', () => {
    expect(filesVisualEditorsTip.trigger.screen).toBe('files-empty');
    expect(filesAgentContextTip.trigger.screen).toBe('files-empty');
    expect(filesVisualEditorsTip.trigger.condition(createContext())).toBe(true);
    expect(filesAgentContextTip.trigger.condition(createContext())).toBe(true);
  });

  // What TipProvider would pick for an empty session in Agent mode: the
  // eligible tips, highest priority first, definition order within a band.
  const sessionTipsFor = (context: TipTriggerContext) =>
    tips
      .filter((tip) => tipTargetsScreen(tip, 'agent') && tip.trigger.condition(context))
      .sort((a, b) => (b.trigger.priority ?? 0) - (a.trigger.priority ?? 0));

  it('offers a brand-new user a starter tip in their very first session', () => {
    // Every session tip used to need usage history, so a new install saw none.
    const firstSession = sessionTipsFor(createContext({ currentMode: 'agent' }));

    expect(firstSession[0]?.id).toBe('tip-project-tour');
    expect(firstSession.map((tip) => tip.id)).toEqual(
      expect.arrayContaining(['tip-mockup-discover', 'tip-context-mentions']),
    );
  });

  it('lets nothing above the rotation band stay eligible for an experienced user', () => {
    // TipProvider always shows the highest-priority eligible tip and tips cannot
    // be dismissed, so a tip that stays eligible above the rotation hides every
    // tip below it for good. Starter tips must expire on their own.
    store.set(syncConfigAtom, { ...store.get(syncConfigAtom), enabled: true, preventSleepMode: 'off' });
    const heavy = 1000;
    const experienced = createContext({
      currentMode: 'agent',
      isGitRepo: true,
      isWorktreesAvailable: true,
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.APP_LAUNCH]: heavy,
        [FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED]: heavy,
        [FEATURE_USAGE_KEYS.SESSION_CREATED]: heavy,
        [FEATURE_USAGE_KEYS.SESSION_COMPLETED]: heavy,
        [FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS]: heavy,
      }),
    });

    const eligible = sessionTipsFor(experienced);
    expect(eligible.length).toBeGreaterThan(10);
    expect(eligible.filter((tip) => (tip.trigger.priority ?? 0) > TIP_BAND.rotation)).toEqual([]);
  });

  it('pitches mobile pairing only while mobile sync is off', () => {
    const active = createContext({
      featureUsage: createFeatureUsage({ [FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED]: 60 }),
    });

    store.set(syncConfigAtom, { ...store.get(syncConfigAtom), enabled: false, projectMode: undefined, enabledProjects: [] });
    expect(mobilePairedTip.trigger.condition(active)).toBe(true);

    store.set(syncConfigAtom, { ...store.get(syncConfigAtom), enabled: true, enabledProjects: ['/p'] });
    expect(mobilePairedTip.trigger.condition(active)).toBe(false);

    // All projects mode is on with an empty selected list (as main reports it).
    store.set(syncConfigAtom, { ...store.get(syncConfigAtom), enabled: true, projectMode: 'all', enabledProjects: [] });
    expect(mobilePairedTip.trigger.condition(active)).toBe(false);
    // A legacy config main reports as off is off, whatever list it retains.
    store.set(syncConfigAtom, { ...store.get(syncConfigAtom), enabled: false, projectMode: undefined, enabledProjects: ['/p'] });
    expect(mobilePairedTip.trigger.condition(active)).toBe(true);
  });

  it('opens the Mobile App page in the Application scope from both mobile tips', () => {
    mobilePairedTip.content.action?.onClick?.();
    expect(store.get(openSettingsCommandAtom)).toMatchObject({ category: 'mobile-app', scope: 'application' });
    store.set(openSettingsCommandAtom, null);
    mobileKeepAwakeTip.content.secondaryAction?.onClick?.();
    expect(store.get(openSettingsCommandAtom)).toMatchObject({ category: 'mobile-app', scope: 'application' });
  });

  it('suggests keep-awake in All projects mode, where the selected list is empty', () => {
    store.set(syncConfigAtom, { ...store.get(syncConfigAtom), enabled: true, projectMode: 'all', enabledProjects: [], preventSleepMode: 'off' });
    expect(mobileKeepAwakeTip.trigger.condition(createContext({}))).toBe(true);
    // Legacy off with a retained selection: no keep-awake pitch.
    store.set(syncConfigAtom, { ...store.get(syncConfigAtom), enabled: false, projectMode: undefined, enabledProjects: ['/p'] });
    expect(mobileKeepAwakeTip.trigger.condition(createContext({}))).toBe(false);
    store.set(syncConfigAtom, { ...store.get(syncConfigAtom), projectMode: undefined, preventSleepMode: 'pluggedIn' });
    expect(mobileKeepAwakeTip.trigger.condition(createContext({}))).toBe(false);
  });

  it('pitches cross-agent review only to someone with a second usable agent', () => {
    // The menu entries the tip points at do not exist with one agent.
    const active = createContext({
      featureUsage: createFeatureUsage({ [FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED]: 15 }),
    });
    const agent = (id: string, signedIn: boolean) =>
      ({ id, label: id, installed: true, enabled: true, signedIn, detail: '', settled: true }) as never;
    const withAgents = (...agents: never[]) =>
      store.set(agentReadinessSnapshotAtom, { agents, settled: true, updatedAt: 1 });

    withAgents(agent('claude-code', true), agent('openai-codex', true));
    expect(reviewWithAnotherAgentTip.trigger.condition(active)).toBe(true);

    withAgents(agent('claude-code', true), agent('openai-codex', false));
    expect(reviewWithAnotherAgentTip.trigger.condition(active)).toBe(false);

    store.set(agentReadinessSnapshotAtom, null);
    expect(reviewWithAnotherAgentTip.trigger.condition(active)).toBe(false);
  });

  it('offers the commit proposal tip only in a git project where commits still wait for approval', () => {
    const featureUsage = createFeatureUsage({ [FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS]: 3 });
    const inGitProject = createContext({ isGitRepo: true, featureUsage });

    store.set(autoCommitEnabledAtom, false);
    expect(commitProposalTip.trigger.condition(inGitProject)).toBe(true);
    expect(commitProposalTip.trigger.condition(createContext({ isGitRepo: false, featureUsage }))).toBe(false);

    // The tip says the user reviews the proposal. With commits approved
    // automatically that is not what happens.
    store.set(autoCommitEnabledAtom, true);
    expect(commitProposalTip.trigger.condition(inGitProject)).toBe(false);
    store.set(autoCommitEnabledAtom, false);
  });

  it('seeds a visual-editor prompt from the welcome tip action', () => {
    expect(filesVisualEditorsTip.content.action?.insertPrompt).toBe(
      'Create a visual mockup for ',
    );
  });

  it('shows the animation and canvas tips to established tool users', () => {
    const eligible = createContext({
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS]: 10,
      }),
    });
    const newUser = createContext({
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS]: 9,
      }),
    });

    expect(animationDiscoverTip.trigger.condition(eligible)).toBe(true);
    expect(animationDiscoverTip.trigger.condition(newUser)).toBe(false);
    expect(canvasDiscoverTip.trigger.condition(eligible)).toBe(true);
    expect(canvasDiscoverTip.trigger.condition(newUser)).toBe(false);
  });

  it('keeps editor-discovery tips in the rotation after the editor has been used', () => {
    // Discovery tips are recurring rotation content, not one-shot onboarding:
    // using the editor must not retire the tip. Dismissal is the only thing
    // that takes one out, and that is enforced by TipService, not the trigger.
    const heavyUser = createContext({
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS]: 50,
      }),
    });

    expect(animationDiscoverTip.trigger.condition(heavyUser)).toBe(true);
    expect(canvasDiscoverTip.trigger.condition(heavyUser)).toBe(true);
    expect(spreadsheetDiscoverTip.trigger.condition(heavyUser)).toBe(true);
    expect(datamodelDiscoverTip.trigger.condition(heavyUser)).toBe(true);
  });

  it('shows the agent-diagram tip once the agent has still never driven Excalidraw', () => {
    // Regression: this tip also required hasBeenUsed(EXCALIDRAW_OPENED), a key
    // nothing records, so the condition was permanently false and the card
    // could never appear. The MCP-tool gate is wired and stays.
    const eligible = createContext({
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS]: 3,
      }),
    });
    const agentAlreadyDrew = createContext({
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS]: 3,
      }),
      toolUsage: {
        'mcp:nimbalyst-excalidraw': {
          count: 1,
          firstUsed: '2026-05-22T00:00:00.000Z',
          lastUsed: '2026-05-22T00:00:00.000Z',
        },
      },
    });

    expect(agentDiagramTip.trigger.condition(eligible)).toBe(true);
    expect(agentDiagramTip.trigger.condition(agentAlreadyDrew)).toBe(false);
  });

  it('offers Year in Review only in December and January to users who have never opened it', () => {
    const established = createContext({
      currentMode: 'agent',
      featureUsage: createFeatureUsage({ [FEATURE_USAGE_KEYS.SESSION_CREATED]: 20 }),
    });
    const alreadyOpened = createContext({
      currentMode: 'agent',
      featureUsage: createFeatureUsage({
        [FEATURE_USAGE_KEYS.SESSION_CREATED]: 20,
        [FEATURE_USAGE_KEYS.YEAR_IN_REVIEW_OPENED]: 1,
      }),
    });
    const newUser = createContext({
      currentMode: 'agent',
      featureUsage: createFeatureUsage({ [FEATURE_USAGE_KEYS.SESSION_CREATED]: 19 }),
    });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 14));
      expect(yearInReviewTip.trigger.condition(established)).toBe(true);
      expect(yearInReviewTip.trigger.condition(alreadyOpened)).toBe(false);
      expect(yearInReviewTip.trigger.condition(newUser)).toBe(false);

      vi.setSystemTime(new Date(2027, 0, 31));
      expect(yearInReviewTip.trigger.condition(established)).toBe(true);

      vi.setSystemTime(new Date(2027, 1, 1));
      expect(yearInReviewTip.trigger.condition(established)).toBe(false);
      vi.setSystemTime(new Date(2026, 10, 30));
      expect(yearInReviewTip.trigger.condition(established)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the Year in Review window from the tip action', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (globalThis as any).window.electronAPI = { ...(globalThis as any).window.electronAPI, invoke };

    yearInReviewTip.content.action?.onClick?.();

    expect(invoke).toHaveBeenCalledWith('year-in-review:open-window');
  });
  it('asks for a GitHub star only after 200 prompts and opens the repository', () => {
    const at = (count: number) =>
      createContext({ featureUsage: createFeatureUsage({ [FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED]: count }) });
    expect(githubStarTip.trigger.condition(at(199))).toBe(false);
    expect(githubStarTip.trigger.condition(at(200))).toBe(true);

    const openExternal = vi.fn(async () => {});
    (window as any).electronAPI = { openExternal };
    githubStarTip.content.action?.onClick?.();
    expect(openExternal).toHaveBeenCalledWith('https://github.com/nimbalyst/nimbalyst');
  });
});
