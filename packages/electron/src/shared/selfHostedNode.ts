import type { CloudflareSandboxResponse } from './cloudflareSandbox';

/** IPC channels for running `nimbalyst-node serve` on a server the user owns. */
export const SELF_HOSTED_NODE_CHANNELS = {
  list: 'self-hosted-node:list',
  export: 'self-hosted-node:export',
  remove: 'self-hosted-node:remove',
} as const;

/** What the desktop keeps about a self-hosted node. No tokens, sync seed or repository URL. */
export interface SelfHostedNodeRecord {
  /** `selfhosted-<uuid>` */
  deviceId: string;
  /** The only handle needed to revoke the node credential. */
  nodeId: string;
  /** Sent to the sync relay in clear text as the device name. */
  name: string;
  /** Absolute directory on the server that holds the node files. */
  serverDir: string;
  workspace: { projectId: string; branch: string };
  /** ISO-8601 */
  issuedAt: string;
}

export interface ExportSelfHostedNodeRequest {
  workspacePath: string;
  /** 1..64 characters, no control characters. */
  name: string;
  /** Absolute POSIX path matching /^\/[A-Za-z0-9._\/-]+$/ with no `..` segment. */
  serverDir: string;
}

export type ExportSelfHostedNodeResult =
  | { cancelled: true }
  | { cancelled: false; record: SelfHostedNodeRecord; bundleDir: string };

export interface RemoveSelfHostedNodeRequest {
  deviceId: string;
}

export type SelfHostedNodeResponse<T> = CloudflareSandboxResponse<T>;
