#!/usr/bin/env node
// Converts a UserCurrent aggregate export into a dashboard report. This script
// makes no network request and holds no credentials. The export is produced
// in an already authorized agent session through the UserCurrent MCP tools
// (see collectors/README.md, "UserCurrent adoption"). No browser scraping, no
// copied keys.
//
//   node usercurrent-adoption.mjs --input reports/usercurrent-export.json --out reports/usercurrent.json
//
// Rows (kind: fields):
//   source:     target                                   usercurrent:<project>
//   window:     start, end, timezone, excludedPartial    complete days covered
//   day:        date, activeInstalls, agentSenders, previousActiveInstalls, previousAgentSenders
//   version:    date, version, installs, share           share of that day's active installs
//   definition: metric, text
//   gap:        part                                     a query that was waiting
//
// sourceTime is the export time. A query reported as sample data is refused:
// generated numbers never become a report. An open last period is excluded.
import { readFileSync } from 'node:fs';
import { buildReport, isoOrNull, isMain, main, row } from './lib/report.mjs';

const USAGE = `Usage: node usercurrent-adoption.mjs --input EXPORT.json --out FILE

  --input FILE   aggregate export written from the UserCurrent MCP session (required)
  --out FILE     report path, written atomically; - for stdout (required)`;

const SPEC = { input: { required: true }, out: { required: true } };
const FORMAT = 'nimbalyst-dashboards/usercurrent-export@1';
const METRIC_FOR_QUERY = { active_installs: ['activeInstalls', 'previousActiveInstalls'], agent_senders: ['agentSenders', 'previousAgentSenders'] };
const DEFINITIONS = [
  ['activeInstalls', 'Distinct installs sending the daily_active heartbeat on a complete day.'],
  ['agentSenders', 'Distinct installs sending at least one ai_message_sent on a complete day.'],
  ['share', 'Installs whose latest version on that day is this version, divided by that day\'s active installs.'],
];

export const ROW_FIELDS = { source: ['target'], window: ['start', 'end', 'timezone', 'excludedPartial'], day: ['date', 'activeInstalls', 'agentSenders', 'previousActiveInstalls', 'previousAgentSenders'], version: ['date', 'version', 'installs', 'share'], definition: ['metric', 'text'], gap: ['part'] };

function isDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
}

function count(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

async function collect(options) {
  const exported = JSON.parse(readFileSync(options.input, 'utf8'));
  if (exported?.format !== FORMAT) throw new Error(`input is not a ${FORMAT} file`);
  const sourceTime = isoOrNull(exported.exportedAt);
  if (!sourceTime) throw new Error('exportedAt must be an ISO 8601 time');
  if (typeof exported.project !== 'string' || !exported.project.trim()) throw new Error('project is required');
  const queries = Array.isArray(exported.queries) ? exported.queries : [];
  if (queries.some((q) => q?.status === 'sample' || q?.sample === true)) {
    throw new Error('the export contains sample (generated) data; rerun the query against real data');
  }
  if (queries.some((q) => q?.status === 'error')) throw new Error('a query in the export failed');

  const status = Object.fromEntries(queries.map((q) => [q.name, q]));
  const gaps = [];
  const usable = (name) => {
    if (status[name]?.status === 'ok') return true;
    gaps.push(name);
    return false;
  };
  const metricsOk = Object.fromEntries(Object.keys(METRIC_FOR_QUERY).map((name) => [name, usable(name)]));
  const adoptionOk = usable('release_adoption');

  const partialLast = queries.some((q) => q?.partialLast === true);
  const daily = (Array.isArray(exported.daily) ? exported.daily : []).filter((d) => d && isDate(d.date));
  daily.sort((a, b) => a.date.localeCompare(b.date));
  const excluded = partialLast && daily.length ? daily.pop().date : null;
  let invalid = false;

  const dayRows = daily.map((d) => {
    const values = { date: d.date };
    for (const [query, fields] of Object.entries(METRIC_FOR_QUERY)) {
      for (const field of fields) {
        const n = count(d[field]);
        if (d[field] !== undefined && d[field] !== null && n === null) invalid = true;
        values[field] = metricsOk[query] ? n : null;
      }
    }
    return row('day', values, ['date', 'activeInstalls', 'agentSenders', 'previousActiveInstalls', 'previousAgentSenders']);
  });

  const activeByDate = new Map(dayRows.map((d) => [d.date, d.activeInstalls]));
  const versionRows = [];
  if (adoptionOk) {
    for (const v of Array.isArray(exported.versions) ? exported.versions : []) {
      if (!v || !isDate(v.date) || v.date === excluded || typeof v.version !== 'string' || count(v.installs) === null) {
        invalid = invalid || (v && v.date !== excluded);
        continue;
      }
      const active = activeByDate.get(v.date);
      const share = active ? Math.round((v.installs / active) * 10000) / 10000 : null;
      versionRows.push(row('version', { date: v.date, version: v.version, installs: v.installs, share }, ['date', 'version', 'installs', 'share']));
    }
  }

  const rows = [
    row('source', { target: `usercurrent:${exported.project.trim()}` }, ['target']),
    row('window', {
      start: dayRows[0]?.date ?? null,
      end: dayRows[dayRows.length - 1]?.date ?? null,
      timezone: typeof exported.timezone === 'string' ? exported.timezone : 'UTC',
      excludedPartial: excluded,
    }, ['start', 'end', 'timezone', 'excludedPartial']),
    ...dayRows,
    ...versionRows,
    ...DEFINITIONS.map(([metric, text]) => row('definition', { metric, text }, ['metric', 'text'])),
    ...gaps.map((part) => row('gap', { part }, ['part'])),
  ];
  return buildReport({ sourceTime, complete: gaps.length === 0 && !invalid, rows });
}

if (isMain(import.meta.url)) main(SPEC, collect, USAGE);
