export type ClaudeInstructionProvider = 'claude-code' | 'claude-code-cli';

export interface ClaudeInstructionPreference {
  enabled: boolean;
  customText?: string;
}

export type ClaudeInstructionPreferences = Partial<Record<ClaudeInstructionProvider, ClaudeInstructionPreference>>;

export interface ClaudeInstructionPreview {
  preference: ClaudeInstructionPreference;
  defaultText: string;
}

export function isClaudeInstructionProvider(value: unknown): value is ClaudeInstructionProvider {
  return value === 'claude-code' || value === 'claude-code-cli';
}

export function isClaudeInstructionPreference(value: unknown): value is ClaudeInstructionPreference {
  return typeof value === 'object' && value !== null && 'enabled' in value && typeof value.enabled === 'boolean'
    && (!('customText' in value) || value.customText === undefined || typeof value.customText === 'string');
}

export function getSessionClaudeInstructions(metadata: unknown, provider: ClaudeInstructionProvider): ClaudeInstructionPreference {
  if (metadata && typeof metadata === 'object' && 'claudeInstructionPreferences' in metadata) {
    const preferences = metadata.claudeInstructionPreferences;
    if (preferences && typeof preferences === 'object') {
      const pref = (preferences as ClaudeInstructionPreferences)[provider];
      if (isClaudeInstructionPreference(pref)) return pref;
    }
  }
  return { enabled: true };
}
