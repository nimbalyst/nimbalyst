// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { notificationSettingsAtom } from '../../../store/atoms/appSettings';
import { NotificationsPanel } from '../../GlobalSettings/panels/NotificationsPanel';
import { revealSettingAnchor } from '../revealSettingAnchor';

beforeEach(() => {
  vi.useFakeTimers();
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderPanel(completionSoundEnabled = true) {
  const store = createStore();
  store.set(notificationSettingsAtom, {
    ...store.get(notificationSettingsAtom),
    completionSoundEnabled,
    completionSoundType: 'bell',
  });
  render(<Provider store={store}><NotificationsPanel /></Provider>);
  return store;
}

const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const focusedSetting = () =>
  document.activeElement?.closest<HTMLElement>('[data-setting-id]')?.dataset.settingId;

it('waits for a slow page, and a newer request replaces the one still waiting', () => {
  revealSettingAnchor('notifications.sound-type', true);
  vi.advanceTimersByTime(300);
  revealSettingAnchor('notifications.session-blocked', true);
  renderPanel();
  advance(200);
  expect(focusedSetting()).toBe('notifications.session-blocked');
});

it('enters a radio group on the choice in effect', () => {
  renderPanel();
  revealSettingAnchor('notifications.sound-type', true);
  advance(50);
  expect((document.activeElement as HTMLInputElement).value).toBe('bell');
});

it('goes to the switch that hides a setting', () => {
  renderPanel(false);
  revealSettingAnchor('notifications.sound-type', true, 'notifications.completion-sounds');
  advance(2000);
  expect(focusedSetting()).toBe('notifications.completion-sounds');
});

it('still goes to the setting when it loads a moment after its switch', () => {
  const store = renderPanel(false);
  revealSettingAnchor('notifications.sound-type', true, 'notifications.completion-sounds');
  advance(200);
  act(() => store.set(notificationSettingsAtom, (prev) => ({ ...prev, completionSoundEnabled: true })));
  advance(100);
  expect(focusedSetting()).toBe('notifications.sound-type');
});
