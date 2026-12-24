/**
 * Removing a remote host in a real app, with every host down throughout.
 *
 * What was typed for a removed host stays on disk and nothing sends it, also
 * after the app starts again. The file system faults and the earlier version
 * are covered by the unit tests of `HostConnections` and the store; this is
 * the page, the files and the launch.
 *
 * No network and no real ssh: the app finds `ssh` on its PATH, and the first
 * folder on it holds a stand-in that notes the call and fails at once.
 *
 * Needs a main bundle of the current source. Without touching `out/`:
 *   pnpm exec electron-vite build --outDir=temptests/<x>-out
 *   NIMBALYST_E2E_MAIN_PATH=$PWD/temptests/<x>-out/main/index.js \
 *     pnpm exec playwright test e2e/remote-hosts/remote-host-removal.spec.ts
 */

import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { launchElectronApp, createTempWorkspace, TEST_TIMEOUTS } from '../helpers';
import { PLAYWRIGHT_TEST_SELECTORS } from '../utils/testHelpers';
import { createFileHostClientStore } from '../../../runtime/src/sync/hostSession/fileHostClientStore';
import { createHostListFile } from '../../src/main/services/remoteHosts/hostListFile';
import type { HostRecord } from '../../src/main/services/remoteHosts/hostList';

const LIST = 'remote-hosts-v2.json';
const OLD_BUNDLE = 'the main bundle is an old one: build it and set NIMBALYST_E2E_MAIN_PATH, see the top of this file';
const PROMPT = 'typed while the host was down';

/** One host per outcome, so one launch covers them all. */
const HOSTS = {
  kept: { key: 'rh_00000000-0000-4000-8000-00000000000a', label: 'Attic', alias: 'e2e-attic' },
  empty: { key: 'rh_00000000-0000-4000-8000-00000000000b', label: 'Barn', alias: 'e2e-barn' },
  locked: { key: 'rh_00000000-0000-4000-8000-00000000000c', label: 'Cellar', alias: 'e2e-cellar' },
  listFails: { key: 'rh_00000000-0000-4000-8000-00000000000d', label: 'Den', alias: 'e2e-den' },
};
type Host = (typeof HOSTS)[keyof typeof HOSTS];

const recordOf = ({ key, label, alias }: Host): HostRecord => ({
  hostKey: key, label, createdAt: 1,
  transports: { ssh: { alias } },
  folders: [{ folderId: key, path: '/work', projectId: 'prj_1', addedAt: 1 }],
});

test.skip(process.platform === 'win32' || process.getuid?.() === 0, 'needs a shell script as ssh, and a folder this user cannot write');

let base: string;
let profile: string;
let workspace: string;
let app: ElectronApplication | undefined;
let page: Page;

const storeDir = (host: Host) => path.join(profile, 'remote-hosts', host.key, 'unbound');
const clientFile = (host: Host) => path.join(storeDir(host), 'client.json');
const clientOf = (host: Host) => JSON.parse(fs.readFileSync(clientFile(host), 'utf8')) as { format: number; binding: unknown; outbox: Array<{ request: { text?: string } }>; sessions: unknown };
const setAsideFiles = (host: Host) => {
  const dir = path.join(storeDir(host), 'recovered');
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => path.join(dir, name)) : [];
};
const linesOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
/** Every run of the stand-in ssh, one line of arguments each. */
const sshCalls = () => linesOf(path.join(base, 'bin', 'calls.log'));
const callsTo = (host: Host, calls = sshCalls()) => calls.filter((line) => line.split(' ').includes(host.alias));
/** What this launch logged about remote hosts, one item per entry (an entry can take several lines). Every launch starts a new `main.log`. */
const mainLog = () => fs.readFileSync(path.join(profile, 'logs', 'main.log'), 'utf8').split(/\n(?=\[\d{4}-)/).filter((entry) => entry.includes('[RemoteHosts]'));

/** The data folder as an earlier run left it: four hosts reached before, each with a session list and a cached transcript. */
function seedProfile(): void {
  const list = createHostListFile({ dir: profile, report: () => {} });
  for (const [i, host] of Object.values(HOSTS).entries()) {
    list.put(recordOf(host));
    const store = createFileHostClientStore(storeDir(host));
    store.update(({ outbox }) => ({ next: { binding: { hostId: `host-${i}`, hostName: host.label, epoch: 'm:1', bootId: 'boot-1', protocol: 1 }, outbox }, result: undefined }));
    store.setSessionList({ fetchedAt: 1, sessions: [{ sessionId: 's1', projectId: 'prj_1', title: `Work on ${host.label}`, provider: 'claude-code', createdAt: 1, updatedAt: 1, status: 'idle', openDecisions: 0, queued: 0 }] });
    store.setRange('s1', { epoch: 'm:1', rows: [], cursor: 0, tailSeq: 0 });
    store.close();
    fs.writeFileSync(path.join(storeDir(host), '..', 'route.json'), JSON.stringify({ current: 'unbound' }));
  }
}

async function launch(): Promise<void> {
  const electronRoot = path.resolve(__dirname, '../..');
  const main = process.env.NIMBALYST_E2E_MAIN_PATH ?? path.join(electronRoot, 'out/main/index.js');
  // As in first-launch.spec.ts: settings stores follow appData, which the environment variable alone does not move.
  const launcher = path.join(base, 'launch.cjs');
  fs.writeFileSync(launcher, `
    const { app } = require('electron');
    app.setPath('userData', ${JSON.stringify(profile)});
    app.setPath('appData', ${JSON.stringify(base)});
    app.setAppPath(${JSON.stringify(electronRoot)});
    require(${JSON.stringify(main)});
  `);
  app = await launchElectronApp({
    mainPath: launcher,
    workspace,
    // Keeps the seeded data folder. The database is in it too, so nothing is shared with other specs.
    preserveTestDatabase: true,
    env: {
      NIMBALYST_USER_DATA_DIR: profile,
      NIMBALYST_USER_DATA_PATH: profile,
      NIMBALYST_CDP_PORT: '0',
      PATH: `${path.join(base, 'bin')}${path.delimiter}${process.env.PATH}`,
    },
  });
  expect(await app.evaluate(({ app: electron }) => electron.getPath('userData'))).toBe(profile);
  page = await app.firstWindow();
  await expect(page.locator(PLAYWRIGHT_TEST_SELECTORS.agentModeButton)).toBeVisible({ timeout: TEST_TIMEOUTS.SIDEBAR_LOAD });
}

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(([name, rest]) => window.electronAPI.invoke(name as string, ...(rest as unknown[])), [channel, args] as const) as Promise<T>;

const listed = async () => (await invoke<Array<{ label: string }>>('remote-hosts:list')).map(({ label }) => label);

/** Saves a prompt for a session of a host that is down. The call answers only once the host does, so it is not awaited. */
async function typePrompt(host: Host): Promise<void> {
  await page.evaluate(([key, folder, text]) => { void window.electronAPI.invoke('ai:queueRemotePrompt', key, folder, text).catch(() => {}); }, [`host:${host.key}:s1`, workspace, PROMPT] as const);
  await expect.poll(() => clientOf(host).outbox.map(({ request }) => request.text)).toEqual([PROMPT]);
  // It was tried, and the host is down.
  await expect.poll(() => callsTo(host).length, { timeout: 10_000 }).toBeGreaterThan(0);
}

/** What the menu's "Settings..." sends to the window, and then the page a person picks. */
async function openRemoteHosts(): Promise<Locator> {
  await app!.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].webContents.send('set-content-mode', 'settings'); });
  await page.getByTestId('settings-scope-application').click();
  await page.getByTestId('settings-route-remote-hosts').click();
  const panel = page.getByTestId('remote-hosts-panel');
  await expect(panel).toBeVisible();
  return panel;
}

const cardOf = (panel: Locator, host: Host) => panel.locator(`[data-testid="remote-host-card"][data-route-id="${host.key}"]`);

/** Notices already read: the page keeps them until they are dismissed. */
const shown: string[] = [];

/** Removes a host as a person does, and gives the notice that came of it. */
async function removeOnPage(panel: Locator, host: Host): Promise<string> {
  const notices = panel.locator('.remote-host-notice-text');
  const before = await notices.count();
  const card = cardOf(panel, host);
  await card.getByRole('button', { name: 'Remove', exact: true }).click();
  await card.getByRole('button', { name: 'Remove host', exact: true }).click();
  await expect(notices).toHaveCount(before + 1);
  const texts = await notices.allTextContents();
  const text = texts.find((notice) => !shown.includes(notice)) ?? '';
  shown.push(text);
  console.log(`[notice] ${text}`);
  return text;
}

test.beforeAll(async () => {
  base = fs.realpathSync(await createTempWorkspace());
  profile = path.join(base, 'profile');
  workspace = path.join(base, 'project');
  fs.mkdirSync(profile);
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.join(base, 'bin'));
  fs.writeFileSync(path.join(base, 'bin', 'ssh'), [
    '#!/bin/sh',
    'echo "$*" >> "${0%/*}/calls.log"',
    'echo "ssh: connect to host port 22: Connection refused" >&2',
    'exit 255',
    '',
  ].join('\n'), { mode: 0o755 });
  seedProfile();
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  if (base) fs.rmSync(base, { recursive: true, force: true });
});

test('a removed host keeps what was typed for it on disk, and no launch lists or reaches it again', async () => {
  test.setTimeout(150_000);
  await launch();
  expect(await listed(), `No host read from ${LIST}. If every host is missing, ${OLD_BUNDLE}`).toEqual(['Attic', 'Barn', 'Cellar', 'Den']);

  for (const host of [HOSTS.kept, HOSTS.locked, HOSTS.listFails]) await typePrompt(host);
  const panel = await openRemoteHosts();
  await expect(panel.getByTestId('remote-host-card')).toHaveCount(4);

  await test.step('with an unsent prompt: it is set aside byte for byte, and the outbox is empty', async () => {
    const host = HOSTS.kept;
    const route = path.join(storeDir(host), '..', 'route.json');
    const [client, routeBefore, parsed] = [fs.readFileSync(clientFile(host)), fs.readFileSync(route), clientOf(host)];
    expect(fs.existsSync(path.join(storeDir(host), 'ranges'))).toBe(true);

    expect(await removeOnPage(panel, host)).toBe('Removed Attic. 1 request it had not confirmed was kept on this computer.');
    await expect(cardOf(panel, host)).toHaveCount(0);

    const copies = setAsideFiles(host);
    expect(copies.map((file) => file.endsWith('.set-aside')), `No copy set aside. Unless removal changed, ${OLD_BUNDLE}`).toEqual([true]);
    expect(fs.readFileSync(copies[0]).equals(client)).toBe(true);
    expect(clientOf(host)).toEqual({ ...parsed, outbox: [] });
    expect(fs.readFileSync(route).equals(routeBefore)).toBe(true);
    expect(fs.existsSync(path.join(storeDir(host), 'ranges'))).toBe(false);
  });

  await test.step('with nothing unsent: its folder goes', async () => {
    expect(await removeOnPage(panel, HOSTS.empty)).toBe('Removed Barn.');
    await expect(cardOf(panel, HOSTS.empty)).toHaveCount(0);
    expect(fs.readdirSync(path.join(profile, 'remote-hosts')).filter((name) => name.startsWith(HOSTS.empty.key))).toEqual([]);
  });

  await test.step('its saved state cannot be written: the removal fails, and says nothing of requests set aside', async () => {
    const host = HOSTS.locked;
    const client = fs.readFileSync(clientFile(host));
    fs.chmodSync(storeDir(host), 0o500);
    try {
      const notice = await removeOnPage(panel, host);
      expect(notice).toMatch(/^Removing Cellar failed\. The reason given was: “EACCES/);
      expect(notice).not.toContain('set aside');
      await expect(cardOf(panel, host)).toBeVisible();
      expect(fs.readFileSync(clientFile(host)).equals(client)).toBe(true);
    } finally {
      fs.chmodSync(storeDir(host), 0o700);
    }
  });

  await test.step('the list cannot be written: the removal fails with the prompt set aside, and removing it again works', async () => {
    const host = HOSTS.listFails;
    const inTheWay = path.join(profile, `${LIST}.tmp`);
    const client = fs.readFileSync(clientFile(host));
    fs.mkdirSync(inTheWay);
    const calls = callsTo(host).length;
    expect(await removeOnPage(panel, host)).toMatch(/^Removing Den failed\. 1 request it had not confirmed was set aside on this computer and was no longer waiting to be sent\./);
    await expect(cardOf(panel, host).getByRole('button', { name: 'Connect', exact: true })).toBeEnabled();
    expect(clientOf(host).outbox).toEqual([]);
    expect(setAsideFiles(host).map((file) => fs.readFileSync(file).equals(client))).toEqual([true]);

    fs.rmdirSync(inTheWay);
    expect(await removeOnPage(panel, host)).toBe('Removed Den. 1 request it had not confirmed was kept on this computer.');
    await expect(cardOf(panel, host)).toHaveCount(0);
    expect(setAsideFiles(host).map((file) => fs.readFileSync(file).equals(client))).toEqual([true]);
    expect(callsTo(host)).toHaveLength(calls);
  });

  // Cellar is still listed, with its prompt unsent. It is the control: a launch does connect for it, so the same
  // launch leaving the others alone says something.
  const removed = [HOSTS.kept, HOSTS.empty, HOSTS.listFails];
  for (const which of ['first', 'second']) {
    await test.step(`the ${which} launch after it: no card, no group, no connection`, async () => {
      await app!.close();
      const calls = sshCalls().length;
      await launch();
      expect(await listed()).toEqual(['Cellar']);
      await page.locator(PLAYWRIGHT_TEST_SELECTORS.agentModeButton).click();
      const groups = page.getByTestId('host-session-group');
      await expect(groups).toHaveCount(1);
      await expect(groups).toHaveAttribute('data-route-id', HOSTS.locked.key);
      await expect.poll(() => callsTo(HOSTS.locked, sshCalls().slice(calls)).length, { timeout: 10_000 }).toBeGreaterThan(0);
      const cards = (await openRemoteHosts()).getByTestId('remote-host-card');
      await expect(cards).toHaveCount(1);
      await expect(cards).toHaveAttribute('data-route-id', HOSTS.locked.key);

      const [newCalls, log] = [sshCalls().slice(calls), mainLog()];
      expect(log.filter((entry) => entry.includes('remote-hosts:launch-start')), log.join('\n')).toEqual([expect.stringContaining(HOSTS.locked.key)]);
      for (const host of removed) {
        expect(callsTo(host, newCalls)).toEqual([]);
        expect(log.filter((entry) => entry.includes(host.key) || entry.includes(host.alias))).toEqual([]);
      }
      console.log(`[${which} launch] ssh runs: ${newCalls.length}, all for ${HOSTS.locked.alias}`);
    });
  }
  // What was typed is still where the removals left it.
  for (const host of [HOSTS.kept, HOSTS.listFails]) {
    expect(clientOf(host).outbox).toEqual([]);
    expect(setAsideFiles(host).map((file) => fs.readFileSync(file, 'utf8').includes(PROMPT))).toEqual([true]);
  }
});
