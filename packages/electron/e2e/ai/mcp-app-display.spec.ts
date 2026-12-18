import { expect, test } from '@playwright/test';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { chmod, cp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { createTempWorkspace, launchElectronApp, waitForAppReady } from '../helpers';
import { createTestSession } from '../utils/interactivePromptTestHelpers';
import { dismissAPIKeyDialog, switchToAgentMode } from '../utils/testHelpers';

async function endpoint(body: string, tls?: { key: Buffer; cert: Buffer }) {
  const requests: string[] = [];
  const server = tls ? createHttpsServer(tls) : createServer();
  const sockets = tls ? new WebSocketServer({ noServer: true }) : undefined;
  if (sockets) server.on('upgrade', (request, socket, head) => {
    requests.push(request.url ?? '');
    sockets.handleUpgrade(request, socket, head, client => client.close());
  });
  server.on('request', (request, response) => {
    requests.push(request.url ?? '');
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain' });
    response.end(body);
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected a loopback socket');
  return {
    origin: `http://127.0.0.1:${addr.port}`, port: addr.port, requests,
    close: () => {
      for (const client of sockets?.clients ?? []) client.terminate();
      sockets?.close();
      server.close();
    },
  };
}

const exactHost = 'resolved.mcp-app.test';
const wildcardChild = 'child.nested.mcp-app.test';

test('renders a captured MCP App and enforces its network and navigation policies', async () => {
  test.setTimeout(55_000);
  const allowed = await endpoint('declared network OK');
  const alternate = await endpoint('comparison network OK');
  const workspace = await createTempWorkspace();
  const fixture = join(workspace, 'mcp-app-fixture');
  let app: Awaited<ReturnType<typeof launchElectronApp>> | undefined;
  let loopback: Awaited<ReturnType<typeof endpoint>> | undefined;
  try {
    await cp(join(__dirname, '../_fixtures/mcp-app-display'), fixture, { recursive: true });
    const keyPath = join(workspace, 'fixture-key.pem');
    const certPath = join(workspace, 'fixture-cert.pem');
    await promisify(execFile)('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${exactHost}`,
      '-keyout', keyPath, '-out', certPath,
    ]);
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
    const certificatePin = createHash('sha256').update(spki).digest('base64');
    loopback = await endpoint('resolved endpoint OK', { key, cert });
    const loopbackOrigins = {
      exact: `https://${exactHost}:${loopback.port}`,
      wildcard: `https://*.nested.mcp-app.test:${loopback.port}`,
      child: `https://${wildcardChild}:${loopback.port}`,
      socket: `wss://${exactHost}:${loopback.port}`,
    };
    const root = Buffer.from(await realpath(workspace)).toString('hex');
    const asset = 'mcp-app-test.png';
    await writeFile(join(workspace, asset), Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jc9sAAAAASUVORK5CYII=', 'base64'));
    await writeFile(join(fixture, 'origins.json'), JSON.stringify({
      allowed: allowed.origin, alternate: alternate.origin, workspaceAsset: `nim-preview://${root}/${asset}`, loopbackOrigins,
    }));
    const cli = join(fixture, 'claude-fixture');
    const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    await writeFile(cli, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(fixture, 'claude-stream.mjs'))} "$@"\n`);
    await chmod(cli, 0o700);
    app = await launchElectronApp({
      workspace, recordVideo: false,
      chromiumArgs: [
        `--host-resolver-rules=MAP ${exactHost} 127.0.0.1, MAP ${wildcardChild} 127.0.0.1`,
        `--ignore-certificate-errors-spki-list=${certificatePin}`,
      ],
      env: { ANTHROPIC_API_KEY: '', NIMBALYST_USER_DATA_DIR: join(workspace, 'app-data') },
    });
    const page = await app.firstWindow();
    const workspaceCspViolations: string[] = [];
    page.on('console', message => {
      const detail = message.text();
      if (detail.includes(asset) && detail.includes('Content Security Policy directive')) workspaceCspViolations.push(detail);
    });
    await waitForAppReady(page);
    await dismissAPIKeyDialog(page);
    await switchToAgentMode(page);

    const sessionId = await createTestSession(page, workspace, { title: 'MCP App fixture' });
    const otherSession = await createTestSession(page, workspace, { title: 'Other fixture workstream' });
    await page.locator(`#session-list-item-${sessionId}`).click();
    const config = await page.evaluate(async ({ workspace, cli }) => {
      const api = (window as any).electronAPI;
      const saved = await api.invoke('ai:saveProjectSettings', workspace, { customClaudeCodePath: cli });
      // Guard against silently exercising the installed main bundle.
      await api.invoke('mcp-app:open', { workspacePath: workspace, sessionId: 'absent', callId: 'absent', toolName: 'mcp__fixture_app__show' });
      return saved;
    }, { workspace, cli });
    expect(config).toMatchObject({ success: true });

    const turn = await page.evaluate(async ({ workspace, sessionId }) => {
      return (window as any).electronAPI.invoke('ai:sendMessage', 'Show the fixture app.', { mode: 'agent' }, sessionId, workspace);
    }, { workspace, sessionId });
    expect(turn.content).toContain('Fixture turn complete');
    const statuses = (await readFile(join(fixture, 'control.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line));
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ kind: 'mcp_status', bytes: expect.any(Number) });
    console.log(`Fixture MCP status RPCs: ${statuses.length}, response bytes: ${statuses[0].bytes}`);

    const primaryCard = page.locator('.mcp-app-card').filter({ hasText: 'Original tool text' });
    const comparisonCard = page.locator('.mcp-app-card').filter({ hasText: 'Comparison tool text' });
    const anchor = primaryCard.getByTestId('mcp-app-anchor');
    const comparisonAnchor = comparisonCard.getByTestId('mcp-app-anchor');
    await expect(anchor).toHaveCount(1);
    await expect(comparisonAnchor).toHaveCount(1);
    await expect(primaryCard.getByText(allowed.origin, { exact: false })).toBeVisible();
    expect(await anchor.evaluate(el => el.previousElementSibling?.textContent)).toBe('Original tool text');
    const iframe = page.locator(`[id="${await anchor.getAttribute('aria-owns')}"]`);
    const comparisonFrame = page.locator(`[id="${await comparisonAnchor.getAttribute('aria-owns')}"]`);
    const guest = iframe.contentFrame();
    await expect(guest.locator('#status')).toHaveText('null / inline / display only');
    await expect(guest.locator('#arguments')).toHaveText('original input');
    await expect(guest.locator('#result')).toHaveText('original structured result / original sidecar');
    await expect(guest.locator('#mode')).toHaveText('inline');
    await expect(guest.locator('#policy')).toHaveText('declared network OK / denied');
    await expect(guest.locator('body')).toHaveAttribute('data-csp', 'blocked');
    await expect(guest.locator('body')).toHaveAttribute('data-workspace-fetch', 'blocked');
    await expect(guest.locator('body')).toHaveAttribute('data-workspace-image', 'blocked');
    await expect.poll(() => workspaceCspViolations.some(detail => detail.includes('connect-src'))).toBe(true);
    await expect.poll(() => workspaceCspViolations.some(detail => detail.includes('img-src'))).toBe(true);
    await expect(guest.locator('body')).toHaveAttribute('data-network-image', 'blocked');
    await expect(comparisonFrame.contentFrame().locator('#policy')).toHaveText('comparison network OK / denied');
    expect(allowed.requests).toEqual(['/start']);
    expect(alternate.requests).toEqual(['/start']);

    const remoteCard = page.locator('.mcp-app-card').filter({ hasText: 'Remote tool text' });
    const remoteAnchor = remoteCard.getByTestId('mcp-app-anchor');
    await remoteAnchor.scrollIntoViewIfNeeded();
    const remoteFrame = page.locator(`[id="${await remoteAnchor.getAttribute('aria-owns')}"]`).contentFrame();
    await expect(remoteCard.getByText(loopbackOrigins.exact, { exact: false })).toBeVisible();
    await expect(remoteCard.getByText(loopbackOrigins.wildcard, { exact: false })).toBeVisible();
    await expect(remoteFrame.locator('#status')).toHaveText('null / inline / display only');
    await expect(remoteFrame.locator('#resolved-policy')).toHaveText('denied / denied');
    await expect(remoteFrame.locator('body')).toHaveAttribute('data-socket', 'denied');
    await expect(guest.locator('#resolved-policy')).toHaveText('resolved endpoint OK / resolved endpoint OK');
    await expect(guest.locator('body')).toHaveAttribute('data-socket', 'connected');
    // The stdio app proves the same DNS aliases and TLS endpoint work in an
    // opaque frame. No remote HTTP request or WebSocket handshake reaches it.
    expect(loopback.requests.toSorted()).toEqual(['/stdio-exact', '/stdio-socket', '/stdio-wildcard']);

    const originalSrc = await iframe.getAttribute('src');
    await page.locator(`#session-list-item-${otherSession}`).click();
    await expect(anchor).toHaveCount(0);
    await page.locator(`#session-list-item-${sessionId}`).click();
    await expect(primaryCard.getByTestId('mcp-app-text-result')).toHaveText('Original tool text');
    await expect(iframe).toHaveAttribute('src', originalSrc!);
    await expect(guest.locator('#result')).toHaveText('original structured result / original sidecar');
    expect(allowed.requests).toEqual(['/start']);
    expect(alternate.requests).toEqual(['/start']);

    await anchor.scrollIntoViewIfNeeded();
    // Exercise navigation in the guest independent of overlay positioning.
    await guest.locator('#navigate').evaluate((button: HTMLButtonElement) => button.click());
    await expect(iframe).toHaveCount(0);
    expect(alternate.requests).toEqual(['/start']);
    await expect(comparisonFrame).toHaveCount(1);
    // The ordinary card is still usable after authority is revoked.
    await page.locator('.rich-transcript-tool-button')
      .filter({ has: page.locator('[title="mcp__fixture_app__show"]') }).click();
    await expect(page.getByText('Original tool text', { exact: true })).toBeVisible();
  } finally {
    await app?.close();
    allowed.close();
    alternate.close();
    loopback?.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
