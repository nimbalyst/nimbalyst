/**
 * interactiveAnswerGuard -- does a stored provider row hold the user's answer
 * to an interactive prompt?
 *
 * Retention rewrites tool RESULTS, and for an interactive tool the result is
 * the user's own words: AskUserQuestion answers, a PromptForUserInput draft,
 * the reason they gave for rejecting a tool call. They have no other copy.
 * Every storage cleanup (`toolOutputRetention`, `outputRetention`) leaves such
 * a row whole.
 *
 * A claude-code tool_result row does not name its tool (the name is on the
 * separate tool_use row), so the row is judged by what it holds:
 *
 *   - Answer rows: `nimbalyst_tool_result`, `ask_user_question_response`,
 *     `request_user_input_response`.
 *   - A `tool_use_result` sidecar with `answers` or `questions` (the Claude
 *     SDK's AskUserQuestion; sync protects the same keys,
 *     `TOOL_USE_RESULT_PROTECTED_KEYS` in `syncContentTruncator`).
 *   - Result text the SDK writes around the user's words: "User has answered
 *     your question(s)..." and "The user doesn't want to proceed with this tool
 *     use..." (a rejection, which can quote the user's reason).
 *   - A result that parses as a JSON object with `answers` or `respondedBy`:
 *     what Nimbalyst's own AskUserQuestion and PromptForUserInput MCP tools
 *     return (`interactiveToolHandlers.ts`, `askUserQuestionHandler.ts`).
 *   - A codex-shaped item whose tool is interactive (`isInteractiveWidgetTool`,
 *     the rule sync's `isInteractiveSyncItem` uses), or whose result matches
 *     the above.
 *
 * Errs toward keeping: an ordinary JSON result that happens to have an
 * `answers` key is kept too. That costs some bytes, never a user's words.
 */
import { isInteractiveWidgetTool } from '../ai/server/interactivePromptTools';

const ANSWER_ROW_TYPES = new Set([
  'nimbalyst_tool_result',
  'ask_user_question_response',
  'request_user_input_response',
]);

const SIDECAR_ANSWER_KEYS = ['answers', 'questions'] as const;
const ANSWER_JSON_KEYS = ['answers', 'respondedBy'] as const;
const ANSWER_TEXT_PREFIXES = [
  'User has answered your question',
  "The user doesn't want to proceed with this tool use",
];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function hasAnyKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.some((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

function textCarriesAnswer(text: string): boolean {
  const t = text.trimStart();
  if (ANSWER_TEXT_PREFIXES.some((p) => t.startsWith(p))) return true;
  // Only parse a string that could be an answer object; token check first.
  if (!t.startsWith('{') || !(t.includes('"answers"') || t.includes('"respondedBy"'))) return false;
  try {
    const parsed: unknown = JSON.parse(t);
    return isPlainObject(parsed) && hasAnyKey(parsed, ANSWER_JSON_KEYS);
  } catch {
    return false;
  }
}

/** A tool result in any stored form: a string, a block array, or an object. */
function resultCarriesAnswer(value: unknown): boolean {
  if (typeof value === 'string') return textCarriesAnswer(value);
  if (Array.isArray(value)) {
    return value.some((b) => (typeof b === 'string' ? textCarriesAnswer(b)
      : isPlainObject(b) && typeof b.text === 'string' && textCarriesAnswer(b.text)));
  }
  if (isPlainObject(value)) {
    if (hasAnyKey(value, ANSWER_JSON_KEYS)) return true;
    return resultCarriesAnswer(value.content);
  }
  return false;
}

function itemIsInteractive(item: Record<string, unknown>): boolean {
  const name = item.tool ?? item.name;
  if (typeof name === 'string' && isInteractiveWidgetTool(name)) return true;
  return resultCarriesAnswer(item.result);
}

/** True when the parsed row holds an interactive prompt's answer. */
export function carriesInteractiveAnswer(chunk: unknown): boolean {
  if (!isPlainObject(chunk)) return false;
  if (typeof chunk.type === 'string' && ANSWER_ROW_TYPES.has(chunk.type)) return true;

  const tur = chunk.tool_use_result;
  if (isPlainObject(tur) ? hasAnyKey(tur, SIDECAR_ANSWER_KEYS) : resultCarriesAnswer(tur)) return true;

  const message = chunk.message;
  if (isPlainObject(message) && Array.isArray(message.content)) {
    for (const block of message.content as unknown[]) {
      if (isPlainObject(block) && block.type === 'tool_result' && resultCarriesAnswer(block.content)) return true;
    }
  }

  const params = chunk.params;
  const item = chunk.item ?? (isPlainObject(params) ? params.item : undefined);
  if (isPlainObject(item) && itemIsInteractive(item)) return true;

  return false;
}
