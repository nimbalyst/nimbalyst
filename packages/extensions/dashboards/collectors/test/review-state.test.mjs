// E11-R1-07 (per-series event coverage) and E11-R1-09 (review decisions).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { prRow } from '../github-reviews.mjs';
import { NOW, readJson, rowsOf, runCollector, tempDir } from './helpers.mjs';

const now = Date.parse(NOW);
const maintainers = new Set(['maint-1', 'maint-2']);
const prefix = 'https://github.com/example/demo/';

function pr(extra) {
  return {
    number: 1, title: 'Change', url: `${prefix}pull/1`, isDraft: false, author: { login: 'contrib' },
    createdAt: '2026-12-10T10:00:00Z', comments: [], reviews: [],
    commits: [{ committedDate: '2026-12-14T10:00:00Z', authors: [{ login: 'contrib' }] }],
    statusCheckRollup: [], labels: [], ...extra,
  };
}
const review = (login, state, submittedAt) => ({ author: { login }, authorAssociation: 'MEMBER', state, submittedAt });

test('an approval after the latest contributor update waits on a maintainer, not the contributor', () => {
  const row = prRow(pr({ reviews: [review('maint-1', 'APPROVED', '2026-12-15T10:00:00Z')] }), maintainers, now, prefix);
  assert.equal(row.reviewState, 'approved');
  assert.equal(row.waitingOn, 'maintainer');
  assert.equal(row.waitingSince, '2026-12-15T10:00:00Z');
});

test('changes requested after the latest update wait on the contributor; a push after it needs re-review', () => {
  const requested = prRow(pr({ reviews: [review('maint-1', 'CHANGES_REQUESTED', '2026-12-15T10:00:00Z')] }), maintainers, now, prefix);
  assert.deepEqual([requested.reviewState, requested.waitingOn], ['changes_requested', 'contributor']);
  const pushed = prRow(pr({
    reviews: [review('maint-1', 'CHANGES_REQUESTED', '2026-12-12T10:00:00Z')],
  }), maintainers, now, prefix);
  assert.deepEqual([pushed.reviewState, pushed.waitingOn, pushed.waitingSince], ['awaiting_review', 'maintainer', '2026-12-14T10:00:00Z']);
});

test('an outstanding change request outweighs another maintainer approval', () => {
  const row = prRow(pr({ reviews: [review('maint-1', 'APPROVED', '2026-12-15T10:00:00Z'), review('maint-2', 'CHANGES_REQUESTED', '2026-12-15T09:00:00Z')] }), maintainers, now, prefix);
  assert.deepEqual([row.reviewState, row.waitingOn], ['changes_requested', 'contributor']);
  // A reviewer's later approval replaces their own earlier change request.
  const cleared = prRow(pr({ reviews: [review('maint-2', 'CHANGES_REQUESTED', '2026-12-15T09:00:00Z'), review('maint-2', 'APPROVED', '2026-12-15T11:00:00Z')] }), maintainers, now, prefix);
  assert.equal(cleared.reviewState, 'approved');
});

test('a maintainer comment without a decision is not called a contributor wait', () => {
  for (const extra of [
    { comments: [{ author: { login: 'maint-1' }, authorAssociation: 'MEMBER', createdAt: '2026-12-15T10:00:00Z' }] },
    { reviews: [review('maint-1', 'COMMENTED', '2026-12-15T10:00:00Z')] },
  ]) {
    const row = prRow(pr(extra), maintainers, now, prefix);
    assert.deepEqual([row.reviewState, row.waitingOn], ['commented', 'unknown']);
  }
});

test('the report carries per-series coverage, and an approved PR is counted apart from awaiting review', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'github.json');
  const result = await runCollector('github-reviews.mjs', ['--repo', 'example/demo', '--now', NOW, '--out', out], { dir });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  const coverage = Object.fromEntries(rowsOf(report, 'coverage').map((row) => [row.series, row]));
  assert.deepEqual(Object.keys(coverage).sort(), ['issue_closed', 'issue_opened', 'pr_merged', 'pr_opened']);
  assert.deepEqual(coverage.issue_opened, { kind: 'coverage', series: 'issue_opened', start: '2026-11-18T08:00:00Z', complete: true, count: 5 });
  const totals = Object.fromEntries(rowsOf(report, 'total').map((row) => [row.metric, row.value]));
  assert.equal(totals.approved_unmerged, 1);
  assert.equal(totals.awaiting_review, 2);
  assert.equal(rowsOf(report, 'pr').find((row) => row.number === 46).reviewState, 'approved');
});

test('a capped series is incomplete with the interval it actually covers; a failed one has no coverage', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'github.json');
  const result = await runCollector('github-reviews.mjs', ['--repo', 'example/demo', '--now', NOW, '--out', out, '--event-limit', '4'], {
    dir, env: { FAKE_FAIL: 'pr-merged' },
  });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  const coverage = Object.fromEntries(rowsOf(report, 'coverage').map((row) => [row.series, row]));
  // issue_opened returned 4 of more, newest first: covered only from the oldest one returned.
  assert.equal(coverage.issue_opened.complete, false);
  assert.equal(coverage.issue_opened.start, '2026-12-10T02:00:00Z');
  assert.equal(coverage.issue_opened.count, 4);
  // pr_opened returned exactly 4: it may have been cut off, and closed-style lists are not ordered by that time.
  assert.equal(coverage.pr_opened.complete, false);
  assert.equal(coverage.issue_closed.complete, true);
  assert.equal(coverage.pr_merged, undefined);
  assert.deepEqual(rowsOf(report, 'gap'), [{ kind: 'gap', part: 'pr_merged' }]);
});
