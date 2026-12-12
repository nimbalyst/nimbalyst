// @vitest-environment node
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asPersonalMemberId } from "@nimbalyst/runtime/auth/jwtScopes";

/**
 * Captures every log call. This module handles a node credential and the sync
 * encryption seed, so the contract that matters most is that neither ever
 * reaches a log line. Same technique as nodeProvisioner.test.ts.
 */
const logCalls: unknown[][] = [];

vi.mock("../../../utils/logger", () => ({
  logger: {
    main: {
      warn: (...args: unknown[]) => logCalls.push(args),
      info: (...args: unknown[]) => logCalls.push(args),
      error: (...args: unknown[]) => logCalls.push(args),
      debug: (...args: unknown[]) => logCalls.push(args),
    },
  },
}));

// The real ones need an Electron app. The service under test takes them by
// injection; these only keep module load from reaching for the runtime.
vi.mock("electron", () => ({ dialog: { showOpenDialog: vi.fn() } }));
vi.mock("../../../utils/privateSettingsStore", () => ({ default: class {} }));
vi.mock("../../cloudflareSandbox/CloudflareSandboxService", () => ({
  createDefaultNodeEnvironment: vi.fn(),
}));

import {
  SELF_HOSTED_DEVICE_PREFIX,
  SelfHostedNodeService,
  buildSelfHostedBundle,
  renderSystemdUnit,
  validateNodeName,
  validateServerDir,
  writeBundleToDisk,
  type SelfHostedBundleFile,
  type SelfHostedNodeDeps,
  type SelfHostedNodeStore,
  type StoredSelfHostedNode,
} from "../selfHostedNode";
import type { NodeCredential } from "../../cloudflareSandbox/deviceGrantClient";
import type { NodeSyncIdentity } from "../../cloudflareSandbox/nodeProvisioner";

const SERVER_DIR = "/home/deploy/nimbalyst-node";
const SEED = "seed-abc-do-not-log";
const REFRESH = "refresh-abc-do-not-log";
const ACCESS = "nimnode_v1~kid~payload~sig";
const NODE_ID = "node-id-do-not-log";

const IDENTITY: NodeSyncIdentity = {
  serverUrl: "https://sync.nimbalyst.com",
  expectedPersonalOrgId: "org-7",
  expectedPersonalUserId: asPersonalMemberId("member-9"),
  encryptionKeySeed: SEED,
};

function credential(overrides: Partial<NodeCredential> = {}): NodeCredential {
  return {
    nodeId: NODE_ID,
    userId: asPersonalMemberId("member-9"),
    orgId: "org-7",
    refreshToken: REFRESH,
    refreshExpiresAt: 4_000_000,
    accessToken: ACCESS,
    accessTokenExpiresAt: 1_900_000,
    ...overrides,
  };
}

const WORKSPACE = {
  projectId: "/Users/me/sources/my-app",
  repoUrl: "https://github.com/me/my-app.git",
  branch: "main",
  checkoutDir: `${SERVER_DIR}/workspace/my-app`,
};

beforeEach(() => {
  logCalls.length = 0;
});

// ---------------------------------------------------------------------------

describe("buildSelfHostedBundle", () => {
  const files = buildSelfHostedBundle({
    serverDir: SERVER_DIR,
    name: "vps-test",
    deviceId: `${SELF_HOSTED_DEVICE_PREFIX}1234`,
    identity: IDENTITY,
    credential: credential(),
    workspace: WORKSPACE,
  });
  const byName = Object.fromEntries(files.map((f) => [f.name, f]));

  it("holds exactly the four node files, with the secret ones at 0600", () => {
    expect(files.map((f) => f.name)).toEqual([
      "config.json",
      "node-credential.json",
      "workspaces.json",
      "nimbalyst-node.service",
    ]);
    expect(byName["config.json"].mode).toBe(0o600);
    expect(byName["node-credential.json"].mode).toBe(0o600);
    expect(byName["workspaces.json"].mode).toBe(0o600);
    expect(byName["nimbalyst-node.service"].mode).toBe(0o644);
  });

  it("points the node's checkout at the server directory, under this device's name", () => {
    const config = JSON.parse(byName["config.json"].content);
    expect(config.checkoutRoot).toBe(`${SERVER_DIR}/workspace`);
    expect(config.sync.deviceId).toBe("selfhosted-1234");
    expect(config.sync.deviceName).toBe("vps-test");
    expect(config.sync.encryptionKeySeed).toBe(SEED);
    expect(config.sync.personalUserId).toBe("member-9");
    expect(JSON.parse(byName["workspaces.json"].content).workspaces[0].checkoutDir).toBe(
      `${SERVER_DIR}/workspace/my-app`,
    );
    expect(JSON.parse(byName["node-credential.json"].content).refreshToken).toBe(REFRESH);
  });

  it("does not export a Claude credential", () => {
    expect(files.some((f) => /claude/i.test(f.name) || /claudeAiOauth|sk-ant-/.test(f.content))).toBe(false);
  });
});

describe("validateServerDir", () => {
  it("accepts a plain absolute path and drops a trailing slash", () => {
    expect(validateServerDir("/home/u/nimbalyst-node")).toBe("/home/u/nimbalyst-node");
    expect(validateServerDir("/home/u/nimbalyst-node/")).toBe("/home/u/nimbalyst-node");
  });

  it.each([
    ["relative", "home/u/node"],
    ["parent segment", "/home/u/../etc"],
    ["space", "/home/u/my node"],
    ["double quote", '/home/u/"node"'],
    ["single quote", "/home/u/'node'"],
    ["dollar", "/home/u/$HOME"],
    ["percent (systemd specifier)", "/home/u/%h"],
    ["newline", "/home/u/node\nExecStart=/bin/sh"],
    ["root only", "/"],
    ["empty", ""],
    ["not a string", 42],
  ])("rejects %s", (_label, value) => {
    expect(() => validateServerDir(value)).toThrow(expect.objectContaining({ event: "self-hosted-bad-dir" }));
  });
});

describe("validateNodeName", () => {
  it("accepts a plain name and trims it", () => {
    expect(validateNodeName("  my vps ")).toBe("my vps");
  });

  it.each([["empty", ""], ["blank", "   "], ["too long", "x".repeat(65)], ["control character", "a\u0007b"], ["newline", "a\nb"]])(
    "rejects %s",
    (_label, value) => {
      expect(() => validateNodeName(value)).toThrow(expect.objectContaining({ event: "self-hosted-bad-name" }));
    },
  );
});

describe("renderSystemdUnit", () => {
  const unit = renderSystemdUnit(SERVER_DIR);

  it("starts serve from the server directory and does not restart on exit 2 or 3", () => {
    expect(unit).toContain(`WorkingDirectory=${SERVER_DIR}`);
    expect(unit).toContain(
      `ExecStart=/usr/bin/env node ${SERVER_DIR}/app/packages/node/dist/bin/nimbalyst-node.js serve --config ${SERVER_DIR}/config.json`,
    );
    expect(unit).toContain("RestartPreventExitStatus=2 3");
  });

  it("tells the user how to fix a node that systemd cannot find", () => {
    expect(unit).toContain(
      "# If node is not on the systemd user PATH, replace /usr/bin/env node with an absolute path.",
    );
  });

  it("carries no secret", () => {
    for (const secret of [SEED, REFRESH, ACCESS, NODE_ID]) expect(unit).not.toContain(secret);
  });
});

// ---------------------------------------------------------------------------

function memoryStore(initial: StoredSelfHostedNode[] = []): SelfHostedNodeStore & { records: StoredSelfHostedNode[] } {
  const state = { records: [...initial] };
  return {
    get records() {
      return state.records;
    },
    read: () => [...state.records],
    write: (next) => {
      state.records = [...next];
    },
  };
}

function setup(overrides: Partial<SelfHostedNodeDeps> = {}) {
  const store = memoryStore();
  const calls: string[] = [];
  const node = {
    syncServerUrl: vi.fn(() => "https://sync.nimbalyst.com"),
    personalIdentity: vi.fn(() => ({ personalOrgId: "org-7", personalUserId: asPersonalMemberId("member-9") })),
    encryptionKeySeed: vi.fn(() => SEED),
    issueNodeCredential: vi.fn(async (_label: string) => {
      calls.push("issue");
      return credential();
    }),
    revokeNodeCredential: vi.fn(async (_nodeId: string) => {
      calls.push("revoke");
    }),
    git: {
      remoteUrl: vi.fn(async () => "git@github.com:me/my-app.git"),
      branch: vi.fn(async () => "main"),
    },
  };
  const chooseParentDirectory = vi.fn(async (): Promise<string | null> => "/Users/me/Desktop");
  const writeBundle = vi.fn(async (parent: string, folder: string, _files: SelfHostedBundleFile[]) => {
    calls.push("write");
    return `${parent}/${folder}`;
  });
  const deps: SelfHostedNodeDeps = {
    node,
    chooseParentDirectory,
    writeBundle,
    store,
    randomId: () => "aaaaaaaa-1111",
    now: () => new Date("2026-12-12T10:00:00.000Z"),
    ...overrides,
  };
  return { service: new SelfHostedNodeService(deps), node, store, chooseParentDirectory, writeBundle, calls };
}

const REQUEST = { workspacePath: "/Users/me/sources/my-app", name: "vps-test", serverDir: SERVER_DIR };

describe("SelfHostedNodeService.exportBundle", () => {
  it("issues a credential, remembers only the handle, and writes the bundle", async () => {
    const { service, node, store, writeBundle } = setup();

    const result = await service.exportBundle(REQUEST);

    expect(result).toEqual({
      success: true,
      data: {
        cancelled: false,
        record: {
          deviceId: "selfhosted-aaaaaaaa-1111",
          nodeId: NODE_ID,
          name: "vps-test",
          serverDir: SERVER_DIR,
          workspace: { projectId: "/Users/me/sources/my-app", branch: "main" },
          issuedAt: "2026-12-12T10:00:00.000Z",
        },
        bundleDir: expect.stringMatching(/^\/Users\/me\/Desktop\/nimbalyst-node-vps-test-aaaaaaaa$/),
      },
    });
    expect(node.issueNodeCredential).toHaveBeenCalledWith("vps-test");
    expect(store.records).toHaveLength(1);
    // Stored with its account, but that account never reaches the renderer.
    expect(store.records[0].owner).toBe("member-9");
    expect(result.success && !result.data.cancelled && "owner" in result.data.record).toBe(false);
    expect(JSON.stringify(store.records)).not.toMatch(new RegExp(`${SEED}|${REFRESH}|github.com`));
    const files = writeBundle.mock.calls[0][2];
    const workspaces = JSON.parse(files.find((f) => f.name === "workspaces.json")!.content);
    expect(workspaces.workspaces[0].checkoutDir).toBe(`${SERVER_DIR}/workspace/my-app`);
  });

  it("issues nothing when the folder dialog is cancelled", async () => {
    const { service, node, store, writeBundle } = setup({ chooseParentDirectory: async () => null });

    expect(await service.exportBundle(REQUEST)).toEqual({ success: true, data: { cancelled: true } });
    expect(node.issueNodeCredential).not.toHaveBeenCalled();
    expect(writeBundle).not.toHaveBeenCalled();
    expect(store.records).toEqual([]);
  });

  it("revokes the credential and forgets the record when the write fails", async () => {
    const { service, node, store } = setup({
      writeBundle: async () => {
        throw new Error(`EACCES: permission denied, open '/x/${REFRESH}'`);
      },
    });

    const result = await service.exportBundle(REQUEST);

    expect(result.success).toBe(false);
    expect(node.revokeNodeCredential).toHaveBeenCalledWith(NODE_ID);
    expect(store.records).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(REFRESH);
  });

  it("keeps the record when the revoke after a failed write also fails", async () => {
    const { service, node, store } = setup({
      writeBundle: async () => {
        throw new Error("disk full");
      },
    });
    node.revokeNodeCredential.mockRejectedValue(new Error("offline"));

    const result = await service.exportBundle(REQUEST);

    expect(result.success).toBe(false);
    expect(store.records.map((r) => r.nodeId)).toEqual([NODE_ID]);
  });

  it("revokes and refuses when the grant names a different user", async () => {
    const { service, node, store, writeBundle } = setup();
    node.issueNodeCredential.mockResolvedValue(credential({ userId: asPersonalMemberId("someone-else") }));

    const result = await service.exportBundle(REQUEST);

    expect(result).toEqual({ success: false, error: expect.objectContaining({ code: "grant-failed" }) });
    expect(node.revokeNodeCredential).toHaveBeenCalledWith(NODE_ID);
    expect(writeBundle).not.toHaveBeenCalled();
    expect(store.records).toEqual([]);
  });

  it("keeps the handle when a mismatched credential cannot be revoked", async () => {
    const { service, node, store } = setup();
    node.issueNodeCredential.mockResolvedValue(credential({ orgId: "other-org" }));
    node.revokeNodeCredential.mockRejectedValue(new Error("offline"));

    await service.exportBundle(REQUEST);

    expect(store.records.map((r) => r.nodeId)).toEqual([NODE_ID]);
  });

  it("revokes when the record cannot be saved", async () => {
    const store: SelfHostedNodeStore = {
      read: () => [],
      write: () => {
        throw new Error("store unwritable");
      },
    };
    const { service, node, writeBundle } = setup({ store });

    const result = await service.exportBundle(REQUEST);

    expect(result.success).toBe(false);
    expect(node.revokeNodeCredential).toHaveBeenCalledWith(NODE_ID);
    expect(writeBundle).not.toHaveBeenCalled();
  });

  it.each([
    ["http", "http://sync.example.com"],
    ["localhost", "https://localhost:8790"],
    ["loopback", "https://127.0.0.1"],
    ["unparsable", "not a url"],
  ])("refuses a %s sync server before issuing anything", async (_label, url) => {
    const { service, node, chooseParentDirectory } = setup();
    node.syncServerUrl.mockReturnValue(url);

    const result = await service.exportBundle(REQUEST);

    expect(result.success).toBe(false);
    expect(chooseParentDirectory).not.toHaveBeenCalled();
    expect(node.issueNodeCredential).not.toHaveBeenCalled();
  });

  it("refuses without a personal identity", async () => {
    const { service, node } = setup();
    node.personalIdentity.mockReturnValue(null as never);

    expect(await service.exportBundle(REQUEST)).toEqual({
      success: false,
      error: expect.objectContaining({ code: "not-authenticated" }),
    });
    expect(node.issueNodeCredential).not.toHaveBeenCalled();
  });

  it("validates the request before touching sync or the dialog", async () => {
    const { service, node, chooseParentDirectory } = setup();

    const result = await service.exportBundle({ ...REQUEST, serverDir: "/home/u/$(rm -rf)" });

    expect(result.success).toBe(false);
    expect(node.personalIdentity).not.toHaveBeenCalled();
    expect(chooseParentDirectory).not.toHaveBeenCalled();
  });

  it("serialises two exports so a double click cannot issue two credentials at once", async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const { service, node } = setup({
      chooseParentDirectory: async () => {
        events.push("dialog");
        if (first) {
          first = false;
          await gate;
        }
        return "/Users/me/Desktop";
      },
      randomId: (() => {
        let n = 0;
        return () => `id${++n}-xxxxxxxx`;
      })(),
    });
    node.issueNodeCredential.mockImplementation(async () => {
      events.push("issue");
      return credential();
    });

    const a = service.exportBundle(REQUEST);
    const b = service.exportBundle({ ...REQUEST, name: "second" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(["dialog"]);

    release();
    await Promise.all([a, b]);
    expect(events).toEqual(["dialog", "issue", "dialog", "issue"]);
  });
});

describe("SelfHostedNodeService.list and remove", () => {
  const OWNER = asPersonalMemberId("member-9");
  const stored: StoredSelfHostedNode = {
    owner: OWNER,
    deviceId: "selfhosted-1",
    nodeId: NODE_ID,
    name: "vps-test",
    serverDir: SERVER_DIR,
    workspace: { projectId: "/p", branch: "main" },
    issuedAt: "2026-12-12T10:00:00.000Z",
  };
  const { owner: _owner, ...record } = stored;
  const foreign: StoredSelfHostedNode = { ...stored, owner: asPersonalMemberId("member-other"), deviceId: "selfhosted-2", nodeId: "node-other" };

  it("lists what the store holds for this account, without the owner", async () => {
    const { service, store } = setup();
    store.write([stored]);
    expect(await service.list()).toEqual({ success: true, data: [record] });
  });

  it("hides records issued by another account", async () => {
    const { service, store, node } = setup();
    store.write([stored, foreign]);
    expect(await service.list()).toEqual({ success: true, data: [record] });

    node.personalIdentity.mockReturnValue({ personalOrgId: "org-7", personalUserId: asPersonalMemberId("member-other") });
    expect(await service.list()).toEqual({
      success: true,
      data: [{ ...record, deviceId: "selfhosted-2", nodeId: "node-other" }],
    });

    node.personalIdentity.mockReturnValue(null as never);
    expect(await service.list()).toEqual({ success: true, data: [] });
  });

  it("revokes then forgets the record", async () => {
    const { service, node, store } = setup();
    store.write([stored]);

    expect(await service.remove({ deviceId: "selfhosted-1" })).toEqual({ success: true, data: [] });
    expect(node.revokeNodeCredential).toHaveBeenCalledWith(NODE_ID);
    expect(store.records).toEqual([]);
  });

  it("refuses to remove another account's server and does not revoke it", async () => {
    const { service, node, store } = setup();
    store.write([stored, foreign]);

    const result = await service.remove({ deviceId: "selfhosted-2" });

    expect(result).toEqual({ success: false, error: expect.objectContaining({ code: "not-authenticated" }) });
    expect(node.revokeNodeCredential).not.toHaveBeenCalled();
    expect(store.records).toHaveLength(2);
  });

  it("keeps other accounts' records when removing its own", async () => {
    const { service, store } = setup();
    store.write([stored, foreign]);

    expect(await service.remove({ deviceId: "selfhosted-1" })).toEqual({ success: true, data: [] });
    expect(store.records.map((r) => r.deviceId)).toEqual(["selfhosted-2"]);
  });

  it("refuses to remove while signed out", async () => {
    const { service, node, store } = setup();
    store.write([stored]);
    node.personalIdentity.mockReturnValue(null as never);

    expect((await service.remove({ deviceId: "selfhosted-1" })).success).toBe(false);
    expect(node.revokeNodeCredential).not.toHaveBeenCalled();
  });

  it("keeps the record when the revoke fails, so it can be retried", async () => {
    const { service, node, store } = setup();
    store.write([stored]);
    node.revokeNodeCredential.mockRejectedValue(new Error("offline"));

    expect(await service.remove({ deviceId: "selfhosted-1" })).toEqual({
      success: false,
      error: expect.objectContaining({ code: "grant-failed" }),
    });
    expect(store.records).toHaveLength(1);
  });

  it("reports an unknown device without revoking anything", async () => {
    const { service, node } = setup();

    const result = await service.remove({ deviceId: "selfhosted-missing" });

    expect(result.success).toBe(false);
    expect(node.revokeNodeCredential).not.toHaveBeenCalled();
  });
});

describe("logging", () => {
  it("never writes a token, the seed or the node id to the log", async () => {
    const failing = setup({
      writeBundle: async () => {
        throw new Error(`boom ${REFRESH} ${SEED}`);
      },
    });
    failing.node.revokeNodeCredential.mockRejectedValue(new Error(`${ACCESS} ${NODE_ID}`));
    const mismatched = setup();
    mismatched.node.issueNodeCredential.mockResolvedValue(credential({ orgId: "other-org" }));
    const ok = setup();

    await failing.service.exportBundle(REQUEST);
    await mismatched.service.exportBundle(REQUEST);
    await ok.service.exportBundle(REQUEST);
    await ok.service.remove({ deviceId: "selfhosted-aaaaaaaa-1111" });

    expect(logCalls.length).toBeGreaterThan(0);
    const logged = JSON.stringify(logCalls);
    for (const secret of [SEED, REFRESH, ACCESS, NODE_ID, "refresh", "member-9"]) {
      expect(logged).not.toContain(secret);
    }
  });
});

// ---------------------------------------------------------------------------

describe("writeBundleToDisk", () => {
  let parent: string;
  beforeEach(async () => {
    parent = await mkdtemp(path.join(os.tmpdir(), "self-hosted-node-"));
  });
  afterEach(async () => {
    await rm(parent, { recursive: true, force: true });
  });

  it("creates a private directory and files that are never overwritten", async () => {
    const files: SelfHostedBundleFile[] = [
      { name: "config.json", content: "{}\n", mode: 0o600 },
      { name: "unit.service", content: "[Unit]\n", mode: 0o644 },
    ];

    const dir = await writeBundleToDisk(parent, "bundle", files);

    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(dir, "config.json"))).mode & 0o777).toBe(0o600);
    expect(await readFile(path.join(dir, "unit.service"), "utf8")).toBe("[Unit]\n");
    // A second export into the same folder must fail instead of overwriting.
    await expect(writeBundleToDisk(parent, "bundle", files)).rejects.toThrow();
    expect(await readFile(path.join(dir, "config.json"), "utf8")).toBe("{}\n");
  });

  it("never overwrites an existing folder or its files, and leaves them in place", async () => {
    const existing = path.join(parent, "taken");
    await mkdir(existing);
    await writeFile(path.join(existing, "config.json"), "precious\n");

    await expect(
      writeBundleToDisk(parent, "taken", [{ name: "config.json", content: "{}\n", mode: 0o600 }]),
    ).rejects.toThrow();

    expect(await readFile(path.join(existing, "config.json"), "utf8")).toBe("precious\n");
  });

  it("removes the directory it created when a file cannot be written", async () => {
    const files: SelfHostedBundleFile[] = [
      { name: "config.json", content: "{}\n", mode: 0o600 },
      { name: "config.json", content: "again\n", mode: 0o600 },
    ];

    await expect(writeBundleToDisk(parent, "half", files)).rejects.toThrow();
    await expect(access(path.join(parent, "half"))).rejects.toThrow();
  });
});
