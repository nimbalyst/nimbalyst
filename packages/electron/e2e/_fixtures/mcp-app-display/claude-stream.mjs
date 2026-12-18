// Scripted Claude Code stream. The SDK still runs normally and controls this
// process over its real stdin/stdout wire. MCP replies come from a stdio server.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

if (process.argv.includes('--version')) {
  console.log('2.1.351 (Claude Code)');
  process.exit(0);
}

const server = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const pending = new Map();
let messageId = 0;
createInterface({ input: server.stdout }).on('line', line => {
  const reply = JSON.parse(line);
  const receiver = pending.get(reply.id);
  pending.delete(reply.id);
  if (reply.error) receiver?.reject(Error(reply.error.message));
  else receiver?.resolve(reply.result);
});
function mcp(method, params) {
  const id = ++messageId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

const serverName = 'fixture.app';
const remoteServerName = 'fixture.remote';
const tools = ['show', 'compare', 'remote'].map(name => ({
  name, fullName: `mcp__fixture_${name === 'remote' ? 'remote' : 'app'}__${name}`, id: `toolu_mcp_app_${name}`,
}));
const resourceRequests = new Set();
let allRequested;
const waitingForReads = new Promise(resolve => { allRequested = resolve; });
let emitComplete;
const finalResult = new Promise(resolve => { emitComplete = resolve; });
const tracePath = new URL('./control.jsonl', import.meta.url);
const sessionId = randomUUID();
const capabilities = ['mcp_tool_ui_meta_v1', 'mcp_read_resource_v1'];
const connected = mcp('initialize', {
  protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture CLI', version: '1.0.0' },
}).then(async ({ serverInfo }) => {
  const catalog = (await mcp('tools/list')).tools;
  return [
    { name: serverName, status: 'connected', source: 'project', config: { type: 'stdio', command: process.execPath },
      serverInfo, tools: catalog.filter(tool => tool.name !== 'remote') },
    // Exercise main's real SDK transport classification with deterministic
    // resource replies from the same fixture process.
    { name: remoteServerName, status: 'connected', source: 'project', config: { type: 'http', url: 'https://fixture-mcp.test' },
      serverInfo, tools: catalog.filter(tool => tool.name === 'remote') },
  ];
});
const emit = data => console.log(JSON.stringify({ session_id: sessionId, uuid: randomUUID(), ...data }));
const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

async function control({ request, request_id }) {
  let response = {};
  switch (request.subtype) {
    case 'initialize':
      response = { commands: [], models: [], agents: [], account: {}, output_style: 'default',
        available_output_styles: [], hooks_applied: true, hook_on_failure_supported: true,
        mcp_servers_applied: true, plugins_applied: true };
      break;
    case 'mcp_status':
      response = { mcpServers: await connected };
      appendFileSync(tracePath, JSON.stringify({ kind: 'mcp_status', bytes: Buffer.byteLength(JSON.stringify(response)) }) + '\n');
      break;
    case 'mcp_read_resource':
      if (request.serverName !== (request.uri.endsWith('/remote.html') ? remoteServerName : serverName)) {
        throw new Error('Wrong server name');
      }
      resourceRequests.add(request.uri);
      if (resourceRequests.size === tools.length) allRequested();
      // The second app's original tool result reaches the provider before the
      // final model result, but its resource reply follows the final result.
      if (request.uri.endsWith('/compare.html')) await finalResult;
      response = await mcp('resources/read', { uri: request.uri });
      break;
  }
  emit({ type: 'control_response', response: { subtype: 'success', request_id, response } });
}

async function turn() {
  const servers = await connected;
  emit({ type: 'system', subtype: 'init', capabilities, cwd: process.cwd(), model: 'claude-sonnet-4-6',
    tools: tools.map(tool => tool.fullName), slash_commands: [], skills: [], plugins: [],
    mcp_servers: servers.map(({ name, status }) => ({ name, status })) });
  const input = { marker: 'original input' };
  emit({ type: 'assistant', parent_tool_use_id: null, message: { id: randomUUID(), role: 'assistant', usage,
    model: 'claude-sonnet-4-6', stop_reason: 'tool_use',
    content: tools.map(tool => ({ type: 'tool_use', id: tool.id, name: tool.fullName, input })) } });
  for (const tool of tools) {
    const result = await mcp('tools/call', { name: tool.name, arguments: input });
    const content = result.content[0].text;
    emit({ type: 'user', parent_tool_use_id: null, tool_use_result: { ...result, content }, message: {
      role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content }],
    } });
  }
  await waitingForReads;
  emit({ type: 'assistant', parent_tool_use_id: null, message: { id: randomUUID(), role: 'assistant', usage,
    model: 'claude-sonnet-4-6', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Fixture turn complete' }] } });
  emit({ type: 'result', subtype: 'success', num_turns: 1, is_error: false, result: 'Fixture turn complete',
    duration_ms: 10, duration_api_ms: 0, total_cost_usd: 0, usage, modelUsage: {}, permission_denials: [] });
  emitComplete();
}

function fail(error) {
  console.error(error);
  server.stdin.end();
  process.exit(1);
}

try {
  let started = false;
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    if (message.type === 'control_request') void control(message).catch(fail);
    if (message.type === 'user' && !started) {
      started = true;
      void turn().catch(fail);
    }
  }
} finally {
  server.stdin.end();
}
