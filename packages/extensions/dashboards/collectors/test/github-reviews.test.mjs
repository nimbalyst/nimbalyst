import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NOW, readJson, rowsOf, runCollector, tempDir } from './helpers.mjs';

const ARGS = ['--repo', 'example/demo', '--now', NOW];

test('writes the review queue, totals and flow from gh output with only selected fields', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'reports', 'github.json');
  const result = await runCollector('github-reviews.mjs', [...ARGS, '--out', out], { dir });
  assert.equal(result.code, 0, result.stderr);

  const report = readJson(out);
  assert.equal(report.sourceTime, NOW);
  assert.equal(report.complete, true);
  assert.deepEqual(rowsOf(report, 'source'), [{ kind: 'source', target: 'github.com/example/demo' }]);
  assert.deepEqual(rowsOf(report, 'window'), [{ kind: 'window', start: '2026-11-18T08:00:00Z', days: 30 }]);

  const totals = Object.fromEntries(rowsOf(report, 'total').map((row) => [row.metric, row]));
  assert.equal(totals.open_issues.value, 4);
  assert.equal(totals.open_prs.value, 5);
  assert.equal(totals.draft_prs.value, 1);
  // #42 waits on a maintainer; #44 waits on its contributor after changes were requested.
  assert.equal(totals.awaiting_review.value, 2);
  // #57 and #60 have no maintainer reply; #49 has one; #61 is a maintainer's own issue.
  assert.equal(totals.unanswered_reports.value, 2);

  const prs = rowsOf(report, 'pr');
  assert.deepEqual(prs.map((row) => row.number), [42, 44, 45, 46], 'drafts are excluded from the queue');
  const pr42 = prs.find((row) => row.number === 42);
  assert.equal(pr42.url, 'https://github.com/example/demo/pull/42');
  assert.equal(pr42.waitingOn, 'maintainer');
  assert.equal(pr42.waitingHours, 96);
  assert.equal(pr42.lastContributorUpdate, '2026-12-14T08:00:00Z');
  assert.equal(pr42.lastMaintainerReply, '2026-12-13T12:00:00Z');
  assert.equal(pr42.checksPassed, 2);
  assert.equal(pr42.checksSkipped, 1);
  assert.equal(prs.find((row) => row.number === 44).waitingOn, 'contributor');

  const hostile = prs.find((row) => row.number === 45);
  assert.equal(hostile.title, '<img src=x onerror=alert(1)> "quoted" & tags', 'text is kept verbatim as data');
  assert.equal(hostile.url, null, 'a non-GitHub URL is dropped, never passed through');
  assert.equal(hostile.checksFailed, 1);
  assert.equal(hostile.checksPending, 1);

  const issues = rowsOf(report, 'issue');
  const issue57 = issues.find((row) => row.number === 57);
  assert.equal(issue57.waitingOn, 'maintainer');
  assert.equal(issue57.firstMaintainerReply, null);
  assert.equal(issue57.isBug, true);
  assert.equal(issue57.reactions, 6);
  assert.equal(issue57.waitingHours, 19);
  assert.equal(issues.find((row) => row.number === 49).waitingOn, 'maintainer');
  assert.equal(issues.find((row) => row.number === 61).waitingOn, 'none');

  const events = rowsOf(report, 'event');
  assert.equal(events.filter((row) => row.type === 'issue_opened').length, 5);
  assert.equal(events.filter((row) => row.type === 'issue_closed').length, 2);
  assert.equal(events.filter((row) => row.type === 'pr_opened').length, 4);
  assert.equal(events.filter((row) => row.type === 'pr_merged').length, 1);

  const text = readFileSync(out, 'utf8');
  for (const secret of ['PRIVATE-BODY-TEXT', 'PRIVATE-COMMENT', 'PRIVATE-ISSUE-BODY', 'contrib-b']) {
    assert.ok(!text.includes(secret), `${secret} must not reach the report`);
  }
  for (const row of report.rows) {
    for (const value of Object.values(row)) {
      assert.ok(value === null || ['string', 'number', 'boolean'].includes(typeof value), 'rows hold scalars only');
    }
  }

  const repoArgs = result.calls.filter((call) => call[0] === 'gh').map((call) => call.join(' '));
  const pages = repoArgs.filter(call => call.includes('DashboardPulls'));
  assert.equal(pages.length, 3); // Five PRs, at most two per fixture page.
  assert.match(pages[0], /first=25\b/);
  assert.match(pages[1], /after=2\b/);
  assert.match(pages[2], /after=4\b/);
  assert.ok(
    repoArgs.every((call) => call.includes('--repo example/demo') || (call.includes('owner=example') && call.includes('name=demo'))),
    'every gh call names the selected repository',
  );
  assert.ok(repoArgs.every((call) => !/\b(comment|edit|merge|close|create)\b/.test(call.split(' ').slice(1, 3).join(' '))), 'read-only commands');
});

test('labels totals derived from a truncated list as incomplete instead of guessing', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'github.json');
  const result = await runCollector('github-reviews.mjs', [...ARGS, '--out', out, '--issue-limit', '4'], {
    dir,
    env: { FAKE_VARIANT: 'partial' },
  });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  assert.equal(report.complete, false);
  const totals = Object.fromEntries(rowsOf(report, 'total').map((row) => [row.metric, row]));
  assert.equal(totals.open_issues.value, 412);
  assert.equal(totals.open_issues.complete, true, 'the authoritative total is still complete');
  assert.equal(totals.unanswered_reports.complete, false, 'only 4 of 412 open issues were read');
});

test('omits a failed part and marks a gap rather than writing zero', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'github.json');
  const result = await runCollector('github-reviews.mjs', [...ARGS, '--out', out], {
    dir,
    env: { FAKE_FAIL: 'issue-closed' },
  });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  assert.equal(report.complete, false);
  assert.deepEqual(rowsOf(report, 'gap'), [{ kind: 'gap', part: 'issue_closed' }]);
  assert.equal(rowsOf(report, 'event').filter((row) => row.type === 'issue_closed').length, 0);
  assert.equal(rowsOf(report, 'event').filter((row) => row.type === 'issue_opened').length, 5);
});

test('keeps the last good report when the required totals cannot be read', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'github.json');
  writeFileSync(out, '{"sourceTime":"2026-12-17T08:00:00Z","complete":true,"rows":[]}');
  const result = await runCollector('github-reviews.mjs', [...ARGS, '--out', out], {
    dir,
    env: { FAKE_FAIL: 'totals' },
  });
  assert.notEqual(result.code, 0);
  assert.equal(readJson(out).sourceTime, '2026-12-17T08:00:00Z', 'the previous report is untouched');
  assert.ok(!existsSync(out + '.tmp'), 'no temporary file is left behind');
});

test('a PR list shorter than the open total makes derived PR totals partial, even below --pr-limit', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'github.json');
  // GitHub says 26 open PRs; the list returned 4 rows although the limit was 200.
  const result = await runCollector('github-reviews.mjs', [...ARGS, '--out', out], { dir, env: { FAKE_VARIANT: 'prpartial' } });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  const totals = Object.fromEntries(rowsOf(report, 'total').map((row) => [row.metric, row]));
  assert.equal(report.complete, false);
  assert.deepEqual([totals.open_prs.value, totals.open_prs.complete], [26, true], 'the authoritative total is kept');
  assert.equal(totals.draft_prs.complete, false);
  assert.equal(totals.awaiting_review.complete, false);
  assert.equal(totals.unanswered_reports.complete, true, 'issue coverage is judged separately');
});
