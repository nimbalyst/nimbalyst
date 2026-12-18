import type { ExtensionWidgetPromptSource } from './types';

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
