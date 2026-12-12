/**
 * Export of a headless Nimbalyst node for a server the user owns.
 *
 * The Cloudflare sandbox is provisioned over an RPC channel. A VPS has no such
 * channel, so this module does the part only the desktop can do: it runs the
 * existing device-authorization grant (the desktop is both the device and the
 * approver, so no user code is ever shown to anyone), and writes the resulting
 * node files into a folder the user then copies to the server.
 *
 * What the folder holds is replayable material: the node credential and the
 * personal-sync encryption seed. So:
 *
 *  - **Nothing is issued until the user has chosen where the files go.** A
 *    cancelled dialog must leave no credential on the sync server.
 *  - **The node id is stored the moment it exists.** It is the only handle for
 *    revoking the credential, and losing it leaves a live credential nothing
 *    can take back down. The record holds no token, seed or repository URL.
 *  - **A failed write revokes the credential it just minted.** If that revoke
 *    fails too, the record stays and Remove retries it.
 *  - **Nothing here logs more than a fixed label.** See `errors.ts`.
 *
 * The Claude credential is deliberately not exported: on a server the user
 * signs in to Claude Code themselves, which keeps one more secret off the
 * laptop's disk and off the copy path.
 */

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { dialog } from "electron";
import type { PersonalMemberId } from "@nimbalyst/runtime/auth/jwtScopes";
import PrivateSettingsStore from "../../utils/privateSettingsStore";
import { logger } from "../../utils/logger";
import { SandboxOperationError, toSandboxError } from "../cloudflareSandbox/errors";
import type { NodeCredential } from "../cloudflareSandbox/deviceGrantClient";
import {
  assertGrantIdentity,
  buildNodeServeFiles,
  checkoutDirFor,
  resolveWorkspaceMapping,
  type NodeSyncIdentity,
  type NodeWorkspaceMapping,
} from "../cloudflareSandbox/nodeProvisioner";
import {
  createDefaultNodeEnvironment,
  type SandboxNodeEnvironment,
} from "../cloudflareSandbox/CloudflareSandboxService";
import type {
  ExportSelfHostedNodeRequest,
  ExportSelfHostedNodeResult,
  RemoveSelfHostedNodeRequest,
  SelfHostedNodeRecord,
  SelfHostedNodeResponse,
} from "../../../shared/selfHostedNode";

export const SELF_HOSTED_DEVICE_PREFIX = "selfhosted-";

const MAX_NAME_LENGTH = 64;
/** Absolute POSIX path. Anything outside this set could break out of the unit file. */
const SERVER_DIR_PATTERN = /^\/[A-Za-z0-9._/-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const SERVICE_FILE_NAME = "nimbalyst-node.service";

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** The device name goes to the sync relay in clear text, so it is kept plain. */
export function validateNodeName(name: unknown): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed || trimmed.length > MAX_NAME_LENGTH || CONTROL_CHARACTERS.test(trimmed)) {
    throw new SandboxOperationError(
      "unknown",
      "self-hosted-bad-name",
      "Give the server a name of 1 to 64 characters, with no control characters.",
    );
  }
  return trimmed;
}

/**
 * The directory on the server, as an absolute POSIX path. It is interpolated
 * into a systemd unit, so the allowlist is the injection defense: no spaces,
 * quotes, `$`, `%` or newlines can get through it.
 */
export function validateServerDir(dir: unknown): string {
  const fail = (): never => {
    throw new SandboxOperationError(
      "unknown",
      "self-hosted-bad-dir",
      "The server directory must be an absolute path such as /home/you/nimbalyst-node, using only letters, digits, dots, dashes, underscores and slashes.",
    );
  };
  if (typeof dir !== "string" || !SERVER_DIR_PATTERN.test(dir)) return fail();
  if (dir.split("/").includes("..")) return fail();
  const normalized = dir.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return normalized.length > 1 ? normalized : fail();
}

// ---------------------------------------------------------------------------
// Bundle
// ---------------------------------------------------------------------------

/**
 * The systemd user unit. Carries no secret: everything sensitive is in the
 * 0600 JSON files next to it.
 */
export function renderSystemdUnit(serverDir: string): string {
  return [
    "[Unit]",
    "Description=Nimbalyst headless node",
    "",
    "[Service]",
    `WorkingDirectory=${serverDir}`,
    `ExecStart=/usr/bin/env node ${serverDir}/app/packages/node/dist/bin/nimbalyst-node.js serve --config ${serverDir}/config.json`,
    "Restart=on-failure",
    "RestartSec=10",
    "# If node is not on the systemd user PATH, replace /usr/bin/env node with an absolute path.",
    "# 2 = bad arguments, 3 = credential revoked or undetermined: restarting cannot help",
    "RestartPreventExitStatus=2 3",
    "UMask=0077",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export interface SelfHostedBundleFile {
  name: string;
  content: string;
  mode: number;
}

export interface SelfHostedBundleInput {
  serverDir: string;
  name: string;
  deviceId: string;
  identity: NodeSyncIdentity;
  credential: NodeCredential;
  workspace: NodeWorkspaceMapping;
}

/** The four files that go to the server. Pure, so tests can assert on the bytes. */
export function buildSelfHostedBundle(input: SelfHostedBundleInput): SelfHostedBundleFile[] {
  const serve = buildNodeServeFiles({
    identity: input.identity,
    credential: input.credential,
    workspace: input.workspace,
    deviceId: input.deviceId,
    deviceName: input.name,
    // A VPS has no `/workspace`; the checkout lives under the bundle directory.
    checkoutRoot: `${input.serverDir}/workspace`,
  });
  return [
    { name: "config.json", content: serve.config, mode: 0o600 },
    { name: "node-credential.json", content: serve.credential, mode: 0o600 },
    { name: "workspaces.json", content: serve.workspaces, mode: 0o600 },
    { name: SERVICE_FILE_NAME, content: renderSystemdUnit(input.serverDir), mode: 0o644 },
  ];
}

/** Folder name inside the directory the user picked. Unique per export. */
function bundleFolderName(name: string, deviceId: string): string {
  const slug =
    name
      .replace(/[^A-Za-z0-9._-]/g, "-")
      .replace(/^[-.]+/, "")
      .slice(0, 32) || "server";
  return `nimbalyst-node-${slug}-${deviceId.slice(SELF_HOSTED_DEVICE_PREFIX.length, SELF_HOSTED_DEVICE_PREFIX.length + 8)}`;
}

/**
 * Write the bundle into a new directory (0700), each file exclusively (`wx`) so
 * nothing existing is overwritten. If any write fails, the directory this call
 * created is removed again: a half-written bundle holds a credential nobody
 * is going to use.
 */
export async function writeBundleToDisk(
  parentDir: string,
  folder: string,
  files: SelfHostedBundleFile[],
): Promise<string> {
  const dir = path.join(parentDir, folder);
  await mkdir(dir, { mode: 0o700 });
  try {
    for (const file of files) {
      await writeFile(path.join(dir, file.name), file.content, { flag: "wx", mode: file.mode });
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return dir;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * What is persisted: the renderer-facing record plus the personal account that
 * issued it. Another account on the same install must neither see nor revoke
 * this node, so `owner` is checked on every read and on remove. It never
 * crosses IPC.
 */
export interface StoredSelfHostedNode extends SelfHostedNodeRecord {
  owner: PersonalMemberId;
}

export interface SelfHostedNodeStore {
  read(): StoredSelfHostedNode[];
  write(records: StoredSelfHostedNode[]): void;
}

interface StoreSchema {
  records?: StoredSelfHostedNode[];
}

function isRecord(value: unknown): value is StoredSelfHostedNode {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Partial<StoredSelfHostedNode>;
  return (
    typeof r.deviceId === "string" &&
    typeof r.nodeId === "string" &&
    typeof r.name === "string" &&
    typeof r.owner === "string"
  );
}

/** The renderer sees the record without the account it belongs to. */
function toPublicRecord({ owner: _owner, ...record }: StoredSelfHostedNode): SelfHostedNodeRecord {
  return record;
}

/** Lazy: electron-store resolves `app.getPath` at construction. */
function createDefaultStore(): SelfHostedNodeStore {
  let store: PrivateSettingsStore<StoreSchema> | null = null;
  const get = () => (store ??= new PrivateSettingsStore<StoreSchema>({ name: "self-hosted-nodes" }));
  return {
    read: () => {
      const stored = get().get("records");
      return Array.isArray(stored) ? stored.filter(isRecord) : [];
    },
    write: (records) => get().set("records", records),
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface SelfHostedNodeDeps {
  node: Pick<
    SandboxNodeEnvironment,
    | "syncServerUrl"
    | "personalIdentity"
    | "encryptionKeySeed"
    | "issueNodeCredential"
    | "revokeNodeCredential"
    | "git"
  >;
  /** Where the bundle folder goes. Null when the user cancelled. */
  chooseParentDirectory(): Promise<string | null>;
  writeBundle(parentDir: string, folder: string, files: SelfHostedBundleFile[]): Promise<string>;
  store?: SelfHostedNodeStore;
  randomId?(): string;
  now?(): Date;
  /** Fixed step labels only. Never a message, an id or a token. */
  logEvent?(event: string): void;
}

/**
 * Whether a node on another machine could reach this sync server. Loopback is
 * that machine's own loopback. Same rule as the sandbox's, kept private there.
 */
function isReachableSyncServer(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "0.0.0.0";
}

export class SelfHostedNodeService {
  readonly #deps: SelfHostedNodeDeps;
  #store: SelfHostedNodeStore | null;
  /** Serialises every operation, so a double click cannot issue two credentials. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(deps: SelfHostedNodeDeps) {
    this.#deps = deps;
    this.#store = deps.store ?? null;
  }

  list(): Promise<SelfHostedNodeResponse<SelfHostedNodeRecord[]>> {
    return this.#run(async () => {
      const owner = this.#currentOwner();
      return owner ? this.#records().filter((r) => r.owner === owner).map(toPublicRecord) : [];
    });
  }

  exportBundle(
    request: ExportSelfHostedNodeRequest,
  ): Promise<SelfHostedNodeResponse<ExportSelfHostedNodeResult>> {
    return this.#run(() => this.#export(request));
  }

  remove(
    request: RemoveSelfHostedNodeRequest,
  ): Promise<SelfHostedNodeResponse<SelfHostedNodeRecord[]>> {
    return this.#run(() => this.#remove(request));
  }

  // -- internals ------------------------------------------------------------

  #run<T>(operation: () => Promise<T>): Promise<SelfHostedNodeResponse<T>> {
    const result = this.#queue.then(async (): Promise<SelfHostedNodeResponse<T>> => {
      try {
        return { success: true, data: await operation() };
      } catch (error) {
        return { success: false, error: toSandboxError(error) };
      }
    });
    this.#queue = result;
    return result;
  }

  #log(event: string): void {
    (this.#deps.logEvent ?? ((e: string) => logger.main.warn(`[SelfHostedNode] ${e}`)))(event);
  }

  #storage(): SelfHostedNodeStore {
    return (this.#store ??= createDefaultStore());
  }

  #records(): StoredSelfHostedNode[] {
    return [...this.#storage().read()];
  }

  /** The personal account signed in now, or null when sync is not set up. */
  #currentOwner(): PersonalMemberId | null {
    return this.#deps.node.personalIdentity()?.personalUserId ?? null;
  }

  async #export(
    request: ExportSelfHostedNodeRequest,
  ): Promise<ExportSelfHostedNodeResult> {
    const { node } = this.#deps;

    // 1. Everything that can be checked without touching the network or disk.
    const name = validateNodeName(request?.name);
    const serverDir = validateServerDir(request?.serverDir);
    const workspacePath = request?.workspacePath;
    if (typeof workspacePath !== "string" || !workspacePath) {
      throw new SandboxOperationError("unknown", "workspace-path-missing");
    }

    // 2. Who this desktop is, and a sync server a remote machine can reach.
    const personal = node.personalIdentity();
    if (!personal) {
      throw new SandboxOperationError(
        "not-authenticated",
        "self-hosted-no-personal-identity",
        "Session sync is not set up on this device, so the server has no identity to join as. Sign in and enable sync first.",
      );
    }
    const serverUrl = node.syncServerUrl();
    if (!isReachableSyncServer(serverUrl)) {
      throw new SandboxOperationError(
        "grant-failed",
        "self-hosted-local-sync-server",
        "Your server needs the production sync server. This build is configured for a local one, which another machine cannot reach.",
      );
    }
    const encryptionKeySeed = node.encryptionKeySeed();
    if (!encryptionKeySeed) {
      throw new SandboxOperationError(
        "not-authenticated",
        "self-hosted-no-seed",
        "This device has no sync encryption key yet. Turn on session sync first.",
      );
    }
    const identity: NodeSyncIdentity = {
      serverUrl,
      expectedPersonalOrgId: personal.personalOrgId,
      expectedPersonalUserId: personal.personalUserId,
      encryptionKeySeed,
    };

    // 3. What the node will clone, with the checkout under the server directory.
    const mapped = await resolveWorkspaceMapping(workspacePath, node.git);
    const workspace: NodeWorkspaceMapping = {
      ...mapped,
      checkoutDir: checkoutDirFor(workspacePath, `${serverDir}/workspace`),
    };

    // 4. Ask where the files go BEFORE issuing anything.
    const parentDir = await this.#deps.chooseParentDirectory();
    if (!parentDir) return { cancelled: true };

    // 5. From here a credential exists on the sync server.
    const randomId = this.#deps.randomId ?? randomUUID;
    const deviceId = `${SELF_HOSTED_DEVICE_PREFIX}${randomId()}`;
    const credential = await node.issueNodeCredential(name);
    const record: StoredSelfHostedNode = {
      owner: personal.personalUserId,
      deviceId,
      nodeId: credential.nodeId,
      name,
      serverDir,
      workspace: { projectId: workspace.projectId, branch: workspace.branch },
      issuedAt: (this.#deps.now ?? (() => new Date()))().toISOString(),
    };

    let recorded = false;
    try {
      assertGrantIdentity(credential, identity, (event) => this.#log(event));

      // 6. Remember the handle before anything else can fail.
      this.#storage().write([...this.#records(), record]);
      recorded = true;

      // 7. Write the files.
      const files = buildSelfHostedBundle({ serverDir, name, deviceId, identity, credential, workspace });
      let bundleDir: string;
      try {
        bundleDir = await this.#deps.writeBundle(parentDir, bundleFolderName(name, deviceId), files);
      } catch {
        this.#log("self-hosted-write-failed");
        throw new SandboxOperationError(
          "unknown",
          "self-hosted-write-failed",
          "Nimbalyst could not write the node files to that folder. Pick another folder and try again.",
        );
      }

      // 8.
      return { cancelled: false, record: toPublicRecord(record), bundleDir };
    } catch (error) {
      const revoked = await this.#takeBack(record, recorded);
      if (!revoked && error instanceof SandboxOperationError && error.event === "self-hosted-write-failed") {
        throw new SandboxOperationError(
          "unknown",
          error.event,
          "Nimbalyst could not write the node files, and could not revoke the new sync credential yet. Remove the server from the list to retry the revoke.",
        );
      }
      throw error;
    }
  }

  /**
   * Revoke a credential whose export did not complete. Returns whether it is
   * gone. If not, the record is kept (and written if it never was) so Remove
   * can try again; the node id is the only way back to it.
   */
  async #takeBack(record: StoredSelfHostedNode, recorded: boolean): Promise<boolean> {
    try {
      await this.#deps.node.revokeNodeCredential(record.nodeId);
    } catch {
      this.#log("self-hosted-revoke-failed");
      if (!recorded) {
        try {
          this.#storage().write([...this.#records(), record]);
        } catch {
          this.#log("self-hosted-record-unsaved");
        }
      }
      return false;
    }
    if (recorded) {
      try {
        this.#storage().write(this.#records().filter((r) => r.deviceId !== record.deviceId));
      } catch {
        this.#log("self-hosted-record-unremoved");
      }
    }
    return true;
  }

  async #remove(request: RemoveSelfHostedNodeRequest): Promise<SelfHostedNodeRecord[]> {
    const owner = this.#currentOwner();
    if (!owner) {
      throw new SandboxOperationError(
        "not-authenticated",
        "self-hosted-no-personal-identity",
        "Session sync is not set up on this device, so Nimbalyst cannot revoke this server. Sign in and enable sync first.",
      );
    }
    const records = this.#records();
    const target = records.find((r) => r.deviceId === request?.deviceId);
    if (target && target.owner !== owner) {
      // Revoking needs this account's JWT; another account's node is not ours to touch.
      throw new SandboxOperationError(
        "not-authenticated",
        "self-hosted-other-account",
        "This server was added from a different Nimbalyst account. Sign in to that account to remove it.",
      );
    }
    if (!target) {
      throw new SandboxOperationError(
        "unknown",
        "self-hosted-not-found",
        "That server is no longer in the list.",
      );
    }
    try {
      // A credential the server already forgot counts as revoked (404 inside the client).
      await this.#deps.node.revokeNodeCredential(target.nodeId);
    } catch {
      this.#log("self-hosted-revoke-failed");
      throw new SandboxOperationError(
        "grant-failed",
        "self-hosted-revoke-failed",
        "Nimbalyst could not revoke this server's sync credential, so it stays in the list. Try again when the sync server is reachable.",
      );
    }
    const remaining = records.filter((r) => r.deviceId !== target.deviceId);
    this.#storage().write(remaining);
    return remaining.filter((r) => r.owner === owner).map(toPublicRecord);
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

let service: SelfHostedNodeService | null = null;

export function getSelfHostedNodeService(): SelfHostedNodeService {
  service ??= new SelfHostedNodeService({
    node: createDefaultNodeEnvironment(),
    chooseParentDirectory: async () => {
      const result = await dialog.showOpenDialog({
        title: "Choose where to save the server files",
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    writeBundle: writeBundleToDisk,
  });
  return service;
}
