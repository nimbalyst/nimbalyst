import type { CreateElicitationRequest, CreateElicitationResponse, EnumOption } from '@agentclientprotocol/sdk';
import type { GrokAskUserQuestionHandler } from '../../protocols/GrokACPProtocol';

export async function presentAgyQuestion(
  request: CreateElicitationRequest,
  hostSessionId: string,
  signal: AbortSignal | undefined,
  present: GrokAskUserQuestionHandler,
): Promise<CreateElicitationResponse> {
  if (request.mode !== 'form' || !('sessionId' in request) || !request.toolCallId) {
    throw new Error('Expected a session-scoped Gemini question form');
  }
  const properties = request.requestedSchema.properties ?? {};
  const fields = [];
  for (const [key, field] of Object.entries(properties)) {
    if (key.endsWith('_other') && properties[key.slice(0, -6)] && field.type === 'string') continue;
    let options: EnumOption[] | null | undefined;
    if (field.type === 'string') options = field.oneOf;
    if (field.type === 'array' && 'anyOf' in field.items) options = field.items.anyOf;
    if (!field.title || !options?.length) throw new Error('Unsupported Gemini question form');
    const multiSelect = field.type === 'array';
    // The widget serializes multiple selections with ", ". Keep ambiguous choices
    // identifiable by putting their full text in the option description.
    const numbered = new Set(options.map(option => option.title)).size < options.length
      || (multiSelect && options.some(option => option.title.includes(', ')));
    const choices = options.map((option, index) => ({
      value: option.const,
      widget: numbered ? { label: String(index + 1), description: option.title } : { label: option.title },
    }));
    fields.push({ key, title: field.title, multiSelect, choices });
  }
  if (!fields.length || new Set(fields.map(field => field.title)).size !== fields.length) {
    throw new Error('Expected distinct Gemini questions');
  }
  const result = await present({
    sessionId: request.sessionId, nimbalystSessionId: hostSessionId, toolCallId: request.toolCallId, signal,
    questions: fields.map(field => ({
      question: field.title, multiSelect: field.multiSelect,
      options: field.choices.map(choice => choice.widget),
    })),
  });
  if (result.outcome !== 'accepted' || signal?.aborted) return { action: 'cancel' };
  const content: Record<string, string | string[]> = {};
  for (const field of fields) {
    const answer = result.answers[field.title];
    if (!answer?.length) return { action: 'cancel' };
    const values = Array.isArray(answer) ? answer : [answer];
    const selected: string[] = [];
    const other: string[] = [];
    for (const value of values) {
      const option = field.choices.find(choice => choice.widget.label === value);
      if (option) selected.push(option.value);
      else other.push(value);
    }
    if (selected.length) content[field.key] = field.multiSelect ? selected : selected[0];
    if (other.length) {
      if (!properties[field.key + '_other']) return { action: 'decline' };
      content[field.key + '_other'] = other.join(', ');
    }
  }
  return { action: 'accept', content };
}
