import React, { useState } from 'react';
import { useAtom } from 'jotai';
import { SettingsToggle } from '../SettingsToggle';
import {
  notificationSettingsAtom,
  setNotificationSettingsAtom,
  type CompletionSoundType,
} from '../../../store/atoms/appSettings';
import { NOTIFICATION_CONTROLS } from './notificationControls';
import { getSoundPlayer } from '../../../services/SoundPlayer';

function customSoundErrorMessage(error: string, maxBytes?: number): string {
  switch (error) {
    case 'too-large':
      return `That file is too large (max ${Math.round((maxBytes ?? 0) / 1024 / 1024)} MB).`;
    case 'invalid':
      return 'That file does not look like a supported audio file.';
    case 'copy-failed':
      return 'Could not save that file. Please try another.';
    case 'unreadable':
      return 'That file could not be read.';
    default:
      return 'Could not use that file.';
  }
}

/**
 * NotificationsPanel - Self-contained settings panel for notifications.
 *
 * This component subscribes directly to Jotai atoms instead of receiving props.
 * Changes are automatically persisted via the setter atom.
 */
export function NotificationsPanel() {
  const [settings] = useAtom(notificationSettingsAtom);
  const [, updateSettings] = useAtom(setNotificationSettingsAtom);
  const [isTestPlaying, setIsTestPlaying] = useState(false);
  const [notificationHelp, setNotificationHelp] = useState<string | null>(null);
  const [customSoundError, setCustomSoundError] = useState<string | null>(null);

  const { completionSoundEnabled, completionSoundType, completionSoundCustomName, completionSoundVolume, osNotificationsEnabled, notifyWhenFocused } = settings;

  // play-completion-sound is handled by store/listeners/soundListeners.ts.

  const handleTestSound = async () => {
    if (!window.electronAPI) return;

    setIsTestPlaying(true);
    try {
      // Pass the live volume so the test reflects the current slider position
      // immediately, without waiting for the debounced persist to land.
      await window.electronAPI.invoke('completion-sound:test', completionSoundType, completionSoundVolume);
    } catch (error) {
      console.error('Failed to test sound:', error);
    } finally {
      setTimeout(() => setIsTestPlaying(false), 500);
    }
  };

  const handleChooseCustomSound = async () => {
    if (!window.electronAPI) return;
    setCustomSoundError(null);
    try {
      const result = await window.electronAPI.invoke('completion-sound:choose-custom');
      if (!result) return; // user cancelled the dialog
      if (result.error) {
        setCustomSoundError(customSoundErrorMessage(result.error, result.maxBytes));
        return;
      }
      if (result.fileName) {
        // Confirm the file actually decodes before committing the selection.
        const decodable = await getSoundPlayer().validateCustomSound();
        if (!decodable) {
          await window.electronAPI.invoke('completion-sound:clear-custom');
          setCustomSoundError('That audio file could not be decoded. Please choose a different file.');
          return;
        }
        updateSettings({ completionSoundType: 'custom', completionSoundCustomName: result.fileName });
      }
    } catch (error) {
      console.error('Failed to choose custom sound:', error);
      setCustomSoundError('Could not use that file.');
    }
  };

  const handleClearCustomSound = async () => {
    if (!window.electronAPI) return;
    setCustomSoundError(null);
    try {
      await window.electronAPI.invoke('completion-sound:clear-custom');
      updateSettings({ completionSoundType: 'chime', completionSoundCustomName: null });
    } catch (error) {
      console.error('Failed to clear custom sound:', error);
    }
  };

  const handleTestNotification = async () => {
    if (!window.electronAPI) return;

    const result = await window.electronAPI.invoke('notifications:show-test');
    if (result?.success) {
      setNotificationHelp('A test notification was sent. If you do not see it, open your OS notification settings and allow Nimbalyst notifications.');
    } else {
      setNotificationHelp(result?.error || 'Failed to show a test notification.');
    }
  };

  const handleOpenNotificationSettings = async () => {
    if (!window.electronAPI) return;

    const result = await window.electronAPI.invoke('notifications:open-system-settings');
    if (!result?.success) {
      setNotificationHelp(result?.error || 'Failed to open system notification settings.');
    }
  };

  return (
    <div className="provider-panel flex flex-col">
      <div className="provider-panel-header mb-6 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-2 text-[var(--nim-text)]">Notifications</h3>
        <p className="provider-panel-description text-sm leading-relaxed text-[var(--nim-text-muted)]">
          Configure audio and visual notifications for AI interactions.
        </p>
      </div>

      <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0">
        <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">Completion Sounds</h4>
        <p className="text-sm leading-relaxed text-[var(--nim-text-muted)] mb-4">
          Play a sound when the AI or agent completes a turn and is ready for more input.
        </p>

        <SettingsToggle
          checked={completionSoundEnabled}
          onChange={(checked) => updateSettings({ completionSoundEnabled: checked })}
          name="Enable Completion Sounds"
          description={NOTIFICATION_CONTROLS['completion-sounds'].description}
          testId={NOTIFICATION_CONTROLS['completion-sounds'].anchor}
        />

        {completionSoundEnabled && (
          <div className="setting-item py-3 mt-4" data-testid={NOTIFICATION_CONTROLS['sound-type'].anchor}>
            <div className="setting-text flex flex-col gap-0.5">
              <span className="setting-name text-sm font-medium text-[var(--nim-text)]">{NOTIFICATION_CONTROLS['sound-type'].title}</span>
              <span className="setting-description text-xs leading-relaxed text-[var(--nim-text-muted)]">
                {NOTIFICATION_CONTROLS['sound-type'].description}
              </span>
            </div>
            <div className="mt-3 flex flex-col gap-2">
              {(['chime', 'bell', 'pop', 'custom'] as CompletionSoundType[]).map((sound) => (
                <label key={sound} className="setting-radio-label flex items-center gap-2 cursor-pointer text-sm text-[var(--nim-text)]">
                  <input
                    type="radio"
                    name="sound-type"
                    value={sound}
                    checked={completionSoundType === sound}
                    onChange={(e) => updateSettings({ completionSoundType: e.target.value as CompletionSoundType })}
                    className="setting-radio w-4 h-4 cursor-pointer shrink-0 accent-[var(--nim-primary)]"
                  />
                  <span className="capitalize">{sound}</span>
                </label>
              ))}
            </div>

            {completionSoundType === 'custom' && (
              <div className="completion-sound-custom mt-3 flex flex-col gap-2">
                <span className="text-xs leading-relaxed text-[var(--nim-text-muted)]">
                  {completionSoundCustomName
                    ? `Selected: ${completionSoundCustomName}`
                    : 'No custom sound selected yet.'}
                </span>
                <div className="flex flex-wrap gap-2">
                  <button onClick={handleChooseCustomSound} className="nim-btn-secondary text-sm">
                    {completionSoundCustomName ? 'Change File...' : 'Choose File...'}
                  </button>
                  {completionSoundCustomName && (
                    <button onClick={handleClearCustomSound} className="nim-btn-secondary text-sm">
                      Remove
                    </button>
                  )}
                </div>
                <span className="text-xs leading-relaxed text-[var(--nim-text-muted)]">
                  Supports MP3, WAV, OGG, M4A, AAC, and FLAC.
                </span>
                {customSoundError && (
                  <span className="completion-sound-custom-error text-xs leading-relaxed text-[var(--nim-error)]">
                    {customSoundError}
                  </span>
                )}
              </div>
            )}

            <div className="setting-text flex flex-col gap-0.5 mt-4">
              <div className="flex items-center justify-between">
                <span className="setting-name text-sm font-medium text-[var(--nim-text)]">Volume</span>
                <span className="setting-value text-xs font-medium tabular-nums text-[var(--nim-text-muted)]">
                  {completionSoundVolume}%
                </span>
              </div>
              <span className="setting-description text-xs leading-relaxed text-[var(--nim-text-muted)]">
                Playback volume as a percentage of your system volume.
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={completionSoundVolume}
              onChange={(e) => updateSettings({ completionSoundVolume: Number(e.target.value) })}
              aria-label="Completion sound volume"
              className="w-full mt-2 cursor-pointer accent-[var(--nim-primary)]"
            />

            <button
              onClick={handleTestSound}
              disabled={isTestPlaying || (completionSoundType === 'custom' && !completionSoundCustomName)}
              className="nim-btn-secondary text-sm mt-3"
            >
              {isTestPlaying ? 'Playing...' : 'Test Sound'}
            </button>
          </div>
        )}
      </div>

      <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0">
        <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">OS Notifications</h4>
        <p className="text-sm leading-relaxed text-[var(--nim-text-muted)] mb-4">
          Show system notifications when AI responses complete while the app is in the background.
        </p>

        <SettingsToggle
          checked={osNotificationsEnabled}
          onChange={(checked) => {
            updateSettings({ osNotificationsEnabled: checked });
            if (checked) {
              void handleTestNotification();
            } else {
              setNotificationHelp(null);
            }
          }}
          name="Enable OS Notifications"
          description={NOTIFICATION_CONTROLS['os-notifications'].description}
          testId={NOTIFICATION_CONTROLS['os-notifications'].anchor}
        />

        {osNotificationsEnabled && (
          <>
            <SettingsToggle
              checked={notifyWhenFocused}
              onChange={(checked) => updateSettings({ notifyWhenFocused: checked })}
              name={NOTIFICATION_CONTROLS['notify-when-focused'].title}
              description={NOTIFICATION_CONTROLS['notify-when-focused'].description}
              testId={NOTIFICATION_CONTROLS['notify-when-focused'].anchor}
            />

            <div className="setting-item py-3">
              <div className="setting-text flex flex-col gap-2">
                <span className="setting-description text-xs leading-relaxed text-[var(--nim-text-muted)]">
                  Electron does not expose a reliable cross-platform notification permission state here.
                  Use a test notification to trigger the OS prompt or verify delivery.
                </span>
                <div className="flex flex-wrap gap-2">
                  <button onClick={handleTestNotification} className="nim-btn-secondary text-sm">
                    Send Test Notification
                  </button>
                  <button onClick={handleOpenNotificationSettings} className="nim-btn-secondary text-sm">
                    Open System Notification Settings
                  </button>
                </div>
                {notificationHelp && (
                  <span className="text-xs leading-relaxed text-[var(--nim-text-muted)]">{notificationHelp}</span>
                )}
              </div>
            </div>
          </>
        )}
      </div>

      <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0">
        <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">Session Blocked Notifications</h4>
        <p className="text-sm leading-relaxed text-[var(--nim-text-muted)] mb-4">
          Show system notifications when an AI session needs your input.
        </p>

        <SettingsToggle
          checked={settings.sessionBlockedNotificationsEnabled}
          onChange={(checked) => updateSettings({ sessionBlockedNotificationsEnabled: checked })}
          name={NOTIFICATION_CONTROLS['session-blocked'].title}
          description={NOTIFICATION_CONTROLS['session-blocked'].description}
          testId={NOTIFICATION_CONTROLS['session-blocked'].anchor}
        />
      </div>
    </div>
  );
}
