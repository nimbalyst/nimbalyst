// @vitest-environment jsdom

import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider as JotaiProvider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '../../store';
import { hasActiveDialogsAtom } from '../../contexts/DialogContext';
import { developerFeatureSettingsAtom, syncConfigAtom } from '../../store/atoms/appSettings';
import { activeWalkthroughIdAtom, walkthroughStateAtom } from '../../walkthroughs/atoms';
import { activeTipIdAtom, activeTipSurfaceKeyAtom, emptyTranscriptVisibleCountAtom } from '../atoms';
import { TipProvider } from '../TipProvider';
import { InlineTipDisplay } from '../InlineTipDisplay';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';

vi.mock('../../analytics/track', () => ({ track: vi.fn(), setTraits: vi.fn(), analyticsClient: { capture: vi.fn(), people: { set: vi.fn() } } }));

describe('TipProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    delete (window as any).PLAYWRIGHT;

    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'git:is-repo') {
        return { success: false, isRepo: false };
      }
      return undefined;
    });

    (window as any).electronAPI = {
      invoke,
      featureUsage: {
        // Past the first sessions, so the starter tips have expired and the
        // rotation is what gets evaluated. The keep-awake tip leads it.
        getAll: vi.fn(async () => ({
          ai_prompt_submitted: { count: 25, firstUsed: '2026-12-01T00:00:00.000Z', lastUsed: '2026-12-01T00:00:00.000Z' },
        })),
      },
      toolUsage: {
        getRollup: vi.fn(async () => ({})),
      },
    };

    store.set(walkthroughStateAtom, {
      enabled: true,
      completed: [],
      dismissed: [],
      history: {},
    });
    store.set(activeWalkthroughIdAtom, null);
    store.set(hasActiveDialogsAtom, false);
    store.set(activeTipIdAtom, null);
    store.set(activeTipSurfaceKeyAtom, null);
    store.set(emptyTranscriptVisibleCountAtom, 0);
    store.set(syncConfigAtom, {
      ...store.get(syncConfigAtom),
      enabled: true,
      // Sync is on because a project is selected; `enabled` alone is derived.
      enabledProjects: ['/project'],
      preventSleepMode: 'off',
    });
    store.set(developerFeatureSettingsAtom, {
      ...store.get(developerFeatureSettingsAtom),
      developerMode: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    delete (window as any).electronAPI;
  });

  it('shows the mobile keep-awake tip inline when an empty transcript is visible', async () => {
    render(
      <JotaiProvider store={store as any}>
        <TipProvider currentMode="files">
          <InlineTipDisplay />
        </TipProvider>
      </JotaiProvider>
    );

    await act(async () => {
      vi.advanceTimersByTime(23_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    screen.getByText('Keep your computer awake for mobile prompts');
    expect((window as any).electronAPI.invoke).toHaveBeenCalledWith(
      'walkthroughs:record-shown',
      'tip-mobile-keep-awake',
      1,
    );
  });

  it('does not show the mobile keep-awake tip when sync is disabled', async () => {
    store.set(syncConfigAtom, {
      ...store.get(syncConfigAtom),
      enabled: false,
      enabledProjects: [],
      preventSleepMode: 'off',
    });

    render(
      <JotaiProvider store={store as any}>
        <TipProvider currentMode="files">
          <InlineTipDisplay />
        </TipProvider>
      </JotaiProvider>
    );

    await act(async () => {
      vi.advanceTimersByTime(23_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText('Keep your computer awake for mobile prompts')).toBeNull();
    expect((window as any).electronAPI.invoke).not.toHaveBeenCalledWith(
      'walkthroughs:record-shown',
      'tip-mobile-keep-awake',
      1,
    );
  });

  it('does not show the mobile keep-awake tip when legacy keep-awake is already enabled', async () => {
    store.set(syncConfigAtom, {
      ...store.get(syncConfigAtom),
      enabled: true,
      preventSleepMode: undefined,
      preventSleepWhenSyncing: true,
    });

    render(
      <JotaiProvider store={store as any}>
        <TipProvider currentMode="files">
          <InlineTipDisplay />
        </TipProvider>
      </JotaiProvider>
    );

    await act(async () => {
      vi.advanceTimersByTime(23_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText('Keep your computer awake for mobile prompts')).toBeNull();
    expect((window as any).electronAPI.invoke).not.toHaveBeenCalledWith(
      'walkthroughs:record-shown',
      'tip-mobile-keep-awake',
      1,
    );
  });

  it('chooses again for a new empty session and keeps the tip when the same session remounts', async () => {
    // Nothing clears the active tip when an empty transcript unmounts, so one
    // tip used to stay up for every new session until the app restarted and the
    // rotation never advanced.
    const shown: Record<string, { shownAt: number; version?: number }> = {};
    let clock = 1;
    (window as any).electronAPI.invoke = vi.fn(async (channel: string, id?: string, version?: number) => {
      if (channel === 'git:is-repo') return { success: false, isRepo: false };
      if (channel === 'walkthroughs:record-shown' && id) shown[id] = { shownAt: clock++, version };
      if (channel === 'walkthroughs:get-state') {
        return { enabled: true, completed: [], dismissed: [], history: { ...shown } };
      }
      return undefined;
    });
    const ui = (sessionId: string, mount: number) => (
      <JotaiProvider store={store as any}>
        <TipProvider currentMode="files">
          <InlineTipDisplay key={mount} surfaceKey={sessionId} />
        </TipProvider>
      </JotaiProvider>
    );
    const settle = () =>
      act(async () => {
        vi.advanceTimersByTime(5_000);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

    const view = render(ui('session-a', 1));
    await settle();
    const first = store.get(activeTipIdAtom);
    expect(first).toBe('tip-mobile-keep-awake');

    view.rerender(ui('session-a', 2));
    await settle();
    expect(store.get(activeTipIdAtom)).toBe(first);

    view.rerender(ui('session-b', 3));
    await settle();
    const second = store.get(activeTipIdAtom);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
  });

  it('retires the GitHub star tip on decline and keeps it out of Next browsing', async () => {
    store.set(walkthroughStateAtom, { enabled: true, completed: [], dismissed: [], history: {} });
    store.set(activeTipIdAtom, 'tip-github-star');

    render(
      <JotaiProvider store={store as any}>
        <InlineTipDisplay />
      </JotaiProvider>
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'No thanks' }));
    });

    expect((window as any).electronAPI.invoke).toHaveBeenCalledWith('walkthroughs:mark-completed', 'tip-github-star', 1);
    expect(store.get(walkthroughStateAtom)?.completed).toContain('tip-github-star');
    expect(store.get(activeTipIdAtom)).toBeNull();

    // Walk the whole Next cycle: a tip for loyal users is never browsed to.
    await act(async () => {
      store.set(activeTipIdAtom, 'tip-quick-open');
    });
    for (let i = 0; i < 60; i++) {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
      });
      expect(store.get(activeTipIdAtom)).not.toBe('tip-github-star');
    }
  });

  it('keeps a plain-prompt tip button in a session without slash commands and drops a slash-command one', async () => {
    const onInsertPrompt = vi.fn();
    store.set(activeTipIdAtom, 'tip-mockup-discover');
    render(
      <JotaiProvider store={store as any}>
        <InlineTipDisplay onInsertPrompt={onInsertPrompt} slashCommands={false} />
      </JotaiProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Ask for a mockup' }));
    expect(onInsertPrompt).toHaveBeenCalledWith('Create a mockup for ');

    await act(async () => {
      store.set(activeTipIdAtom, 'tip-wiki-setup');
      await Promise.resolve();
    });
    screen.getByText('Give this project a wiki');
    expect(screen.queryByRole('button', { name: 'Set up a wiki' })).toBeNull();
  });

  it('does not activate tips when no empty transcript surface is mounted', async () => {
    render(
      <JotaiProvider store={store as any}>
        <TipProvider currentMode="files">
          <div>App</div>
        </TipProvider>
      </JotaiProvider>
    );

    await act(async () => {
      vi.advanceTimersByTime(23_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(store.get(activeTipIdAtom)).toBeNull();
    expect((window as any).electronAPI.featureUsage.getAll).not.toHaveBeenCalled();
    expect((window as any).electronAPI.toolUsage.getRollup).not.toHaveBeenCalled();
    expect((window as any).electronAPI.invoke).not.toHaveBeenCalledWith(
      'walkthroughs:record-shown',
      'tip-mobile-keep-awake',
      1,
    );
  });

  it('loads usage once when an empty transcript surface appears without polling', async () => {
    render(
      <JotaiProvider store={store as any}>
        <TipProvider currentMode="files">
          <InlineTipDisplay />
        </TipProvider>
      </JotaiProvider>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect((window as any).electronAPI.featureUsage.getAll).toHaveBeenCalledTimes(1);
    expect((window as any).electronAPI.toolUsage.getRollup).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect((window as any).electronAPI.featureUsage.getAll).toHaveBeenCalledTimes(1);
    expect((window as any).electronAPI.toolUsage.getRollup).toHaveBeenCalledTimes(1);
  });

  it('loads feature usage and git workspace context when a workspace path is provided', async () => {
    (window as any).electronAPI.invoke = vi.fn(async (channel: string) => {
      if (channel === 'git:is-repo') {
        return { success: true, isRepo: true };
      }
      return undefined;
    });
    (window as any).electronAPI.featureUsage.getAll = vi.fn(async () => ({
      [FEATURE_USAGE_KEYS.SESSION_CREATED]: {
        count: 12,
        firstUsed: '2026-05-22T00:00:00.000Z',
        lastUsed: '2026-05-22T00:00:00.000Z',
      },
      [FEATURE_USAGE_KEYS.TRACKER_USED]: {
        count: 1,
        firstUsed: '2026-05-22T00:00:00.000Z',
        lastUsed: '2026-05-22T00:00:00.000Z',
      },
    }));

    store.set(syncConfigAtom, {
      ...store.get(syncConfigAtom),
      enabled: false,
      preventSleepMode: 'pluggedIn',
    });
    store.set(developerFeatureSettingsAtom, {
      ...store.get(developerFeatureSettingsAtom),
      developerMode: true,
      developerFeatures: {
        ...store.get(developerFeatureSettingsAtom).developerFeatures,
        worktrees: true,
      },
    });

    render(
      <JotaiProvider store={store as any}>
        <TipProvider currentMode="agent" workspacePath="/repo">
          <InlineTipDisplay />
        </TipProvider>
      </JotaiProvider>
    );

    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(100);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect((window as any).electronAPI.featureUsage.getAll).toHaveBeenCalled();
    expect((window as any).electronAPI.invoke).toHaveBeenCalledWith('git:is-repo', '/repo');
  });
});
