import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

const { allowed, alternate, workspaceAsset, loopbackOrigins } = JSON.parse(await readFile(new URL('./origins.json', import.meta.url), 'utf8'));
const apps = [
  { name: 'show', uri: 'ui://mcp-app-fixture/view.html', origin: allowed, denied: alternate, result: 'Original tool text', probe: 'stdio' },
  { name: 'compare', uri: 'ui://mcp-app-fixture/compare.html', origin: alternate, denied: allowed, result: 'Comparison tool text' },
  { name: 'remote', uri: 'ui://mcp-app-fixture/remote.html', result: 'Remote tool text', probe: 'remote' },
];
const tools = apps.map(({ name, uri }) => ({
  name, description: 'Show the fixture app',
  inputSchema: { type: 'object', properties: { marker: { type: 'string' } } },
  _meta: { ui: { resourceUri: uri, visibility: ['model', 'app'] } },
}));
tools.push({
  name: 'private_action', description: 'Echo an app action',
  inputSchema: { type: 'object', properties: { marker: { type: 'string' } } },
  _meta: { ui: { visibility: ['app'] } },
});

function html({ origin, denied, probe }) {
  return `<!doctype html><title>Fixture app</title>
<p id="status">Starting</p>
<p id="arguments"></p><p id="result"></p><p id="policy"></p><p id="mode"></p><p id="resolved-policy"></p>
<button id="navigate">Navigate</button>
${probe === 'stdio' ? '<button id="app-action">Call tool</button><button id="app-message">Send message</button><button id="app-link">Open link</button><p id="action-reply"></p><p id="message-reply"></p><p id="link-reply"></p>' : ''}
<script>
const send = (fields) => parent.postMessage({ jsonrpc: '2.0', ...fields }, '*');
const request = (id, method, params) => send({ id, method, params });
const text = (id, body) => { document.getElementById(id).textContent = body };
let actionCount = 0;
let messageCount = 0;
document.getElementById('app-action')?.addEventListener('click', () => {
  request(10, 'tools/call', { name: 'private_action', arguments: { marker: 'app click ' + ++actionCount } });
});
document.getElementById('app-message')?.addEventListener('click', () => {
  request(10 + ++messageCount, 'ui/message', { role: 'user', content: [{ type: 'text', text: 'Fixture message from the app' }] });
});
document.getElementById('app-link')?.addEventListener('click', () => {
  request(3, 'ui/open-link', { url: 'https://example.test/mcp-app-link' });
});
addEventListener('message', ({ source, data }) => {
  if (source !== parent || data?.jsonrpc !== '2.0') return;
  if (data.id === 1 && data.result) {
    text('status', self.origin + ' / ' + data.result.hostContext.availableDisplayModes.join(',') +
      ' / ' + ('serverTools' in data.result.hostCapabilities ? 'tools enabled' : 'display only'));
    document.body.dataset.openLinks = String('openLinks' in data.result.hostCapabilities);
    send({ method: 'ui/notifications/initialized' });
    request(2, 'ui/request-display-mode', { mode: 'fullscreen' });
  }
  if (data.id === 2 && data.result) text('mode', data.result.mode);
  if (data.id === 3) text('link-reply', data.error || data.result?.isError ? 'Link rejected' : 'Link opened');
  if (data.id === 10) text('action-reply', data.result?.isError ? data.result.content[0].text :
    (data.error?.message ?? data.result?.structuredContent?.marker + ' / ' + data.result?._meta?.marker));
  if (data.id > 10) text('message-reply', (data.error || data.result?.isError ? 'Failed ' : 'Queued ') + (data.id - 10));
  if (data.method === 'ui/notifications/tool-input') text('arguments', data.params.arguments.marker);
  if (data.method === 'ui/notifications/tool-result') {
    text('result', data.params.structuredContent.marker + ' / ' + data.params._meta.marker);
    send({ method: 'ui/notifications/size-changed', params: { height: ${probe === 'stdio' ? 275 : 180} } });
  }
  if (data.method === 'ui/resource-teardown') send({ id: data.id, result: {} });
});
${probe ? `
Promise.all(${JSON.stringify([
    `${loopbackOrigins.exact}/${probe}-exact`, `${loopbackOrigins.child}/${probe}-wildcard`,
  ])}.map(url => fetch(url).then(response => response.text(), () => 'denied')))
  .then(parts => text('resolved-policy', parts.join(' / ')));
const socket = new WebSocket(${JSON.stringify(`${loopbackOrigins.socket}/${probe}-socket`)});
socket.onopen = () => { document.body.dataset.socket = 'connected'; socket.close(); };
socket.onerror = () => { document.body.dataset.socket = 'denied'; };
` : ''}
${origin ? `
const denied = ${JSON.stringify(denied)};
const workspace = ${JSON.stringify(workspaceAsset)};
addEventListener('securitypolicyviolation', event => {
  if (event.effectiveDirective === 'connect-src' && event.blockedURI.startsWith(denied)) {
    document.body.dataset.csp = 'blocked';
  }
  if (event.effectiveDirective === 'img-src' && event.blockedURI.startsWith(denied)) {
    document.body.dataset.networkImage = 'blocked';
  }
});
Promise.all([
  fetch(${JSON.stringify(origin + '/start')}).then(response => response.text()),
  fetch(denied + '/undeclared').then(() => 'unexpectedly allowed', () => 'denied'),
]).then(parts => text('policy', parts.join(' / ')));
fetch(workspace).then(
  () => { document.body.dataset.workspaceFetch = 'loaded'; },
  () => { document.body.dataset.workspaceFetch = 'blocked'; },
);
for (const src of [workspace, denied + '/image']) {
  const image = document.createElement('img');
  image.alt = '';
  if (src === workspace) {
    image.onload = () => { document.body.dataset.workspaceImage = 'loaded'; };
    image.onerror = () => { document.body.dataset.workspaceImage = 'blocked'; };
  }
  image.src = src;
  document.body.append(image);
}
document.getElementById('navigate').onclick = () => { location.href = denied + '/navigation'; };
` : ''}
request(1, 'ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'fixture', version: '1.0.0' }, appCapabilities: {} });
</script>`;
}

function respond(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'Fixture App Server', version: '1.0.0' },
      };
    case 'tools/list': return { tools };
    case 'resources/read': {
      const app = apps.find(app => app.uri === params.uri);
      if (!app) throw new Error('Unknown resource');
      return { contents: [{ uri: app.uri, mimeType: 'text/html;profile=mcp-app', text: html(app),
        _meta: { ui: { csp: { connectDomains: [
          ...(app.origin ? [app.origin] : []),
          ...(app.probe ? [loopbackOrigins.exact, loopbackOrigins.wildcard, loopbackOrigins.socket] : []),
        ] } } } }] };
    }
    case 'tools/call': {
      if (params.name === 'private_action') return {
        content: [{ type: 'text', text: 'Private tool result' }],
        structuredContent: { marker: params.arguments.marker },
        _meta: { marker: 'app-only result' },
      };
      const app = apps.find(app => app.name === params.name);
      if (!app) throw new Error('Unknown tool');
      return {
        content: [{ type: 'text', text: app.result }],
        structuredContent: { marker: 'original structured result' },
        _meta: { marker: 'original sidecar' },
      };
    }
    default: throw new Error('Unknown method: ' + method);
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  try {
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: respond(method, params) }));
  } catch (error) {
    console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: error.message } }));
  }
}
