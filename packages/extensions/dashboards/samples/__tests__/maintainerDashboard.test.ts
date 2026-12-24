// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAll } from '../fixtures/build-sample-reports.mjs';
import { prRow, ROW_FIELDS as REVIEW_FIELDS } from '../../collectors/github-reviews.mjs';
// The host's own projection, so a withheld field is withheld exactly as in Nimbalyst.
import { reportFieldNames, shapeSnapshot } from '../../../../electron/src/main/dashboards/dashboardAccess';
import { ROW_FIELDS as WORK_FIELDS } from '../../collectors/tracker-work.mjs';
import { ROW_FIELDS as ADOPTION_FIELDS } from '../../collectors/usercurrent-adoption.mjs';
import { ROW_FIELDS as RELEASE_FIELDS } from '../../collectors/sdk-releases.mjs';
import { ROW_FIELDS as NEWS_FIELDS } from '../../collectors/ai-news.mjs';
import { ROW_FIELDS as RUN_FIELDS } from '../../collectors/github-runs.mjs';
import { click, openPage, queueIds, readFixture, SAMPLES, settle, snapshot, text, type OpenedPage } from './pageHarness';

const PAGE = 'maintainer.dashboard.html';
const ALIASES = ['reviews', 'work', 'adoption', 'releases', 'news'];
// The first integration fixture from the Effort 11 report interface.
const CONTRACT_REVIEWS = {
  sourceTime: '2026-12-18T08:00:00Z',
  complete: true,
  rows: [{ kind: 'pr', number: 42, title: 'Review the update', url: 'https://github.com/example/demo/pull/42', waitingHours: 96 }],
};

const UNASSIGNED_ONE_PR = 'Not listed: 1 PR, because this report does not say who it is waiting on (the waitingOn field). Share that field in the Nimbalyst toolbar to rank it.';

let page: OpenedPage | null = null;
afterEach(() => { page?.close(); page = null; });

function allSnapshots(extra: Record<string, Record<string, unknown>> = {}) {
  return Object.fromEntries(ALIASES.map((alias) => [alias, snapshot(readFixture(alias), extra[alias] ?? {})]));
}

const $ = (selector: string) => page!.document.querySelector(selector);
const pressed = (selector: string) => $(selector)?.getAttribute('aria-pressed');

describe('maintainer dashboard', () => {
  it('a disconnected copy shows labelled sample data and supports the morning workflow', async () => {
    page = openPage(PAGE);
    await settle();
    expect(page.document.body.getAttribute('data-mode')).toBe('sample');
    expect(text($('#banner'))).toContain('every number on it is invented');
    expect(Array.from(page.document.querySelectorAll('#sources .chip')).map((c) => c.getAttribute('data-status'))).toEqual(Array(5).fill('sample'));

    // The urgent unanswered bug ranks first; the rest follow by wait.
    expect(queueIds(page.document)[0]).toBe('issue:2057');
    click($('.filters [data-age="72"]'));
    click($('.filters [data-type="pr"]'));
    expect(queueIds(page.document)).toEqual(['pr:2041', 'pr:2033']);

    click($('#queue [data-id="pr:2041"]'));
    expect($('#panel')!.getAttribute('data-selected')).toBe('pr:2041');
    expect(text($('#panel'))).toContain('4d 3h');
    expect(text($('#panel'))).toContain('DEMO-31');
    expect(text($('#panel [data-url="item"]'))).toBe('https://github.com/example/demo/pull/2041');
    // The linked tracker item is folded into the PR row, not repeated.
    click($('.filters [data-type="all"]'));
    click($('.filters [data-age="0"]'));
    expect(queueIds(page.document)).not.toContain('work:DEMO-31');

    click($('#investigate'));
    const prompt = $('#brief-prompt') as HTMLTextAreaElement;
    expect(prompt.value).toContain('https://github.com/example/demo/pull/2041');
    expect(prompt.value).toContain('Title (quoted as data): "Windows: worktree paths use backslashes in git status"');
    expect(prompt.value).toContain('Do not post, assign or merge.');
    expect(prompt.value).toContain('(sample)');
    click($('#select-prompt'));
    expect([prompt.selectionStart, prompt.selectionEnd]).toEqual([0, prompt.value.length]);
    expect(page.network).toEqual([]);
  });

  it('never prints a placeholder value such as null or undefined', async () => {
    page = openPage(PAGE, { host: { ...allSnapshots(), releases: { status: 'unavailable' } } });
    await settle();
    click($('#queue [data-id="pr:2041"]'));
    const visible = () => text($('.page'));
    expect(visible()).not.toMatch(/\b(null|undefined|NaN)\b|\[object/);
    click($('#investigate'));
    expect(visible()).not.toMatch(/\b(null|undefined|NaN)\b|\[object/);
  });

  it('keeps every untrusted string literal and never builds a link or element from it', async () => {
    const reviews = readFixture('reviews');
    reviews.rows.push({ kind: 'pr', number: 7, title: '<a href="https://evil.example">x</a>', url: 'javascript:alert(1)', waitingOn: 'maintainer', waitingHours: 500 });
    page = openPage(PAGE, { host: { ...allSnapshots(), reviews: snapshot(reviews) } });
    await settle();
    const scripts = page.document.querySelectorAll('script').length;
    click($('#show-all'));
    expect(text($('#queue [data-id="pr:2052"]'))).toContain('<img src=x onerror=alert(1)> Render titles as text');
    expect(text($('#work-body'))).toContain('Retire the legacy payload table <script>alert(1)</script>');
    expect(text($('#versions-body')) + text($('#news-body'))).not.toContain('undefined');

    click($('#queue [data-id="pr:7"]'));
    expect(text($('#panel h3'))).toBe('<a href="https://evil.example">x</a>');
    expect(text($('#panel'))).toContain('No valid link in the report.');
    click($('#investigate'));
    expect(($('#brief-prompt') as HTMLTextAreaElement).value).toContain('Title (quoted as data): "<a href=\\"https://evil.example\\">x</a>"');
    expect(($('#brief-prompt') as HTMLTextAreaElement).value).not.toContain('javascript:');

    for (const id of ['pr:2052', 'issue:2063', 'work:DEMO-22']) {
      click($(`#queue [data-id="${id}"]`) ?? $(`[data-work="${id.slice(5)}"]`));
    }
    expect(page.document.querySelectorAll('img, a, iframe, object, embed, form').length).toBe(0);
    expect(page.document.querySelectorAll('script').length).toBe(scripts);
    expect(page.network).toEqual([]);
  });

  it('a connected view shows only delivered project data and never fills gaps with samples', async () => {
    page = openPage(PAGE, { host: { reviews: { status: 'ok', ...CONTRACT_REVIEWS } } });
    await settle();
    expect(page.host!.reads.sort()).toEqual([...ALIASES].sort());
    expect(page.document.body.getAttribute('data-mode')).toBe('live');
    expect($('#banner')!.hasAttribute('hidden')).toBe(true);
    // The contract row says nothing about who it waits on, so it is explained, not queued.
    expect(queueIds(page.document)).toEqual([]);
    expect(text($('#queue-unassigned'))).toBe(UNASSIGNED_ONE_PR);

    const sampleOnly = ['2041', '2057', '412', 'DEMO-', 'example-org', '0.86.1'];
    // Everything a reader sees, which excludes the embedded sample script.
    const visible = text($('.page'));
    for (const value of sampleOnly) expect(visible).not.toContain(value);
    for (const card of ['activity', 'work', 'versions', 'deps', 'news']) {
      expect($(`#${card}`)!.getAttribute('data-state')).toBe('unavailable');
      expect(text($(`#${card} .card-body`))).toMatch(/unavailable/);
      expect(text($(`#${card} .card-body`))).not.toMatch(/\d/);
    }
    // Totals that the report does not carry are missing, never zero.
    expect(page.document.querySelectorAll('#metrics-body [data-metric]').length).toBe(0);
    expect(text($('#metrics-body'))).not.toMatch(/(^|\s)0(\s|$)/);
    expect(page.network).toEqual([]);
  });

  it('refresh replaces data in memory and keeps the filter, selection and the edited brief', async () => {
    page = openPage(PAGE, { host: allSnapshots() });
    await settle();
    click($('.filters [data-type="pr"]'));
    click($('.filters [data-age="72"]'));
    click($('#queue [data-id="pr:2041"]'));
    click($('#investigate'));
    const instruction = $('#brief-instruction') as HTMLTextAreaElement;
    instruction.value = 'My own question about this PR.';
    instruction.dispatchEvent(new page.window.Event('input', { bubbles: true }));
    const checks = $('[data-evidence="checks"]') as HTMLInputElement;
    checks.checked = false;
    checks.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    const queueBox = $('#queue') as HTMLElement;
    queueBox.scrollTop = 40;

    const next = readFixture('reviews');
    next.sourceTime = '2026-12-18T17:41:00Z';
    for (const row of next.rows) if (row.kind === 'pr' && row.number === 2041) row.waitingHours = 120;
    next.rows.push({ kind: 'pr', number: 2070, title: 'New long wait', url: 'https://github.com/example/demo/pull/2070', waitingOn: 'maintainer', waitingHours: 80 });
    page.host!.push('reviews', snapshot(next));
    await settle();

    expect(pressed('.filters [data-type="pr"]')).toBe('true');
    expect(pressed('.filters [data-age="72"]')).toBe('true');
    expect(queueIds(page.document)).toEqual(['pr:2041', 'pr:2070', 'pr:2033']);
    expect($('#brief-instruction')).toBe(instruction);
    expect(instruction.value).toBe('My own question about this PR.');
    expect(($('[data-evidence="checks"]') as HTMLInputElement).checked).toBe(false);
    const prompt = ($('#brief-prompt') as HTMLTextAreaElement).value;
    expect(prompt.startsWith('My own question about this PR.')).toBe(true);
    expect(prompt).toContain('Waiting: 5d 0h');
    expect(prompt).not.toContain('Checks:');
    expect(text($('#brief-status'))).toContain('Evidence updated from the Dec 18, 17:41 UTC report');
    expect((page.document.querySelector('#queue') as HTMLElement).scrollTop).toBe(40);

    click(Array.from(page.document.querySelectorAll('#panel button')).find((b) => b.textContent === 'Back') ?? null);
    expect($('#panel')!.getAttribute('data-selected')).toBe('pr:2041');
    expect(text($('#panel'))).toContain('5d 0h');
  });

  it('keeps a selected item that left the report visible and marks it', async () => {
    page = openPage(PAGE, { host: allSnapshots() });
    await settle();
    click($('#queue [data-id="issue:2057"]'));
    const next = readFixture('reviews');
    next.rows = next.rows.filter((row: Record<string, unknown>) => !(row.kind === 'issue' && row.number === 2057));
    next.sourceTime = '2026-12-18T17:00:00Z';
    page.host!.push('reviews', snapshot(next));
    await settle();
    expect(queueIds(page.document)).not.toContain('issue:2057');
    expect($('#panel')!.getAttribute('data-selected')).toBe('issue:2057');
    expect(text($('#panel .removed'))).toContain('Not in the latest report');
    expect(text($('#panel .removed'))).toContain('Dec 18, 16:41 UTC');
  });

  it('labels stale and partial sources independently and keeps their dated values', async () => {
    const work = snapshot(readFixture('work'));
    page = openPage(PAGE, { host: { ...allSnapshots({ adoption: { stale: true } }), work } });
    await settle();
    const chip = (alias: string) => $(`#sources [data-source="${alias}"]`)!;
    expect(chip('reviews').getAttribute('data-status')).toBe('partial');
    expect(chip('adoption').getAttribute('data-status')).toBe('stale');
    expect(text(chip('adoption'))).toContain('stale, from 15:02');
    expect(chip('work').getAttribute('data-status')).toBe('ok');
    expect(text($('#metrics-body [data-metric="unanswered_reports"]'))).toBe('at least 4');
    expect(text($('#metrics-body [data-metric="open_issues"]'))).toBe('412');
    // A stale source still shows its last good values, marked.
    expect($('#activity')!.getAttribute('data-state')).toBe('stale');
    const adoption = readFixture('adoption');
    const lastDay = adoption.rows.filter((r: Record<string, unknown>) => r.kind === 'day').pop();
    expect(text($('#activity-body [data-metric="activeInstalls"]'))).toBe(lastDay.activeInstalls.toLocaleString('en-US'));
    expect(text($('#activity .card-src'))).toContain('stale');
    expect(text($('#activity-body'))).toContain('Dec 18 is partial and excluded');
  });

  it('shows PR totals from a short list as partial and keeps the authoritative open count', async () => {
    const reviews = readFixture('reviews');
    for (const row of reviews.rows) {
      if (row.kind === 'total' && row.metric === 'open_prs') row.value = 26;
      if (row.kind === 'total' && (row.metric === 'draft_prs' || row.metric === 'awaiting_review')) row.complete = false;
    }
    page = openPage(PAGE, { host: { ...allSnapshots(), reviews: snapshot(reviews) } });
    await settle();
    const tile = (metric: string) => $(`#metrics-body [data-metric="${metric}"]`)!.closest('.tile');
    // Drafts are not known for certain, so they are not subtracted.
    expect(text($('#metrics-body [data-metric="open_prs"]'))).toBe('26');
    expect(text(tile('open_prs'))).toContain('includes drafts');
    expect(text($('#metrics-body [data-metric="awaiting_review"]'))).toBe('at least 5');
    expect(text(tile('awaiting_review'))).toContain('list partial');
  });

  it('offline: shows not connected, offers samples only on request and never blends them', async () => {
    page = openPage(PAGE, { host: Object.fromEntries(ALIASES.map((alias) => [alias, () => Promise.reject(new Error('offline'))])) });
    await settle();
    expect(page.document.body.getAttribute('data-mode')).toBe('live');
    expect(text($('#banner'))).toContain('Not connected');
    expect(queueIds(page.document)).toEqual([]);
    expect(Array.from(page.document.querySelectorAll('#sources .chip')).map((c) => c.getAttribute('data-status'))).toEqual(Array(5).fill('unavailable'));

    click($('#show-sample'));
    expect(page.document.body.getAttribute('data-mode')).toBe('sample');
    expect(queueIds(page.document)).toContain('pr:2041');

    page.host!.push('reviews', { status: 'ok', ...CONTRACT_REVIEWS });
    await settle();
    expect(page.document.body.getAttribute('data-mode')).toBe('sample');
    expect(text($('#queue-unassigned'))).toBe('');
    expect(text($('#banner'))).toContain('Project data is available');

    click($('#show-live'));
    expect(page.document.body.getAttribute('data-mode')).toBe('live');
    expect(queueIds(page.document)).toEqual([]);
    expect(text($('#queue-unassigned'))).toBe(UNASSIGNED_ONE_PR);
  });

  it('compares with the host previous visit, frozen for the visit, and counts from report events', async () => {
    const visit = '2026-12-18T02:42:00Z';
    page = openPage(PAGE, { host: allSnapshots({ reviews: { previousVisit: visit } }) });
    await settle();
    const events = readFixture('reviews').rows.filter((r: Record<string, unknown>) => r.kind === 'event' && Date.parse(String(r.at)) >= Date.parse(visit));
    const n = (type: string) => events.filter((e: Record<string, unknown>) => e.type === type).length;
    expect(text($('#since-ref'))).toBe('Compared with Dec 18, 02:42 UTC');
    const lines = Array.from(page.document.querySelectorAll('#since-body [data-since="reviews"]')).map(text);
    expect(lines[0]).toContain(`${n('issue_opened')} issues opened, ${n('issue_closed')} closed`);
    expect(lines[1]).toContain(`${n('pr_opened')} PRs opened, ${n('pr_merged')} merged`);
    expect(lines[1]).toContain('#2041 has waited 4d 3h for review');

    page.host!.push('reviews', snapshot(readFixture('reviews'), { previousVisit: '2026-12-18T16:00:00Z' }));
    await settle();
    expect(text($('#since-ref'))).toBe('Compared with Dec 18, 02:42 UTC');
  });

  it('without a previous visit shows an explicit recent period', async () => {
    page = openPage(PAGE, { host: { reviews: snapshot(readFixture('reviews')) } });
    await settle();
    expect(text($('#since-ref'))).toBe('First visit. Showing the 24 hours before the newest report.');
  });

  it('treats a malformed snapshot as unavailable and drops rows that are not flat scalars', async () => {
    page = openPage(PAGE, {
      host: {
        reviews: {
          status: 'ok', sourceTime: '2026-12-18T08:00:00Z', complete: true,
          rows: [
            { kind: 'pr', number: 1, title: 'Nested', waitingOn: 'maintainer', waitingHours: 10, extra: { html: '<b>x</b>' } },
            { kind: 'pr', number: 2, title: 'String hours', waitingOn: 'maintainer', waitingHours: '96' },
            { kind: 'pr', number: 3, title: 'Fine', waitingOn: 'maintainer', waitingHours: 5 },
          ],
        },
        work: { status: 'ok', sourceTime: 'not a time', complete: true, rows: [] },
        news: { status: 'ok', sourceTime: '2026-12-18T08:00:00Z', complete: true, rows: 'nope' },
      },
    });
    await settle();
    expect(queueIds(page.document)).toEqual(['pr:3', 'pr:2']);
    expect(text($('#queue [data-id="pr:2"]'))).toContain('unknown');
    expect($('#work')!.getAttribute('data-state')).toBe('unavailable');
    expect($('#news')!.getAttribute('data-state')).toBe('unavailable');
  });

  it('a flow day filters the queue to items opened that day', async () => {
    page = openPage(PAGE);
    await settle();
    const day = '2026-12-17';
    click($(`#flow-body [data-day="${day}"]`));
    const ids = queueIds(page.document);
    expect(ids.length).toBeGreaterThan(0);
    const reviews = readFixture('reviews');
    const openedThatDay = reviews.rows.filter((r: Record<string, unknown>) => (r.kind === 'pr' || r.kind === 'issue') && String(r.createdAt).startsWith(day) && r.waitingOn === 'maintainer')
      .map((r: Record<string, unknown>) => `${r.kind}:${r.number}`);
    expect(ids.sort()).toEqual(openedThatDay.sort());
    expect(text($('#filter-note'))).toBe('Showing items opened on Dec 17');
  });
});

describe('R1 review fixes', () => {
  const totalsOnly = (extraRows: Array<Record<string, unknown>> = [], extra: Record<string, unknown> = {}) => ({
    status: 'ok', sourceTime: '2026-12-18T08:00:00Z', complete: true, previousVisit: '2026-12-17T12:00:00Z', ...extra,
    rows: [
      { kind: 'total', metric: 'open_issues', value: 10, complete: true },
      { kind: 'total', metric: 'open_prs', value: 3, complete: true },
      ...extraRows,
    ],
  });
  const sinceReviews = () => Array.from(page!.document.querySelectorAll('#since-body [data-since="reviews"]')).map(text);
  const COUNT_CLAIM = /\d+ (issues|PRs) opened|net since|opened since|\+\d+/;

  it('E11-R1-07: totals shared without event fields never become zero flow or a net change', async () => {
    page = openPage(PAGE, { host: { reviews: totalsOnly() } });
    await settle();
    expect(sinceReviews().join(' | ')).toMatch(/unknown/i);
    expect(sinceReviews().join(' | ')).not.toMatch(COUNT_CLAIM);
    const issues = text($('#metrics-body [data-metric="open_issues"]')!.closest('.tile'));
    expect(issues).toContain('10');
    expect(issues).not.toMatch(COUNT_CLAIM);
    expect(text($('#flow-body'))).toMatch(/unknown|not in this report/i);
  });

  it('E11-R1-07: coverage rows without the matching event rows (fields withheld) are unknown', async () => {
    const coverage = ['issue_opened', 'issue_closed', 'pr_opened', 'pr_merged'].map((series) => ({ kind: 'coverage', series, start: '2026-11-18T08:00:00Z', complete: true, count: 3 }));
    page = openPage(PAGE, { host: { reviews: totalsOnly(coverage) } });
    await settle();
    expect(sinceReviews().join(' | ')).toMatch(/unknown/i);
    expect(sinceReviews().join(' | ')).not.toMatch(COUNT_CLAIM);
  });

  it('E11-R1-07: a report window that starts after the previous visit gives unknown, not a whole-visit count', async () => {
    const start = '2026-12-18T00:00:00Z';
    const rows = [
      ...['issue_opened', 'issue_closed', 'pr_opened', 'pr_merged'].map((series) => ({ kind: 'coverage', series, start, complete: true, count: series === 'issue_opened' ? 1 : 0 })),
      { kind: 'event', type: 'issue_opened', number: 5, at: '2026-12-18T03:00:00Z' },
    ];
    page = openPage(PAGE, { host: { reviews: totalsOnly(rows) } });
    await settle();
    const lines = sinceReviews().join(' | ');
    expect(lines).toMatch(/unknown/i);
    expect(lines).toContain('covers only since Dec 18, 00:00 UTC');
    expect(lines).not.toMatch(COUNT_CLAIM);
    expect(text($('#metrics-body [data-metric="open_issues"]')!.closest('.tile'))).not.toMatch(COUNT_CLAIM);
  });

  it('E11-R1-07: a capped series is unknown before its covered start and counted after it', async () => {
    const rows = [
      { kind: 'coverage', series: 'issue_opened', start: '2026-12-17T00:00:00Z', complete: false, count: 2 },
      { kind: 'coverage', series: 'issue_closed', start: '2026-11-18T08:00:00Z', complete: true, count: 1 },
      { kind: 'coverage', series: 'pr_opened', start: '2026-11-18T08:00:00Z', complete: true, count: 0 },
      { kind: 'coverage', series: 'pr_merged', start: '2026-11-18T08:00:00Z', complete: true, count: 0 },
      { kind: 'event', type: 'issue_opened', number: 5, at: '2026-12-17T13:00:00Z' },
      { kind: 'event', type: 'issue_opened', number: 6, at: '2026-12-17T14:00:00Z' },
      { kind: 'event', type: 'issue_closed', number: 4, at: '2026-12-17T15:00:00Z' },
    ];
    page = openPage(PAGE, { host: { reviews: totalsOnly(rows, { complete: false, previousVisit: '2026-12-16T12:00:00Z' }) } });
    await settle();
    expect(sinceReviews()[0]).toMatch(/unknown/i);
    expect(sinceReviews()[1]).toContain('0 PRs opened, 0 merged');
    const flowNotes = Array.from(page.document.querySelectorAll('#flow-body .note')).map(text);
    expect(flowNotes).toContain('Issues opened covers only since Dec 17, 00:00 UTC; earlier days are unknown, not zero.');
  });

  it('E11-R1-08: a news refresh never changes the subject of an open brief', async () => {
    const story = (id: string, date: string, title: string) => ({ kind: 'item', id, date, title, source: 'Release notes', url: `https://example.org/${id}`, primary: true, affects: 'SDK', relevance: `About ${title}` });
    const news = (items: Array<Record<string, unknown>>, sourceTime: string) => ({ status: 'ok', sourceTime, complete: true, rows: items });
    page = openPage(PAGE, { host: { news: news([story('sdk-142', '2026-12-17', 'Original SDK release'), story('spec-1', '2026-12-16', 'Spec draft')], '2026-12-18T06:00:00Z') } });
    await settle();
    click(Array.from(page.document.querySelectorAll('#news-body [data-news] button')).find((b) => text(b.closest('[data-news]')).includes('Original SDK release')) ?? null);
    const instruction = $('#brief-instruction') as HTMLTextAreaElement;
    instruction.value = 'My question about the SDK release.';
    instruction.dispatchEvent(new page.window.Event('input', { bubbles: true }));
    const subject = () => ({ heading: text($('#panel h3')), prompt: ($('#brief-prompt') as HTMLTextAreaElement).value, instruction: ($('#brief-instruction') as HTMLTextAreaElement).value });

    // A newer story inserted ahead of it, then a reorder.
    page.host!.push('news', news([story('other-9', '2026-12-18', 'Different product news'), story('sdk-142', '2026-12-17', 'Original SDK release'), story('spec-1', '2026-12-16', 'Spec draft')], '2026-12-18T07:00:00Z'));
    await settle();
    for (const now of [subject()]) {
      expect(now.heading).toBe('Original SDK release');
      expect(now.prompt).toContain('"Original SDK release"');
      expect(now.prompt).toContain('https://example.org/sdk-142');
      expect(now.prompt).not.toContain('Different product news');
      expect(now.instruction).toBe('My question about the SDK release.');
    }
    page.host!.push('news', news([story('spec-1', '2026-12-16', 'Spec draft'), story('sdk-142', '2026-12-17', 'Original SDK release')], '2026-12-18T07:30:00Z'));
    await settle();
    expect(subject().heading).toBe('Original SDK release');
    expect(subject().prompt).not.toContain('Spec draft');

    // Removed: kept and marked, never replaced by whatever now sits at its position.
    page.host!.push('news', news([story('other-9', '2026-12-18', 'Different product news')], '2026-12-18T08:00:00Z'));
    await settle();
    expect(subject().heading).toBe('Original SDK release');
    expect(subject().prompt).toContain('https://example.org/sdk-142');
    expect(subject().prompt).not.toContain('Different product news');
    expect(subject().instruction).toBe('My question about the SDK release.');
    expect(text($('#brief-status'))).toContain('Not in the latest report');
  });

  it('E11-R1-09: an approved PR is listed as awaiting a maintainer merge, a commented one is not a contributor wait', async () => {
    const reviews = {
      status: 'ok', sourceTime: '2026-12-18T08:00:00Z', complete: true,
      rows: [
        { kind: 'total', metric: 'awaiting_review', value: 1, complete: true },
        { kind: 'total', metric: 'approved_unmerged', value: 1, complete: true },
        { kind: 'pr', number: 1, title: 'Needs review', waitingOn: 'maintainer', reviewState: 'awaiting_review', waitingHours: 30 },
        { kind: 'pr', number: 2, title: 'Approved', waitingOn: 'maintainer', reviewState: 'approved', waitingHours: 20 },
        { kind: 'pr', number: 3, title: 'Changes requested', waitingOn: 'contributor', reviewState: 'changes_requested', waitingHours: 50 },
        { kind: 'pr', number: 4, title: 'Commented', waitingOn: 'unknown', reviewState: 'commented', waitingHours: 60 },
      ],
    };
    page = openPage(PAGE, { host: { reviews } });
    await settle();
    expect(queueIds(page.document)).toEqual(['pr:1', 'pr:2']);
    expect(text($('#queue [data-id="pr:2"] .lbl'))).toBe('approved, not merged');
    expect(text($('#queue [data-id="pr:1"] .lbl'))).toBe('waiting review');
    const awaiting = text($('#metrics-body [data-metric="awaiting_review"]')!.closest('.tile'));
    expect(awaiting).toContain('1 approved, not merged');
  });
});

describe('E11-R1-09 follow-up: a review decision the host did not share', () => {
  const NOW = '2026-12-18T08:00:00Z';
  const prefix = 'https://github.com/example/demo/';
  const maintainers = new Set(['maint-1']);
  // The same approved PR through the real collector row and the real host projection.
  const approvedPr = (number: number, reviews: Array<Record<string, unknown>>) => prRow({
    number, title: `Change ${number}`, url: `${prefix}pull/${number}`, isDraft: false, author: { login: 'contrib' },
    createdAt: '2026-12-10T10:00:00Z', comments: [],
    commits: [{ committedDate: '2026-12-14T10:00:00Z', authors: [{ login: 'contrib' }] }],
    reviews, statusCheckRollup: [], labels: [],
  }, maintainers, Date.parse(NOW), prefix);
  const approval = [{ author: { login: 'maint-1' }, authorAssociation: 'MEMBER', state: 'APPROVED', submittedAt: '2026-12-17T20:00:00Z' }];
  const report = (prs: Array<Record<string, unknown>>, awaiting: number | null = 0) => ({
    sourceTime: NOW, complete: true,
    rows: [
      { kind: 'total', metric: 'open_prs', value: prs.length, complete: true },
      ...(awaiting === null ? [] : [{ kind: 'total', metric: 'awaiting_review', value: awaiting, complete: true }]),
      { kind: 'total', metric: 'approved_unmerged', value: 1, complete: true },
      ...prs,
    ],
  });
  const project = (r: ReturnType<typeof report>, withhold: string[] = []) => ({
    ...shapeSnapshot(r as never, reportFieldNames(r as never).filter((name) => !withhold.includes(name))),
    previousVisit: '2026-12-17T12:00:00Z',
  });
  const view = () => ({
    label: text($('#queue [data-id="pr:7"] .lbl')),
    tile: text($('#metrics-body [data-metric="awaiting_review"]')?.closest('.tile') ?? null),
    since: Array.from(page!.document.querySelectorAll('#since-body [data-since="reviews"]')).map(text).join(' | '),
  });
  const openBriefFor = (id: string) => {
    click($(`#queue [data-id="${id}"]`));
    click($('#investigate'));
    return ($('#brief-prompt') as HTMLTextAreaElement).value;
  };
  const DECISION_CLAIM = /waiting review|for review|awaiting review|approved|approval|for a merge/i;

  it('the approved PR keeps its decision when shared and claims none when reviewState is withheld', async () => {
    const pr = approvedPr(7, approval);
    expect(pr.reviewState).toBe('approved');

    page = openPage(PAGE, { host: { reviews: project(report([pr])) } });
    await settle();
    const shared = view();
    expect(shared.label).toBe('approved, not merged');
    expect(shared.since).toContain('#7 has waited 12h for a merge since its approval.');
    expect(shared.tile).not.toMatch(/oldest/);
    page.close();

    page = openPage(PAGE, { host: { reviews: project(report([pr]), ['reviewState']) } });
    await settle();
    const withheld = view();
    expect(withheld.label).toBe('waiting on a maintainer');
    expect(withheld.since).toContain('#7 has waited 12h on a maintainer.');
    expect(withheld.since).not.toMatch(DECISION_CLAIM);
    // The aggregate says one PR is approved; that is never pinned on #7.
    expect(withheld.tile).toMatch(/^Awaiting review\s*0\s*no PR waiting, 1 approved, not merged/);
    expect(withheld.tile).not.toMatch(/oldest/);
    click($('#metrics-body [data-metric="awaiting_review"]')!.closest('.tile'));
    expect(text($('#filter-note'))).toBe('Showing PRs waiting on a maintainer');
    const prompt = openBriefFor('pr:7');
    expect(prompt).toContain('Review decision: not in this report');
    expect(prompt).not.toMatch(/waiting review|for review|\(approved/i);
    expect(text($('#panel'))).not.toMatch(/waiting review/);
  });

  it('an unrecognised reviewState is unknown, and only explicit awaiting_review gives a review age', async () => {
    for (const odd of ['merged', 'APPROVED', 42, '']) {
      page = openPage(PAGE, { host: { reviews: project(report([{ ...approvedPr(7, approval), reviewState: odd as never }])) } });
      await settle();
      const v = view();
      expect(v.label, String(odd)).toBe('waiting on a maintainer');
      expect(v.since, String(odd)).not.toMatch(DECISION_CLAIM);
      expect(v.tile, String(odd)).not.toMatch(/oldest/);
      page.close(); page = null;
    }

    // Control: the explicit state still gives the review age everywhere.
    const waiting = approvedPr(7, []);
    expect(waiting.reviewState).toBe('awaiting_review');
    page = openPage(PAGE, { host: { reviews: project(report([waiting], 1)) } });
    await settle();
    const v = view();
    expect(v.label).toBe('waiting review');
    expect(v.since).toMatch(/#7 has waited (\d+d )?\d+h for review\./);
    expect(v.tile).toMatch(/oldest (\d+d )?\d+h/);
    expect(openBriefFor('pr:7')).toContain('Review decision: awaiting review');
  });

  it('a PR or issue whose waitingOn is withheld is never queued for a maintainer, and the page says why', async () => {
    // The sample fixture as the host delivers it: the source row stripped, then projected.
    const fixture = readFixture('reviews');
    const reviewsReport = { ...fixture, rows: fixture.rows.filter((row: Record<string, unknown>) => row.kind !== 'source') };
    const projected = (withhold: string[]) => ({ ...shapeSnapshot(reviewsReport as never, reportFieldNames(reviewsReport as never).filter((name) => !withhold.includes(name))) });
    const tiles = () => Array.from(page!.document.querySelectorAll('#metrics-body .tile .tv')).map(text);
    const work = snapshot(readFixture('work'));

    // Control: waitingOn shared, reviewState withheld. Explicit responsibilities still decide.
    page = openPage(PAGE, { host: { reviews: projected(['reviewState']), work } });
    await settle();
    click($('#show-all'));
    const control = queueIds(page.document);
    expect(control).toEqual(expect.arrayContaining(['pr:2041', 'pr:2047', 'issue:2057', 'work:DEMO-18', 'work:DEMO-22']));
    expect(control).not.toContain('pr:2044');
    expect(control).not.toContain('issue:2058');
    expect(text($('#queue-unassigned'))).toBe('');
    const knownTotals = tiles();
    page.close();

    page = openPage(PAGE, { host: { reviews: projected(['reviewState', 'waitingOn']), work } });
    await settle();
    click($('#show-all'));
    const ids = queueIds(page.document);
    expect(ids.filter((id) => id.startsWith('pr:') || id.startsWith('issue:'))).toEqual([]);
    expect(ids).toEqual(expect.arrayContaining(['work:DEMO-18', 'work:DEMO-22']));
    expect(text($('#queue-unassigned'))).toBe('Not listed: 7 PRs and 5 issues, because this report does not say who they are waiting on (the waitingOn field). Share that field in the Nimbalyst toolbar to rank them.');
    expect(tiles()).toEqual(knownTotals);
    expect(text($('#since-body'))).not.toMatch(/has waited/);
  });

  it('a positive or unknown awaiting total with no age evidence never says no PR is waiting', async () => {
    const pr = approvedPr(7, approval);
    page = openPage(PAGE, { host: { reviews: project(report([pr], 2), ['reviewState']) } });
    await settle();
    let v = view();
    expect(v.tile).toMatch(/^Awaiting review\s*2/);
    expect(v.tile).not.toMatch(/no PR waiting|oldest/);
    expect(v.tile).toContain('wait times not in this report');
    page.close();

    page = openPage(PAGE, { host: { reviews: project(report([pr], null), ['reviewState']) } });
    await settle();
    const tile = Array.from(page.document.querySelectorAll('#metrics-body .tile')).map(text).find((t) => t.startsWith('Awaiting review'))!;
    expect(tile).not.toMatch(/no PR waiting|oldest/);
    v = view();
    expect(v.since).not.toMatch(DECISION_CLAIM);
  });
});

describe('sample fixtures', () => {
  it('match the collector row shapes and the snapshots embedded in each page', () => {
    const { reports, pages } = buildAll();
    const schemas: Record<string, Record<string, string[]>> = {
      reviews: REVIEW_FIELDS, work: WORK_FIELDS, adoption: ADOPTION_FIELDS, releases: RELEASE_FIELDS, news: NEWS_FIELDS, runs: RUN_FIELDS,
    };
    for (const [alias, report] of Object.entries(reports)) {
      expect(readFixture(alias)).toEqual(report);
      const kinds = schemas[alias];
      expect(report.rows.filter((row) => row.kind === 'source')).toHaveLength(1);
      for (const row of report.rows) {
        expect(Object.keys(row).sort(), `${alias} ${row.kind}`).toEqual(['kind', ...kinds[row.kind]].sort());
      }
    }
    for (const [file, snapshots] of Object.entries(pages)) {
      const html = readFileSync(join(SAMPLES, file), 'utf8');
      const embedded = /<script type="application\/json" id="sample-snapshots">([\s\S]*?)<\/script>/.exec(html)![1];
      expect(embedded).not.toMatch(/</);
      expect(JSON.parse(embedded)).toEqual(snapshots);
    }
  });
});
