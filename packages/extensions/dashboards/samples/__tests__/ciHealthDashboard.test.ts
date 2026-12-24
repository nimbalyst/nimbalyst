// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { click, openPage, readFixture, settle, snapshot, text, type OpenedPage } from './pageHarness';

const PAGE = 'ci-health.dashboard.html';
let page: OpenedPage | null = null;
afterEach(() => { page?.close(); page = null; });
const $ = (selector: string) => page!.document.querySelector(selector);

type Run = { kind: string; id: number; workflow: string; createdAt: string; conclusion: string | null; status: string; branch: string; title: string };

describe('CI health dashboard', () => {
  it('a disconnected copy shows labelled sample runs as a workflow by day grid', async () => {
    page = openPage(PAGE);
    await settle();
    expect(page.document.body.getAttribute('data-mode')).toBe('sample');
    expect(text($('#notice'))).toContain('every run here is invented');
    const workflows = Array.from(page.document.querySelectorAll('#heat [data-workflow]')).map((row) => row.getAttribute('data-workflow'));
    expect(workflows).toEqual(['CI', 'Docs', 'E2E', 'Release']);
    expect(page.network).toEqual([]);
  });

  it('a cell lists its runs, a run opens its detail, and refresh keeps both', async () => {
    const report = readFixture('runs');
    page = openPage(PAGE, { host: { runs: snapshot(report) } });
    await settle();
    const runs: Run[] = report.rows.filter((r: Run) => r.kind === 'run');
    const target = runs.find((r) => r.workflow === 'E2E' && r.title.includes('<spec>'))!;
    const key = `E2E|${target.createdAt.slice(0, 10)}`;
    click($(`[data-cell="${key}"]`));
    const listed = Array.from(page.document.querySelectorAll('#side [data-run]')).map((b) => Number(b.getAttribute('data-run')));
    const expected = runs.filter((r) => r.workflow === 'E2E' && r.createdAt.startsWith(key.split('|')[1])).map((r) => r.id);
    expect(listed.sort()).toEqual(expected.sort());

    click($(`#side button[data-run="${target.id}"]`));
    expect(text($('#run-detail h2'))).toBe(target.title);
    expect(page.document.querySelectorAll('#side a, #side img').length).toBe(0);

    report.sourceTime = '2026-12-18T17:00:00Z';
    page.host!.push('runs', snapshot(report));
    await settle();
    expect($(`[data-cell="${key}"]`)!.getAttribute('aria-pressed')).toBe('true');
    expect($('#run-detail')!.getAttribute('data-run')).toBe(String(target.id));
    expect(text($('#as-of'))).toContain('17:00');

    report.rows = report.rows.filter((r: Run) => r.id !== target.id);
    page.host!.push('runs', snapshot(report));
    await settle();
    expect(text($('#run-detail'))).toContain('Not in the latest report');
  });

  it('counts a failure that passed on retry and keeps failure rates per workflow', async () => {
    const rows = [
      { kind: 'run', id: 1, workflow: 'CI', title: 'Same change', conclusion: 'failure', status: 'completed', event: 'push', branch: 'main', createdAt: '2026-12-18T10:00:00Z', minutes: 10, url: null },
      { kind: 'run', id: 2, workflow: 'CI', title: 'Same change', conclusion: 'success', status: 'completed', event: 'push', branch: 'main', createdAt: '2026-12-18T10:30:00Z', minutes: 9, url: null },
      { kind: 'run', id: 3, workflow: 'CI', title: 'Other', conclusion: null, status: 'in_progress', event: 'push', branch: 'main', createdAt: '2026-12-18T11:00:00Z', minutes: null, url: 'javascript:alert(1)' },
    ];
    page = openPage(PAGE, { host: { runs: { status: 'ok', sourceTime: '2026-12-18T12:00:00Z', complete: true, rows } } });
    await settle();
    const cells = Array.from(page.document.querySelectorAll('[data-summary="CI"] td')).map(text);
    expect(cells).toEqual(['CI', '3', '50%', '9.5', '1']);
    click($('#side button[data-run="3"]'));
    expect(text($('#run-detail'))).toContain('No valid link in the report.');
  });

  it('shows not connected without inventing runs, and samples only on request', async () => {
    page = openPage(PAGE, { host: {} });
    await settle();
    expect(page.document.body.getAttribute('data-mode')).toBe('live');
    expect(text($('#notice'))).toContain('Not connected');
    expect(page.document.querySelectorAll('#heat [data-workflow]').length).toBe(0);
    click($('#show-sample'));
    expect(page.document.querySelectorAll('#heat [data-workflow]').length).toBe(4);
  });
});
