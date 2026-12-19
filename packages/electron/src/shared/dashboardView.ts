/** A dashboard is ordinary HTML whose name ends in `.dashboard.html`, in any case. */
export { isDashboardFilePath } from '@nimbalyst/runtime/utils/dashboardFiles';

export const DASHBOARD_VIEW_HOST = 'dashboard';
export const DASHBOARD_VIEW_SHELL = `nim-preview://${DASHBOARD_VIEW_HOST}/shell`;

/** Largest dashboard document the isolated view accepts, in UTF-8 bytes. */
export const DASHBOARD_VIEW_MAX_BYTES = 8 * 1024 * 1024;

/** Main reads, hashes and serves the file on disk; the renderer names only the tab's file. */
export interface DashboardViewRequest {
  workspacePath: string;
  filePath: string;
}

export interface DashboardViewDisplay {
  handle: string;
  url: string;
}

export function isDashboardViewUrl(url: string | undefined | null): boolean {
  return !!url && (url === DASHBOARD_VIEW_SHELL || url.startsWith(`${DASHBOARD_VIEW_SHELL}?`));
}

/** The page channel between a dashboard frame and the host renderer. */
export const DASHBOARD_PAGE_CHANNEL = 'nimbalyst-dashboard';
export const DASHBOARD_SNAPSHOT_EVENT = 'dashboard:snapshot';
export const DASHBOARD_ACCESS_EVENT = 'dashboard:access-state';
/**
 * Main tore down a source because the report's declared identity changed.
 * The renderer retires the frame and mounts a fresh one without data.
 * Payload: `{ handle, alias, notice }`.
 */
export const DASHBOARD_ACCESS_CHANGED_EVENT = 'dashboard:access-changed';
/**
 * Main retired a whole view because access was lost (the extension was turned off).
 * The renderer destroys the frame and shows the notice. Payload: `{ handle, notice }`.
 */
export const DASHBOARD_REVOKED_EVENT = 'dashboard:revoked';

export type DashboardAccessMode = 'none' | 'once' | 'refresh';

/** What the trusted host toolbar shows for one alias. Never sent to the page. */
export interface DashboardAliasState {
  alias: string;
  /** A host-local suggestion for this document. Does not imply consent. */
  connectionLabel?: string;
  mode: DashboardAccessMode;
  intervalMs: number;
  report?: { name: string; path: string };
  /** The source the approved report declared, or null for a plain local file. */
  target?: string | null;
  fields?: string[];
  /** Fields in the report that the user saw in review and chose not to share. */
  excludedFields?: string[];
  /** Fields in the report that were not in the review the user approved. */
  newFields?: string[];
  /** Unshared fields of a grant whose review is not known here (a saved grant after reopening). */
  unsharedFields?: string[];
  sourceTime?: string;
  complete?: boolean;
  rowCount?: number;
  stale: boolean;
  reading: boolean;
  error?: string;
  notice?: string;
  /** The collector Refresh runs before rereading the report, as approved. */
  collector?: DashboardCollectorReview;
  /** The collector is running for this source right now. */
  running?: boolean;
  /** Bounded output of the latest collector run that failed or timed out. */
  collectorOutput?: string;
  /** Nimbalyst (an editor save or an agent edit) changed the page since access was approved; access was kept. */
  changedSinceApproval?: { at: string; via: 'editor' | 'agent' };
  review?: DashboardReportReview;
}

export interface DashboardReportReview {
  /** Host-issued per review; a grant must name it. */
  id: string;
  name: string;
  path: string;
  fields: string[];
  rowCount: number;
  sourceTime: string;
  complete: boolean;
  intervalMs: number;
  /** The report's own `{"kind":"source"}` label, or null when it declares none. Not verified. */
  target: string | null;
  /** The Run Manager target `connections.json` names for this source, as it would run. */
  collector?: DashboardCollectorReview;
}

/**
 * A Run Manager target that refreshes a source. Resolved by the host from the
 * local `connections.json` and the project's `.nimbalyst/run.json`. `problem` means
 * it cannot run (Run Manager off, target missing); access can still be allowed
 * for reading the report, and Refresh then only rereads it.
 */
export interface DashboardCollectorReview {
  runTarget: string;
  name?: string;
  command?: string;
  cwd?: string | null;
  env?: Record<string, string>;
  /** Project files the command names, bound by digest. */
  scripts?: Array<{ path: string; digest: string }>;
  timeoutMs: number;
  problem?: string;
}

export interface DashboardAccessState {
  handle: string;
  aliases: DashboardAliasState[];
  /** A host-level reason no source can be read, such as an untrusted project. */
  blocked?: string;
}
