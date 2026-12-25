// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import { externalEditorSettingsAtom, notificationSettingsAtom } from '../../../store/atoms/appSettings';
import { requiredSetting, SETTING_IDS, SETTINGS_CONTROLS, type SettingId } from '../settingsControls';
import { applySettingEditAtom, settingEditsAtom, settingSwitchesAtom } from '../settingsEdits';

const invoke = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('window', { electronAPI: { invoke } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const AUTO_RESUME = 'agent-features.usage-limit-resume';
const editable = Object.keys(createStore().get(settingEditsAtom)) as SettingId[];
const values = (store: ReturnType<typeof createStore>) =>
  Object.fromEntries(Object.entries(store.get(settingEditsAtom)).map(([id, edit]) => [id, edit.value]));

it.each(editable.filter((id) => id !== AUTO_RESUME))('%s takes each of its choices and changes nothing else', async (id) => {
  const store = createStore();
  const before = values(store);
  for (const { value } of store.get(settingEditsAtom)[id]!.options) {
    await store.set(applySettingEditAtom, id, value);
    expect(values(store)).toEqual({ ...before, [id]: value });
  }
});

it('sends auto-resume through main, which cancels pending resumes, and reports a failure', async () => {
  const store = createStore();
  await store.set(applySettingEditAtom, AUTO_RESUME, 'off');
  expect(invoke).toHaveBeenCalledWith('wakeup:set-usage-limit-auto-resume', false);
  invoke.mockRejectedValueOnce(new Error('disk full'));
  await expect(store.set(applySettingEditAtom, AUTO_RESUME, 'on')).rejects.toThrow('disk full');
});

it('offers Custom only once there is something for it to use', () => {
  const store = createStore();
  const choices = (id: SettingId) => store.get(settingEditsAtom)[id]!.options.map(({ value }) => value);
  expect(choices('notifications.sound-type')).not.toContain('custom');
  expect(choices('advanced.external-editor')).not.toContain('custom');
  store.set(notificationSettingsAtom, (prev) => ({ ...prev, completionSoundCustomName: 'gong.wav' }));
  store.set(externalEditorSettingsAtom, (prev) => ({ ...prev, customPath: '/usr/local/bin/ed' }));
  expect(choices('notifications.sound-type')).toContain('custom');
  expect(choices('advanced.external-editor')).toContain('custom');
});

it('knows the state of the switch behind every setting that can be changed in place', () => {
  const switches = createStore().get(settingSwitchesAtom);
  const unknown = editable.filter((id) => requiredSetting(id) && switches[requiredSetting(id)!] === undefined);
  expect(unknown).toEqual([]);
  // `requires` is a plain string in the catalog, so check it names a setting.
  expect(SETTING_IDS.filter((id) => requiredSetting(id) && !SETTINGS_CONTROLS[requiredSetting(id)!])).toEqual([]);
});
