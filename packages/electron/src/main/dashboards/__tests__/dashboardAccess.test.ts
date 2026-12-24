// @vitest-environment node
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDashboardGrantStore, type DashboardGrant } from '../dashboardGrantStore';
import { isDashboardAlias, reportFieldNames, shapeSnapshot } from '../dashboardAccess';

let dir = '';
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dashboard-grants-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const report = {
  sourceTime: '2026-12-18T08:00:00Z',
  complete: true,
  rows: [
    { kind: 'pr', number: 42, title: '<img src=x onerror=alert(1)>', url: 'https://github.com/example/demo/pull/42', waitingHours: 96, author: 'secret-login' },
  ],
};

it('accepts only short lowercase aliases', () => {
  for (const alias of ['reviews', 'work', 'news-2', 'a_b']) expect(isDashboardAlias(alias), alias).toBe(true);
  for (const alias of ['', 'Reviews', '../x', '__proto__', 'x'.repeat(40), 3, null]) expect(isDashboardAlias(alias), String(alias)).toBe(false);
});

it('delivers copies of approved fields only, with host metadata', () => {
  const snapshot = shapeSnapshot(report, ['kind', 'number', 'title'], { stale: true, previousVisit: '2026-12-17T08:00:00.000Z' });
  expect(snapshot).toEqual({
    status: 'ok', sourceTime: '2026-12-18T08:00:00Z', complete: true, stale: true, previousVisit: '2026-12-17T08:00:00.000Z',
    rows: [{ kind: 'pr', number: 42, title: '<img src=x onerror=alert(1)>' }],
  });
  expect(snapshot.rows[0]).not.toBe(report.rows[0]);
  expect(reportFieldNames(report)).toEqual(['kind', 'number', 'title', 'url', 'waitingHours', 'author']);
  // A report never widens access: a new field stays out until approved.
  expect(shapeSnapshot({ ...report, rows: [{ ...report.rows[0], token: 'x' }] }, ['kind']).rows).toEqual([{ kind: 'pr' }]);
});

it('stores grants outside the document, bound to the document and alias, and forgets them on revoke', async () => {
  const store = createDashboardGrantStore(() => join(dir, 'grants.json'));
  const doc = { projectPath: '/p', documentPath: '/p/q.dashboard.html' };
  const grant: DashboardGrant = {
    ...doc, digest: 'a'.repeat(64), alias: 'reviews',
    reportPath: '/reports/reviews.json', target: 'github.com/example/demo', fields: ['kind', 'title'], intervalMs: 900_000, approvedAt: '2026-12-18T08:00:00.000Z',
  };
  await store.save(grant);
  expect(await store.find(doc, 'reviews')).toEqual(grant);
  // A copy or another project starts disconnected.
  expect(await store.find({ projectPath: '/p', documentPath: '/p/copy.dashboard.html' }, 'reviews')).toBeNull();
  expect(await store.find({ projectPath: '/other', documentPath: '/p/q.dashboard.html' }, 'reviews')).toBeNull();

  // A new approval replaces the earlier one for the same document and alias.
  await store.save({ ...grant, digest: 'b'.repeat(64) });
  expect((await store.find(doc, 'reviews'))?.digest).toBe('b'.repeat(64));

  await store.setVisit(doc, 'reviews', '2026-12-18T09:00:00.000Z');
  expect(await store.getVisit(doc, 'reviews')).toBe('2026-12-18T09:00:00.000Z');

  await store.remove(doc, 'reviews');
  expect(await store.find(doc, 'reviews')).toBeNull();
  // The file never holds report rows.
  expect(await readFile(join(dir, 'grants.json'), 'utf8')).not.toContain('onerror');

  // A second store over the same file (a restart) sees what was saved.
  await store.save(grant);
  const reopened = createDashboardGrantStore(() => join(dir, 'grants.json'));
  expect(await reopened.find(doc, 'reviews')).toEqual(grant);
});
