// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDashboardGrantStore, type DashboardGrantStore } from '../dashboardGrantStore';
import { createDashboardAccess, type DashboardAccessDeps } from '../dashboardViewAccess';
import { createDashboardWriteAttribution, expectedAgentEditResult } from '../dashboardWriteAttribution';

let dir = '';
let docPath = '';
let reportPath = '';
let store: DashboardGrantStore;
const V1 = '<html><body><h1>Queue</h1><script>/* v1 */</script></body></html>\n';
const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const report = { sourceTime: '2026-12-18T08:00:00Z', complete: true, rows: [{ number: 42, title: 'Fix it' }] };

function deps(): DashboardAccessDeps {
  return {
    store,
    chooseReport: async () => reportPath,
    readReport: async () => ({ ok: true, report }),
    now: () => new Date('2026-12-18T09:00:00.000Z'),
  };
}

function open(bytes: string) {
  const view = createDashboardAccess(deps()).attach({
    handle: 'h', doc: { projectPath: dir, documentPath: docPath, digest: digest(bytes) }, isCurrent: () => true, send: () => undefined,
  });
  view.setVisible(true);
  return view;
}

/** Approve `reviews` for recurring refresh against the bytes currently on disk. */
async function approve() {
  const view = open(await readFile(docPath, 'utf8'));
  await view.read('reviews');
  await view.choose('reviews');
  const reviewId = (await view.state()).aliases[0].review!.id;
  await view.grant('reviews', { mode: 'refresh', fields: ['number', 'title'], reviewId });
  view.dispose();
}

function attribution() {
  const carried: Array<[string, string]> = [];
  const api = createDashboardWriteAttribution({
    store: () => store,
    now: () => new Date('2026-12-18T10:00:00.000Z'),
    onCarried: (documentPath, to) => carried.push([documentPath, to]),
  });
  return { api, carried };
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'dashboard-writes-')));
  docPath = join(dir, 'queue.dashboard.html');
  reportPath = join(dir, 'reviews.json');
  await writeFile(docPath, V1);
  await writeFile(reportPath, '{}');
  store = createDashboardGrantStore(() => join(dir, 'grants.json'));
  await approve();
});
afterEach(async () => {
  await new Promise(resolve => setTimeout(resolve, 10));
  await store.flush();
  await rm(dir, { recursive: true, force: true });
});

/** An editor save as the save-file handler does it: bind, write, finish with the supplied content. */
async function save(api: ReturnType<typeof attribution>['api'], content: string, options: { path?: string; projects?: string[]; between?: () => Promise<void> } = {}) {
  const path = options.path ?? docPath;
  const binding = api.beginEditorSave(path, options.projects ?? [dir]);
  await writeFile(path, content);
  await options.between?.();
  return binding ? api.finishEditorSave(binding, content) : 0;
}

it('keeps an approved source delivering data after an editor save, and says the page changed', async () => {
  const { api, carried } = attribution();
  const v2 = V1.replace('Queue', 'Review queue');
  expect(await save(api, v2)).toBe(1);

  const view = open(v2);
  expect(await view.read('reviews')).toMatchObject({ status: 'ok', rows: [{ number: 42, title: 'Fix it' }] });
  const [entry] = (await view.state()).aliases;
  expect(entry).toMatchObject({ mode: 'refresh', fields: ['number', 'title'], changedSinceApproval: { via: 'editor' } });
  expect(entry.notice).toBeUndefined();
  expect(carried).toEqual([[docPath, digest(v2)]]);
  // Report path, cadence and fields are the approved ones.
  const saved = await store.find({ projectPath: dir, documentPath: docPath, digest: digest(v2) }, 'reviews');
  expect(saved).toMatchObject({ reportPath, fields: ['number', 'title'], intervalMs: 15 * 60_000 });
});

it('declines when another writer replaced the file between the save and its check', async () => {
  const { api } = attribution();
  const v2 = V1.replace('Queue', 'Review queue');
  const raced = V1.replace('Queue', 'From elsewhere');
  expect(await save(api, v2, { between: () => writeFile(docPath, raced) })).toBe(0);
  expect(await open(raced).read('reviews')).toEqual({ status: 'unavailable' });
  expect(await open(v2).read('reviews')).toEqual({ status: 'unavailable' });
});

it('still disconnects after a write Nimbalyst did not make', async () => {
  const pulled = V1.replace('v1', 'from a pull');
  await writeFile(docPath, pulled);
  const view = open(pulled);
  expect(await view.read('reviews')).toEqual({ status: 'unavailable' });
  expect((await view.state()).aliases[0]).toMatchObject({ mode: 'none', notice: expect.stringContaining('changed since you allowed access') });
});

it('does not carry access through a save over bytes that arrived from outside', async () => {
  const { api } = attribution();
  const pulled = V1.replace('v1', 'from a pull');
  await writeFile(docPath, pulled);
  const saved = pulled.replace('Queue', 'Edited');
  expect(await save(api, saved)).toBe(0);
  expect(await open(saved).read('reviews')).toEqual({ status: 'unavailable' });
});

it('moves grants only of the bound projects, and refuses a path retargeted to another document mid-write', async () => {
  const { api } = attribution();
  const v2 = V1.replace('Queue', 'Edited');
  // A project that does not contain the document binds nothing.
  expect(api.beginEditorSave(docPath, ['/elsewhere'])).toBeNull();
  // A grant of another project for the same document and bytes stays put.
  const other = await realpath(await mkdtemp(join(tmpdir(), 'dashboard-other-')));
  await store.save({ projectPath: other, documentPath: docPath, digest: digest(V1), alias: 'news', reportPath, target: null, fields: ['number'], intervalMs: 60_000, approvedAt: 'x' });
  expect(await save(api, v2)).toBe(1);
  expect(await store.find({ projectPath: other, documentPath: docPath, digest: digest(V1) }, 'news')).not.toBeNull();
  await rm(other, { recursive: true, force: true });

  // A link bound to one dashboard that is retargeted to another before completion.
  const secondPath = join(dir, 'second.dashboard.html');
  await writeFile(secondPath, v2);
  const link = join(dir, 'link.dashboard.html');
  await symlink(secondPath, link);
  const binding = api.beginEditorSave(link, [dir])!;
  expect(binding.identity.documentPath).toBe(secondPath);
  await unlink(link);
  await symlink(docPath, link);
  const v3 = v2.replace('Edited', 'Third');
  await writeFile(link, v3);
  expect(await api.finishEditorSave(binding, v3)).toBe(0);
});

it('keeps access across an agent Edit that succeeded and is exactly that edit of the approved bytes', async () => {
  const { api } = attribution();
  const input = { file_path: 'queue.dashboard.html', old_string: '<h1>Queue</h1>', new_string: '<h1>Waiting</h1>' };
  api.agentToolStarted('s1', 'tool-1', 'Edit', input, dir);
  const v2 = V1.replace('<h1>Queue</h1>', '<h1>Waiting</h1>');
  await writeFile(docPath, v2);
  await api.agentToolFinished('s1', 'tool-1', 'succeeded');
  const view = open(v2);
  expect(await view.read('reviews')).toMatchObject({ status: 'ok' });
  expect((await view.state()).aliases[0].changedSinceApproval).toMatchObject({ via: 'agent' });
});

it('carries nothing for a failed, denied or cancelled call, even when the file shows the requested result', async () => {
  const { api } = attribution();
  const input = { file_path: docPath, old_string: '<h1>Queue</h1>', new_string: '<h1>Waiting</h1>' };
  api.agentToolStarted('s1', 'tool-1', 'Edit', input, dir);
  const v2 = V1.replace('<h1>Queue</h1>', '<h1>Waiting</h1>');
  await writeFile(docPath, v2);
  await api.agentToolFinished('s1', 'tool-1', 'failed');
  expect(api.pendingCount()).toBe(0);
  // A later success report for the same call has nothing to carry.
  await api.agentToolFinished('s1', 'tool-1', 'succeeded');
  expect(await open(v2).read('reviews')).toEqual({ status: 'unavailable' });
});

it('disconnects when the file also changed some other way during an agent Edit', async () => {
  const { api } = attribution();
  const input = { file_path: docPath, old_string: '<h1>Queue</h1>', new_string: '<h1>Waiting</h1>' };
  api.agentToolStarted('s1', 'tool-1', 'Edit', input, dir);
  const mixed = V1.replace('<h1>Queue</h1>', '<h1>Waiting</h1>').replace('v1', 'pulled meanwhile');
  await writeFile(docPath, mixed);
  await api.agentToolFinished('s1', 'tool-1', 'succeeded');
  expect(await open(mixed).read('reviews')).toEqual({ status: 'unavailable' });
});

it('computes the expected result of Write, Edit and MultiEdit, and refuses what it cannot verify', () => {
  expect(expectedAgentEditResult('Write', { content: 'new' }, 'old')).toBe('new');
  expect(expectedAgentEditResult('Edit', { old_string: 'a', new_string: 'b' }, 'xax')).toBe('xbx');
  expect(expectedAgentEditResult('Edit', { old_string: 'a', new_string: 'b', replace_all: true }, 'aa')).toBe('bb');
  // Ambiguous without replace_all: the tool refuses, so nothing is expected.
  expect(expectedAgentEditResult('Edit', { old_string: 'a', new_string: 'b' }, 'aa')).toBeNull();
  expect(expectedAgentEditResult('Edit', { old_string: 'z', new_string: 'b' }, 'aa')).toBeNull();
  expect(expectedAgentEditResult('MultiEdit', { edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'b', new_string: 'cc' }] }, 'xa')).toBe('xcc');
  expect(expectedAgentEditResult('Bash', { command: 'sed -i s/a/b/ q.dashboard.html' }, 'a')).toBeNull();
});
