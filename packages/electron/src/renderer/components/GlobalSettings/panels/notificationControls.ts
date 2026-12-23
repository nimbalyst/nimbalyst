/**
 * The Notifications settings that can be found and changed from the command
 * palette. The panel renders the same titles, descriptions and anchors, so a
 * search result always names a control that exists on the page.
 */
import type { CompletionSoundType, NotificationSettings } from '../../../store/atoms/appSettings';

export type NotificationControlId =
  | 'completion-sounds'
  | 'sound-type'
  | 'os-notifications'
  | 'notify-when-focused'
  | 'session-blocked';

export interface NotificationControlOption {
  value: string;
  label: string;
}

export interface NotificationControl {
  title: string;
  description: string;
  /** Other words people search for. */
  aliases: readonly string[];
  /** data-testid of the control in the panel. */
  anchor: string;
  /** The on/off control that has to be on before this one is shown. */
  requires?: NotificationControlId;
  options: (settings: NotificationSettings) => readonly NotificationControlOption[];
  value: (settings: NotificationSettings) => string;
  update: (value: string) => Partial<NotificationSettings>;
  /** What the panel also does when the user makes this change. */
  afterChange?: (value: string) => void;
}

const ON_OFF: readonly NotificationControlOption[] = [
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

type BooleanSetting = {
  [K in keyof NotificationSettings]: NotificationSettings[K] extends boolean ? K : never
}[keyof NotificationSettings];

function onOff(key: BooleanSetting): Pick<NotificationControl, 'options' | 'value' | 'update'> {
  return {
    options: () => ON_OFF,
    value: (settings) => (settings[key] ? 'on' : 'off'),
    update: (value) => ({ [key]: value === 'on' }),
  };
}

export const NOTIFICATION_CONTROLS: Record<NotificationControlId, NotificationControl> = {
  'completion-sounds': {
    title: 'Completion Sounds',
    description: 'Play an audio notification when AI chat or agent completes a response.',
    aliases: ['sound', 'sounds', 'ding', 'mute', 'mute agent', 'silence', 'chime', 'audio', 'noise', 'beep'],
    anchor: 'notifications-completion-sounds',
    ...onOff('completionSoundEnabled'),
  },
  'sound-type': {
    title: 'Sound Type',
    description: 'Choose the sound to play when a response completes.',
    aliases: ['completion sound type', 'chime', 'bell', 'pop', 'custom sound'],
    anchor: 'notifications-sound-type',
    requires: 'completion-sounds',
    options: (settings) => [
      { value: 'chime', label: 'Chime' },
      { value: 'bell', label: 'Bell' },
      { value: 'pop', label: 'Pop' },
      // Without a chosen file, Custom plays nothing; the file is picked in Settings.
      ...(settings.completionSoundCustomName
        ? [{ value: 'custom', label: `Custom (${settings.completionSoundCustomName})` }]
        : []),
    ],
    value: (settings) => settings.completionSoundType,
    update: (value) => ({ completionSoundType: value as CompletionSoundType }),
  },
  'os-notifications': {
    title: 'OS Notifications',
    description: 'Native system notifications when AI completes a response. Respects Do Not Disturb.',
    aliases: ['notifications', 'system notifications', 'desktop notifications', 'banner', 'alerts'],
    anchor: 'notifications-os',
    ...onOff('osNotificationsEnabled'),
    // Triggers the OS permission prompt, as turning it on in the panel does.
    afterChange: (value) => {
      if (value === 'on') void window.electronAPI?.invoke('notifications:show-test');
    },
  },
  'notify-when-focused': {
    title: 'Notify Even When Focused',
    description: 'Show notifications even when the app is focused, unless viewing that session.',
    aliases: ['focused notifications', 'foreground notifications'],
    anchor: 'notifications-when-focused',
    requires: 'os-notifications',
    ...onOff('notifyWhenFocused'),
  },
  'session-blocked': {
    title: 'Notify When Session Needs Attention',
    description: 'Notify when a session is waiting for input (permissions, questions, plan reviews, commits).',
    aliases: ['blocked notifications', 'permission notifications', 'waiting for input'],
    anchor: 'notifications-session-blocked',
    ...onOff('sessionBlockedNotificationsEnabled'),
  },
};
