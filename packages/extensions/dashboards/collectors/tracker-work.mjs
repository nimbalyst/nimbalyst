#!/usr/bin/env node
// Collects project work from the Nimbalyst tracker through the `nim` CLI
// (`nim tracker list` and `nim tracker ready`, structured output). Read-only.
//
//   node tracker-work.mjs --project demo --out reports/tracker.json [--workspace PATH]
//
// Rows (kind: fields):
//   source:    target                         tracker:<project>
//   total:     metric, value                  in_progress, blocked, ready
//   item:      key, title, type, status, state, priority, updatedAt, linkedPr
//   milestone: key, title, status, dueDate    dueDate is null when unscheduled
//   gap:       part
//
// `state` is one of in_progress, blocked, ready, open. Blocked means the
// status is "blocked"; ready means `nim tracker ready` lists it. Done and
// cancelled items are left out. Only the fields above are copied: no
// descriptions, comments, people or local paths.
import { basename } from 'node:path';
import { buildReport, integerOption, iso, isoOrNull, isMain, main, nowFrom, row, runJson } from './lib/report.mjs';

const USAGE = `Usage: node tracker-work.mjs --out FILE [options]

  --out FILE          report path, written atomically; - for stdout (required)
  --project NAME      label for the source identity (default: workspace folder name)
  --workspace PATH    workspace to read (default: nim's own resolution from the current folder)
  --nim COMMAND       nim executable (default nim)
  --limit N           most items to read (default 1000)
  --now ISO           collection time, for reproducible runs`;

const SPEC = {
  out: { required: true },
  project: {},
  workspace: {},
  nim: { default: 'nim' },
  limit: { default: '1000' },
  now: {},
};

const CLOSED = new Set(['done', 'complete', 'completed', 'closed', 'resolved', 'shipped', 'released', 'merged', 'fixed',
  'cancelled', 'canceled', 'rejected', 'declined', 'abandoned', 'obsolete', 'superseded', 'duplicate',
  'wont-do', 'wont-fix', "won't-do", "won't-fix", 'not-planned']);
const STARTED = new Set(['in-progress', 'in-development', 'in-review', 'changes-requested', 'approved', 'active']);
const ITEM_FIELDS = ['key', 'title', 'type', 'status', 'state', 'priority', 'updatedAt', 'linkedPr'];

export const ROW_FIELDS = { source: ['target'], total: ['metric', 'value'], item: ITEM_FIELDS, milestone: ['key', 'title', 'status', 'dueDate'], gap: ['part'] };

function normal(status) {
  return String(status ?? '').trim().toLowerCase().replace(/\s+/g, '-');
}

function keyOf(record) {
  return record.issueKey || record.localKey || record.id;
}

function dateOnly(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match && !Number.isNaN(Date.parse(match[1])) ? match[1] : null;
}

async function collect(options) {
  const now = nowFrom(options.now);
  const limit = integerOption(options.limit, 'limit', { max: 5000 });
  const project = options.project || basename(options.workspace || process.cwd());
  const base = ['--json', '--limit', String(limit)];
  if (options.workspace) base.push('--workspace', options.workspace);

  const listed = await runJson(options.nim, ['tracker', 'list', ...base]);
  if (!listed || !Array.isArray(listed.items)) throw new Error('nim tracker list did not return items');

  const gaps = [];
  let readyKeys = null;
  try {
    const ready = await runJson(options.nim, ['tracker', 'ready', ...base]);
    if (!Array.isArray(ready?.items)) throw new Error('no items');
    readyKeys = new Set(ready.items.map(keyOf));
  } catch {
    gaps.push('ready');
  }

  const rows = [row('source', { target: `tracker:${project}` }, ['target'])];
  const items = [];
  const milestones = [];
  for (const record of listed.items) {
    if (!record || record.archived) continue;
    const fields = record.fields || {};
    const status = normal(fields.status);
    if (record.primaryType === 'milestone') {
      if (CLOSED.has(status)) continue;
      milestones.push(row('milestone', {
        key: keyOf(record),
        title: fields.title,
        status: fields.status,
        dueDate: dateOnly(fields.targetDate ?? fields.dueDate ?? fields.date ?? fields.endDate),
      }, ['key', 'title', 'status', 'dueDate']));
      continue;
    }
    if (CLOSED.has(status)) continue;
    const state = status === 'blocked' ? 'blocked'
      : STARTED.has(status) ? 'in_progress'
      : readyKeys && readyKeys.has(keyOf(record)) ? 'ready'
      : 'open';
    const pr = (record.system?.linkedPullRequests || []).find((link) => Number.isInteger(link?.number));
    items.push(row('item', {
      key: keyOf(record),
      title: fields.title,
      type: record.primaryType,
      status: fields.status,
      state,
      priority: typeof fields.priority === 'string' ? fields.priority : null,
      updatedAt: isoOrNull(record.system?.updatedAt),
      linkedPr: pr ? pr.number : null,
    }, ITEM_FIELDS));
  }
  milestones.sort((a, b) => (a.dueDate === null) - (b.dueDate === null) || String(a.dueDate).localeCompare(String(b.dueDate)));

  const count = (state) => items.filter((item) => item.state === state).length;
  const total = (metric, value) => rows.push(row('total', { metric, value }, ['metric', 'value']));
  total('in_progress', count('in_progress'));
  total('blocked', count('blocked'));
  if (readyKeys) total('ready', count('ready'));
  rows.push(...items, ...milestones);
  for (const gap of gaps) rows.push(row('gap', { part: gap }, ['part']));
  const truncated = listed.items.length >= limit;
  return buildReport({ sourceTime: iso(now), complete: gaps.length === 0 && !truncated, rows });
}

if (isMain(import.meta.url)) main(SPEC, collect, USAGE);
