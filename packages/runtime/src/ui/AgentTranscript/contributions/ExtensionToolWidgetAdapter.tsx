import type { ComponentType } from 'react';
import { useContext, useEffect, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { ExtensionToolWidgetHost, ExtensionToolWidgetProps } from '@nimbalyst/extension-sdk';
import { interactiveWidgetHostAtom } from '../../../store/atoms/interactiveWidgetHost';
import { getCodexToolLookupAliases } from '../../../ai/server/toolLookupIds';
import { codexExtensionToolTurnAlias, extensionToolWaitAlias } from '../../../ai/server/transcript/parsers/extensionToolRows';
import type { CustomToolWidgetComponent, CustomToolWidgetProps } from '../components/CustomToolWidgets';
import { ExtensionToolWidgetContext, getExtensionToolIpc, useExtensionToolResponse } from './ExtensionToolWidgetContext';

export function adaptExtensionToolWidget(
  Widget: ComponentType<ExtensionToolWidgetProps>,
  extensionId?: string,
): CustomToolWidgetComponent {
  // This component is inside the card error boundary. A throw from the
  // extension widget leaves the host fallback eligible to mount.
  function MountedAnswerWidget({ waitId, props }: { waitId?: string; props: ExtensionToolWidgetProps }) {
    const register = useContext(ExtensionToolWidgetContext)?.registerAnswerWidget;
    useEffect(() => waitId ? register?.(waitId) : undefined, [register, waitId]);
    return <Widget {...props} />;
  }

  function ExtensionToolWidget({
    message, sessionId, workspacePath, isExpanded, onToggle, fallback, supersededToolCall, onOpenFile,
  }: CustomToolWidgetProps) {
    const sessionHost = useAtomValue(interactiveWidgetHostAtom(sessionId));
    const context = useContext(ExtensionToolWidgetContext);
    const call = message.toolCall;
    const interaction = call?.extensionInteraction;
    const identity = interaction?.identity;
    const providerId = call?.providerToolCallId;
    const matchingInteraction = identity && identity.extensionId === extensionId && identity.toolName === call?.toolName &&
      !!providerId && (providerId === extensionToolWaitAlias(identity.waitId) || getCodexToolLookupAliases(providerId).includes(identity.callId) ||
        (identity.codexTurnId && providerId === codexExtensionToolTurnAlias(identity.callId, identity.codexTurnId)));
    const callId = matchingInteraction ? identity.callId : call?.providerToolCallId ?? String(message.id);
    const dispatchName = call?.toolName.match(/^mcp__.+?__(.*)$/)?.[1];
    const backendNames = context?.backendDispatchNames;
    const withhold = backendNames === null || (dispatchName !== undefined && backendNames?.has(dispatchName));
    const start = context?.turnStartSequence;
    const waiting = !!(matchingInteraction && call.status === 'running' && !interaction.answer && !supersededToolCall &&
      !message.inheritedFrom && context?.sessionId === sessionId && !withhold);
    const responseHost = useExtensionToolResponse(sessionId, waiting ? identity : undefined, context?.ownershipRevision);
    const running = context?.ownsWindow === true && call?.status === 'running' && !supersededToolCall &&
      !message.inheritedFrom && context?.sessionId === sessionId &&
      start !== undefined && message.sequence > start;
    const isLive = interaction ? !!responseHost : running;
    const { messageId, ordinal } = call?.rawReference ?? {};

    const host = useMemo<ExtensionToolWidgetHost>(() => ({
      ...responseHost,
      async sendMessage(text) {
        const ipc = getExtensionToolIpc();
        if (!ipc || !extensionId || !workspacePath || messageId === undefined || ordinal === undefined) {
          throw new Error('This widget has no desktop tool call to send from.');
        }
        return await ipc.invoke('ai:queueExtensionWidgetMessage', sessionId, {
          rawReference: { messageId, ordinal }, extensionId, workspacePath,
        }, text) as { queuedPromptId: string };
      },
      openFile(path) {
        if (onOpenFile) {
          onOpenFile(path);
        } else {
          void sessionHost?.openFile(path).catch(error => {
            console.error('[ExtensionToolWidget] Failed to open file:', error);
          });
        }
      },
    }), [onOpenFile, sessionHost, responseHost, sessionId, workspacePath, extensionId, messageId, ordinal]);
    if (!call) return null;
    if (withhold || (interaction && !matchingInteraction)) return fallback;

    const props: ExtensionToolWidgetProps = {
        toolCall: {
          id: callId,
          arguments: call.arguments ?? {},
          status: interaction?.answer?.status === 'cancelled' ? 'cancelled' :
            interaction && !interaction.answer && call.status === 'running' ? 'awaiting-input' : call.status,
          ...(interaction && { presented: interaction.presented }),
          result: call.result,
          isError: call.isError,
        },
        sessionId, workspacePath, isLive, isExpanded, onToggle, host,
    };
    return <MountedAnswerWidget waitId={responseHost ? identity?.waitId : undefined} props={props} />;
  }
  return ExtensionToolWidget;
}
