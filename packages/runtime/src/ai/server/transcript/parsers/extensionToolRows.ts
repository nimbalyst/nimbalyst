import type { RawMessage } from '../TranscriptTransformer';
import type { CanonicalEventDescriptor } from './IRawMessageParser';

export const EXTENSION_TOOL_PRESENTED_SOURCE = 'extension-tool-presented';
export const EXTENSION_TOOL_RESPONSE_SOURCE = 'extension-tool-response';

export type ExtensionToolJson = null | boolean | number | string | ExtensionToolJson[] | { [key: string]: ExtensionToolJson };

export interface ExtensionToolCallIdentity {
  version: 1;
  callId: string;
  waitId: string;
  extensionId: string;
  toolName: string;
  codexTurnId?: string;
  codexEditGroupId?: string;
}

export const CODEX_EXTENSION_TURN_ALIAS_PREFIX = 'extension-codex-turn:';

export function codexExtensionToolTurnAlias(callId: string, turnId: string): string {
  return `${CODEX_EXTENSION_TURN_ALIAS_PREFIX}${JSON.stringify([turnId, callId])}`;
}

export const CODEX_UNBOUND_EXTENSION_HOST_ALIAS_PREFIX = 'extension-codex-unbound:';

export function codexUnboundExtensionHostAlias(callId: string, toolName: string): string {
  return `${CODEX_UNBOUND_EXTENSION_HOST_ALIAS_PREFIX}${JSON.stringify([callId, toolName])}`;
}

export function codexExtensionHostAlias(callId: string, toolName: string): string {
  return `extension-codex-host:${JSON.stringify([callId, toolName])}`;
}

export function extensionToolWaitAlias(waitId: string): string {
  return `extension-wait:${waitId}`;
}

export function extensionToolCallAliases(identity: ExtensionToolCallIdentity): string[] {
  return [
    extensionToolWaitAlias(identity.waitId),
    ...(identity.codexEditGroupId ? [identity.codexEditGroupId] : []),
    ...(identity.codexTurnId ? [codexExtensionToolTurnAlias(identity.callId, identity.codexTurnId)] : []),
  ];
}

export interface ExtensionToolPresented extends ExtensionToolCallIdentity {
  type: 'extension_tool_presented';
  arguments: Record<string, ExtensionToolJson>;
  presented: ExtensionToolJson;
}

export type ExtensionToolAnswer =
  | { status: 'submitted'; value: ExtensionToolJson }
  | { status: 'cancelled'; reason?: string };

export type ExtensionToolResponse = ExtensionToolCallIdentity & { type: 'extension_tool_response' } & ExtensionToolAnswer;

export interface ExtensionToolInteraction {
  identity: ExtensionToolCallIdentity;
  presented: ExtensionToolJson;
  answer?: ExtensionToolAnswer;
}

export function readExtensionToolRow(value: unknown): ExtensionToolPresented | ExtensionToolResponse | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || ![row.callId, row.waitId, row.extensionId, row.toolName].every(
    field => typeof field === 'string' && field.length > 0,
  )) return undefined;
  if ([row.codexTurnId, row.codexEditGroupId].some(field => field !== undefined && typeof field !== 'string')) return undefined;
  if (row.type === 'extension_tool_presented' && row.arguments && typeof row.arguments === 'object' &&
    !Array.isArray(row.arguments) && Object.hasOwn(row, 'presented')) return row as unknown as ExtensionToolPresented;
  if (row.type === 'extension_tool_response' && (
    (row.status === 'submitted' && Object.hasOwn(row, 'value')) ||
    (row.status === 'cancelled' && (row.reason === undefined || typeof row.reason === 'string'))
  )) return row as unknown as ExtensionToolResponse;
  return undefined;
}

/** undefined denotes a provider row. Invalid host rows are consumed without projection. */
export function parseExtensionToolRow(msg: RawMessage): CanonicalEventDescriptor[] | undefined {
  if (msg.source !== EXTENSION_TOOL_PRESENTED_SOURCE && msg.source !== EXTENSION_TOOL_RESPONSE_SOURCE) return undefined;
  if (msg.hidden || msg.direction !== 'output') return [];
  try {
    const row = readExtensionToolRow(JSON.parse(msg.content));
    if (!row || (row.type === 'extension_tool_presented') !== (msg.source === EXTENSION_TOOL_PRESENTED_SOURCE)) return [];
    return [{ type: 'extension_tool_interaction', row, createdAt: msg.createdAt }];
  } catch {
    return [];
  }
}

export function extensionToolAnswerText(answer: ExtensionToolAnswer): string {
  return JSON.stringify(answer.status === 'submitted' ? answer.value : {
    cancelled: true,
    ...(answer.reason !== undefined ? { reason: answer.reason } : {}),
  });
}
