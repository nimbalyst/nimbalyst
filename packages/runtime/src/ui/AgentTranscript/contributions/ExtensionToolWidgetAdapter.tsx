import type { ComponentType } from 'react';
import { useContext, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { ExtensionToolWidgetHost, ExtensionToolWidgetProps } from '@nimbalyst/extension-sdk';
import { interactiveWidgetHostAtom } from '../../../store/atoms/interactiveWidgetHost';
import type { CustomToolWidgetComponent, CustomToolWidgetProps } from '../components/CustomToolWidgets';
import { ExtensionToolWidgetContext } from './ExtensionToolWidgetContext';

export function adaptExtensionToolWidget(
  Widget: ComponentType<ExtensionToolWidgetProps>,
): CustomToolWidgetComponent {
  function ExtensionToolWidget({
    message, sessionId, workspacePath, isExpanded, onToggle, fallback, supersededToolCall, onOpenFile,
  }: CustomToolWidgetProps) {
    const sessionHost = useAtomValue(interactiveWidgetHostAtom(sessionId));
    const context = useContext(ExtensionToolWidgetContext);
    const call = message.toolCall;
    const callId = call?.providerToolCallId ?? String(message.id);
    const dispatchName = call?.toolName.match(/^mcp__.+?__(.*)$/)?.[1];
    const backendNames = context?.backendDispatchNames;
    const withhold = backendNames === null || (dispatchName !== undefined && backendNames?.has(dispatchName));
    const start = context?.turnStartSequence;
    const isLive = context?.ownsWindow === true && call?.status === 'running' && !supersededToolCall &&
      !message.inheritedFrom && context?.sessionId === sessionId &&
      start !== undefined && message.sequence > start;

    const host = useMemo<ExtensionToolWidgetHost>(() => ({
      async sendMessage() {
        throw new Error('Extension widget sendMessage is not available yet');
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
    }), [onOpenFile, sessionHost]);
    if (!call) return null;
    if (withhold) return fallback;

    return (
      <Widget
        toolCall={{
          id: callId,
          arguments: call.arguments ?? {},
          status: call.status,
          result: call.result,
          isError: call.isError,
        }}
        sessionId={sessionId}
        workspacePath={workspacePath}
        isLive={isLive}
        isExpanded={isExpanded}
        onToggle={onToggle}
        host={host}
      />
    );
  }
  return ExtensionToolWidget;
}
