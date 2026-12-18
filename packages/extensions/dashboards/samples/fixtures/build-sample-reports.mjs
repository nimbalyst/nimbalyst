#!/usr/bin/env node
// Builds the synthetic reports for the example dashboards and embeds the
// matching sample snapshots in each page. Every value is invented. Nothing is
// read from GitHub, the tracker, UserCurrent or a registry.
//
//   node samples/fixtures/build-sample-reports.mjs          write fixtures and embed
//   node samples/fixtures/build-sample-reports.mjs --check  fail if anything is out of date
//
// The reports use the same row shapes as the collectors (`collectors/*.mjs`),
// so a page tested against them reads real reports the same way.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReport } from '../../collectors/lib/report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SAMPLES = dirname(here);
const DAY = 86400000;

let seed = 7;
function random() {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
}
const iso = (time) => new Date(time).toISOString().replace('.000Z', 'Z');
const at = (text) => Date.parse(text);
const hoursAgo = (sourceTime, hours) => iso(at(sourceTime) - hours * 3600000);

function reviews() {
  const sourceTime = '2026-12-18T16:41:00Z';
  const now = at(sourceTime);
  const start = now - 30 * DAY;
  const pr = (number, title, hours, extra) => ({
    kind: 'pr', number, title, url: `https://github.com/example/demo/pull/${number}`, author: extra.author,
    createdAt: hoursAgo(sourceTime, extra.openedHours ?? hours + 30), waitingOn: extra.waitingOn ?? 'maintainer',
    reviewState: extra.reviewState ?? (extra.waitingOn === 'contributor' ? 'changes_requested' : 'awaiting_review'),
    waitingSince: hoursAgo(sourceTime, hours), waitingHours: hours,
    lastContributorUpdate: hoursAgo(sourceTime, extra.waitingOn === 'contributor' ? hours + 20 : hours),
    lastMaintainerReply: extra.maintainerHours === undefined ? null : hoursAgo(sourceTime, extra.maintainerHours),
    checksPassed: extra.checks[0], checksFailed: extra.checks[1], checksPending: extra.checks[2], checksSkipped: extra.checks[3],
    additions: extra.size[0], deletions: extra.size[1], changedFiles: extra.size[2], labels: extra.labels ?? '', urgent: Boolean(extra.urgent),
  });
  const issue = (number, title, hours, extra) => ({
    kind: 'issue', number, title, url: `https://github.com/example/demo/issues/${number}`, author: extra.author,
    createdAt: hoursAgo(sourceTime, extra.openedHours ?? hours), lastUpdate: hoursAgo(sourceTime, extra.updatedHours ?? hours),
    firstMaintainerReply: extra.replyHours === undefined ? null : hoursAgo(sourceTime, extra.replyHours),
    waitingOn: extra.waitingOn ?? 'maintainer', waitingSince: hoursAgo(sourceTime, hours), waitingHours: hours,
    labels: extra.labels ?? '', reactions: extra.reactions ?? 0, isBug: Boolean(extra.bug), urgent: Boolean(extra.urgent),
  });
  const rows = [
    { kind: 'source', target: 'github.com/example/demo' },
    { kind: 'window', start: iso(start), days: 30 },
    { kind: 'total', metric: 'open_issues', value: 412, complete: true },
    { kind: 'total', metric: 'open_prs', value: 27, complete: true },
    { kind: 'total', metric: 'draft_prs', value: 3, complete: true },
    { kind: 'total', metric: 'awaiting_review', value: 5, complete: true },
    { kind: 'total', metric: 'approved_unmerged', value: 1, complete: true },
    { kind: 'total', metric: 'unanswered_reports', value: 4, complete: false },
    pr(2041, 'Windows: worktree paths use backslashes in git status', 99, { author: 'sample-contributor-a', maintainerHours: 117, checks: [14, 0, 0, 1], size: [84, 12, 3], labels: 'platform:windows' }),
    pr(2033, 'Tracker: keyboard reorder for board columns', 73, { author: 'sample-contributor-b', checks: [13, 1, 0, 1], size: [210, 40, 7] }),
    pr(2046, 'Docs: fix the custom editor example', 31, { author: 'sample-contributor-c', checks: [15, 0, 0, 0], size: [18, 9, 1], labels: 'docs' }),
    pr(2039, 'Diagrams: preserve frame names on import', 22, { author: 'sample-contributor-d', maintainerHours: 100, checks: [15, 0, 0, 0], size: [40, 3, 2] }),
    pr(2052, '<img src=x onerror=alert(1)> Render titles as text', 5, { author: 'sample-contributor-e', checks: [9, 0, 6, 0], size: [12, 2, 1], labels: 'security' }),
    pr(2047, 'Settings: remember the last opened tab', 26, { author: 'sample-contributor-g', reviewState: 'approved', maintainerHours: 26, checks: [15, 0, 0, 0], size: [30, 4, 2] }),
    pr(2044, 'Speed up file tree refresh for large folders', 40, { author: 'sample-contributor-f', waitingOn: 'contributor', maintainerHours: 40, checks: [15, 0, 0, 0], size: [120, 30, 4] }),
    issue(2057, 'Agent sessions stop responding after an SDK update', 19, { author: 'sample-reporter-a', bug: true, urgent: true, labels: 'bug, priority:high', reactions: 6, updatedHours: 9 }),
    issue(2049, 'Markdown table paste loses column alignment', 54, { author: 'sample-reporter-b', bug: true, labels: 'bug', reactions: 2 }),
    issue(2060, 'Feature: per-project default model', 9, { author: 'sample-reporter-c', labels: 'enhancement' }),
    issue(2063, 'Labels with "quotes" & <b>tags</b> break the filter', 3, { author: 'sample-reporter-d', bug: true, labels: 'bug, "odd" <label>' }),
    issue(2058, 'Crash on launch with a custom theme', 30, { author: 'sample-reporter-e', bug: true, labels: 'bug', waitingOn: 'reporter', replyHours: 30, openedHours: 50 }),
  ];
  const types = [['issue_opened', 7, 3], ['issue_closed', 6, 2], ['pr_opened', 2, 1], ['pr_merged', 1, 1]];
  let number = 1800;
  for (let day = 0; day < 30; day++) {
    const dayStart = start + day * DAY;
    const weekend = [0, 6].includes(new Date(dayStart).getUTCDay());
    for (const [type, weekday, weekendCount] of types) {
      const count = Math.round((weekend ? weekendCount : weekday) * (0.5 + random()));
      for (let i = 0; i < count; i++) {
        const time = dayStart + Math.floor(random() * DAY);
        if (time <= now) rows.push({ kind: 'event', type, number: number++, at: iso(time) });
      }
    }
  }
  // One coverage row per event series: read in full for the whole window.
  for (const [type] of types) {
    rows.push({ kind: 'coverage', series: type, start: iso(start), complete: true, count: rows.filter((row) => row.kind === 'event' && row.type === type).length });
  }
  return buildReport({ sourceTime, complete: false, rows });
}

function work() {
  const sourceTime = '2026-12-18T16:44:00Z';
  const item = (key, title, state, status, hours, extra = {}) => ({
    kind: 'item', key, title, type: extra.type ?? 'task', status, state, priority: extra.priority ?? 'medium',
    updatedAt: hoursAgo(sourceTime, hours), linkedPr: extra.linkedPr ?? null,
  });
  const inProgress = ['Worktree status shows mixed separators on Windows', 'Dashboard access review', 'Collector recipes',
    'Release notes table labels', 'Session list virtualization', 'Search index rebuild on rename', 'Theme tokens for charts',
    'Settings import validation', 'Offline banner copy'];
  const ready = ['Keyboard reorder for board columns', 'Paste tables with alignment', 'Per-project default model', 'Embed placeholder text',
    'Export selected rows', 'History view paging', 'Diff view word wrap', 'Inline rename in file tree', 'Tooltip delay setting',
    'Clipboard image paste', 'Markdown footnotes', 'Spellcheck languages list', 'Sidebar resize persistence', 'Status bar timing'];
  const rows = [
    { kind: 'source', target: 'tracker:demo' },
    { kind: 'total', metric: 'in_progress', value: inProgress.length },
    { kind: 'total', metric: 'blocked', value: 2 },
    { kind: 'total', metric: 'ready', value: ready.length },
    ...inProgress.map((title, i) => item(`DEMO-${31 + i}`, title, 'in_progress', 'in-progress', 6 + i * 7, i === 0 ? { linkedPr: 2041, priority: 'high' } : {})),
    item('DEMO-18', 'Relay cutover for sync', 'blocked', 'blocked', 48, { priority: 'high' }),
    item('DEMO-22', 'Retire the legacy payload table <script>alert(1)</script>', 'blocked', 'blocked', 30),
    ...ready.map((title, i) => item(`DEMO-${50 + i}`, title, 'ready', 'to-do', 40 + i * 11, { priority: i < 3 ? 'high' : 'medium' })),
    { kind: 'milestone', key: 'DEMO-2', title: '0.87 alpha', status: 'in-progress', dueDate: '2026-12-22' },
    { kind: 'milestone', key: 'DEMO-3', title: 'Dashboards, step 1', status: 'planned', dueDate: null },
    { kind: 'milestone', key: 'DEMO-4', title: 'Relay cutover', status: 'planned', dueDate: null },
  ];
  return buildReport({ sourceTime, complete: true, rows });
}

function adoption() {
  const sourceTime = '2026-12-18T15:02:00Z';
  const first = at('2026-11-18T00:00:00Z');
  const rows = [
    { kind: 'source', target: 'usercurrent:demo-app' },
    { kind: 'window', start: '2026-11-18', end: '2026-12-17', timezone: 'UTC', excludedPartial: '2026-12-18' },
  ];
  for (let i = 0; i < 30; i++) {
    const day = first + i * DAY;
    const weekend = [0, 6].includes(new Date(day).getUTCDay());
    const active = Math.round(3120 + i * 9 + (weekend ? -260 : 0) + random() * 80);
    const previous = Math.round(2960 + i * 8 + (weekend ? -240 : 0) + random() * 80);
    rows.push({
      kind: 'day', date: iso(day).slice(0, 10), activeInstalls: active,
      agentSenders: Math.round(active * (0.53 + i * 0.0013) + random() * 20),
      previousActiveInstalls: previous, previousAgentSenders: Math.round(previous * 0.52),
    });
  }
  const last = rows[rows.length - 1].activeInstalls;
  const lastWeek = rows[rows.length - 8].activeInstalls;
  const version = (date, name, installs, active) => ({ kind: 'version', date, version: name, installs, share: Math.round((installs / active) * 10000) / 10000 });
  rows.push(
    version('2026-12-10', '0.86.1', Math.round(lastWeek * 0.52), lastWeek),
    version('2026-12-10', '0.86.0', Math.round(lastWeek * 0.36), lastWeek),
    version('2026-12-10', 'older', Math.round(lastWeek * 0.12), lastWeek),
    version('2026-12-17', '0.86.1', Math.round(last * 0.61), last),
    version('2026-12-17', '0.86.0', Math.round(last * 0.29), last),
    version('2026-12-17', 'older', Math.round(last * 0.1), last),
    { kind: 'definition', metric: 'activeInstalls', text: 'Distinct installs sending the daily_active heartbeat on a complete day.' },
    { kind: 'definition', metric: 'agentSenders', text: 'Distinct installs sending at least one ai_message_sent on a complete day.' },
    { kind: 'definition', metric: 'share', text: 'Installs whose latest version on that day is this version, divided by that day\'s active installs.' },
  );
  return buildReport({ sourceTime, complete: true, rows });
}

function releases() {
  return buildReport({
    sourceTime: '2026-12-18T14:00:00Z',
    complete: true,
    rows: [
      { kind: 'source', target: 'lockfile:pnpm-lock.yaml' },
      { kind: 'package', name: '@anthropic-ai/claude-agent-sdk', locked: '0.2.140', lockedVersions: '0.2.140', lockedPublishedAt: '2026-12-05T10:00:00Z', stable: '0.2.142', stablePublishedAt: '2026-12-17T18:00:00Z', behind: 2, status: 'behind', notesUrl: 'https://github.com/example-org/agent-sdk/releases' },
      { kind: 'package', name: '@openai/codex-sdk', locked: '0.159.0', lockedVersions: '0.159.0', lockedPublishedAt: '2026-12-08T10:00:00Z', stable: '0.160.0', stablePublishedAt: '2026-12-16T10:00:00Z', behind: 1, status: 'behind', notesUrl: 'https://github.com/example-org/codex/releases' },
      { kind: 'package', name: '@modelcontextprotocol/sdk', locked: '1.24.1', lockedVersions: '1.24.1', lockedPublishedAt: '2026-12-02T10:00:00Z', stable: '1.24.1', stablePublishedAt: '2026-12-02T10:00:00Z', behind: 0, status: 'current', notesUrl: null },
    ],
  });
}

function news() {
  return buildReport({
    sourceTime: '2026-12-18T14:10:00Z',
    complete: true,
    rows: [
      { kind: 'source', target: 'brief:ai-sdk' },
      { kind: 'item', id: 'agent-sdk-0.2.142', date: '2026-12-17', title: 'Agent SDK 0.2.142 release notes', source: 'Provider changelog', url: 'https://github.com/example-org/agent-sdk/releases', primary: true, affects: 'Claude provider', relevance: 'Changes background task notifications. Check how completed tasks are detected.' },
      { kind: 'item', id: 'mcp-apps-host-calls', date: '2026-12-16', title: 'MCP Apps draft: host-initiated tool calls', source: 'Specification repository', url: 'https://example.org/spec/mcp-apps', primary: true, affects: 'MCP Apps', relevance: 'Relevant to mounting a server\'s app in an editor.' },
      { kind: 'item', id: 'codex-cli-0.160', date: '2026-12-15', title: 'Codex CLI 0.160 plugin manifest changes', source: 'Release notes', url: 'https://github.com/example-org/codex/releases', primary: true, affects: 'Plugin install', relevance: 'Plugin loading may affect the wiki plugin install path.' },
    ],
  });
}

function runs() {
  const sourceTime = '2026-12-18T16:30:00Z';
  const now = at(sourceTime);
  const workflows = [['CI', 11, 0.12], ['E2E', 24, 0.22], ['Docs', 3, 0.02], ['Release', 18, 0.05]];
  const rows = [{ kind: 'source', target: 'github.com/example/other' }, { kind: 'window', runs: 200 }];
  let id = 50000;
  for (let day = 13; day >= 0; day--) {
    for (const [workflow, minutes, failRate] of workflows) {
      const count = workflow === 'Release' ? (day % 7 === 0 ? 1 : 0) : workflow === 'Docs' ? 1 : 3 + Math.floor(random() * 3);
      for (let i = 0; i < count; i++) {
        const created = now - day * DAY - Math.floor(random() * DAY * 0.8);
        const running = day === 0 && i === 0 && workflow === 'E2E';
        const conclusion = running ? null : random() < failRate ? 'failure' : 'success';
        rows.push({
          kind: 'run', id: id++, workflow, title: workflow === 'E2E' && i === 1 ? 'Flaky <spec> "retry" & timeout' : `Update ${workflow.toLowerCase()} for change ${id}`,
          conclusion, status: running ? 'in_progress' : 'completed', event: workflow === 'Release' ? 'workflow_dispatch' : 'push',
          branch: i === 2 ? 'feature/sample' : 'main', createdAt: iso(created),
          minutes: running ? null : Math.round((minutes * (0.7 + random() * 0.6)) * 10) / 10,
          url: `https://github.com/example/other/actions/runs/${id}`,
        });
      }
    }
  }
  return buildReport({ sourceTime, complete: true, rows });
}

/** What a host would deliver for a report: the source row removed, flags added by the host. */
export function snapshotOf(report, extra = {}) {
  return { status: 'ok', sourceTime: report.sourceTime, complete: report.complete, rows: report.rows.filter((row) => row.kind !== 'source'), ...extra };
}

export function buildAll() {
  const reports = { reviews: reviews(), work: work(), adoption: adoption(), releases: releases(), news: news(), runs: runs() };
  const previousVisit = '2026-12-18T02:42:00Z';
  return {
    reports,
    pages: {
      'maintainer.dashboard.html': {
        reviews: snapshotOf(reports.reviews, { previousVisit }),
        work: snapshotOf(reports.work, { previousVisit }),
        adoption: snapshotOf(reports.adoption, { previousVisit, stale: true }),
        releases: snapshotOf(reports.releases, { previousVisit }),
        news: snapshotOf(reports.news, { previousVisit }),
      },
      'ci-health.dashboard.html': { runs: snapshotOf(reports.runs) },
    },
  };
}

/** JSON that is safe inside a script element: no `<` can close it. */
export function embeddable(value) {
  const separators = new RegExp(`[${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`, 'g');
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(separators, (ch) => '\\u' + ch.charCodeAt(0).toString(16));
}

const BLOCK = /(<script type="application\/json" id="sample-snapshots">)([\s\S]*?)(<\/script>)/;

export function embedInto(html, snapshots) {
  if (!BLOCK.test(html)) throw new Error('page has no sample-snapshots block');
  return html.replace(BLOCK, (_, open, __, close) => open + embeddable(snapshots) + close);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const check = process.argv.includes('--check');
  const { reports, pages } = buildAll();
  const stale = [];
  const put = (path, text) => {
    let current = null;
    try { current = readFileSync(path, 'utf8'); } catch {}
    if (current === text) return;
    if (check) stale.push(path);
    else writeFileSync(path, text);
  };
  for (const [alias, report] of Object.entries(reports)) put(join(here, `${alias}.json`), JSON.stringify(report, null, 2) + '\n');
  for (const [page, snapshots] of Object.entries(pages)) {
    const path = join(SAMPLES, page);
    put(path, embedInto(readFileSync(path, 'utf8'), snapshots));
  }
  if (stale.length) {
    process.stderr.write(`Out of date:\n${stale.join('\n')}\nRun node samples/fixtures/build-sample-reports.mjs\n`);
    process.exitCode = 1;
  }
}
