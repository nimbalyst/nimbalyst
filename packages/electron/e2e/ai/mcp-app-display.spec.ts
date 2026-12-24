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
const fixtureLink = 'https://example.test/mcp-app-link';

test('renders an MCP App, routes its actions, and enforces network and navigation policies', async () => {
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
      workspace, recordVideo: false, permissionMode: 'none',
      chromiumArgs: [
        `--host-resolver-rules=MAP ${exactHost} 127.0.0.1, MAP ${wildcardChild} 127.0.0.1`,
        `--ignore-certificate-errors-spki-list=${certificatePin}`,
      ],
      env: { ANTHROPIC_API_KEY: '', NIMBALYST_USER_DATA_DIR: join(workspace, 'app-data') },
    });
    await app.evaluate(({ shell }) => {
      const urls: string[] = [];
      Object.assign(globalThis, { mcpAppExternalUrls: urls });
      shell.openExternal = async url => { urls.push(url); };
    });
    const openedLinks = () => app!.evaluate(() =>
      (globalThis as typeof globalThis & { mcpAppExternalUrls: string[] }).mcpAppExternalUrls);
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
      // Use the launcher's usual permission mode through real settings so the
      // test can change it after exercising the existing approval dialog.
      await api.invoke('permissions:setPermissionMode', workspace, 'allow-all');
      await api.invoke('permissions:setAllowAllUsesClassifier', workspace, false);
      const trust = await api.invoke('permissions:getTrustState', workspace);
      const saved = await api.invoke('ai:saveProjectSettings', workspace, { customClaudeCodePath: cli });
      // Guard against silently exercising the installed main bundle.
      await api.invoke('mcp-app:open', { workspacePath: workspace, sessionId: 'absent', callId: 'absent', toolName: 'mcp__fixture_app__show' });
      return { saved, trust };
    }, { workspace, cli });
    expect(config).toMatchObject({ saved: { success: true }, trust: { permissionMode: 'allow-all', allowAllUsesClassifier: false } });

    const setTheme = async (theme: 'light' | 'dark') => {
      await page.evaluate(theme => (window as any).electronAPI.send('set-theme', theme), theme);
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}-theme\\b`));
    };
    await setTheme('dark');
    const turn = page.evaluate(async ({ workspace, sessionId }) => {
      return (window as any).electronAPI.invoke('ai:sendMessage', 'Show the fixture app.', { mode: 'agent' }, sessionId, workspace);
    }, { workspace, sessionId });
    void turn.catch(() => {});
    const getTrace = async () => (await readFile(join(fixture, 'control.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line));

    const primaryCard = page.locator('.mcp-app-card').filter({ hasText: 'Original tool text' });
    const comparisonCard = page.locator('.mcp-app-card').filter({ hasText: 'Comparison tool text' });
    const anchor = primaryCard.getByTestId('mcp-app-anchor');
    const comparisonAnchor = comparisonCard.getByTestId('mcp-app-anchor');
    await expect(anchor).toHaveCount(1);
    await expect(primaryCard.getByText(allowed.origin, { exact: false })).toBeVisible();
    // The app comes first; the tool's text result is collapsed beneath it.
    expect(await anchor.evaluate(el => el.nextElementSibling?.querySelector('[data-testid="mcp-app-text-result"]')?.textContent)).toBe('Original tool text');
    const iframe = page.locator(`[id="${await anchor.getAttribute('aria-owns')}"]`);
    const guest = iframe.contentFrame();
    await expect(guest.locator('#status')).toHaveText('null / inline / tools enabled');
    // WebRTC reaches hosts outside the app's declared CSP, so the host removes it before the app's scripts.
    expect(await guest.locator('body').evaluate(() => { const w = window as unknown as Record<string, unknown>; delete w.RTCPeerConnection; return [typeof w.RTCPeerConnection, typeof w.webkitRTCPeerConnection]; })).toEqual(['undefined', 'undefined']);
    await expect(guest.locator('#arguments')).toHaveText('original input');
    await expect(guest.locator('#result')).toHaveText('original structured result / original sidecar');
    const scheme = guest.locator('meta[name="color-scheme"]');
    await expect(scheme).toHaveAttribute('content', 'dark');
    const clickGuest = (selector: string) => guest.locator(selector).evaluate((button: HTMLButtonElement) => button.click());
    await clickGuest('#app-action');
    await expect(page.getByText('Allow this tool?', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Allow Once', exact: true }).click();
    await expect(guest.locator('#action-reply')).toHaveText('app click 1 / app-only result');
    expect((await getTrace()).filter(row => row.kind === 'app-call')).toEqual([
      expect.objectContaining({ controlOnly: false, permission: 'allow', marker: 'app click 1' }),
    ]);
    await page.evaluate(async workspace => {
      await (window as any).electronAPI.invoke('permissions:setPermissionMode', workspace, 'bypass-all');
    }, workspace);

    const queued = page.locator('.prompt-queue-item').filter({ hasText: 'Fixture message from the app' });
    for (let index = 1; index <= 5; index++) {
      await clickGuest('#app-message');
      await expect(guest.locator('#message-reply')).toHaveText(`Queued ${index}`);
    }
    await clickGuest('#app-message');
    await expect(guest.locator('#message-reply')).toHaveText('Failed 6');
    await expect(primaryCard.getByRole('status')).toHaveText('App message limit reached. Send a prompt to continue.');
    await expect(queued.getByText('From fixture.app MCP App', { exact: true })).toHaveCount(5);
    const composer = page.locator('.ai-chat-input-field:visible');
    await composer.pressSequentially('Reset app messages');
    await clickGuest('#app-message');
    await expect(guest.locator('#message-reply')).toHaveText('Failed 7');
    await expect(primaryCard.getByRole('status')).toBeVisible();
    await composer.press('ControlOrMeta+Shift+Enter');
    const typedQueued = page.locator('.prompt-queue-item').filter({ hasText: 'Reset app messages' });
    await expect(typedQueued).toHaveCount(1);
    await expect(primaryCard.getByRole('status')).toHaveCount(0);
    await clickGuest('#app-message');
    await expect(guest.locator('#message-reply')).toHaveText('Queued 8');
    await expect(queued).toHaveCount(6);
    // The queue proof is complete. Cancel the queued follow-up to isolate the
    // control-only resume on the same Claude Code conversation.
    for (let index = 6; index > 0; index--) {
      await queued.first().getByTitle('Cancel this prompt').click();
      await expect(queued).toHaveCount(index - 1);
    }
    await typedQueued.getByTitle('Cancel this prompt').click();
    await expect(typedQueued).toHaveCount(0);
    await expect(queued).toHaveCount(0);
    await writeFile(join(fixture, 'release-turn'), 'ready');
    expect((await turn).content).toContain('Fixture turn complete');

    await clickGuest('#app-action');
    await expect(guest.locator('#action-reply')).toHaveText('app click 2 / app-only result');
    await clickGuest('#app-action');
    await expect(guest.locator('#action-reply')).toHaveText('app click 3 / app-only result');
    const trace = await getTrace();
    const starts = trace.filter(row => row.kind === 'control-start');
    const actions = trace.filter(row => row.kind === 'app-call');
    expect(starts).toEqual([expect.objectContaining({ resume: actions[0].sessionId, persistSession: false })]);
    expect(actions.slice(1)).toEqual([2, 3].map(click => expect.objectContaining({
      pid: starts[0].pid, controlOnly: true, permission: 'allow', marker: `app click ${click}`,
    })));
    expect(actions[0].pid).not.toBe(starts[0].pid);
    expect(await page.locator('.rich-transcript-message').filter({ hasText: 'app-only result' }).count()).toBe(0);

    await expect(comparisonAnchor).toHaveCount(1);
    const comparisonFrame = page.locator(`[id="${await comparisonAnchor.getAttribute('aria-owns')}"]`);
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
    await expect(remoteFrame.locator('#status')).toHaveText('null / inline / tools enabled');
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

    await setTheme('light');
    await expect(scheme).toHaveAttribute('content', 'light');
    await expect(iframe).toHaveAttribute('src', originalSrc!);
    await setTheme('dark');
    await expect(scheme).toHaveAttribute('content', 'dark');
    await expect(guest.locator('body')).toHaveAttribute('data-open-links', 'true');
    await clickGuest('#app-link');
    await expect(guest.locator('#link-reply')).toHaveText('Link opened');
    expect(await openedLinks()).toEqual([fixtureLink]);
    await expect(iframe).toHaveAttribute('src', originalSrc!);
    const screenshotPath = process.env.MCP_APP_DARK_SCREENSHOT;
    if (screenshotPath) {
      await primaryCard.scrollIntoViewIfNeeded();
      await expect(iframe).toBeVisible();
      await primaryCard.screenshot({ path: screenshotPath });
    }

    await primaryCard.getByRole('button', { name: 'Open in tab' }).click();
    const appTab = page.getByRole('region', { name: 'MCP App tab' });
    const tabAnchor = appTab.getByTestId('mcp-app-tab-anchor');
    await expect(tabAnchor).toHaveCount(1);
    const tabFrame = page.locator(`[id="${await tabAnchor.getAttribute('aria-owns')}"]`);
    await expect(iframe).toHaveCount(0);
    await expect(tabFrame).toBeVisible();
    await expect(tabFrame.contentFrame().locator('#status')).toHaveText('null / inline / tools enabled');
    await expect(tabFrame.contentFrame().locator('#arguments')).toHaveText('original input');
    await expect(tabFrame.contentFrame().locator('#result')).toHaveText('original structured result / original sidecar');
    await expect(tabFrame.contentFrame().locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'dark');
    const tabGuest = tabFrame.contentFrame();
    await expect(tabGuest.locator('body')).toHaveAttribute('data-open-links', 'true');
    await tabGuest.locator('#app-link').evaluate((button: HTMLButtonElement) => button.click());
    await expect(tabGuest.locator('#link-reply')).toHaveText('Link opened');
    expect(await openedLinks()).toEqual([fixtureLink, fixtureLink]);
    await expect(appTab.getByText('fixture.app', { exact: true })).toBeVisible();
    const tabButton = page.locator('[data-tab-type="mcp-app"]');
    await expect(tabButton.getByText('fixture.app', { exact: true })).toBeVisible();
    await tabButton.dblclick();
    await expect(primaryCard.getByRole('button', { name: 'Return to tab' })).toBeHidden();
    await appTab.getByRole('button', { name: 'Back to conversation' }).click();
    await expect(primaryCard.getByRole('button', { name: 'Return to tab' })).toBeVisible();
    await expect(primaryCard.getByTestId('mcp-app-text-result')).toHaveText('Original tool text');
    await primaryCard.getByRole('button', { name: 'Return to tab' }).click();
    await expect(tabFrame.contentFrame().locator('#result')).toHaveText('original structured result / original sidecar');
    await tabButton.getByTitle('Close tab').click();
    await expect(tabFrame).toHaveCount(0);
    await expect(anchor).toHaveCount(1);
    const returnedFrame = page.locator(`[id="${await anchor.getAttribute('aria-owns')}"]`);
    await expect(returnedFrame.contentFrame().locator('#result')).toHaveText('original structured result / original sidecar');

    await anchor.scrollIntoViewIfNeeded();
    // Exercise navigation in the guest independent of overlay positioning.
    await returnedFrame.contentFrame().locator('#navigate').evaluate((button: HTMLButtonElement) => button.click());
    await expect(returnedFrame).toHaveCount(0);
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
