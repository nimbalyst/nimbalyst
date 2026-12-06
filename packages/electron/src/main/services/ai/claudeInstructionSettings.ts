import {
  isClaudeInstructionPreference,
  isClaudeInstructionProvider,
  type ClaudeInstructionPreference,
  type ClaudeInstructionPreferences,
  type ClaudeInstructionProvider,
} from '@nimbalyst/runtime/ai/claudeInstructions';
import { getAppSetting, setAppSetting } from '../../utils/store';

const settingKey = 'claudeInstructionPreferences';

export function readClaudeInstructionPreferences(): ClaudeInstructionPreferences {
  const stored = getAppSetting<ClaudeInstructionPreferences>(settingKey);
  const preferences: ClaudeInstructionPreferences = {};
  for (const provider of ['claude-code', 'claude-code-cli'] as const) {
    const value = stored?.[provider];
    if (isClaudeInstructionPreference(value)) preferences[provider] = value;
  }
  return preferences;
}

export function writeClaudeInstructionPreference(
  provider: ClaudeInstructionProvider,
  next: ClaudeInstructionPreference,
  expected: ClaudeInstructionPreference,
): void {
  if (!isClaudeInstructionProvider(provider) || !isClaudeInstructionPreference(next) || !isClaudeInstructionPreference(expected)) {
    throw new Error('Invalid Claude instruction preference.');
  }
  const preferences = readClaudeInstructionPreferences();
  const current = preferences[provider] ?? { enabled: true };
  if (current.enabled !== expected.enabled || current.customText !== expected.customText) {
    throw new Error('These instructions changed in another window. Reload the saved instructions before saving.');
  }
  if (next.enabled && next.customText === undefined) {
    delete preferences[provider];
  } else {
    preferences[provider] = next.customText === undefined ? { enabled: next.enabled } : { enabled: next.enabled, customText: next.customText };
  }
  setAppSetting(settingKey, preferences);
}
