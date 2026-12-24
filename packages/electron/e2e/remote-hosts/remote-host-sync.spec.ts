/**
 * A remote host reached through Nimbalyst sync in a real app.
 *
 * The host is a real process of this repository, the service is the real relay
 * worker in a local workerd, and ssh is a stand-in on the app's PATH that runs
 * the host's own bridge until the spec makes it fail. Turns are scripted, so
 * nothing is paid for (`syncHostProgram.ts`).
 *
 * Nothing leaves this machine. The app runs with the built-in development
 * address (`http://localhost:8790`), where this spec answers: it renews a
 * made-up sign-in, passes what is the relay's to the worker, and gives 404 to
 * everything else. Port 8790 has to be free.
 *
 * What a person does here is done on the page: Settings, Remote hosts.
 *
 * Needs a build of the current source. Without touching `out/`:
 *   pnpm exec electron-vite build --outDir=temptests/<x>-out
 *   NIMBALYST_E2E_MAIN_PATH=$PWD/temptests/<x>-out/main/index.js \
 *     pnpm exec playwright test e2e/remote-hosts/remote-host-sync.spec.ts
 * The renderer of that build, beside its main, is served by this spec, so no
 * dev server is needed. Without one there, the dev server's is used.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { launchElectronApp, createTempWorkspace, TEST_TIMEOUTS } from '../helpers';
import { PLAYWRIGHT_TEST_SELECTORS } from '../utils/testHelpers';

const REPO = path.resolve(__dirname, '../../../..');
const PORT = 8790;
const ORIGIN = `http://localhost:${PORT}`;
const ACCOUNT = { orgId: 'org-e2e', userId: 'member-e2e' };

test.skip(process.platform === 'win32', 'needs a shell script as ssh');

let base: string;
const cleanups: Array<() => unknown> = [];

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

const jwt = (n: number) => ['e2e', Buffer.from(JSON.stringify({ org: ACCOUNT.orgId, sub: ACCOUNT.userId, exp: Math.floor(Date.now() / 1000) + 3_600, n })).toString('base64url'), 'unsigned'].join('.');
/** What the test worker takes for a signed-in person. A host's own token passes as it is. */
const forWorker = (header: string | undefined) => (header?.startsWith('Bearer e2e.') ? `Bearer user:${ACCOUNT.orgId}:${ACCOUNT.userId}` : header);
/** Requests a desktop made of the relay's part of the service. */
const asked: string[] = [];

async function startService(): Promise<void> {
  const { build } = require('esbuild') as typeof import('esbuild');
  const { Miniflare, convertV4MiniflareOptions } = require('miniflare') as any;
  const bundle = await build({ entryPoints: [path.join(REPO, 'packages/personal-sync/src/__tests__/relayWorker.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false, external: ['cloudflare:workers'] });
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-10-01',
    durableObjects: { RELAY_ROOM: { className: 'TestRelayRoom', useSQLite: true }, RELAY_HOST_ENROLLMENT: { className: 'TestEnrollment', useSQLite: true } },
    bindings: { WORKER_INTERNAL_SECRET: 'internal-secret-test-only' }, stripCfConnectingIp: false,
  }));
  cleanups.push(() => worker.dispose());
  const target = await worker.ready as URL;
  let tokens = 0;
  const server = http.createServer((request, response) => {
    const url = request.url ?? '/';
    if (url === '/auth/refresh') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ session_token: 'e2e-session', session_jwt: jwt(++tokens), user_id: ACCOUNT.userId, org_id: ACCOUNT.orgId, email: 'e2e@example.test', expires_at: new Date(Date.now() + 86_400_000).toISOString() }));
      return;
    }
    if (!url.startsWith('/auth/relay-host/')) { response.statusCode = 404; response.end('Not Found'); return; }
    if (request.headers.authorization?.startsWith('Bearer e2e.')) asked.push(url);
    const { authorization } = request.headers;
    // The worker signs for the address it is asked at, which both sides know as this one.
    const onward = http.request({ host: target.hostname, port: target.port, path: url, method: request.method, headers: { ...request.headers, ...(authorization ? { authorization: forWorker(authorization) } : {}), 'cf-connecting-ip': '10.0.0.1' } },
      (reply) => { response.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(response); });
    onward.on('error', () => { response.statusCode = 502; response.end(); });
    request.pipe(onward);
  });
  server.on('upgrade', (request, socket, head) => {
    if (!/^\/sync\/[^?]*:relay\?/.test(request.url ?? '')) { socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); return; }
    if (request.headers.authorization?.startsWith('Bearer e2e.')) asked.push('socket');
    const onward = net.connect(Number(target.port), target.hostname, () => {
      const lines = [`GET ${request.url} HTTP/1.1`];
      for (let i = 0; i < request.rawHeaders.length; i += 2) {
        const [name, value] = [request.rawHeaders[i], request.rawHeaders[i + 1]];
        lines.push(`${name}: ${name.toLowerCase() === 'authorization' ? forWorker(value) : value}`);
      }
      onward.write(`${lines.join('\r\n')}\r\n\r\n`);
      onward.write(head);
      onward.pipe(socket);
      socket.pipe(onward);
    });
    onward.on('error', () => socket.destroy());
    socket.on('error', () => onward.destroy());
    socket.on('close', () => onward.destroy());
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(PORT, resolve); });
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
}

// ---------------------------------------------------------------------------
// The windows' own files
// ---------------------------------------------------------------------------

let rendererUrl: string | undefined;
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.png': 'image/png' };

/** Serves the renderer that was built with the main bundle under test. */
async function serveRenderer(): Promise<void> {
  const main = process.env.NIMBALYST_E2E_MAIN_PATH;
  const root = main && path.join(path.dirname(main), '../renderer');
  if (!root || !fs.existsSync(path.join(root, 'index.html'))) return;
  const server = http.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    const file = path.join(root, name === '/' ? 'index.html' : name);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { response.statusCode = 404; response.end(); return; }
    response.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
    fs.createReadStream(file).pipe(response);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  rendererUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

// ---------------------------------------------------------------------------
// The host, and ssh to it
// ---------------------------------------------------------------------------

const stateDir = () => path.join(base, 'host', 'state');
const projectDir = () => path.join(base, 'host', 'project');
const turns = () => (fs.existsSync(path.join(stateDir(), 'turns.log')) ? fs.readFileSync(path.join(stateDir(), 'turns.log'), 'utf8').split('\n').filter(Boolean) : []);
const upFile = () => path.join(base, 'bin', 'up');

async function startHost(): Promise<void> {
  const { build } = require('esbuild') as typeof import('esbuild');
  const dist = path.join(base, 'programs');
  await build({
    entryPoints: { command: path.join(REPO, 'packages/node/src/bin/nimbalyst-node.ts'), host: path.join(__dirname, 'syncHostProgram.ts') },
    outdir: path.join(dist, 'bin'), outExtension: { '.js': '.mjs' }, bundle: true, splitting: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', logLevel: 'silent',
    alias: { '@nimbalyst/collab-protocol': path.join(REPO, 'packages/collab-protocol/src/index.ts'), '@nimbalyst/runtime': path.join(REPO, 'packages/runtime/src') },
  });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dist, 'node_modules'));
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  fs.mkdirSync(projectDir());
  const child: ChildProcess = spawn(process.execPath, [path.join(dist, 'bin/host.mjs'), stateDir(), path.join(base, 'host', 'host.sqlite'), path.join(REPO, 'packages/electron/src/main/database/sqlite/schemas'), ORIGIN], {
    env: { HOME: path.join(base, 'host'), PATH: process.env.PATH, TMPDIR: base }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let said = '';
  child.stderr!.on('data', (chunk) => { said += chunk; fs.appendFileSync(path.join(base, 'host.log'), chunk); });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  cleanups.push(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  await expect.poll(() => said, { timeout: 20_000 }).toContain('host-serving ');
  // Runs the host's own bridge in place of itself while `up` is there; its pid is kept so that it can be cut off.
  fs.writeFileSync(path.join(base, 'bin', 'ssh'), [
    '#!/bin/sh',
    `if [ ! -e '${upFile()}' ]; then echo "ssh: connect to host devbox port 22: Connection refused" >&2; exit 255; fi`,
    'for last; do :; done',
    'eval "set -- $last"',
    'shift',
    `echo $$ >> '${path.join(base, 'bin', 'pids')}'`,
    `exec '${process.execPath}' '${path.join(dist, 'bin/command.mjs')}' "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
}

/** ssh stops working, and the connections it carries end. Only a bridge of this run's own host is signalled. */
function endSsh(): void {
  fs.rmSync(upFile(), { force: true });
  for (const pid of fs.readFileSync(path.join(base, 'bin', 'pids'), 'utf8').split('\n').filter(Boolean)) {
    let command = '';
    try { command = execFileSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }); } catch { continue; }
    if (command.includes(path.join(base, 'programs')) && command.includes('bridge')) process.kill(Number(pid), 'SIGTERM');
  }
}

// ---------------------------------------------------------------------------
// A computer
// ---------------------------------------------------------------------------

interface Computer { app: ElectronApplication; page: Page; profile: string; invoke<T>(channel: string, ...args: unknown[]): Promise<T> }

async function launch(name: string, withSsh: boolean): Promise<Computer> {
  const home = path.join(base, name);
  const profile = path.join(home, 'profile');
  const workspace = path.join(home, 'project');
  if (!fs.existsSync(profile)) {
    fs.mkdirSync(profile, { recursive: true });
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(profile, 'app-settings.json'), JSON.stringify({ sessionSync: { enabled: false, serverUrl: ORIGIN, environment: 'development' } }));
    fs.writeFileSync(path.join(profile, 'stytch-credentials.enc'), JSON.stringify({ sessionToken: 'e2e-session', sessionJwt: jwt(0), userId: ACCOUNT.userId, email: 'e2e@example.test', expiresAt: Date.now() + 86_400_000, orgId: ACCOUNT.orgId, personalOrgId: ACCOUNT.orgId, personalUserId: ACCOUNT.userId }), { mode: 0o600 });
  }
  const electronRoot = path.resolve(__dirname, '../..');
  const launcher = path.join(home, 'launch.cjs');
  // As in remote-host-removal.spec.ts, and never this machine's keychain.
  fs.writeFileSync(launcher, `
    const { app, safeStorage } = require('electron');
    safeStorage.isEncryptionAvailable = () => false;
    app.setPath('userData', ${JSON.stringify(profile)});
    app.setPath('appData', ${JSON.stringify(home)});
    app.setAppPath(${JSON.stringify(electronRoot)});
    require(${JSON.stringify(process.env.NIMBALYST_E2E_MAIN_PATH ?? path.join(electronRoot, 'out/main/index.js'))});
  `);
  const app = await launchElectronApp({
    mainPath: launcher, workspace, preserveTestDatabase: true, recordVideo: false,
    env: {
      ...(rendererUrl ? { ELECTRON_RENDERER_URL: rendererUrl } : {}),
      NODE_ENV: 'development', NIMBALYST_USER_DATA_DIR: profile, NIMBALYST_USER_DATA_PATH: profile, NIMBALYST_CDP_PORT: '0',
      PATH: `${path.join(base, withSsh ? 'bin' : 'no-ssh')}${path.delimiter}${process.env.PATH}`,
    },
  });
  cleanups.push(() => app.close().catch(() => {}));
  const page = await app.firstWindow();
  await expect(page.locator(PLAYWRIGHT_TEST_SELECTORS.agentModeButton)).toBeVisible({ timeout: TEST_TIMEOUTS.SIDEBAR_LOAD });
  return {
    app, page, profile,
    invoke: <T>(channel: string, ...args: unknown[]) => page.evaluate(([channelName, rest]) => window.electronAPI.invoke(channelName as string, ...(rest as unknown[])), [channel, args] as const) as Promise<T>,
  };
}

const hostOf = async (computer: Computer) => (await computer.invoke<any[]>('remote-hosts:list'))[0];
const shot = (computer: Computer, name: string) => computer.page.screenshot({ path: path.join(REPO, 'e2e_test_output/remote-host-sync', `${name}.png`) });

/** What a person reads on the page's Hosts, in the run's output and as a picture. A code is not printed. */
async function say(computer: Computer, name: string): Promise<void> {
  const cards = await computer.page.getByTestId('remote-host-card').allInnerTexts();
  console.log(`[${name}] ${cards.join(' || ').replace(/nimbalyst-host:1:\S+/g, '<code>').replace(/\n+/g, ' | ')}`);
  await computer.page.getByTestId('remote-host-card').first().scrollIntoViewIfNeeded();
  await shot(computer, name.replace(/ /g, '-'));
}

/** The one session of the host, as a person opens it. */
async function openSession({ page }: Computer): Promise<void> {
  await page.locator(PLAYWRIGHT_TEST_SELECTORS.agentModeButton).click();
  const history = page.getByRole('button', { name: 'Show Session history' });
  if (await history.isVisible()) await history.click();
  const header = page.getByTestId('host-session-group').locator('[aria-expanded]').first();
  await expect(header).toBeVisible();
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  await page.getByTestId('host-session-row').click();
}

async function openSettings(computer: Computer): Promise<void> {
  await computer.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].webContents.send('set-content-mode', 'settings'); });
  await computer.page.getByTestId('settings-scope-application').click();
  await computer.page.getByTestId('settings-route-remote-hosts').click();
}

test.beforeAll(async () => {
  test.setTimeout(90_000);
  base = fs.realpathSync(await createTempWorkspace());
  for (const name of ['bin', 'no-ssh', 'host']) fs.mkdirSync(path.join(base, name));
  fs.writeFileSync(path.join(base, 'no-ssh', 'ssh'), '#!/bin/sh\necho "ssh: Could not resolve hostname" >&2\nexit 255\n', { mode: 0o755 });
  fs.writeFileSync(upFile(), '');
  await serveRenderer();
  await startService();
  await startHost();
});

test.afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  if (base) fs.rmSync(base, { recursive: true, force: true });
});

test('a host is used through sync when ssh fails, and by a second computer that never had ssh to it', async () => {
  test.setTimeout(300_000);
  const office = await launch('office', true);
  let routeId = '';

  const { page } = office;
  const card = page.getByTestId('remote-host-card');
  const reachSwitch = card.getByRole('switch', { name: 'Reach devbox through Nimbalyst sync' });

  await test.step('added on the page with the switch on, it is set up through ssh and stays on ssh', async () => {
    await openSettings(office);
    const form = page.getByRole('form', { name: 'Add a remote host' });
    const question = form.getByRole('switch', { name: 'Also reach this host through Nimbalyst sync' });
    await expect(question).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
    await form.getByLabel('Name', { exact: true }).fill('devbox');
    await form.getByLabel('SSH destination').fill('devbox');
    await form.getByLabel('Folder on the host').fill(projectDir());
    await form.getByRole('button', { name: 'Advanced' }).click();
    await form.getByLabel(/State directory/).fill(stateDir());
    await shot(office, 'add-form');
    await form.getByRole('button', { name: 'Add host' }).click();
    await expect(card).toContainText('Ready. Used when SSH is not available.', { timeout: 20_000 });
    await expect(reachSwitch).toHaveAttribute('aria-checked', 'true');
    routeId = (await hostOf(office)).routeId;
    expect(await hostOf(office)).toMatchObject({ status: { state: 'ready' }, ways: { inUse: 'ssh' }, sync: { on: true, devices: true } });
    expect(asked).not.toContain('socket');
    await say(office, 'added card');
  });

  const input = page.locator('[data-testid="host-session-transcript"] textarea');

  await test.step('a prompt over ssh', async () => {
    expect(await office.invoke<any>('remote-hosts:create-session', routeId, { folderId: (await hostOf(office)).folders[0].folderId, provider: 'claude-code', requestId: 'e2e-1' })).toMatchObject({ ok: true });
    await openSession(office);
    await input.fill('first, over ssh');
    await input.press('Enter');
    await expect(page.getByText('Finished: first, over ssh')).toBeVisible();
  });

  await test.step('ssh ends: the same session goes on through sync, and a question is answered there', async () => {
    endSsh();
    await expect.poll(async () => (await hostOf(office)).ways?.inUse, { timeout: 30_000 }).toBe('sync');
    console.log(`[status line] ${await page.getByTestId('host-session-status').innerText()}`);
    await input.fill('ask me through sync');
    await input.press('Enter');
    await page.getByRole('button', { name: /Blue/ }).or(page.getByText('Blue', { exact: true })).first().click();
    await shot(office, 'question');
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(page.getByText('Finished: ask me through sync')).toBeVisible();
    await shot(office, 'answered');
    expect(turns().filter((line) => line.startsWith('turn '))).toEqual(['turn first, over ssh', 'turn ask me through sync']);
    expect(turns().find((line) => line.startsWith('answer '))).toContain('Blue');
    expect(await hostOf(office)).toMatchObject({ ways: { inUse: 'sync', ssh: { state: 'failed', failure: { code: 'cannotConnect' } } }, sync: { state: 'inUse', asksBeforeOff: true }, outbox: 0 });
    await openSettings(office);
    await say(office, 'card');
  });

  await test.step('turning off the only way that works, and removing the last device, ask first', async () => {
    await reachSwitch.click();
    const question = card.getByRole('group');
    await expect(question).toContainText('It is the only way that works right now.');
    await say(office, 'switch question');
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(reachSwitch).toHaveAttribute('aria-checked', 'true');
    await card.getByRole('button', { name: 'Devices (1)' }).click();
    await card.getByTestId('remote-host-devices').getByRole('button', { name: /^Remove / }).click();
    await expect(question).toContainText('No device would have access.');
    await say(office, 'last device question');
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(card.getByRole('button', { name: 'Devices (1)' })).toBeVisible();
  });

  await test.step('a second computer is linked with a code from the page, removed, and let in again by asking', async () => {
    await card.getByRole('button', { name: 'Add a device' }).click();
    const code = await card.getByTestId('remote-host-code').innerText();
    expect(code).toMatch(/^nimbalyst-host:1:/);
    const laptop = await launch('laptop', false);
    await openSettings(laptop);
    const link = laptop.page.getByRole('form', { name: 'Link a host with a code' });
    await link.getByLabel('Code').fill(code.slice(0, 40));
    await expect(link.getByRole('alert')).toHaveText('This is not a complete code. Copy it again, from nimbalyst-host to the end.');
    await link.getByLabel('Code').fill(code);
    await expect(link.getByRole('group', { name: 'devbox' })).toBeVisible();
    await shot(laptop, 'code-pasted');
    await link.getByRole('button', { name: 'Link this host' }).click();
    await expect(laptop.page.getByText('Linked devbox.')).toBeVisible({ timeout: 25_000 });
    const linkedCard = laptop.page.getByTestId('remote-host-card');
    await expect(linkedCard).toContainText('Connected to devbox. No folder on it is shown here.', { timeout: 20_000 });
    await say(laptop, 'linked card');
    await expect(page.getByText(/^Added .+ \([0-9A-Z-]+\) to devbox with the code\.$/)).toBeVisible();
    await expect(card.getByRole('button', { name: 'Devices (2)' })).toBeVisible();
    await say(office, 'devices');

    await linkedCard.getByRole('button', { name: 'Add a folder' }).click();
    await linkedCard.getByRole('textbox', { name: 'Folder on devbox' }).fill(projectDir());
    await linkedCard.getByRole('button', { name: 'Add this folder' }).click();
    await expect.poll(async () => (await hostOf(laptop)).folders[0]?.projectId, { timeout: 15_000 }).toBeTruthy();
    await openSession(laptop);
    await expect(laptop.page.getByText('Finished: ask me through sync')).toBeVisible();
    await openSettings(laptop);

    // Both computers here have one name: this machine's.
    const other = card.getByTestId('remote-host-devices').locator('.remote-host-device').filter({ hasNotText: '(this computer)' });
    await other.getByRole('button', { name: /^Remove / }).click();
    await expect(page.getByText(/^Removed .+ \([0-9A-Z-]+\) from devbox\. It is still signed in/)).toBeVisible();
    await expect(linkedCard.getByRole('button', { name: 'Ask to join' })).toBeVisible({ timeout: 15_000 });
    await say(laptop, 'removed card');

    await linkedCard.getByRole('button', { name: 'Ask to join' }).click();
    const allow = card.getByRole('button', { name: 'Allow' });
    await expect(allow).toBeVisible({ timeout: 25_000 });
    const compared = await card.locator('.remote-host-compare').innerText();
    await expect(linkedCard.locator('.remote-host-compare')).toHaveText(compared);
    await say(office, 'request');
    await say(laptop, 'asking');
    await allow.click();
    await linkedCard.getByRole('button', { name: 'Yes, connect' }).click();
    await expect.poll(async () => (await hostOf(laptop)).ways?.inUse, { timeout: 25_000 }).toBe('sync');
    expect((await hostOf(laptop)).folders).toHaveLength(1);
    await other.getByRole('button', { name: /^Remove / }).click();
    await expect(card.getByRole('button', { name: 'Devices (1)' })).toBeVisible();
    await card.getByRole('button', { name: 'Earlier changes' }).click();
    await say(office, 'after the removals');
    await laptop.app.close();
  });

  await test.step('after a restart with ssh still failing, the host is reached through sync again', async () => {
    await office.app.close();
    const again = await launch('office', true);
    expect(await hostOf(again)).toMatchObject({ routeId, label: 'devbox' });
    await again.invoke('remote-hosts:retry', routeId);
    await expect.poll(async () => (await hostOf(again)).ways?.inUse, { timeout: 30_000 }).toBe('sync');
    const log = fs.readFileSync(path.join(again.profile, 'logs', 'main.log'), 'utf8');
    expect(log).not.toMatch(/nimbalyst-host:1:|Bearer |e2e-session/);
    // ssh is back: looked for by itself within a minute, and used again with nothing pressed.
    fs.writeFileSync(upFile(), '');
    await expect.poll(async () => (await hostOf(again)).ways?.inUse, { timeout: 80_000, intervals: [1_000] }).toBe('ssh');
    expect(await hostOf(again)).toMatchObject({ status: { state: 'ready' }, sync: { state: 'ready' } });
    // With ssh working the switch goes off at once, and everybody could be told.
    await openSettings(again);
    const last = again.page.getByTestId('remote-host-card');
    await last.getByRole('switch').click();
    await expect(last).toContainText('Off. This host is reached over SSH only.');
    await expect(last.getByRole('group')).toHaveCount(0);
    await expect(again.page.getByRole('list', { name: 'Notices' })).toHaveCount(0);
    await say(again, 'switched off');
    console.log(`[asked of the service] ${JSON.stringify(asked.reduce<Record<string, number>>((all, one) => ({ ...all, [one]: (all[one] ?? 0) + 1 }), {}))}`);
  });
});
