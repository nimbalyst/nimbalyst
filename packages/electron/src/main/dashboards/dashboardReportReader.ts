/**
 * Production dependencies for dashboard access: the built-in Dashboards
 * extension's backend reads report files, a native dialog chooses them, and
 * grants live in this installation's app data.
 */
import { BrowserWindow, app, dialog, type WebContents } from 'electron';
import { join } from 'node:path';
import { DASHBOARDS_EXTENSION_ID } from '@nimbalyst/runtime/utils/dashboardFiles';
import { getPrivilegedExtensionHost } from '../extensions/PrivilegedExtensionHost';
import { isBuiltinExtensionPath } from '../extensions/builtinExtensionsDirectory';
import { resolveExtensionBackendModules } from '../ipc/ExtensionHandlers';
import { getExtensionEnabled, onExtensionSettingsChanged, onWorkspaceTrustChanged } from '../utils/store';
import { isWorkspaceTrustedForPrivileged } from '../extensions/extensionCapabilityPolicy';
import { resolveBackendWorkspacePath } from '../mcp/mcpWorkspaceResolver';
import { agentToolActivity } from '@nimbalyst/runtime/ai/server/agentToolActivity';
import { reloadDashboardGrants } from '../protocols/dashboardShell';
import { createDashboardGrantStore } from './dashboardGrantStore';
import type { DashboardWriteAttribution } from './dashboardWriteAttribution';
import { configureDashboardWriteAttribution, getDashboardWriteAttribution as getConfiguredAttribution } from './dashboardWriteAttributionInstance';
import type { DashboardReportRead } from './dashboardViewAccess';
import type { DashboardCollectorConsent } from './dashboardGrantStore';
import { collectorArtifacts, type CollectorRunResult, type DescribeResult } from './dashboardCollector';
import { createRunManagerClient } from './dashboardRunManagerClient';

const MODULE_ID = 'dashboards-reports';
const READ_TIMEOUT_MS = 15_000;

let store: ReturnType<typeof createDashboardGrantStore> | null = null;

/** Lazy: `app.getPath` is only valid after ready. */
export function getDashboardGrantStore() {
  store ??= createDashboardGrantStore(() => join(app.getPath('userData'), 'dashboards', 'access.json'));
  return store;
}

/** Moves dashboard grants across writes this installation made. */
export function getDashboardWriteAttribution(): DashboardWriteAttribution {
  configureOnce();
  return getConfiguredAttribution()!;
}

let configured = false;
function configureOnce(): void {
  if (configured) return;
  configured = true;
  configureDashboardWriteAttribution({ store: getDashboardGrantStore, onCarried: reloadDashboardGrants });
}

let listening = false;

/** Observe agent file tools (Claude Code pre/post hooks) so a verified agent edit keeps access. */
export function installDashboardAgentWriteAttribution(): void {
  configureOnce();
  if (listening) return;
  listening = true;
  agentToolActivity.listen({
    started: (sessionId, toolUseId, toolName, input, workspacePath) =>
      getDashboardWriteAttribution().agentToolStarted(sessionId, toolUseId, toolName, input, workspacePath),
    finished: (sessionId, toolUseId, outcome) => {
      void getDashboardWriteAttribution().agentToolFinished(sessionId, toolUseId, outcome === 'succeeded' ? 'succeeded' : 'failed')
        .catch(error => console.error('[dashboards] agent write attribution failed:', error));
    },
  });
}

export function dashboardsExtensionEnabled(): boolean {
  return getExtensionEnabled(DASHBOARDS_EXTENSION_ID);
}

async function resolveModule() {
  const resolved = await resolveExtensionBackendModules(DASHBOARDS_EXTENSION_ID);
  const module = resolved?.modules.find(item => item.id === MODULE_ID);
  // Only the copy that ships with the app reads reports, never one installed over it.
  if (!resolved || !module || !(await isBuiltinExtensionPath(resolved.extensionPath))) return null;
  return { resolved, module };
}

export async function readDashboardReport(workspacePath: string, path: string): Promise<DashboardReportRead> {
  if (!dashboardsExtensionEnabled()) return { ok: false, message: 'The Dashboards extension is turned off.' };
  // startModule returns an already-running module without re-checking trust, so check here,
  // with the same worktree-aware check, before the request and again before the result leaves.
  if (!(await isWorkspaceTrustedForPrivileged(workspacePath))) return { ok: false, message: 'Trust this project to read dashboard reports.' };
  const target = await resolveModule();
  if (!target) return { ok: false, message: 'The Dashboards report reader is not installed.' };
  const projectPath = await resolveBackendWorkspacePath(workspacePath);
  const host = getPrivilegedExtensionHost();
  const handle = await host.startModule({
    extensionId: target.resolved.extensionId,
    extensionName: target.resolved.extensionName,
    extensionPath: target.resolved.extensionPath,
    module: target.module,
    workspacePath: projectPath,
  });
  if (handle.state.status !== 'running') {
    return {
      ok: false,
      message: handle.state.status === 'awaiting-trust'
        ? 'Trust this project to read dashboard reports.'
        : `The Dashboards report reader is not running (${handle.state.status}).`,
    };
  }
  try {
    const result = await host.request<{ ok: boolean; report?: unknown; message?: string }>({
      extensionId: target.resolved.extensionId,
      moduleId: MODULE_ID,
      workspacePath: projectPath,
      method: 'readReport',
      params: { path },
      requiredPermission: null,
      timeoutMs: READ_TIMEOUT_MS,
    });
    if (!(await isWorkspaceTrustedForPrivileged(workspacePath))) return { ok: false, message: 'Trust this project to read dashboard reports.' };
    if (result?.ok) return { ok: true, report: result.report };
    return { ok: false, message: typeof result?.message === 'string' ? result.message : 'The report could not be read.' };
  } catch (error) {
    return { ok: false, message: `The report could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

// ─── Run Manager collectors ────────────────────────────────────────────────

const RUN_MANAGER_EXTENSION_ID = 'com.nimbalyst.run';
const RUN_MANAGER_MODULE_ID = 'run-manager';

/** Only the built-in Run Manager is used. */
const runManagerClient = createRunManagerClient({
  // The host refuses headless commands on Windows (it cannot confirm a whole tree is gone),
  // so a collector source there is read-only and the review stores no run consent.
  unavailableReason: () => (process.platform === 'win32' ? 'Collectors cannot run in the background on Windows yet.' : null),
  enabled: () => getExtensionEnabled(RUN_MANAGER_EXTENSION_ID),
  trusted: isWorkspaceTrustedForPrivileged,
  resolveModule: async () => {
    const resolved = await resolveExtensionBackendModules(RUN_MANAGER_EXTENSION_ID);
    const module = resolved?.modules.find(item => item.id === RUN_MANAGER_MODULE_ID);
    if (!resolved || !module || !(await isBuiltinExtensionPath(resolved.extensionPath))) return null;
    return {
      extensionId: resolved.extensionId,
      moduleId: RUN_MANAGER_MODULE_ID,
      start: async (projectPath: string) => (await getPrivilegedExtensionHost().startModule({
        extensionId: resolved.extensionId, extensionName: resolved.extensionName, extensionPath: resolved.extensionPath, module, workspacePath: projectPath,
      })).state,
    };
  },
  projectPath: resolveBackendWorkspacePath,
  runningModule: projectPath =>
    getPrivilegedExtensionHost().getState(RUN_MANAGER_EXTENSION_ID, RUN_MANAGER_MODULE_ID, projectPath)?.status === 'running',
  request: (projectPath, method, params, timeoutMs) => getPrivilegedExtensionHost().request({
    extensionId: RUN_MANAGER_EXTENSION_ID, moduleId: RUN_MANAGER_MODULE_ID, workspacePath: projectPath,
    method, params, requiredPermission: null, timeoutMs,
  }),
});

export const dashboardCollectorDeps = {
  describe: (workspacePath: string, runTarget: string): Promise<DescribeResult> => runManagerClient.describe(workspacePath, runTarget),
  run: (workspacePath: string, consent: DashboardCollectorConsent, signal: AbortSignal): Promise<CollectorRunResult> =>
    runManagerClient.run(workspacePath, consent, signal),
  scripts: async (workspacePath: string, command: string, cwd: string | null) =>
    collectorArtifacts(await resolveBackendWorkspacePath(workspacePath), command, cwd),
};

export async function chooseDashboardReport(owner: WebContents, alias: string): Promise<string | null> {
  const window = BrowserWindow.fromWebContents(owner);
  const options: Electron.OpenDialogOptions = {
    title: `Choose the report for “${alias}”`,
    buttonLabel: 'Review',
    properties: ['openFile'],
    filters: [{ name: 'JSON report', extensions: ['json'] }],
  };
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
}

/** Everything the dashboard shell needs from the rest of main. */
export const dashboardViewDeps = {
  store: getDashboardGrantStore,
  reportsDirectory: () => join(app.getPath('home'), 'dashboard-reports'),
  readReport: readDashboardReport,
  chooseReport: chooseDashboardReport,
  collectors: dashboardCollectorDeps,
  extensionEnabled: dashboardsExtensionEnabled,
  onExtensionSettingsChanged: (listener: () => void) => { onExtensionSettingsChanged(listener); },
  workspaceTrusted: isWorkspaceTrustedForPrivileged,
  onWorkspaceTrustChanged: (listener: () => void) => { onWorkspaceTrustChanged(listener); },
};
