import type { ExtensionPanelPromptSource, ExtensionWidgetPromptSource, McpAppPromptSource, PromptProvenance } from './types';

export function getExtensionWidgetPromptSource(value: unknown): ExtensionWidgetPromptSource | undefined {
  const source = value as Partial<ExtensionWidgetPromptSource> | null | undefined;
  if (source?.actor === 'extension' && source.origin === 'extension-widget' &&
      typeof source.extensionId === 'string' && typeof source.toolCallId === 'string') {
    return { actor: source.actor, origin: source.origin, extensionId: source.extensionId, toolCallId: source.toolCallId };
  }
  return undefined;
}

export function extensionWidgetPromptPrefix(extensionId: string): string {
  return `[Nimbalyst: Message from extension widget ${JSON.stringify(extensionId)}.]`;
}

export function attributeExtensionWidgetPrompt(text: string, provenance: unknown, separator = '\n'): string {
  const source = getExtensionWidgetPromptSource(provenance);
  return source ? `${extensionWidgetPromptPrefix(source.extensionId)}${separator}${text}` : text;
}

export function extensionWidgetSenderLabel(extensionId: string): string {
  return `From ${extensionId} widget`;
}

export function getExtensionPanelPromptSource(value: unknown): ExtensionPanelPromptSource | undefined {
  const source = value as Partial<ExtensionPanelPromptSource> | null | undefined;
  if (source?.actor === 'extension' && source.origin === 'extension-panel' &&
      typeof source.extensionId === 'string' && typeof source.panelId === 'string') {
    return { actor: source.actor, origin: source.origin, extensionId: source.extensionId, panelId: source.panelId };
  }
  return undefined;
}

export function extensionPanelPromptPrefix(extensionId: string, panelId: string): string {
  return `[Nimbalyst: Message from extension ${JSON.stringify(extensionId)} panel ${JSON.stringify(panelId)}.]`;
}

export function extensionPanelSenderLabel(extensionId: string): string {
  return `From ${extensionId} panel`;
}

export function attributeExtensionPrompt(text: string, provenance: unknown, separator = '\n'): string {
  const panel = getExtensionPanelPromptSource(provenance);
  return panel ? `${extensionPanelPromptPrefix(panel.extensionId, panel.panelId)}${separator}${text}`
    : attributeExtensionWidgetPrompt(text, provenance, separator);
}

export function getMcpAppPromptSource(value: unknown): McpAppPromptSource | undefined {
  const source = value as Partial<McpAppPromptSource> | null | undefined;
  if (source?.actor === 'mcp-app' && source.origin === 'mcp-app' &&
      typeof source.serverName === 'string' && typeof source.toolCallId === 'string') {
    return { actor: source.actor, origin: source.origin, serverName: source.serverName, toolCallId: source.toolCallId };
  }
  return undefined;
}

export function mcpAppPromptPrefix(serverName: string): string {
  return `[Nimbalyst: Message from MCP App ${JSON.stringify(serverName)}.]`;
}

export function mcpAppSenderLabel(serverName: string): string {
  return `From ${serverName} MCP App`;
}

export function attributeQueuedPrompt(text: string, provenance: unknown): string {
  const app = getMcpAppPromptSource(provenance);
  return app ? `${mcpAppPromptPrefix(app.serverName)}\n${text}` : attributeExtensionPrompt(text, provenance);
}

export interface AgentSessionPromptSource {
  sessionId: string;
  title?: string;
  /** Set only when the sender belongs to another project. */
  projectName?: string;
}

/** One line, and without the brackets that delimit a label. */
function labelText(value: unknown): string | undefined {
  return (typeof value === 'string' && value.replace(/[\r\n[\]]+/g, ' ').replace(/ {2,}/g, ' ').trim()) || undefined;
}

export function getAgentSessionPromptSource(value: unknown): AgentSessionPromptSource | undefined {
  const source = value as Partial<PromptProvenance> | null | undefined;
  if (source?.actor !== 'agent' || typeof source.originSessionId !== 'string' || !source.originSessionId) return undefined;
  const title = labelText(source.originSessionTitle);
  const projectName = labelText(source.originProjectName);
  return { sessionId: source.originSessionId, ...(title ? { title } : {}), ...(projectName ? { projectName } : {}) };
}

/**
 * How a session is named to the receiving model. The short id stays beside the
 * title so two sessions with the same name remain distinguishable.
 */
export function agentSessionAuthor(source: AgentSessionPromptSource): string {
  const shortId = source.sessionId.slice(0, 8);
  const session = source.title ? `${source.title} (${shortId})` : shortId;
  return `session: ${session}${source.projectName ? ` in project ${source.projectName}` : ''}`;
}

function agentSessionSenderLabel(source: AgentSessionPromptSource | undefined): string {
  if (!source) return 'From another session';
  const session = source.title ?? `session ${source.sessionId.slice(0, 8)}`;
  return `From ${session}${source.projectName ? ` in project ${source.projectName}` : ''}`;
}

/** Who sent a user-lane message, or undefined when it is the user's own. */
export function transcriptPromptSenderLabel(message: {
  promptActor?: string;
  agentSession?: AgentSessionPromptSource;
  extensionWidget?: { extensionId: string };
  extensionPanel?: { extensionId: string };
  mcpApp?: { serverName: string };
}): string | undefined {
  if (message.mcpApp) return mcpAppSenderLabel(message.mcpApp.serverName);
  if (message.extensionPanel) return extensionPanelSenderLabel(message.extensionPanel.extensionId);
  if (message.extensionWidget) return extensionWidgetSenderLabel(message.extensionWidget.extensionId);
  if (message.promptActor === 'agent') return agentSessionSenderLabel(message.agentSession);
  return undefined;
}
