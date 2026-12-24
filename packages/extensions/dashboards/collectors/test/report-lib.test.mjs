import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES, NOW, readJson, runCollector, tempDir } from './helpers.mjs';
import { writeReport } from '../lib/report.mjs';

const COLLECTORS = ['github-reviews.mjs', 'tracker-work.mjs', 'usercurrent-adoption.mjs', 'sdk-releases.mjs', 'ai-news.mjs', 'github-runs.mjs'];

test('--help prints usage and exits 0 without the required options', async (t) => {
  const dir = tempDir(t);
  for (const script of COLLECTORS) {
    const result = await runCollector(script, ['--help'], { dir });
    assert.equal(result.code, 0, `${script}: ${result.stderr}`);
    assert.match(result.stdout, /^Usage: node /, script);
    assert.equal(result.calls.length, 0, `${script} ran nothing`);
  }
});

const isPosix = process.platform !== 'win32';

test('a report is private (0600) and replaces a world-readable one', { skip: !isPosix }, async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'news.json');
  writeFileSync(out, '{"old":true}', { mode: 0o644 });
  const result = await runCollector('ai-news.mjs', ['--input', join(FIXTURES, 'input', 'news-brief.json'), '--out', out], { dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.equal(readJson(out).sourceTime, '2026-12-18T06:10:00Z');
});

test('never overwrites or removes a temporary file it did not create', async (t) => {
  const dir = tempDir(t);
  const out = join(dir, 'github.json');
  // Files a hostile or crashed process could have left at guessable names,
  // including the name a pid-based scheme would pick in this very process.
  const planted = ['.github.json.tmp', `.github.json.${process.pid}.tmp`, '.github.json.1.tmp', 'github.json.tmp'];
  for (const name of planted) writeFileSync(join(dir, name), `planted ${name}`);
  const report = { sourceTime: NOW, complete: true, rows: [{ kind: 'source', target: 'x' }] };
  writeReport(out, report);
  writeReport(out, report);
  // A write that fails after creating its temporary file removes only that file.
  assert.throws(() => writeReport(join(dir, 'is-a-dir'), report, { beforeRename: () => { throw new Error('simulated'); } }), /simulated/);
  for (const name of planted) assert.equal(readFileSync(join(dir, name), 'utf8'), `planted ${name}`, name);
  const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp') && !planted.includes(name));
  assert.deepEqual(leftovers, [], 'no temporary file of ours is left behind');
  assert.deepEqual(readJson(out), report);
});
