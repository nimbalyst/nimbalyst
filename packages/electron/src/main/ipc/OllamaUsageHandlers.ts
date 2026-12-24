import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { DEFAULT_OLLAMA_USAGE_SETTINGS, isOllamaCloudEndpoint } from '../../shared/ollamaAccountUsage';
import { createOllamaUsageService } from '../services/OllamaUsageService';
import { safeHandle } from '../utils/ipcRegistry';
import { getWorkspaceStateField, updateWorkspaceState } from '../utils/store';
import { getWindowIdForWindow, resolveActiveWorkspacePathForWindowId } from '../window/windowState';
import { getOpenAICompatibleEndpointStore, notifyOllamaUsageSettingsChanged } from './OpenAICompatibleHandlers';

export function activeOllamaWorkspace(event: IpcMainInvokeEvent): string | undefined {
  return resolveActiveWorkspacePathForWindowId(getWindowIdForWindow(BrowserWindow.fromWebContents(event.sender)));
}

export const ollamaUsage = createOllamaUsageService(
  workspace => getWorkspaceStateField(workspace, 'ollamaCloudUsage'),
  endpointId => getOpenAICompatibleEndpointStore().resolve(
    endpointId, endpoint => isOllamaCloudEndpoint(endpoint.baseUrl),
  )?.apiKey,
);

export function registerOllamaUsageSettingsHandlers(): void {
  safeHandle('ollama-usage:get-settings', (event, requestedWorkspace: unknown) => {
    const workspace = activeOllamaWorkspace(event);
    if (!workspace || workspace !== requestedWorkspace) return null;
    return getWorkspaceStateField(workspace, 'ollamaCloudUsage') ?? DEFAULT_OLLAMA_USAGE_SETTINGS;
  });
  safeHandle('ollama-usage:set-settings', (event, requestedWorkspace: unknown, input: unknown) => {
    const workspace = activeOllamaWorkspace(event);
    if (!workspace || workspace !== requestedWorkspace || !input || typeof input !== 'object'
      || !('enabled' in input) || typeof input.enabled !== 'boolean'
      || !('endpointId' in input)
      || (input.endpointId !== null && (typeof input.endpointId !== 'string' || input.endpointId.length > 128))) {
      return false;
    }
    const { enabled, endpointId } = input;
    updateWorkspaceState(workspace, state => { state.ollamaCloudUsage = { enabled, endpointId }; });
    notifyOllamaUsageSettingsChanged();
    return true;
  });
}
