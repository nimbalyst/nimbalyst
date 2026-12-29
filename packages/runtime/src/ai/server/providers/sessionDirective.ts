import { getSessionClaudeInstructions, type ClaudeInstructionPreference } from '../../claudeInstructions';
import { AISessionsRepository } from '../../../storage/repositories/AISessionsRepository';

interface SessionPromptInputs {
  directive?: string;
  claudeInstructions?: ClaudeInstructionPreference;
  /** What Claude Code's first turn stated in the prompt. An empty `gitContext` is a saved "none". */
  claudePromptContext?: { gitContext: string; namedOutOfBand: boolean };
}

/**
 * Reads the prompt inputs saved on the session together, once per provider instance.
 *
 * The directive is part of the system prompt, which providers re-send at the
 * head of the prompt-cache prefix every turn (NIM-1988): a value that changed
 * mid-session would bust the whole cache. Directive-only callers freeze a
 * failed read to no directive. Claude's editable instructions must be known
 * before dispatch, so that path retries a failed read on the next turn.
 */
export class FrozenSessionDirectives {
  private readonly frozen = new Map<string, Promise<SessionPromptInputs>>();

  async get(sessionId?: string): Promise<string | undefined> {
    return this.read(sessionId).then((inputs) => inputs.directive, () => undefined);
  }

  /**
   * The Core instructions preference saved on the session, for providers
   * other than Claude (#2098). They share the Claude Agent preference, which
   * is what the Core settings panel edits by default. A failed read falls back
   * to the default text, as these providers did before the preference applied.
   */
  async getCoreInstructions(sessionId?: string): Promise<ClaudeInstructionPreference | undefined> {
    return this.read(sessionId).then((inputs) => inputs.claudeInstructions, () => undefined);
  }

  async getPromptInputs(sessionId?: string): Promise<SessionPromptInputs> {
    const inputs = this.read(sessionId);
    try {
      return await inputs;
    } catch (cause) {
      if (sessionId && this.frozen.get(sessionId) === inputs) this.frozen.delete(sessionId);
      throw new Error('Could not load the saved instructions for this Claude session. Retry your message.', { cause });
    }
  }

  private read(sessionId?: string): Promise<SessionPromptInputs> {
    if (!sessionId) return Promise.resolve({});
    let inputs = this.frozen.get(sessionId);
    if (!inputs) {
      inputs = Promise.resolve()
        .then(() => AISessionsRepository.get(sessionId))
        .then((session) => {
          const metadata = session?.metadata as Record<string, any> | undefined;
          const value = metadata?.sessionDirective;
          const context = metadata?.claudePromptContext;
          return {
            directive: typeof value === 'string' && value.trim() ? value : undefined,
            claudeInstructions: getSessionClaudeInstructions(session?.metadata, 'claude-code'),
            claudePromptContext: typeof context?.gitContext === 'string' && typeof context.namedOutOfBand === 'boolean'
              ? { gitContext: context.gitContext, namedOutOfBand: context.namedOutOfBand }
              : undefined,
          };
        });
      this.frozen.set(sessionId, inputs);
    }
    return inputs;
  }
}
