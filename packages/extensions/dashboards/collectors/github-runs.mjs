#!/usr/bin/env node
// Collects recent GitHub Actions runs for one repository with the GitHub CLI
// (`gh run list`). Read-only. Feeds the CI health example dashboard.
//
//   node github-runs.mjs --repo owner/name --out reports/runs.json [--limit 200]
//
// Rows (kind: fields):
//   source: target                       github.com/<owner>/<repo>
//   window: runs                         the newest N runs were requested
//   run:    id, workflow, title, conclusion, status, event, branch, createdAt, minutes, url
//
// `minutes` is null until a run completes. `conclusion` is null while running.
import { buildReport, integerOption, iso, isoOrNull, isMain, main, nowFrom, row, runJson, safeUrl } from './lib/report.mjs';

const USAGE = `Usage: node github-runs.mjs --repo OWNER/NAME --out FILE [--limit N]

  --repo OWNER/NAME   repository to read (required)
  --out FILE          report path, written atomically; - for stdout (required)
  --limit N           newest runs to read (default 200)
  --now ISO           collection time, for reproducible runs`;

const SPEC = { repo: { required: true }, out: { required: true }, limit: { default: '200' }, now: {} };
const FIELDS = ['id', 'workflow', 'title', 'conclusion', 'status', 'event', 'branch', 'createdAt', 'minutes', 'url'];

export const ROW_FIELDS = { source: ['target'], window: ['runs'], run: FIELDS };

async function collect(options) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repo)) throw new Error('--repo must look like owner/name');
  const now = nowFrom(options.now);
  const limit = integerOption(options.limit, 'limit', { max: 1000 });
  const runs = await runJson('gh', ['run', 'list', '--repo', options.repo, '--limit', String(limit), '--json',
    'databaseId,workflowName,displayTitle,conclusion,status,event,headBranch,createdAt,updatedAt,url']);
  if (!Array.isArray(runs)) throw new Error('gh run list did not return a list');
  const prefix = `https://github.com/${options.repo}/`.toLowerCase();
  const rows = [
    row('source', { target: `github.com/${options.repo}` }, ['target']),
    row('window', { runs: limit }, ['runs']),
  ];
  for (const run of runs) {
    const created = Date.parse(run.createdAt);
    const updated = Date.parse(run.updatedAt);
    const done = run.status === 'completed';
    const url = safeUrl(run.url, ['github.com']);
    rows.push(row('run', {
      id: run.databaseId,
      workflow: run.workflowName,
      title: run.displayTitle,
      conclusion: done && run.conclusion ? run.conclusion : null,
      status: run.status,
      event: run.event,
      branch: run.headBranch,
      createdAt: isoOrNull(run.createdAt),
      minutes: done && !Number.isNaN(created) && !Number.isNaN(updated) ? Math.round((updated - created) / 6000) / 10 : null,
      url: url && url.toLowerCase().startsWith(prefix) ? url : null,
    }, FIELDS));
  }
  return buildReport({ sourceTime: iso(now), complete: true, rows });
}

if (isMain(import.meta.url)) main(SPEC, collect, USAGE);
