import { safeHandle } from '../utils/ipcRegistry';
import { RUN_SHEET_CHANNELS, type RunSheetResolveRequest } from '../../shared/runSheet';
import { resolveRunSheet } from '../services/runSheet/runSheetService';

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`${name} is required`);
  return value;
}

export function registerRunSheetHandlers(): void {
  safeHandle(RUN_SHEET_CHANNELS.resolve, async (_event, request: RunSheetResolveRequest) => {
    const workspacePath = requireString(request?.workspacePath, 'workspacePath');
    const sessionId = requireString(request?.sessionId, 'sessionId');
    return resolveRunSheet(sessionId, workspacePath);
  });
}
