// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as metaAgent from "../metaAgentServer";
import { resolveMcpEndpoint } from "../mcpEndpointRouting";
import { createSharedMcpServer, ensureMcpAcceptHeader } from "../httpServer";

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

describe("Gemini tool proxy", () => {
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
