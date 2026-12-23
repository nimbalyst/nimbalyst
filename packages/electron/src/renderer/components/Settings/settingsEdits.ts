/**
 * The settings that can be changed without opening their page: on/off switches
 * and fixed choices that take effect at once. Each goes through the same setter
 * its page uses.
 *
 * Left out on purpose, so they always open on their page: keys, permissions and
 * commit approval, anything that asks for confirmation or needs a restart, and
 * limits that delete data.
 */
import { atom, type Getter, type Setter } from 'jotai';
import type { DictationEngineSetting } from '../../../shared/dictation';
import type { ChatSendKey } from '../UnifiedAI/chatSendKey';
import {
  advancedSettingsAtom,
  aiDebugSettingsAtom,
  externalEditorSettingsAtom,
  notificationSettingsAtom,
  setAdvancedSettingsAtom,
  setAIDebugSettingsAtom,
  setExternalEditorSettingsAtom,
  setNotificationSettingsAtom,
  type AdvancedSettings,
  type CompletionSoundType,
  type ExternalEditorType,
  type NotificationSettings,
} from '../../store/atoms/appSettings';
import { dictationSettingsAtom, setDictationSettingsAtom } from '../../store/atoms/dictation';
import {
  allowUnlimitedProjectsAtom,
  multiProjectModeAtom,
  restorePreviousProjectsAtom,
} from '../../store/atoms/openProjects';
import { settingAtom } from '../../store/atoms/settingAtomFamily';
import { setTrackerAutomationAtom, trackerAutomationAtom } from '../../store/atoms/trackerAutomationAtoms';
import type { SettingId } from './settingsControls';

export interface SettingOption<T extends string = string> {
  value: T;
  label: string;
}

const isMac = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

export const CHAT_SEND_KEY_OPTIONS: SettingOption<ChatSendKey>[] = [
  { value: 'enter', label: 'Enter (Shift+Enter for new line)' },
  { value: 'mod-enter', label: `${isMac ? 'Cmd' : 'Ctrl'}+Enter (Enter for new line)` },
];

export const EXTERNAL_EDITOR_OPTIONS: SettingOption<ExternalEditorType>[] = [
  { value: 'none', label: 'None' },
  { value: 'vscode', label: 'VS Code' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'webstorm', label: 'WebStorm' },
  { value: 'sublime', label: 'Sublime Text' },
  { value: 'vim', label: 'Vim (Terminal)' },
  { value: 'nvim', label: 'Neovim (Terminal)' },
  { value: 'custom', label: 'Custom...' },
];

export const BUSY_SEND_OPTIONS: SettingOption<'queue' | 'interrupt' | 'steer'>[] = [
  { value: 'queue', label: 'Queue for after the turn' },
  { value: 'interrupt', label: 'Interrupt and send' },
  { value: 'steer', label: 'Send into the running turn' },
];

export const CHILD_REPORTING_OPTIONS: SettingOption<'automatic' | 'manual'>[] = [
  { value: 'automatic', label: 'Automatic' },
  { value: 'manual', label: 'Manual' },
];

export const DICTATION_ENGINE_OPTIONS: SettingOption<DictationEngineSetting>[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'system', label: 'macOS dictation' },
  { value: 'on-device', label: 'On-device (macOS)' },
  { value: 'openai', label: 'OpenAI' },
];

/** Through main, not the atom: turning it off also cancels pending resumes. */
export const setUsageLimitAutoResume = (enabled: boolean): Promise<void> =>
  window.electronAPI.invoke('wakeup:set-usage-limit-auto-resume', enabled);

interface EditDefinition {
  options: (get: Getter) => readonly SettingOption[];
  value: (get: Getter) => string;
  apply: (set: Setter, value: string) => void | Promise<void>;
}

const ON_OFF: readonly SettingOption[] = [
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

const onOff = (
  read: (get: Getter) => boolean,
  write: (set: Setter, on: boolean) => void | Promise<void>,
): EditDefinition => ({
  options: () => ON_OFF,
  value: (get) => (read(get) ? 'on' : 'off'),
  apply: (set, value) => write(set, value === 'on'),
});

function choice<T extends string>(
  options: readonly SettingOption<T>[] | ((get: Getter) => readonly SettingOption<T>[]),
  read: (get: Getter) => T,
  write: (set: Setter, value: T) => void | Promise<void>,
): EditDefinition {
  const list = typeof options === 'function' ? options : () => options;
  return { options: list, value: read, apply: (set, value) => write(set, value as T) };
}

type BooleanKey<T> = { [K in keyof T]-?: T[K] extends boolean ? K : never }[keyof T];

const advanced = (key: BooleanKey<AdvancedSettings>) => onOff(
  (get) => get(advancedSettingsAtom)[key],
  (set, on) => set(setAdvancedSettingsAtom, { [key]: on }),
);
const notification = (key: BooleanKey<NotificationSettings>) => onOff(
  (get) => get(notificationSettingsAtom)[key],
  (set, on) => set(setNotificationSettingsAtom, { [key]: on }),
);
type SwitchKey = 'app.externalSessionFollowEnabled' | 'ai.showMcpSessionStatus'
  | 'ai.promptSuggestionsEnabled' | 'ai.chatShowMessageTimes';
const stored = (key: SwitchKey) => onOff(
  (get) => get(settingAtom(key)) as boolean,
  async (set, on) => { await set(settingAtom(key), on); },
);

const EDITS: Partial<Record<SettingId, EditDefinition>> = {
  'notifications.completion-sounds': notification('completionSoundEnabled'),
  'notifications.sound-type': choice<CompletionSoundType>(
    (get) => {
      const custom = get(notificationSettingsAtom).completionSoundCustomName;
      return [
        { value: 'chime', label: 'Chime' },
        { value: 'bell', label: 'Bell' },
        { value: 'pop', label: 'Pop' },
        // Without a chosen file, Custom plays nothing; the file is picked in Settings.
        ...(custom ? [{ value: 'custom' as const, label: `Custom (${custom})` }] : []),
      ];
    },
    (get) => get(notificationSettingsAtom).completionSoundType,
    (set, value) => set(setNotificationSettingsAtom, { completionSoundType: value }),
  ),
  'notifications.os': onOff(
    (get) => get(notificationSettingsAtom).osNotificationsEnabled,
    (set, on) => {
      set(setNotificationSettingsAtom, { osNotificationsEnabled: on });
      // Triggers the OS permission prompt, as turning it on in the panel does.
      if (on) void window.electronAPI?.invoke('notifications:show-test');
    },
  ),
  'notifications.when-focused': notification('notifyWhenFocused'),
  'notifications.session-blocked': notification('sessionBlockedNotificationsEnabled'),

  'dictation.enabled': onOff(
    (get) => get(dictationSettingsAtom).enabled,
    (set, enabled) => set(setDictationSettingsAtom, { enabled }),
  ),
  'dictation.engine': choice(
    DICTATION_ENGINE_OPTIONS,
    (get) => get(dictationSettingsAtom).engine,
    (set, engine) => set(setDictationSettingsAtom, { engine }),
  ),

  'agent-features.usage-limit-resume': onOff(
    (get) => get(settingAtom('ai.usageLimitAutoResumeEnabled')) as boolean,
    (_set, on) => setUsageLimitAutoResume(on),
  ),
  'agent-features.follow-external': stored('app.externalSessionFollowEnabled'),
  'agent-features.mcp-status': stored('ai.showMcpSessionStatus'),
  'agent-features.prompt-suggestions': stored('ai.promptSuggestionsEnabled'),
  'agent-features.message-times': stored('ai.chatShowMessageTimes'),
  'agent-features.busy-send': choice(
    BUSY_SEND_OPTIONS,
    (get) => get(settingAtom('ai.busySendBehavior')),
    async (set, value) => { await set(settingAtom('ai.busySendBehavior'), value); },
  ),
  'agent-features.child-reporting': choice(
    CHILD_REPORTING_OPTIONS,
    (get) => get(settingAtom('ai.childReportingMode')),
    async (set, value) => { await set(settingAtom('ai.childReportingMode'), value); },
  ),
  'agent-features.chat-tool-calls': onOff(
    (get) => get(aiDebugSettingsAtom).chatShowToolCalls,
    (set, chatShowToolCalls) => set(setAIDebugSettingsAtom, { chatShowToolCalls }),
  ),

  'advanced.unlimited-projects': onOff(
    (get) => get(allowUnlimitedProjectsAtom),
    async (set, on) => { await set(allowUnlimitedProjectsAtom, on); },
  ),
  'advanced.restore-projects': onOff(
    (get) => get(restorePreviousProjectsAtom),
    (set, on) => set(restorePreviousProjectsAtom, on),
  ),
  'advanced.usage-data': advanced('analyticsEnabled'),
  'advanced.spellcheck': advanced('spellcheckEnabled'),
  'advanced.chat-providers': advanced('showDirectChatProviders'),
  'advanced.feature-guides': advanced('walkthroughsEnabled'),
  'advanced.extension-dev-tools': advanced('extensionDevToolsEnabled'),
  'advanced.send-key': choice(
    CHAT_SEND_KEY_OPTIONS,
    (get) => get(advancedSettingsAtom).chatSendKey,
    (set, chatSendKey) => set(setAdvancedSettingsAtom, { chatSendKey }),
  ),
  'advanced.link-commits': onOff(
    (get) => get(trackerAutomationAtom).enabled,
    (set, enabled) => set(setTrackerAutomationAtom, { enabled }),
  ),
  'advanced.close-items': onOff(
    (get) => get(trackerAutomationAtom).autoCloseOnCommit,
    (set, autoCloseOnCommit) => set(setTrackerAutomationAtom, { autoCloseOnCommit }),
  ),
  'advanced.external-editor': choice(
    // Without a path, Custom opens nothing; the path is entered in Settings.
    (get) => EXTERNAL_EDITOR_OPTIONS.filter(({ value }) =>
      value !== 'custom' || Boolean(get(externalEditorSettingsAtom).customPath)),
    (get) => get(externalEditorSettingsAtom).editorType,
    (set, editorType) => set(setExternalEditorSettingsAtom, { editorType }),
  ),
};

export interface SettingEdit {
  options: readonly SettingOption[];
  /** The value in effect now. */
  value: string;
}

/** Current value and choices of every setting that can be changed in place. */
export const settingEditsAtom = atom((get) => Object.fromEntries(
  Object.entries(EDITS).map(([id, edit]) => [id, { options: edit.options(get), value: edit.value(get) }]),
) as Partial<Record<SettingId, SettingEdit>>);

/** Rejects when the change could not be saved. */
export const applySettingEditAtom = atom(null, async (_get, set, id: SettingId, value: string) => {
  await EDITS[id]?.apply(set, value);
});

/** On/off state of the switches other controls depend on. Missing means unknown here. */
export const settingSwitchesAtom = atom((get) => {
  const switches: Partial<Record<SettingId, boolean>> = { 'advanced.multi-project': get(multiProjectModeAtom) };
  for (const [id, { value }] of Object.entries(get(settingEditsAtom)) as Array<[SettingId, SettingEdit]>) {
    if (value === 'on' || value === 'off') switches[id] = value === 'on';
  }
  return switches;
});
