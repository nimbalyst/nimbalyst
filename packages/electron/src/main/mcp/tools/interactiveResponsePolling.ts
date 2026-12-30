import { isClaudeCodeToolUseId } from "./interactivePromptFallback";

type InteractiveResponseMessage = {
  content: string;
  createdAt?: Date | string;
};

export function findFreshInteractiveResponse(
  messages: InteractiveResponseMessage[],
  options: {
    expectedType: string;
    idFields: readonly string[];
    acceptedIds: ReadonlySet<string>;
    notBefore: number;
    // NIM-1981: when set, accept the freshest row of expectedType regardless of
    // its ids. Used only when a single interactive prompt is pending for the
    // session, where the persisted response is unambiguously ours even though the
    // Codex tool-call ids don't line up. Ignored for a Claude Code waiter, whose
    // id is its card's own (see isClaudeCodeToolUseId).
    matchAnyId?: boolean;
    // Ids of every waiter registered for the session. A row naming one that is
    // not in acceptedIds answers another prompt, so matchAnyId skips it.
    knownPromptIds?: ReadonlySet<string>;
  },
): Record<string, unknown> | null {
  const matchAnyId = options.matchAnyId === true
    && ![...options.acceptedIds].some(isClaudeCodeToolUseId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const createdAt = message.createdAt instanceof Date
      ? message.createdAt.getTime()
      : typeof message.createdAt === "string"
        ? Date.parse(message.createdAt)
        : Number.NaN;
    if (!Number.isFinite(createdAt) || createdAt < options.notBefore) continue;

    try {
      const content = JSON.parse(message.content) as Record<string, unknown>;
      if (content.type !== options.expectedType) continue;
      const namesOneOf = (ids: ReadonlySet<string>) =>
        options.idFields.some((field) => {
          const value = content[field];
          return typeof value === "string" && ids.has(value);
        });
      if (namesOneOf(options.acceptedIds)) return content;
      if (matchAnyId && !(options.knownPromptIds && namesOneOf(options.knownPromptIds))) return content;
    } catch {
      // Non-JSON transcript rows are unrelated to interactive responses.
    }
  }
  return null;
}
