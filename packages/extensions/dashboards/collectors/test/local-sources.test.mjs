// Tracker, UserCurrent export, SDK releases, news brief and CI runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES, NOW, readJson, rowsOf, runCollector, tempDir } from './helpers.mjs';

const input = (name) => join(FIXTURES, 'input', name);

test('tracker work: open items, blocked, ready next, milestones, linked PRs and no private fields', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'tracker.json');
  const result = await runCollector('tracker-work.mjs', ['--project', 'demo', '--out', out, '--now', NOW], { dir });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  assert.equal(report.complete, true);
  assert.deepEqual(rowsOf(report, 'source'), [{ kind: 'source', target: 'tracker:demo' }]);

  const items = rowsOf(report, 'item');
  assert.deepEqual(items.map((row) => row.key).sort(), ['DEMO-12', 'DEMO-14', 'DEMO-20', 'DEMO.3'], 'done items and milestones are not work items');
  const linked = items.find((row) => row.key === 'DEMO-12');
  assert.equal(linked.linkedPr, 42);
  assert.equal(linked.state, 'in_progress');
  assert.equal(items.find((row) => row.key === 'DEMO.3').state, 'blocked', 'status matching ignores case');
  assert.equal(items.find((row) => row.key === 'DEMO-14').title, 'Relay cutover <script>alert(1)</script>');
  assert.equal(items.find((row) => row.key === 'DEMO-20').state, 'ready');

  const totals = Object.fromEntries(rowsOf(report, 'total').map((row) => [row.metric, row.value]));
  assert.deepEqual(totals, { in_progress: 1, blocked: 2, ready: 1 });

  const milestones = rowsOf(report, 'milestone');
  assert.deepEqual(milestones.map((row) => [row.title, row.dueDate]), [['0.87 alpha', '2026-12-22'], ['Dashboards, step 1', null]]);

  const text = readFileSync(out, 'utf8');
  for (const secret of ['PRIVATE-TRACKER-COMMENT', 'PRIVATE-DESCRIPTION', '/private/path']) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(result.calls.map((call) => call.slice(0, 3).join(' ')), ['nim tracker list', 'nim tracker ready']);
});

test('tracker work: a failed readiness query leaves ready unknown, not zero', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'tracker.json');
  const result = await runCollector('tracker-work.mjs', ['--project', 'demo', '--out', out, '--now', NOW], { dir, env: { FAKE_FAIL: 'tracker-ready' } });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  assert.equal(report.complete, false);
  assert.ok(!rowsOf(report, 'total').some((row) => row.metric === 'ready'));
  assert.deepEqual(rowsOf(report, 'gap'), [{ kind: 'gap', part: 'ready' }]);
});

test('UserCurrent export: complete days only, shares computed, timezone labelled, extra fields dropped', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'usercurrent.json');
  const result = await runCollector('usercurrent-adoption.mjs', ['--input', input('usercurrent-export.json'), '--out', out], { dir });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  assert.equal(report.sourceTime, '2026-12-18T07:02:00Z', 'the export time, not the conversion time');
  assert.equal(report.complete, true);
  assert.deepEqual(rowsOf(report, 'source'), [{ kind: 'source', target: 'usercurrent:demo-app' }]);
  const days = rowsOf(report, 'day');
  assert.deepEqual(days.map((row) => row.date), ['2026-12-15', '2026-12-16', '2026-12-17'], 'the open last day is excluded');
  assert.deepEqual(rowsOf(report, 'window'), [{ kind: 'window', start: '2026-12-15', end: '2026-12-17', timezone: 'UTC', excludedPartial: '2026-12-18' }]);
  const versions = rowsOf(report, 'version').filter((row) => row.date === '2026-12-17');
  assert.equal(versions.find((row) => row.version === '0.86.1').share, 0.61);
  assert.equal(versions.find((row) => row.version === '<b>other</b>').installs, 233);
  assert.ok(rowsOf(report, 'definition').some((row) => row.metric === 'activeInstalls' && /daily_active/.test(row.text)));
  assert.ok(!readFileSync(out, 'utf8').includes('PRIVATE@example.com'));
});

test('UserCurrent export: generated sample data is refused and the last report kept', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'usercurrent.json');
  writeFileSync(out, '{"sourceTime":"2026-12-17T07:00:00Z","complete":true,"rows":[]}');
  const exported = readJson(input('usercurrent-export.json'));
  exported.queries[0].status = 'sample';
  const sample = join(dir, 'sample-export.json');
  writeFileSync(sample, JSON.stringify(exported));
  const result = await runCollector('usercurrent-adoption.mjs', ['--input', sample, '--out', out], { dir });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /sample/);
  assert.equal(readJson(out).sourceTime, '2026-12-17T07:00:00Z');
});

test('UserCurrent export: a waiting query becomes a gap and the report is partial', async (t) => {
  const dir = tempDir(t);
  const exported = readJson(input('usercurrent-export.json'));
  exported.queries[1].status = 'waiting';
  const waiting = join(dir, 'waiting-export.json');
  writeFileSync(waiting, JSON.stringify(exported));
  const out = join(dir, 'usercurrent.json');
  const result = await runCollector('usercurrent-adoption.mjs', ['--input', waiting, '--out', out], { dir });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  assert.equal(report.complete, false);
  assert.deepEqual(rowsOf(report, 'gap'), [{ kind: 'gap', part: 'agent_senders' }]);
  assert.ok(rowsOf(report, 'day').every((row) => row.agentSenders === null), 'no number is invented for a waiting metric');
});

test('SDK releases: locked versions from the lockfile against the stable channel', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'sdk.json');
  const result = await runCollector('sdk-releases.mjs', [
    '--lockfile', input('pnpm-lock.fixture.yaml'), '--out', out, '--now', NOW,
    '--package', '@anthropic-ai/claude-agent-sdk', '--package', '@openai/codex-sdk', '--package', '@modelcontextprotocol/sdk',
  ], { dir });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  assert.equal(report.complete, true);
  assert.deepEqual(rowsOf(report, 'source'), [{ kind: 'source', target: 'lockfile:pnpm-lock.fixture.yaml' }]);
  const byName = Object.fromEntries(rowsOf(report, 'package').map((row) => [row.name, row]));
  const claude = byName['@anthropic-ai/claude-agent-sdk'];
  assert.equal(claude.locked, '0.2.140');
  assert.equal(claude.stable, '0.2.142', 'a prerelease on another dist-tag is not the stable version');
  assert.equal(claude.behind, 2);
  assert.equal(claude.status, 'behind');
  assert.equal(claude.stablePublishedAt, '2026-12-17T18:00:00Z');
  assert.equal(claude.notesUrl, 'https://github.com/example-org/agent-sdk/releases');
  const codex = byName['@openai/codex-sdk'];
  assert.equal(codex.locked, '0.159.0', 'the highest resolved version');
  assert.equal(codex.lockedVersions, '0.158.0, 0.159.0');
  assert.equal(codex.behind, 1);
  const mcp = byName['@modelcontextprotocol/sdk'];
  assert.equal(mcp.status, 'current');
  assert.equal(mcp.notesUrl, null, 'a non-https repository URL is dropped');
  assert.deepEqual(result.calls.map((call) => call.slice(0, 2).join(' ')), ['npm view', 'npm view', 'npm view']);
});

test('SDK releases: a failed registry lookup is unknown, never current', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'sdk.json');
  const result = await runCollector('sdk-releases.mjs', [
    '--lockfile', input('pnpm-lock.fixture.yaml'), '--out', out, '--now', NOW, '--package', '@openai/codex-sdk',
  ], { dir, env: { FAKE_FAIL: 'view-openai__codex-sdk' } });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  assert.equal(report.complete, false);
  const [row] = rowsOf(report, 'package');
  assert.equal(row.status, 'unknown');
  assert.equal(row.stable, null);
  assert.equal(row.behind, null);
});

test('news brief: keeps cited items only and marks the brief partial when some were dropped', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'news.json');
  const result = await runCollector('ai-news.mjs', ['--input', input('news-brief.json'), '--out', out], { dir });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  assert.equal(report.sourceTime, '2026-12-18T06:10:00Z');
  assert.equal(report.complete, false);
  assert.deepEqual(rowsOf(report, 'source'), [{ kind: 'source', target: 'brief:ai-sdk' }]);
  const items = rowsOf(report, 'item');
  assert.deepEqual(items.map((row) => row.title), ['Agent SDK 0.2.142 release notes', 'MCP Apps draft: host-initiated tool calls']);
  assert.ok(items.every((row) => row.url.startsWith('https://')));
  // E11-R1-08: a stable identity per item: the brief's own id, else the canonical citation URL.
  assert.deepEqual(items.map((row) => row.id), ['agent-sdk-0.2.142', 'https://example.org/spec/mcp-apps#draft']);
  assert.deepEqual(rowsOf(report, 'gap'), [{ kind: 'gap', part: 'uncited_items', count: 2 }]);
});

test('news brief: a failed run keeps the last successful brief', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'news.json');
  writeFileSync(out, '{"sourceTime":"2026-12-17T06:10:00Z","complete":true,"rows":[]}');
  const brief = readJson(input('news-brief.json'));
  brief.failed = true;
  const failed = join(dir, 'failed-brief.json');
  writeFileSync(failed, JSON.stringify(brief));
  const result = await runCollector('ai-news.mjs', ['--input', failed, '--out', out], { dir });
  assert.notEqual(result.code, 0);
  assert.equal(readJson(out).sourceTime, '2026-12-17T06:10:00Z');
});

test('CI runs: durations, outcomes and only repository URLs', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'runs.json');
  const result = await runCollector('github-runs.mjs', ['--repo', 'example/other', '--out', out, '--now', NOW], { dir });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson(out);
  assert.deepEqual(rowsOf(report, 'source'), [{ kind: 'source', target: 'github.com/example/other' }]);
  const runs = rowsOf(report, 'run');
  assert.equal(runs.length, 3);
  const failed = runs.find((row) => row.id === 9001);
  assert.equal(failed.conclusion, 'failure');
  assert.equal(failed.minutes, 12.5);
  assert.equal(failed.title, 'Fix flaky <test>');
  const running = runs.find((row) => row.id === 9003);
  assert.equal(running.conclusion, null);
  assert.equal(running.minutes, null, 'an unfinished run has no duration yet');
  assert.equal(running.url, null, 'a URL outside the repository is dropped');
});
