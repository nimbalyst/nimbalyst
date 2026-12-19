// @vitest-environment node
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDashboardGrantStore } from '../dashboardGrantStore';
import { createDashboardAccess, type DashboardAccessDeps, type DashboardViewBinding } from '../dashboardViewAccess';
import { COLLECTOR_TREE_LIMITS, collectorArtifacts } from '../dashboardCollector';

let dir = '';
let reportPath = '';
const doc = { projectPath: '/p', documentPath: '/p/q.dashboard.html', digest: 'a'.repeat(64) };
const report = (rows: unknown[], sourceTime = '2026-12-18T08:00:00Z') => ({ sourceTime, complete: true, rows });
const first = report([{ kind: 'pr', number: 42, title: '<img src=x onerror=alert(1)>', waitingHours: 96, login: 'private' }]);

interface Harness {
  deps: DashboardAccessDeps;
  reads: string[];
  reply: (value: unknown) => void;
  sent: Array<[string, unknown]>;
  view: DashboardViewBinding;
  current: { value: boolean };
}

/** Every store a test used. Visit records are written in the background, so teardown waits for them. */
const stores: Array<ReturnType<typeof createDashboardGrantStore>> = [];

function harness(store = createDashboardGrantStore(() => join(dir, 'grants.json')), options: { manual?: boolean } = {}): Harness {
  stores.push(store);
  const reads: string[] = [];
  let content: unknown = first;
  const waiting: Array<(value: unknown) => void> = [];
  const queued: unknown[] = [];
  const sent: Array<[string, unknown]> = [];
  const current = { value: true };
  const deps: DashboardAccessDeps = {
    store,
    chooseReport: async () => reportPath,
    readReport: async path => {
      reads.push(path);
      const value = options.manual ? (queued.length ? queued.shift() : await new Promise(resolve => waiting.push(resolve))) : content;
      return { ok: true, report: value };
    },
    now: () => new Date('2026-12-18T09:00:00.000Z'),
  };
  return {
    deps, reads, sent, current,
    reply: value => {
      content = value;
      const resolve = waiting.shift();
      if (resolve) resolve(value);
      else if (options.manual) queued.push(value);
    },
    view: { handle: 'h1', doc, isCurrent: () => current.value, send: (channel, payload) => sent.push([channel, payload]) },
  };
}


/** Grant against the review currently pending for the alias, as the toolbar does. */
async function grantSeen(view: { state(): Promise<{ aliases: Array<{ alias: string; review?: { id: string } }> }>; grant(alias: string, request: Record<string, unknown>): Promise<unknown> }, alias: string, request: Record<string, unknown>) {
  const reviewId = (await view.state()).aliases.find(item => item.alias === alias)?.review?.id;
  return view.grant(alias, { ...request, reviewId });
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'dashboard-access-')));
  reportPath = join(dir, 'reviews.json');
  await writeFile(reportPath, '{}');
});
afterEach(async () => {
  vi.useRealTimers();
  // A delivery records the visit without awaiting it (`setVisit`), and its atomic write creates
  // grants.json.<pid>.tmp in `dir`. Removing `dir` while that write runs fails with ENOTEMPTY.
  for (let round = 0; round < 3; round++) {
    await new Promise(resolve => setTimeout(resolve, 5));
    await Promise.all(stores.map(store => store.flush()));
  }
  stores.length = 0;
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

it('gives an unapproved alias nothing, lists it for review, and reads no report', async () => {
  const h = harness();
  const view = createDashboardAccess(h.deps).attach(h.view);
  await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
  await expect(view.read('../etc')).resolves.toEqual({ status: 'unavailable' });
  expect(h.reads).toEqual([]);
  expect((await view.state()).aliases.map(entry => [entry.alias, entry.mode])).toEqual([['reviews', 'none']]);
});

it('offers local connections only for the configured project and file, without reading or granting on open', async () => {
  const h = harness();
  h.deps.reportsDirectory = dir;
  h.deps.chooseReport = vi.fn(async () => null);
  await symlink(reportPath, join(dir, 'linked.json'));
  await writeFile(join(dir, 'connections.json'), JSON.stringify([{
    projectPath: doc.projectPath, documentPath: doc.documentPath,
    sources: [
      { alias: 'reviews', label: 'GitHub', file: 'reviews.json' },
      { alias: 'news', label: 'News', file: '../reviews.json' },
      { alias: 'work', label: 'Tracker', file: 'linked.json' },
    ],
  }]));
  const access = createDashboardAccess(h.deps);
  for (const other of [{ ...doc, projectPath: '/' }, { ...doc, documentPath: '/p/copy.dashboard.html' }]) {
    const copy = access.attach({ ...h.view, doc: other });
    await copy.read('reviews');
    expect((await copy.state()).aliases[0].connectionLabel).toBeUndefined();
    expect(await copy.choose('reviews', true)).toHaveProperty('error');
  }
  const view = access.attach(h.view);
  expect(await view.read('reviews')).toEqual({ status: 'unavailable' });
  await view.read('news');
  await view.read('work');
  expect((await view.state()).aliases.map(x => x.connectionLabel)).toEqual(['GitHub', undefined, 'Tracker']);
  expect(await view.choose('work', true)).toHaveProperty('error');
  h.deps.blockedReason = async () => 'Trust required';
  expect(await view.choose('reviews', true)).toHaveProperty('error');
  expect(h.reads).toEqual([]);
  h.deps.blockedReason = async () => null;
  expect(await view.choose('reviews', true)).toMatchObject({ path: reportPath });
  expect(h.deps.chooseReport).not.toHaveBeenCalled();
  expect(await view.read('reviews')).toEqual({ status: 'unavailable' });
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
  expect(await view.read('reviews')).toMatchObject({ rows: [{ number: 42 }] });
  expect(JSON.stringify(await view.read('reviews'))).not.toContain('private');
});

it('delivers approved fields after review, repeats from the snapshot, and refreshes on demand', async () => {
  const h = harness();
  const view = createDashboardAccess(h.deps).attach(h.view);
  await view.read('reviews');
  const review = await view.choose('reviews');
  expect(review).toMatchObject({ path: reportPath, fields: ['kind', 'number', 'title', 'waitingHours', 'login'], rowCount: 1 });
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['kind', 'number', 'title', 'waitingHours'] });
  const pushed = h.sent.filter(([channel]) => channel === 'dashboard:snapshot');
  expect(pushed.at(-1)?.[1]).toMatchObject({ alias: 'reviews', snapshot: { status: 'ok', rows: [{ kind: 'pr', number: 42, title: '<img src=x onerror=alert(1)>', waitingHours: 96 }] } });
  expect(JSON.stringify(pushed)).not.toContain('private');
  expect(JSON.stringify(pushed)).not.toContain(dir);

  const reads = h.reads.length;
  await view.read('reviews');
  await view.read('reviews');
  expect(h.reads.length).toBe(reads);

  h.reply(report([{ kind: 'pr', number: 42, title: 'a' }, { kind: 'pr', number: 43, title: 'b', token: 'new-field' }], '2026-12-18T08:30:00Z'));
  await view.refresh('reviews');
  const latest = await view.read('reviews');
  expect(latest).toMatchObject({ status: 'ok', sourceTime: '2026-12-18T08:30:00Z', rows: [{ number: 42 }, { number: 43 }] });
  expect(JSON.stringify(latest)).not.toContain('new-field');
  expect((await view.state()).aliases[0]).toMatchObject({ mode: 'refresh', newFields: ['token'] });
});

it('discards a read that finishes after disconnect and removes the saved grant', async () => {
  const h = harness(undefined, { manual: true });
  const access = createDashboardAccess(h.deps);
  const view = access.attach(h.view);
  const choosing = view.choose('reviews');
  h.reply(first);
  await choosing;
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
  const refreshing = view.refresh('reviews');
  await vi.waitFor(() => expect(h.reads.length).toBe(2));
  h.sent.length = 0;
  await view.disconnect('reviews');
  h.reply(report([{ number: 99 }]));
  await refreshing;
  expect(JSON.stringify(h.sent)).not.toContain('99');
  await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
  expect(await h.deps.store.find(doc, 'reviews')).toBeNull();
});

it('withholds delivery once the view is no longer current', async () => {
  const h = harness(undefined, { manual: true });
  const view = createDashboardAccess(h.deps).attach(h.view);
  const choosing = view.choose('reviews');
  h.reply(first);
  await choosing;
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
  const refreshing = view.refresh('reviews');
  await vi.waitFor(() => expect(h.reads.length).toBe(2));
  h.sent.length = 0;
  h.current.value = false;
  h.reply(report([{ number: 77 }]));
  await refreshing;
  expect(h.sent).toEqual([]);
  await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
});

it('keeps the last good result marked stale when a refresh fails, never zero', async () => {
  const h = harness();
  const view = createDashboardAccess(h.deps).attach(h.view);
  await view.choose('reviews');
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
  h.deps.readReport = async () => ({ ok: false, message: 'The report file no longer exists.' });
  await view.refresh('reviews');
  await expect(view.read('reviews')).resolves.toMatchObject({ status: 'ok', stale: true, rows: [{ number: 42 }] });
  expect((await view.state()).aliases[0]).toMatchObject({ stale: true, error: 'The report file no longer exists.' });
  h.deps.readReport = async () => ({ ok: true, report: { rows: 'nope' } });
  await view.refresh('reviews');
  await expect(view.read('reviews')).resolves.toMatchObject({ status: 'ok', stale: true, rows: [{ number: 42 }] });
});

it('restores a saved grant after restart only for the same bytes, and freezes the previous visit', async () => {
  const store = createDashboardGrantStore(() => join(dir, 'grants.json'));
  const h = harness(store);
  const view = createDashboardAccess(h.deps).attach(h.view);
  view.setVisible(true);
  await view.choose('reviews');
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
  expect(await view.read('reviews')).not.toHaveProperty('previousVisit');
  view.dispose();
  await store.flush();

  // A restart: new store instance over the same file.
  const restarted = harness(createDashboardGrantStore(() => join(dir, 'grants.json')));
  restarted.deps.now = () => new Date('2026-12-19T09:00:00.000Z');
  const reopened = createDashboardAccess(restarted.deps).attach(restarted.view);
  reopened.setVisible(true);
  await expect(reopened.read('reviews')).resolves.toMatchObject({ status: 'ok', previousVisit: '2026-12-18T09:00:00.000Z' });
  // Frozen for this view even though this visit is now recorded.
  await expect(reopened.read('reviews')).resolves.toMatchObject({ previousVisit: '2026-12-18T09:00:00.000Z' });
  expect(await restarted.deps.store.getVisit(doc, 'reviews')).toBe('2026-12-19T09:00:00.000Z');
  await restarted.deps.store.flush();

  // Edited bytes: no access, and the toolbar says why.
  const edited = harness(createDashboardGrantStore(() => join(dir, 'grants.json')));
  const changed = createDashboardAccess(edited.deps).attach({ ...edited.view, doc: { ...doc, digest: 'b'.repeat(64) } });
  await expect(changed.read('reviews')).resolves.toEqual({ status: 'unavailable' });
  expect((await changed.state()).aliases[0]).toMatchObject({ mode: 'none', notice: expect.stringContaining('changed') });
  expect(edited.reads).toEqual([]);
});

it('does not record a visit from a hidden view or a failed read', async () => {
  const h = harness();
  const view = createDashboardAccess(h.deps).attach(h.view);
  await view.choose('reviews');
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
  await view.read('reviews');
  expect(await h.deps.store.getVisit(doc, 'reviews')).toBeUndefined();
});

it('allows once without saving, and never refreshes it', async () => {
  const h = harness();
  const view = createDashboardAccess(h.deps).attach(h.view);
  await view.choose('reviews');
  await grantSeen(view, 'reviews', { mode: 'once', fields: ['number'] });
  await expect(view.read('reviews')).resolves.toMatchObject({ status: 'ok', rows: [{ number: 42 }] });
  const reads = h.reads.length;
  await view.refresh('reviews');
  expect(h.reads.length).toBe(reads);
  expect(await h.deps.store.find(doc, 'reviews')).toBeNull();
});

it('refuses a report whose path now resolves somewhere else', async () => {
  const h = harness();
  const view = createDashboardAccess(h.deps).attach(h.view);
  await view.choose('reviews');
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
  const other = join(dir, 'other.json');
  await writeFile(other, '{}');
  await rm(reportPath);
  await symlink(other, reportPath);
  await view.refresh('reviews');
  expect(h.reads.filter(path => path !== reportPath)).toEqual([]);
  // A known source-path change is changed access (E11-R1-05), not a stale read.
  expect((await view.state()).aliases[0]).toMatchObject({ mode: 'none', stale: false, notice: expect.stringContaining('points') });
});

it('refreshes on the interval only while visible', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const h = harness();
  const view = createDashboardAccess(h.deps).attach(h.view);
  await view.choose('reviews');
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
  const reads = h.reads.length;
  vi.advanceTimersByTime(16 * 60_000);
  expect(h.reads.length).toBe(reads);
  // Shown again after the interval passed: one catch-up read, then the interval.
  view.setVisible(true);
  await vi.waitFor(() => expect(h.reads.length).toBe(reads + 1));
  vi.advanceTimersByTime(15 * 60_000);
  await vi.waitFor(() => expect(h.reads.length).toBe(reads + 2));
  view.setVisible(false);
  vi.advanceTimersByTime(60 * 60_000);
  expect(h.reads.length).toBe(reads + 2);
  view.dispose();
});

const SOURCE = { kind: 'source', target: 'github.com/example/demo' };
const tagged = (target: unknown, rows: unknown[] = [{ kind: 'pr', number: 42, title: 'a' }], sourceTime?: string) =>
  report([...(target === undefined ? [] : [{ kind: 'source', target }]), ...rows], sourceTime);

async function approved(h: Harness, content: unknown, mode: 'refresh' | 'once' = 'refresh') {
  const view = createDashboardAccess(h.deps).attach(h.view);
  h.reply(content);
  const review = await view.choose('reviews');
  await grantSeen(view, 'reviews', { mode, fields: ['kind', 'number', 'title'] });
  return { view, review };
}

it('shows the declared source in review, binds it to the grant, and keeps the source row out of page data', async () => {
  const h = harness();
  const { view, review } = await approved(h, tagged(SOURCE.target));
  expect(review).toMatchObject({ target: 'github.com/example/demo', fields: ['kind', 'number', 'title'], rowCount: 1 });
  expect(await h.deps.store.find(doc, 'reviews')).toMatchObject({ target: 'github.com/example/demo' });
  const snapshot = await view.read('reviews');
  expect(snapshot).toMatchObject({ status: 'ok', rows: [{ kind: 'pr', number: 42, title: 'a' }] });
  expect(JSON.stringify(h.sent)).not.toContain('"kind":"source"');
  expect((await view.state()).aliases[0]).toMatchObject({ mode: 'refresh', target: 'github.com/example/demo' });

  // An ordinary atomic update of the same source keeps working.
  h.reply(tagged(SOURCE.target, [{ kind: 'pr', number: 43, title: 'b' }], '2026-12-18T08:30:00Z'));
  await view.refresh('reviews');
  await expect(view.read('reviews')).resolves.toMatchObject({ status: 'ok', sourceTime: '2026-12-18T08:30:00Z', rows: [{ number: 43 }] });
  expect(h.sent.some(([channel]) => channel === 'dashboard:access-changed')).toBe(false);
});

it('approves an untagged custom report as a local file with no declared target', async () => {
  const h = harness();
  const { view, review } = await approved(h, tagged(undefined));
  expect(review).toMatchObject({ target: null });
  expect(await h.deps.store.find(doc, 'reviews')).toMatchObject({ target: null });
  h.reply(tagged(undefined, [{ kind: 'pr', number: 44, title: 'c' }]));
  await view.refresh('reviews');
  await expect(view.read('reviews')).resolves.toMatchObject({ status: 'ok', rows: [{ number: 44 }] });
});

it('refuses a report with a duplicate or malformed identity at review', async () => {
  for (const bad of [
    report([SOURCE, SOURCE]),
    tagged(''), tagged('   '), tagged(7), tagged(null), tagged('x'.repeat(300)),
    report([{ kind: 'source', target: 'github.com/example/demo', extra: 1 }]),
  ]) {
    const h = harness();
    const view = createDashboardAccess(h.deps).attach(h.view);
    h.reply(bad);
    await expect(view.choose('reviews')).resolves.toMatchObject({ error: expect.stringMatching(/source/i) });
    expect((await view.state()).aliases.find(item => item.alias === 'reviews')?.review).toBeUndefined();
  }
});

it('tears down access when the same path switches to another identity, with no stale data until reviewed again', async () => {
  const switches = [
    tagged('github.com/other/repo'), // changed
    tagged(undefined),               // removed
    report([SOURCE, SOURCE]),        // duplicated
    tagged(''),                      // malformed
  ];
  for (const next of switches) {
    const h = harness();
    const { view } = await approved(h, tagged(SOURCE.target));
    h.sent.length = 0;
    h.reply(next);
    await view.refresh('reviews');
    await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
    expect(h.sent.find(([channel]) => channel === 'dashboard:access-changed')?.[1]).toMatchObject({ handle: 'h1', alias: 'reviews' });
    const snapshots = h.sent.filter(([channel]) => channel === 'dashboard:snapshot').map(([, payload]) => (payload as { snapshot: unknown }).snapshot);
    expect(snapshots).toEqual([{ status: 'unavailable' }]);
    expect(await h.deps.store.find(doc, 'reviews')).toBeNull();
    expect((await view.state()).aliases[0]).toMatchObject({ mode: 'none', stale: false, notice: expect.stringMatching(/Review access again/) });
  }

  // Added: an untagged approval whose file later declares a source.
  const h = harness();
  const { view } = await approved(h, tagged(undefined));
  h.reply(tagged(SOURCE.target));
  await view.refresh('reviews');
  await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
  expect(await h.deps.store.find(doc, 'reviews')).toBeNull();
});

it('rechecks the declared source when a saved grant reopens', async () => {
  const store = createDashboardGrantStore(() => join(dir, 'grants.json'));
  const before = harness(store);
  await approved(before, tagged(SOURCE.target));
  await store.flush();

  const reopened = harness(createDashboardGrantStore(() => join(dir, 'grants.json')));
  reopened.reply(tagged('github.com/other/repo'));
  const view = createDashboardAccess(reopened.deps).attach(reopened.view);
  await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
  expect(reopened.sent.some(([channel]) => channel === 'dashboard:access-changed')).toBe(true);
  expect(await reopened.deps.store.find(doc, 'reviews')).toBeNull();
});

it('ignores a saved grant from before identities were bound', async () => {
  await writeFile(join(dir, 'grants.json'), JSON.stringify({ version: 1, visits: {}, grants: [{
    ...doc, alias: 'reviews', reportPath, fields: ['number'], intervalMs: 900000, approvedAt: '2026-12-18T00:00:00Z',
  }] }));
  const h = harness(createDashboardGrantStore(() => join(dir, 'grants.json')));
  h.reply(tagged(SOURCE.target));
  const view = createDashboardAccess(h.deps).attach(h.view);
  await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
  expect(h.reads).toEqual([]);
});

it('lost trust: drops cached rows, pending review and in-flight results, and refuses reads and grants while untrusted', async () => {
  const blocked = { reason: null as string | null };
  const h = harness(undefined, { manual: true });
  h.deps.blockedReason = async () => blocked.reason;
  const view = createDashboardAccess(h.deps).attach(h.view);
  const choosing = view.choose('reviews');
  h.reply(first);
  await choosing;
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
  expect(view.holdsAccess()).toBe(true);

  // A refresh is in flight when trust is revoked.
  const refreshing = view.refresh('reviews');
  await vi.waitFor(() => expect(h.reads.length).toBe(2));
  blocked.reason = 'This project is not trusted.';
  h.sent.length = 0;
  view.revoke('Trust was revoked.');
  h.reply(report([{ number: 77 }]));
  await refreshing;
  expect(JSON.stringify(h.sent)).not.toContain('77');
  expect(view.holdsAccess()).toBe(false);
  await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });

  // The saved grant is kept for when trust returns, but nothing reads or grants meanwhile.
  expect(await h.deps.store.find(doc, 'reviews')).not.toBeNull();
  await expect(view.choose('reviews')).resolves.toEqual({ error: 'This project is not trusted.' });
  await expect(grantSeen(view, 'reviews', { mode: 'once', fields: ['number'] })).rejects.toThrow();
  expect(h.reads.length).toBe(2);
});

it('withholds a delayed result when trust is lost during the read, even before any revoke signal', async () => {
  const blocked = { reason: null as string | null };
  const h = harness(undefined, { manual: true });
  h.deps.blockedReason = async () => blocked.reason;
  const view = createDashboardAccess(h.deps).attach(h.view);
  const choosing = view.choose('reviews');
  h.reply(first);
  await choosing;
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
  const refreshing = view.refresh('reviews');
  await vi.waitFor(() => expect(h.reads.length).toBe(2));
  blocked.reason = 'This project is not trusted.';
  h.sent.length = 0;
  h.reply(report([{ number: 88 }]));
  await refreshing;
  expect(JSON.stringify(h.sent)).not.toContain('88');
  // Cached rows are not delivered while untrusted either.
  await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
  // A review that finishes after trust is lost is not offered.
  blocked.reason = null;
  const late = view.choose('reviews');
  await vi.waitFor(() => expect(h.reads.length).toBe(3));
  blocked.reason = 'This project is not trusted.';
  h.reply(first);
  await expect(late).resolves.toEqual({ error: 'This project is not trusted.' });
  expect((await view.state()).aliases[0].review).toBeUndefined();
});

it('grants only against the review the user saw', async () => {
  const h = harness();
  const view = createDashboardAccess(h.deps).attach(h.view);
  const firstReview = await view.choose('reviews') as { id: string };
  const secondReview = await view.choose('reviews') as { id: string };
  expect(firstReview.id).toMatch(/\S{8,}/);
  expect(secondReview.id).not.toBe(firstReview.id);
  await expect(view.grant('reviews', { mode: 'once', fields: ['number'], reviewId: firstReview.id })).rejects.toThrow(/Review/);
  await expect(view.grant('reviews', { mode: 'once', fields: ['number'] })).rejects.toThrow(/Review/);
  await view.grant('reviews', { mode: 'once', fields: ['number'], reviewId: secondReview.id });
  await expect(view.read('reviews')).resolves.toMatchObject({ status: 'ok', rows: [{ number: 42 }] });
});

it('Disconnect forgets saved consent for the document and alias whatever this view holds', async () => {
  const store = createDashboardGrantStore(() => join(dir, 'grants.json'));
  const original = harness(store);
  const onA = createDashboardAccess(original.deps).attach(original.view);
  await onA.choose('reviews');
  await grantSeen(onA, 'reviews', { mode: 'refresh', fields: ['number'] });

  // The dashboard is edited; the edited bytes are allowed once, then disconnected.
  const edited = harness(store);
  const onB = createDashboardAccess(edited.deps).attach({ ...edited.view, doc: { ...doc, digest: 'b'.repeat(64) } });
  await onB.choose('reviews');
  await grantSeen(onB, 'reviews', { mode: 'once', fields: ['number'] });
  await onB.disconnect('reviews');
  expect(await store.find(doc, 'reviews')).toBeNull();
  // Restoring the original bytes does not reconnect.
  const restored = createDashboardAccess(harness(store).deps).attach(harness(store).view);
  await expect(restored.read('reviews')).resolves.toEqual({ status: 'unavailable' });

  // A view that was never connected, or whose review was cancelled, also forgets older consent.
  await onA.choose('reviews');
  await grantSeen(onA, 'reviews', { mode: 'refresh', fields: ['number'] });
  const idle = createDashboardAccess(harness(store).deps).attach({ ...harness(store).view, doc: { ...doc, digest: 'c'.repeat(64) } });
  await idle.read('reviews');
  await idle.choose('reviews');
  idle.cancelReview('reviews');
  await idle.disconnect('reviews');
  expect(await store.find(doc, 'reviews')).toBeNull();
});

it('treats a nested, oversized or non-scalar source identity as changed access, not a stale read', async () => {
  const bad = [
    report([{ kind: 'source', target: { bad: true } }, { kind: 'pr', number: 1, title: 'x' }]),
    report([{ kind: 'source', target: ['github.com/example/demo'] }, { kind: 'pr', number: 1, title: 'x' }]),
    report([{ kind: 'source', target: 'github.com/example/demo', extra: { nested: 1 } }, { kind: 'pr', number: 1, title: 'x' }]),
    report([{ kind: 'source', target: 'x'.repeat(9000) }, { kind: 'pr', number: 1, title: 'x' }]),
  ];
  for (const next of bad) {
    const h = harness();
    const { view } = await approved(h, tagged(SOURCE.target));
    h.sent.length = 0;
    h.reply(next);
    await view.refresh('reviews');
    await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
    expect(h.sent.find(([channel]) => channel === 'dashboard:access-changed')?.[1]).toMatchObject({ handle: 'h1', alias: 'reviews' });
    expect(await h.deps.store.find(doc, 'reviews')).toBeNull();
    expect((await view.state()).aliases[0]).toMatchObject({ mode: 'none', stale: false });
    expect(JSON.stringify(h.sent)).not.toContain('"stale":true');
  }
  // An ordinary unreadable report still keeps the last good rows, marked stale.
  const h = harness();
  const { view } = await approved(h, tagged(SOURCE.target));
  h.reply(report([{ kind: 'pr', number: 1, title: { nested: true } }, SOURCE]));
  await view.refresh('reviews');
  await expect(view.read('reviews')).resolves.toMatchObject({ status: 'ok', stale: true, rows: [{ number: 42 }] });
});

it('treats a report path retargeted to another file as changed access', async () => {
  const h = harness();
  const { view } = await approved(h, tagged(SOURCE.target));
  const elsewhere = join(dir, 'elsewhere.json');
  await writeFile(elsewhere, '{}');
  await rm(reportPath);
  await symlink(elsewhere, reportPath);
  h.sent.length = 0;
  await view.refresh('reviews');
  await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
  expect(h.sent.some(([channel]) => channel === 'dashboard:access-changed')).toBe(true);
  expect(await h.deps.store.find(doc, 'reviews')).toBeNull();
  expect(h.reads.filter(path => path === reportPath)).toHaveLength(1);
});

it('after a failed first read, page reads do not read the report again until the host refreshes', async () => {
  const store = createDashboardGrantStore(() => join(dir, 'grants.json'));
  const before = harness(store);
  await approved(before, tagged(SOURCE.target));
  await store.flush();

  const h = harness(createDashboardGrantStore(() => join(dir, 'grants.json')));
  h.deps.readReport = async path => { h.reads.push(path); return { ok: false, message: 'missing' }; };
  const view = createDashboardAccess(h.deps).attach(h.view);
  // Hidden view: one first attempt, then nothing however often the page asks.
  for (let index = 0; index < 5; index++) await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
  expect(h.reads).toHaveLength(1);
  view.setVisible(true);
  for (let index = 0; index < 5; index++) await view.read('reviews');
  expect(h.reads).toHaveLength(1);
  // A host Refresh is eligible.
  await view.refresh('reviews');
  expect(h.reads).toHaveLength(2);
  for (let index = 0; index < 5; index++) await view.read('reviews');
  expect(h.reads).toHaveLength(2);
});

it('a changed or removed identity retires access even when ordinary data is also invalid; the same target keeps stale data', async () => {
  const badRow = { kind: 'pr', number: 1, title: { nested: true } };
  for (const next of [report([{ kind: 'source', target: 'github.com/other/repo' }, badRow]), report([badRow])]) {
    const h = harness();
    const { view } = await approved(h, tagged(SOURCE.target));
    h.sent.length = 0;
    h.reply(next);
    await view.refresh('reviews');
    await expect(view.read('reviews')).resolves.toEqual({ status: 'unavailable' });
    expect(h.sent.some(([channel]) => channel === 'dashboard:access-changed')).toBe(true);
    expect(await h.deps.store.find(doc, 'reviews')).toBeNull();
    expect(JSON.stringify(h.sent)).not.toContain('"stale":true');
    expect((await view.state()).aliases[0]).toMatchObject({ mode: 'none', stale: false });
  }
  // Control: same declared target, invalid data: last good rows, marked stale, grant kept.
  const h = harness();
  const { view } = await approved(h, tagged(SOURCE.target));
  h.reply(report([SOURCE, badRow]));
  await view.refresh('reviews');
  await expect(view.read('reviews')).resolves.toMatchObject({ status: 'ok', stale: true, rows: [{ number: 42 }] });
  expect(await h.deps.store.find(doc, 'reviews')).not.toBeNull();
  // A report with no rows array at all says nothing about identity: stale, not changed.
  h.reply({ sourceTime: '2026-12-18T08:00:00Z', complete: true });
  await view.refresh('reviews');
  await expect(view.read('reviews')).resolves.toMatchObject({ status: 'ok', stale: true });
});

it('tells fields the user left out apart from fields new in the report, and says neither after a restart', async () => {
  const store = createDashboardGrantStore(() => join(dir, 'grants.json'));
  const h = harness(store);
  const view = createDashboardAccess(h.deps).attach(h.view);
  h.reply(tagged(SOURCE.target, [{ kind: 'pr', number: 42, title: 'a', login: 'private' }]));
  await view.choose('reviews');
  await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['kind', 'number', 'title'] });
  expect((await view.state()).aliases[0]).toMatchObject({ excludedFields: ['login'] });
  expect((await view.state()).aliases[0].newFields ?? []).toEqual([]);
  h.reply(tagged(SOURCE.target, [{ kind: 'pr', number: 42, title: 'a', login: 'private', reviewState: 'approved' }]));
  await view.refresh('reviews');
  expect((await view.state()).aliases[0]).toMatchObject({ excludedFields: ['login'], newFields: ['reviewState'] });
  const delivered = await view.read('reviews');
  expect(JSON.stringify(delivered)).not.toMatch(/login|reviewState/);
  await store.flush();

  // After a restart only the shared fields are known: the rest is "not shared", never claimed new.
  const again = harness(createDashboardGrantStore(() => join(dir, 'grants.json')));
  again.reply(tagged(SOURCE.target, [{ kind: 'pr', number: 42, title: 'a', login: 'private', reviewState: 'approved' }]));
  const restored = createDashboardAccess(again.deps).attach(again.view);
  await restored.read('reviews');
  const entry = (await restored.state()).aliases[0];
  expect(entry).toMatchObject({ mode: 'refresh', unsharedFields: ['login', 'reviewState'] });
  expect(entry.newFields ?? []).toEqual([]);
  expect(entry.excludedFields ?? []).toEqual([]);
  expect(JSON.parse(readFileSync(join(dir, 'grants.json'), 'utf8')).grants[0]).not.toHaveProperty('reviewedFields');
});

describe('collectors named in connections.json', () => {
  const target = { id: 'reviews-collector', name: 'GitHub reviews', command: 'node collectors/github-reviews.mjs --out reviews.json', cwd: null, env: {} };

  async function collectorHarness(runTarget: string | null = 'reviews-collector') {
    const h = harness();
    h.deps.reportsDirectory = dir;
    await writeFile(join(dir, 'connections.json'), JSON.stringify([{
      projectPath: doc.projectPath, documentPath: doc.documentPath,
      sources: [{ alias: 'reviews', label: 'GitHub', file: 'reviews.json', ...(runTarget ? { runTarget, runTimeoutSeconds: 30 } : {}) }],
    }]));
    const events: string[] = [];
    const described = { current: { ...target } };
    const scripts = { current: [{ path: '/p/collectors/github-reviews.mjs', digest: 'd1' }] };
    const outcome: { current: { ok: true } | { ok: false; message: string; output?: string } } = { current: { ok: true } };
    let release: (() => void) | null = null;
    const hold = { current: false };
    const unbound: { current: string | null } = { current: null };
    // Holds `describe` open so a test can change access while validation is in progress.
    const gate: { current: Promise<void> | null } = { current: null };
    const signals: AbortSignal[] = [];
    h.deps.collectors = {
      describe: async id => {
        if (gate.current) await gate.current;
        return id === described.current.id ? { ok: true, target: { ...described.current } } : { ok: false, message: `No run target "${id}".` };
      },
      scripts: async () => (unbound.current ? { ok: false, reason: unbound.current } : { ok: true, scripts: scripts.current.map(item => ({ ...item })) }),
      run: async (consent, signal) => {
        events.push(`run ${consent.runTarget} ${consent.command} ${consent.timeoutMs}`);
        signals.push(signal);
        if (hold.current) await new Promise<void>(resolve => { release = resolve; });
        return outcome.current;
      },
    };
    const readReport = h.deps.readReport;
    h.deps.readReport = async path => { events.push('read'); return readReport(path); };
    const view = createDashboardAccess(h.deps).attach(h.view);
    view.setVisible(true);
    await view.read('reviews');
    return { h, view, events, described, scripts, outcome, hold, unbound, gate, signals, release: () => release?.() };
  }

  it('shows the target and its exact command in review, runs it only on host refresh, then rereads', async () => {
    const { view, events } = await collectorHarness();
    const review = await view.choose('reviews', true);
    expect(review).toMatchObject({ collector: { runTarget: 'reviews-collector', name: 'GitHub reviews', command: target.command, timeoutMs: 30_000,
      scripts: [{ path: '/p/collectors/github-reviews.mjs', digest: 'd1' }] } });
    await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
    events.length = 0;
    // Page reads never start the collector.
    await view.read('reviews');
    expect(events).toEqual([]);
    await view.refresh('reviews');
    expect(events).toEqual([`run reviews-collector ${target.command} 30000`, 'read']);
    expect((await view.state()).aliases[0]).toMatchObject({ collector: { command: target.command }, stale: false, running: false });
  });

  it('keeps the last good report marked stale when the run fails, and never overlaps runs', async () => {
    const { view, events, outcome, hold, release } = await collectorHarness();
    await view.choose('reviews', true);
    await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
    events.length = 0;
    hold.current = true;
    const first = view.refresh('reviews');
    const second = view.refresh('reviews');
    await new Promise(resolve => setTimeout(resolve, 5));
    expect((await view.state()).aliases[0].running).toBe(true);
    outcome.current = { ok: false, message: 'GitHub reviews exited with code 1.', output: 'Error: gh auth' };
    release();
    await Promise.all([first, second]);
    expect(events).toEqual([`run reviews-collector ${target.command} 30000`]);
    expect((await view.state()).aliases[0]).toMatchObject({ stale: true, error: 'GitHub reviews exited with code 1.' });
    expect(await view.read('reviews')).toMatchObject({ status: 'ok', stale: true, rows: [{ number: 42 }] });
    expect((await view.state()).aliases[0].collectorOutput).toBe('Error: gh auth');
    // Output never reaches the page.
    expect(JSON.stringify(await view.read('reviews'))).not.toContain('gh auth');
  });

  it('starts nothing when access changes while the run is being validated, and withdraws a run in progress', async () => {
    const { view, events, gate, signals, hold, release } = await collectorHarness();
    await view.choose('reviews', true);
    await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
    events.length = 0;
    let open!: () => void;
    gate.current = new Promise<void>(resolve => { open = resolve; });
    const pending = view.refresh('reviews');
    await new Promise(resolve => setTimeout(resolve, 5));
    await view.disconnect('reviews');
    open();
    await pending;
    expect(events).toEqual([]);

    // A run in progress is withdrawn on disconnect.
    gate.current = null;
    await view.choose('reviews', true);
    await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
    events.length = 0;
    hold.current = true;
    const running = view.refresh('reviews');
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(signals.at(-1)!.aborted).toBe(false);
    await view.disconnect('reviews');
    expect(signals.at(-1)!.aborted).toBe(true);
    release();
    await running;
    expect(events).toEqual([`run reviews-collector ${target.command} 30000`]);
    expect(await view.read('reviews')).toEqual({ status: 'unavailable' });
  });

  it('withdraws scheduled work when the page is hidden, and a closed view starts nothing', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const { view, events, gate, h } = await collectorHarness();
    await view.choose('reviews', true);
    await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
    events.length = 0;
    let open!: () => void;
    gate.current = new Promise<void>(resolve => { open = resolve; });
    vi.advanceTimersByTime(15 * 60_000);
    await new Promise(resolve => setTimeout(resolve, 5));
    view.setVisible(false);
    open();
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(events).toEqual([]);
    expect((await view.state()).aliases[0]).toMatchObject({ stale: false, running: false });
    expect((await view.state()).aliases[0].error).toBeUndefined();

    // Manual Refresh of a view that closes during validation starts nothing.
    view.setVisible(true);
    gate.current = new Promise<void>(resolve => { open = resolve; });
    const pending = view.refresh('reviews');
    await new Promise(resolve => setTimeout(resolve, 5));
    h.current.value = false;
    open();
    await pending;
    expect(events).toEqual([]);
  });

  it('keeps a source whose collector code cannot be bound read-only, and says why in review', async () => {
    const { view, events, unbound } = await collectorHarness();
    unbound.current = 'The command names no script file in this project, so the code it runs cannot be bound.';
    const review = await view.choose('reviews', true);
    expect(review).toMatchObject({ collector: { runTarget: 'reviews-collector', command: target.command, problem: expect.stringContaining('stays read-only') } });
    await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
    events.length = 0;
    await view.refresh('reviews');
    expect(events).toEqual(['read']);
    expect((await view.state()).aliases[0].collector).toBeUndefined();
  });

  it('refuses to run a collector whose command or script changed since approval, until reviewed again', async () => {
    const { view, events, described, scripts } = await collectorHarness();
    await view.choose('reviews', true);
    await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
    events.length = 0;
    described.current = { ...target, command: 'node collectors/github-reviews.mjs --all' };
    await view.refresh('reviews');
    expect((await view.state()).aliases[0].error).toMatch(/changed in \.nimbalyst\/run\.json/);
    described.current = { ...target };
    scripts.current = [{ path: '/p/collectors/github-reviews.mjs', digest: 'd2' }];
    await view.refresh('reviews');
    expect((await view.state()).aliases[0].error).toMatch(/code changed/);
    expect(events).toEqual([]);
    // A new review binds the new script.
    await view.choose('reviews', true);
    await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
    events.length = 0;
    await view.refresh('reviews');
    expect(events).toEqual([`run reviews-collector ${target.command} 30000`, 'read']);
  });

  it('keeps the collector consent across a restart, and a source without a target only rereads', async () => {
    const { h, view } = await collectorHarness();
    await view.choose('reviews', true);
    await grantSeen(view, 'reviews', { mode: 'refresh', fields: ['number'] });
    const reopened = createDashboardAccess(h.deps).attach(h.view);
    expect((await reopened.state()).aliases[0].collector).toMatchObject({ runTarget: 'reviews-collector', command: target.command });

    const plain = await collectorHarness(null);
    await plain.view.choose('reviews', true);
    await grantSeen(plain.view, 'reviews', { mode: 'refresh', fields: ['number'] });
    plain.events.length = 0;
    await plain.view.refresh('reviews');
    expect(plain.events).toEqual(['read']);
    expect((await plain.view.state()).aliases[0].collector).toBeUndefined();
  });
});

describe('collector code binding', () => {
  it('hashes every file under the named script\'s folder, and fails closed when it cannot', async () => {
    const project = join(dir, 'project');
    await mkdir(join(project, 'collectors', 'lib'), { recursive: true });
    await writeFile(join(project, 'collectors', 'github-reviews.mjs'), 'import "./lib/report.mjs"');
    await writeFile(join(project, 'collectors', 'lib', 'report.mjs'), 'export const v = 1');
    const command = 'node collectors/github-reviews.mjs --out /tmp/x.json';
    const first = await collectorArtifacts(project, command, null);
    expect(first).toMatchObject({ ok: true, scripts: [
      { path: join(project, 'collectors', 'github-reviews.mjs') }, { path: join(project, 'collectors', 'lib', 'report.mjs') },
    ] });
    // A helper change changes the binding.
    await writeFile(join(project, 'collectors', 'lib', 'report.mjs'), 'export const v = 2');
    const second = await collectorArtifacts(project, command, null);
    expect(second.ok && first.ok && second.scripts[1].digest !== first.scripts[1].digest).toBe(true);

    expect(await collectorArtifacts(project, 'pnpm run collect', null)).toMatchObject({ ok: false, reason: expect.stringContaining('script inside the collector') });
    await writeFile(join(project, 'top.mjs'), '');
    expect(await collectorArtifacts(project, 'node top.mjs', null)).toMatchObject({ ok: false, reason: expect.stringContaining('project root') });
    await symlink(join(project, 'top.mjs'), join(project, 'collectors', 'lib', 'linked.mjs'));
    expect(await collectorArtifacts(project, command, null)).toMatchObject({ ok: false, reason: expect.stringContaining('is a link') });
    await rm(join(project, 'collectors', 'lib', 'linked.mjs'));
    await mkdir(join(project, 'collectors', 'many'));
    for (let index = 0; index <= COLLECTOR_TREE_LIMITS.files; index++) await writeFile(join(project, 'collectors', 'many', `f${index}.txt`), '');
    expect(await collectorArtifacts(project, command, null)).toMatchObject({ ok: false, reason: expect.stringContaining('more than') });
  });
});

describe('collector entry script recognition', () => {
  it('binds only an explicit entry script, never an incidental file argument, and checks size before reading', async () => {
    const project = join(dir, 'entry');
    await mkdir(join(project, 'collectors', 'lib'), { recursive: true });
    await mkdir(join(project, 'fixtures'), { recursive: true });
    await writeFile(join(project, 'collectors', 'reviews.mjs'), 'x');
    await writeFile(join(project, 'collectors', 'run.sh'), 'x');
    await writeFile(join(project, 'fixtures', 'input.json'), '{}');
    // A package-manager command with a JSON input in its own folder stays read-only.
    expect(await collectorArtifacts(project, 'pnpm run collect fixtures/input.json', null)).toMatchObject({ ok: false });
    expect(await collectorArtifacts(project, 'npx tsx fixtures/input.json', null)).toMatchObject({ ok: false });
    // An interpreter followed by the script, then arguments.
    const bound = await collectorArtifacts(project, 'node collectors/reviews.mjs --input fixtures/input.json', null);
    expect(bound.ok && bound.scripts.map(script => script.path)).toEqual([join(project, 'collectors', 'reviews.mjs'), join(project, 'collectors', 'run.sh')]);
    // The script itself as the first word.
    expect(await collectorArtifacts(project, 'collectors/run.sh --out x.json', null)).toMatchObject({ ok: true });
    // The JSON argument is not bound: changing it does not change the binding.
    const before = await collectorArtifacts(project, 'python3 collectors/reviews.mjs fixtures/input.json', null);
    await writeFile(join(project, 'fixtures', 'input.json'), '{"changed":true}');
    const after = await collectorArtifacts(project, 'python3 collectors/reviews.mjs fixtures/input.json', null);
    expect(after).toEqual(before);
    // The byte budget is enforced from stat, before any read.
    const { truncate } = await import('node:fs/promises');
    await writeFile(join(project, 'collectors', 'lib', 'huge.bin'), '');
    await truncate(join(project, 'collectors', 'lib', 'huge.bin'), COLLECTOR_TREE_LIMITS.bytes + 1);
    expect(await collectorArtifacts(project, 'node collectors/reviews.mjs', null)).toMatchObject({ ok: false, reason: expect.stringContaining('larger than') });
  });
  it('offers recurring consent only for three literal command shapes, and binds the folder of the code that actually runs', async () => {
    const project = join(dir, 'shapes');
    for (const folder of ['collectors', 'other', 'setup', 'tools']) await mkdir(join(project, folder), { recursive: true });
    for (const file of ['collectors/a.mjs', 'collectors/a.ts', 'collectors/a.py', 'collectors/run.sh', 'other/b.mjs', 'setup/pre.cjs', 'tools/run', 'tools/mytool', 'tools/node']) {
      await writeFile(join(project, file), file);
    }
    const readOnly: Array<[string, string | null]> = [
      ['node --require setup/pre.cjs collectors/a.mjs', null],
      ['node collectors/a.mjs && node other/b.mjs', null],
      ['node collectors/a.mjs --out $(node other/b.mjs)', null],
      ['bun run ../collectors/a.mjs', 'tools'],
      ['mytool --out x', 'tools'],
      ['node --enable-source-maps collectors/a.mjs', null],
      ['deno run --allow-net collectors/a.ts', null],
      ['node collectors/a.mjs ; node other/b.mjs', null],
      ['node collectors/a.mjs | node other/b.mjs', null],
      ['node collectors/a.mjs > out.json', null],
      ['node collectors/a.mjs `node other/b.mjs`', null],
      ['node collectors/a.mjs --home $HOME', null],
      ['node collectors/a.mjs\nnode other/b.mjs', null],
      ['"node" collectors/a.mjs', null],
      ['node', null],
    ];
    for (const [command, cwd] of readOnly) {
      const result = await collectorArtifacts(project, command, cwd);
      expect({ command, result }).toMatchObject({ command, result: { ok: false, reason: expect.stringContaining('script inside the collector') } });
    }
    const folderOf = (result: Awaited<ReturnType<typeof collectorArtifacts>>) =>
      result.ok ? [...new Set(result.scripts.map(script => script.path.slice(project.length + 1).split('/')[0]))] : result.reason;
    const boundToCollectors: Array<[string, string | null]> = [
      ['node collectors/a.mjs --out /abs/x.json', null],
      ['collectors/run.sh --out x', null],
      ['./collectors/run.sh', null],
      ['deno run collectors/a.ts', null],
      ["python3 collectors/a.py 'a quoted argument'", null],
      ['node ./a.mjs', 'collectors'],
    ];
    for (const [command, cwd] of boundToCollectors) {
      expect({ command, folders: folderOf(await collectorArtifacts(project, command, cwd)) }).toEqual({ command, folders: ['collectors'] });
    }
    // A project file as the first word is the entry script, never an interpreter.
    expect(folderOf(await collectorArtifacts(project, './tools/node collectors/a.mjs', null))).toEqual(['tools']);
    // Code outside the bound tree does not change the binding.
    const before = await collectorArtifacts(project, 'node collectors/a.mjs', null);
    await writeFile(join(project, 'other', 'b.mjs'), 'changed');
    expect(await collectorArtifacts(project, 'node collectors/a.mjs', null)).toEqual(before);
  });
});
