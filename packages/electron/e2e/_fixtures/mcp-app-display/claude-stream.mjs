// Scripted Claude Code stream. The SDK still runs normally and controls this
// process over its real stdin/stdout wire. MCP replies come from a stdio server.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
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
const resumeFlag = process.argv.find(arg => arg.startsWith('--resume='))?.slice('--resume='.length)
  ?? (process.argv.includes('--resume') ? process.argv[process.argv.indexOf('--resume') + 1] : undefined);
const controlOnly = process.argv.includes('--no-session-persistence');
const sessionId = resumeFlag ?? randomUUID();
const actionCapabilities = ['mcp_call_result_not_for_model_v1', 'mcp_call_check_permissions_v1'];
const capabilities = ['mcp_tool_ui_meta_v1', 'mcp_read_resource_v1', ...actionCapabilities];
const trace = data => appendFileSync(tracePath, JSON.stringify(data) + '\n');
const permissions = new Map();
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
        mcp_servers_applied: true, plugins_applied: true, capabilities: actionCapabilities };
      if (controlOnly) trace({ kind: 'control-start', pid: process.pid, resume: resumeFlag, persistSession: false });
      break;
    case 'mcp_status':
      response = { mcpServers: await connected };
      trace({ kind: 'mcp_status', bytes: Buffer.byteLength(JSON.stringify(response)) });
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
    case 'mcp_call': {
      if (request.tool !== 'mcp__fixture_app__private_action' || !request.result_not_for_model || !request.check_permissions) {
        throw new Error('Expected a checked, private call to the app-only tool');
      }
      const permissionId = randomUUID();
      const decision = new Promise(resolve => permissions.set(permissionId, resolve));
      trace({ kind: 'permission-request', controlOnly, tool: request.tool });
      emit({ type: 'control_request', request_id: permissionId, request: {
        subtype: 'can_use_tool', tool_name: request.tool, input: request.arguments,
        tool_use_id: `toolu_mcp_call_${permissionId}`, permission_suggestions: [],
      } });
      const permission = await decision;
      if (permission?.behavior !== 'allow') throw new Error('Expected existing workspace auto-approve');
      response = await mcp('tools/call', { name: 'private_action', arguments: permission.updatedInput });
      trace({ kind: 'app-call', pid: process.pid, sessionId, controlOnly, tool: request.tool,
        permission: permission.behavior, marker: response.structuredContent.marker });
      break;
    }
  }
  emit({ type: 'control_response', response: { subtype: 'success', request_id, response } });
}

async function turn() {
  const servers = await connected;
  emit({ type: 'system', subtype: 'init', capabilities, cwd: process.cwd(), model: 'claude-sonnet-4-6',
    tools: tools.map(tool => tool.fullName), slash_commands: [], skills: [], plugins: [],
    mcp_servers: servers.map(({ name, status }) => ({ name, status })) });
  const input = { marker: 'original input' };
  async function showApps(batch) {
    emit({ type: 'assistant', parent_tool_use_id: null, message: { id: randomUUID(), role: 'assistant', usage,
      model: 'claude-sonnet-4-6', stop_reason: 'tool_use',
      content: batch.map(tool => ({ type: 'tool_use', id: tool.id, name: tool.fullName, input })) } });
    for (const tool of batch) {
      const result = await mcp('tools/call', { name: tool.name, arguments: input });
      const content = result.content[0].text;
      emit({ type: 'user', parent_tool_use_id: null, tool_use_result: { ...result, content }, message: {
        role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content }],
      } });
    }
  }
  await showApps(tools.filter(tool => tool.name !== 'compare'));
  const release = new URL('./release-turn', import.meta.url);
  for (let tries = 0; !existsSync(release) && tries < 1500; tries++) await delay(20);
  if (!existsSync(release)) throw new Error('Test did not release the fixture turn');
  // Start the late resource only after the interactive assertions finish so
  // the deliberately withheld reply does not exceed the capture deadline.
  await showApps(tools.filter(tool => tool.name === 'compare'));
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
    if (message.type === 'control_response') {
      permissions.get(message.response.request_id)?.(message.response.response);
      permissions.delete(message.response.request_id);
    }
    if (message.type === 'user' && !started) {
      if (controlOnly) fail(new Error('Control-only process received a model prompt'));
      started = true;
      void turn().catch(fail);
    }
  }
} finally {
  server.stdin.end();
}
