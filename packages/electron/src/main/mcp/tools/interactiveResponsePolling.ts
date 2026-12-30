import { isClaudeCodeToolUseId, namesKnownPrompt, type KnownPrompts } from "./interactivePromptFallback";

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
    // Every waiter registered for the session. A row naming one that is not in
    // acceptedIds answers another prompt, so matchAnyId skips it.
    knownPromptIds?: KnownPrompts;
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
      const ids = options.idFields
        .map((field) => content[field])
        .filter((id): id is string => typeof id === "string");
      if (ids.some((id) => options.acceptedIds.has(id))) return content;
      if (matchAnyId && !(options.knownPromptIds && namesKnownPrompt(options.knownPromptIds, ids))) return content;
    } catch {
      // Non-JSON transcript rows are unrelated to interactive responses.
    }
  }
  return null;
}
