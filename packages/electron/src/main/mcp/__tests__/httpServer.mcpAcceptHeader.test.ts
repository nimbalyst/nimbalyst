// @vitest-environment node
import { afterEach, describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as workspaceTools from "../mcpWorkspaceResolver";
import * as backendTools from "../tools/backendToolHandler";
import { setActiveExtensionDevTools } from "../mcpToolProxy";
import * as rendererTools from "../tools/extensionToolHandler";
import * as metaAgent from "../metaAgentServer";
import { resolveMcpEndpoint } from "../mcpEndpointRouting";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { createSharedMcpServer, ensureMcpAcceptHeader } from "../httpServer";
import { getExtensionLoader } from "@nimbalyst/runtime/extensions/ExtensionLoader";
import { getMCPToolDefinitions } from "@nimbalyst/runtime/extensions/ExtensionAIToolsBridge";
import { setExtensionPlatformService } from "@nimbalyst/runtime/extensions/ExtensionPlatformService";
import { getRegisteredTranscriptToolNames } from "@nimbalyst/runtime/ui/AgentTranscript/contributions/TranscriptToolWidgetContributions";
import { extensionServerConfigKey } from "@nimbalyst/runtime/ai/server/services/mcpTopology";

describe("ensureMcpAcceptHeader", () => {
  it("passes through an already-compliant header", () => {
    expect(ensureMcpAcceptHeader("application/json, text/event-stream")).toBe(
      "application/json, text/event-stream",
    );
  });

  it("passes through a compliant header regardless of order", () => {
    expect(ensureMcpAcceptHeader("text/event-stream, application/json")).toBe(
      "text/event-stream, application/json",
    );
  });

  // Antigravity's Cascade call_mcp_tool bridge sends this -- observed live
  // 2026-09-14, rejected by the SDK transport with a 406.
  it("corrects a missing Accept header", () => {
    expect(ensureMcpAcceptHeader(undefined)).toBe("application/json, text/event-stream");
  });

  it("corrects a header naming only application/json", () => {
    expect(ensureMcpAcceptHeader("application/json")).toBe("application/json, text/event-stream");
  });

  it("corrects a header naming only text/event-stream", () => {
    expect(ensureMcpAcceptHeader("text/event-stream")).toBe("application/json, text/event-stream");
  });

  it("corrects an unrelated Accept header", () => {
    expect(ensureMcpAcceptHeader("*/*")).toBe("application/json, text/event-stream");
  });
});

async function withMcpClient<T>(server: Server, run: (client: Client) => Promise<T>): Promise<T> {
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "gemini-test", version: "1" });
  try {
    await server.connect(serverWire);
    await client.connect(clientWire);
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function searchTools(client: Client, query: string): Promise<Array<{ name: string; inputSchema: object }>> {
  const result = await client.callTool({ name: "tool_search", arguments: { query } });
  return JSON.parse((result.content as Array<{ text: string }>)[0].text);
}

function callTool(client: Client, name: string, args: object = {}, meta?: Record<string, string>) {
  return client.callTool({ name: "call_tool", arguments: { name, arguments_json: JSON.stringify(args) }, _meta: meta });
}

it.each([undefined, { timeoutMs: 25_000 }])(
  "advertises a renderer tool's widget to main and uses the endpoint's MCP name (interactive: %o)", async interactive => {
  const loader = getExtensionLoader();
  const id = "example.fixture";
  setExtensionPlatformService({
    getExtensionsDirectory: async () => "/extensions",
    getAllExtensionsDirectories: async () => ["/extensions"],
    listDirectories: async () => [],
    readFile: async () => "",
    writeFile: async () => {},
    fileExists: async () => true,
    loadModule: async () => ({
      aiTools: [{
        name: "inspect",
        description: "Fixture tool",
        handler: async () => ({ success: true }),
        transcriptWidget: () => null,
        interactive,
      }],
    }),
    injectStyles: () => () => {},
    resolvePath: (root, relative) => `${root}/${relative}`,
    findFiles: async () => [],
    isExtensionVisibleForChannel: async () => true,
  });
  const prior = getRegisteredTranscriptToolNames();
  try {
    expect((await loader.loadExtension({
      path: "/extensions/fixture",
      manifest: { id, name: "Fixture", version: "1.0.0", main: "index.js" },
    })).success).toBe(true);
    const definitions = getMCPToolDefinitions();
    expect(definitions).toContainEqual(expect.objectContaining({ extensionId: id, hasTranscriptWidget: true }));
    expect(definitions.find(definition => definition.extensionId === id)?.interactive).toEqual(interactive);
    vi.spyOn(workspaceTools, "getAvailableExtensionTools").mockResolvedValue(definitions);
    const server = createSharedMcpServer("/project", undefined, { kind: "extension", extensionShortName: "fixture" });
    const { tools } = await withMcpClient(server, client => client.listTools());
    expect(tools).toHaveLength(1);
    expect(getRegisteredTranscriptToolNames().filter(name => !prior.includes(name))).toEqual(
      tools.map(tool => `mcp__${extensionServerConfigKey("fixture")}__${tool.name}`),
    );
  } finally {
    await loader.unloadExtension(id);
    vi.restoreAllMocks();
  }
});

it("forwards provider call metadata and abort to the direct extension tool handler", async () => {
  const dispatch = vi.spyOn(rendererTools, "handleExtensionTool")
    .mockResolvedValue({ content: [{ type: "text", text: "done" }], isError: false });
  const server = createSharedMcpServer("/project", "origin", { kind: "extension", extensionShortName: "fixture" });
  const meta = { "claudecode/toolUseId": "toolu_direct", progressToken: "progress-direct" };
  try {
    await withMcpClient(server, async client => {
      await client.callTool({ name: "fixture_choose", arguments: {}, _meta: meta });
    });
    expect(dispatch).toHaveBeenCalledWith(
      "fixture_choose", "fixture_choose", {}, "origin", "/project", undefined,
      expect.objectContaining({ method: "tools/call", params: expect.objectContaining({ _meta: meta }) }),
      expect.objectContaining({ signal: expect.anything(), sendNotification: expect.any(Function) }),
    );
  } finally {
    dispatch.mockRestore();
  }
});

describe("Gemini tool proxy", () => {
  afterEach(() => {
    setActiveExtensionDevTools(undefined);
    vi.restoreAllMocks();
  });

  it.each([true, false])("discovers the direct first-party catalogs with tracker and settings access %s", async enabled => {
    const keys = ["nimbalyst", "nimbalyst-host", "nimbalyst-situational"];
    if (enabled) keys.push("nimbalyst-trackers");
    const proxy = createSharedMcpServer("/project", "origin", { kind: "proxy" }, !enabled, undefined, new Set(keys));
    await withMcpClient(proxy, async client => {
      for (const configKey of keys) {
        const direct = createSharedMcpServer("/project", "origin", { kind: "firstParty", configKey }, !enabled);
        const { tools } = await withMcpClient(direct, endpoint => endpoint.listTools());
        expect(tools.length).toBeGreaterThan(0);
        for (const { name, inputSchema } of tools) {
          const matches = await searchTools(client, name);
          expect(matches, name).toEqual([expect.objectContaining({ name, inputSchema })]);
        }
      }
      if (!enabled) {
        for (const name of ["tracker_ready", "settings_get_overview"]) {
          const denied = await callTool(client, name);
          expect(denied.isError).toBe(true);
        }
      }
    });
  });

  it("discovers enabled host and extension tools and routes by their advertised owner", async () => {
    const fixture = (extensionId: string) => ({
      name: "send_prompt", description: "Fixture", extensionId, scope: "global" as const,
      inputSchema: { type: "object" as const, properties: {} },
    });
    const listed = vi.spyOn(workspaceTools, "getAvailableExtensionTools")
      .mockResolvedValue([fixture("example.first"), fixture("example.second")]);
    const dispatch = vi.spyOn(rendererTools, "handleExtensionTool")
      .mockResolvedValue({ content: [{ type: "text", text: "done" }], isError: false });
    const server = createSharedMcpServer("/project", "origin", { kind: "proxy" }, true, undefined,
      new Set(["nimbalyst-host", "nimbalyst-second"]));
    const name = "mcp__nimbalyst-second__send_prompt";
    await withMcpClient(server, async client => {
      const search = async (query: string) => (await searchTools(client, query)).map(tool => tool.name);
      expect(await search("get_session_coaching_signals")).toEqual(["get_session_coaching_signals"]);
      expect(await search(name)).toEqual([name]);
      expect(await search("mcp__nimbalyst-first__send_prompt")).toEqual([]);
      expect(await search("tracker_ready")).toEqual([]);
      expect(await search("settings_get_overview")).toEqual([]);
      const meta = { "claudecode/toolUseId": "toolu_fixture", progressToken: "progress-fixture" };
      expect((await callTool(client, name, {}, meta)).isError).toBe(false);
      expect(dispatch).toHaveBeenCalledWith(
        "send_prompt", name, {}, "origin", "/project", "example.second",
        expect.objectContaining({ method: "tools/call", params: expect.objectContaining({ _meta: meta }) }),
        expect.objectContaining({ signal: expect.anything(), sendNotification: expect.any(Function) }),
      );
      listed.mockResolvedValue([]);
      expect((await callTool(client, name)).isError).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  it("uses the running dev server's schemas and rechecks availability on invocation", async () => {
    const callDev = vi.fn(async () => ({ content: [{ type: "text" as const, text: "done" }] }));
    const list = async () => ({ tools: [{
      name: "fixture_dev", inputSchema: { type: "object" as const, required: ["value"], properties: { value: { type: "string" } } },
    }] });
    const factory = vi.fn(() => ({ list, call: callDev }));
    const server = createSharedMcpServer("/project", "origin", { kind: "proxy" }, false, undefined,
      new Set(["nimbalyst-extension-dev"]));
    const name = "mcp__nimbalyst-extension-dev__fixture_dev";
    await withMcpClient(server, async client => {
      setActiveExtensionDevTools(factory);
      expect(await searchTools(client, "fixture_dev")).toEqual([expect.objectContaining({ name })]);
      expect((await callTool(client, name)).isError).toBe(true);
      expect((await callTool(client, name, { value: "test" })).content).toEqual([{ type: "text", text: "done" }]);
      expect(factory).toHaveBeenLastCalledWith("/project", "origin");
      expect(callDev).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({
        name: "fixture_dev", arguments: { value: "test" },
      }) }));
      setActiveExtensionDevTools(undefined);
      expect((await callTool(client, name, { value: "test" })).isError).toBe(true);
      expect(callDev).toHaveBeenCalledTimes(1);
    });
  });

  it("uses session visibility for backend discovery and routes a visible tool to its owning module", async () => {
    const ext = {
      name: "notes.lookup", method: "lookup", moduleId: "worker", extensionId: "example.notes", description: "Lookup",
      inputSchema: { type: "object" as const, properties: {} },
    };
    const listed = vi.spyOn(workspaceTools, "getAvailableBackendTools").mockResolvedValue([ext, {
      ...ext, name: "notes.private", audience: "owned-sessions",
    }]);
    vi.spyOn(workspaceTools, "getAvailableExtensionTools").mockResolvedValue([]);
    vi.spyOn(workspaceTools, "resolveBackendWorkspacePath").mockResolvedValue("/project");
    const dispatch = vi.spyOn(backendTools, "handleBackendTool")
      .mockResolvedValue({ content: [{ type: "text", text: "done" }], isError: false });
    const server = createSharedMcpServer("/worktree", undefined, { kind: "proxy" }, false, undefined, new Set(["nimbalyst-notes"]));
    const name = "mcp__nimbalyst-notes__notes_lookup";
    await withMcpClient(server, async client => {
      expect((await callTool(client, "mcp__nimbalyst-notes__notes_private")).isError).toBe(true);
      expect((await callTool(client, name)).isError).toBe(false);
      expect(dispatch).toHaveBeenCalledWith("notes.lookup", name, {}, "/project", {
        sessionId: null, caller: "agent", extensionId: "example.notes",
      });
      listed.mockResolvedValue([ext, { ...ext, extensionId: "other.notes" }]);
      expect((await callTool(client, name)).isError).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  it("lists two small tools and dispatches only discoverable targets with the connection's identity", async () => {
    const endpoint = resolveMcpEndpoint("/mcp/proxy");
    expect(endpoint).toEqual({ kind: "proxy" });
    const dispatch = vi.spyOn(metaAgent, "dispatchMetaAgentTool").mockResolvedValue("queued");
    const server = createSharedMcpServer("/project", "origin", endpoint!, true,
      new Set(["send_prompt", "list_recent_sessions", "settings_get_overview", "applyDiff"]));
    const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "gemini-test", version: "1" });
    try {
      await server.connect(serverWire);
      await client.connect(clientWire);
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(["tool_search", "call_tool"]);
      const search = await client.callTool({ name: "tool_search", arguments: { query: "send_prompt" } });
      expect(search.content).toEqual([{ type: "text", text: expect.stringContaining('"inputSchema"') }]);
      expect(search.content).toEqual([{ type: "text", text: expect.stringContaining('"send_prompt"') }]);
      const args = { sessionId: "sibling", prompt: "status" };
      const result = await client.callTool({ name: "call_tool", arguments: { name: "send_prompt", arguments_json: JSON.stringify(args) } });
      expect(result.content).toEqual([{ type: "text", text: "queued" }]);
      expect(dispatch).toHaveBeenCalledWith("send_prompt", "origin", "/project", args);
      for (const name of ["send_prompt", "settings_get_overview", "applyDiff", "tracker_list", "call_tool"]) {
        const call = name === "send_prompt" ? { name, arguments: args } : { name: "call_tool", arguments: { name, arguments_json: "{}" } };
        expect((await client.callTool(call)).isError).toBe(true);
      }
      for (const arguments_json of ["[]", "{", "{}", '{"prompt":99,"sessionId":"sibling"}']) {
        expect((await client.callTool({ name: "call_tool", arguments: { name: "send_prompt", arguments_json } })).isError).toBe(true);
      }
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.close();
      dispatch.mockRestore();
    }
  });
});
