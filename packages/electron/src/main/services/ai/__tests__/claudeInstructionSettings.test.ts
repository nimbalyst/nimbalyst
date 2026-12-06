// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readClaudeInstructionPreferences, writeClaudeInstructionPreference } from '../claudeInstructionSettings';

const settings = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../../utils/store', () => ({
  getAppSetting: (key: string) => settings.get(key),
  setAppSetting: (key: string, value: unknown) => settings.set(key, value),
}));

describe('Claude instructions settings', () => {
  beforeEach(() => settings.clear());

  it('rejects stale saves and restores one provider without resetting the other', () => {
    const initial = { enabled: true };
    const custom = { enabled: true, customText: 'Be concise.\n\nKeep examples.' };
    const disabled = { ...custom, enabled: false };
    writeClaudeInstructionPreference('claude-code', custom, initial);
    writeClaudeInstructionPreference('claude-code-cli', disabled, initial);
    expect(() => writeClaudeInstructionPreference('claude-code', disabled, initial)).toThrow(/changed in another window/);
    expect(readClaudeInstructionPreferences()).toEqual({ 'claude-code': custom, 'claude-code-cli': disabled });
    writeClaudeInstructionPreference('claude-code', initial, custom);
    expect(readClaudeInstructionPreferences()).toEqual({ 'claude-code-cli': disabled });
  });

  it('loads older settings and rejects malformed writes without losing a saved preference', () => {
    settings.set('claudeInstructionPreferences', { 'claude-code': true, 'claude-code-cli': { enabled: false } });
    expect(readClaudeInstructionPreferences()).toEqual({ 'claude-code-cli': { enabled: false } });
    expect(() => writeClaudeInstructionPreference('claude-code-cli', { enabled: 'false' } as never, { enabled: false })).toThrow(/Invalid/);
    expect(readClaudeInstructionPreferences()['claude-code-cli']).toEqual({ enabled: false });
  });
});
