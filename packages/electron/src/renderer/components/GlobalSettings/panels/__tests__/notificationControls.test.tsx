// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { notificationSettingsAtom } from '../../../../store/atoms/appSettings';
import { revealSettingAnchor } from '../../../Settings/revealSettingAnchor';
import { NotificationsPanel } from '../NotificationsPanel';
import { NOTIFICATION_CONTROLS } from '../notificationControls';

beforeEach(() => {
  vi.useFakeTimers();
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => vi.useRealTimers());

function renderPanel() {
  const store = createStore();
  store.set(notificationSettingsAtom, {
    ...store.get(notificationSettingsAtom),
    completionSoundEnabled: true,
    completionSoundType: 'bell',
    osNotificationsEnabled: true,
  });
  return render(<Provider store={store}><NotificationsPanel /></Provider>);
}

it('every searchable control leads to a focusable control on the page', () => {
  renderPanel();
  for (const control of Object.values(NOTIFICATION_CONTROLS)) {
    revealSettingAnchor(control.anchor, true);
    act(() => { vi.advanceTimersByTime(50); });
    expect(document.activeElement?.closest(`[data-testid="${control.anchor}"]`), control.title).not.toBeNull();
  }
});

it('waits for a slow panel, and a newer request replaces the one still waiting', () => {
  revealSettingAnchor(NOTIFICATION_CONTROLS['sound-type'].anchor, true);
  vi.advanceTimersByTime(300);
  revealSettingAnchor(NOTIFICATION_CONTROLS['session-blocked'].anchor, true);
  renderPanel();
  act(() => { vi.advanceTimersByTime(200); });
  expect(document.activeElement?.closest('[data-testid]')?.getAttribute('data-testid'))
    .toBe(NOTIFICATION_CONTROLS['session-blocked'].anchor);
});
