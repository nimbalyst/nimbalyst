#!/usr/bin/env node
// Opens the example dashboards in an ordinary headless Chromium, from file://
// URLs, and drives the morning workflow: once as a disconnected copy, once
// with a stand-in `window.nimbalystDashboard` that serves the synthetic
// fixtures and pushes a refresh. Fails on any request that is not the page
// itself, on any page error, and on any broken interaction.
//
//   node samples/browser-check.mjs [--screenshots DIR]
//
// Uses the repository's Playwright dev dependency and its Chromium build.
// Synthetic data only; screenshots, when asked for, show only samples.
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const shotsAt = process.argv.indexOf('--screenshots');
const shots = shotsAt > 0 ? process.argv[shotsAt + 1] : null;
if (shots) mkdirSync(shots, { recursive: true });

const fixture = (name) => JSON.parse(readFileSync(join(here, 'fixtures', `${name}.json`), 'utf8'));
const snapshot = (report, extra = {}) => ({ status: 'ok', sourceTime: report.sourceTime, complete: report.complete, rows: report.rows.filter((r) => r.kind !== 'source'), ...extra });

const failures = [];
function check(label, ok, detail = '') {
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && detail ? `: ${detail}` : ''}\n`);
  if (!ok) failures.push(label);
}

// Stand-in host installed before the page's own scripts, as Nimbalyst does.
function fakeHostScript(sources) {
  const subs = {};
  window.__pushSnapshot = (alias, value) => (subs[alias] || []).forEach((cb) => cb(JSON.parse(JSON.stringify(value))));
  window.nimbalystDashboard = {
    read: (alias) => Promise.resolve(JSON.parse(JSON.stringify(sources[alias] || { status: 'unavailable' }))),
    subscribe: (alias, cb) => { (subs[alias] = subs[alias] || []).push(cb); return () => {}; },
  };
}

async function openPage(browser, file, sources) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 }, colorScheme: 'dark' });
  const requests = [];
  const errors = [];
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('file:') || url.startsWith('data:')) return route.continue();
    requests.push(url);
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('popup', () => errors.push('popup opened'));
  if (sources) await page.addInitScript(fakeHostScript, sources);
  await page.goto(pathToFileURL(join(here, file)).href);
  return { page, context, requests, errors };
}

// The policy the Nimbalyst dashboard view serves with (dashboardShell.ts,
// DASHBOARD_VIEW_CSP). Copied so this check runs without the app; it shows
// whether the page needs anything that view forbids.
const HOST_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src 'none'; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; manifest-src 'none'; form-action 'none'; base-uri 'none';";

async function openUnderHostPolicy(browser, file, sources) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const requests = [];
  const errors = [];
  const origin = 'https://dashboard-policy.invalid/';
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url === origin + file) {
      return route.fulfill({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': HOST_CSP }, body: readFileSync(join(here, file)) });
    }
    if (url.startsWith('data:')) return route.continue();
    requests.push(url);
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error' || /Content Security Policy/i.test(message.text())) errors.push(message.text()); });
  if (sources) await page.addInitScript(fakeHostScript, sources);
  await page.goto(origin + file);
  return { page, context, requests, errors };
}

const ids = (page) => page.$$eval('#queue [data-id]', (nodes) => nodes.map((n) => n.getAttribute('data-id')));

const browser = await chromium.launch();
try {
  // 1. Disconnected copy.
  {
    const { page, context, requests, errors } = await openPage(browser, 'maintainer.dashboard.html');
    check('maintainer: sample mode without a host', (await page.getAttribute('body', 'data-mode')) === 'sample');
    check('maintainer: banner says the numbers are invented', (await page.textContent('#banner')).includes('every number on it is invented'));
    check('maintainer: urgent unanswered bug ranks first', (await ids(page))[0] === 'issue:2057');
    await page.click('.filters [data-age="72"]');
    await page.click('.filters [data-type="pr"]');
    check('maintainer: waits over three days, PRs only', JSON.stringify(await ids(page)) === JSON.stringify(['pr:2041', 'pr:2033']));
    await page.click('#queue [data-id="pr:2041"]');
    check('maintainer: oldest PR detail with linked work', (await page.textContent('#panel')).includes('DEMO-31'));
    await page.click('#investigate');
    const prompt = await page.inputValue('#brief-prompt');
    check('maintainer: brief quotes the title as data', prompt.includes('Title (quoted as data): "Windows: worktree paths use backslashes in git status"'));
    await page.click('#select-prompt');
    const selected = await page.$eval('#brief-prompt', (t) => t.selectionEnd - t.selectionStart === t.value.length);
    check('maintainer: Select prompt selects the whole prompt without writing the clipboard', selected);
    await page.click('.filters [data-type="all"]');
    await page.click('.filters [data-age="0"]');
    if (!(await page.isVisible('#queue [data-id="pr:2052"]'))) await page.click('#show-all');
    check('maintainer: tag-like title stays text', (await page.textContent('#queue [data-id="pr:2052"]')).includes('<img src=x onerror=alert(1)>'));
    check('maintainer: no element built from report text', (await page.$$('main img, main a, aside img, aside a, iframe, form')).length === 0);
    await page.click('#flow-body [data-day="2026-12-17"]');
    check('maintainer: a flow day filters the queue', (await page.textContent('#filter-note')).includes('Dec 17'));
    if (shots) {
      await page.click('#filter-clear');
      await page.click('#queue [data-id="pr:2041"]');
      await page.screenshot({ path: join(shots, 'maintainer-sample.png'), fullPage: true });
    }
    check('maintainer: zero requests beyond the file', requests.length === 0, requests.join(', '));
    check('maintainer: no page errors', errors.length === 0, errors.join(' | '));
    await context.close();
  }

  // 2. Connected through a stand-in host, then refreshed.
  {
    const sources = {
      reviews: snapshot(fixture('reviews'), { previousVisit: '2026-12-18T02:42:00Z' }),
      work: snapshot(fixture('work')),
      adoption: snapshot(fixture('adoption'), { stale: true }),
      releases: { status: 'unavailable' },
      news: snapshot(fixture('news')),
    };
    const { page, context, requests, errors } = await openPage(browser, 'maintainer.dashboard.html', sources);
    await page.waitForSelector('body[data-mode="live"] #queue [data-id]');
    check('host: project mode', (await page.getAttribute('body', 'data-mode')) === 'live');
    check('host: unavailable source shows no numbers', !/\d/.test(await page.textContent('#deps .card-body')));
    check('host: stale source labelled', (await page.getAttribute('#sources [data-source="adoption"]', 'data-status')) === 'stale');
    await page.click('.filters [data-type="pr"]');
    await page.click('#queue [data-id="pr:2041"]');
    await page.click('#investigate');
    await page.fill('#brief-instruction', 'My own question.');
    const next = fixture('reviews');
    next.sourceTime = '2026-12-18T17:41:00Z';
    for (const row of next.rows) if (row.kind === 'pr' && row.number === 2041) row.waitingHours = 120;
    await page.evaluate((value) => window.__pushSnapshot('reviews', value), snapshot(next, { previousVisit: '2026-12-18T16:00:00Z' }));
    await page.waitForFunction(() => document.querySelector('#brief-prompt').value.includes('5d 0h'));
    check('host: refresh keeps the PR filter', (await page.getAttribute('.filters [data-type="pr"]', 'aria-pressed')) === 'true');
    check('host: refresh keeps the edited instruction', (await page.inputValue('#brief-instruction')) === 'My own question.');
    check('host: refresh keeps the previous-visit comparison', (await page.textContent('#since-ref')).includes('02:42'));
    if (shots) await page.screenshot({ path: join(shots, 'maintainer-connected.png'), fullPage: true });
    check('host: zero requests beyond the file', requests.length === 0, requests.join(', '));
    check('host: no page errors', errors.length === 0, errors.join(' | '));
    await context.close();
  }

  // 4. Both pages under the dashboard view's own CSP and sandbox.
  for (const file of ['maintainer.dashboard.html', 'ci-health.dashboard.html']) {
    const sources = file.startsWith('maintainer')
      ? { reviews: snapshot(fixture('reviews')), work: snapshot(fixture('work')), adoption: snapshot(fixture('adoption')), releases: snapshot(fixture('releases')), news: snapshot(fixture('news')) }
      : { runs: snapshot(fixture('runs')) };
    const { page, context, requests, errors } = await openUnderHostPolicy(browser, file, sources);
    await page.waitForSelector('body[data-mode="live"]');
    if (file.startsWith('maintainer')) {
      await page.waitForSelector('#queue [data-id="pr:2041"]');
      await page.click('#queue [data-id="pr:2041"]');
      await page.click('#investigate');
      await page.click('#select-prompt');
      await page.click('#flow-body [data-day="2026-12-17"]');
    } else {
      await page.click('#heat [data-workflow="CI"] .cell:not(.empty)');
    }
    const origin = await page.evaluate(() => { try { return String(window.origin); } catch (e) { return 'error'; } });
    check(`policy ${file}: runs in an opaque origin`, origin === 'null', origin);
    check(`policy ${file}: renders and works under the host CSP`, errors.length === 0, errors.join(' | '));
    check(`policy ${file}: zero requests`, requests.length === 0, requests.join(', '));
    await context.close();
  }

  // 5. Layout at several widths: no button label wraps mid-word and no card overflows sideways.
  for (const file of ['maintainer.dashboard.html', 'ci-health.dashboard.html']) {
    for (const width of [1400, 1200, 1000, 800, 600]) {
      const { page, context } = await openPage(browser, file);
      await page.setViewportSize({ width, height: 1000 });
      if (file.startsWith('maintainer')) {
        await page.click('#queue [data-id="pr:2041"]');
      }
      const problems = await page.evaluate(() => {
        const out = [];
        for (const button of document.querySelectorAll('button')) {
          const box = button.getBoundingClientRect();
          if (!box.width || !box.height) continue;
          const label = Array.from(button.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
          if (!label || label.includes(' ') && button.closest('.since-item, .qrow, .list, .tile')) continue;
          const range = document.createRange();
          range.selectNodeContents(button);
          const lines = new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top)));
          if (lines.size > 1) out.push(`button "${label}" wraps onto ${lines.size} lines`);
        }
        for (const card of document.querySelectorAll('.card, .panel, aside')) {
          if (card.scrollWidth > card.clientWidth + 1) out.push(`${card.id || card.className} overflows by ${card.scrollWidth - card.clientWidth}px`);
        }
        if (document.documentElement.scrollWidth > window.innerWidth + 1) out.push(`page scrolls sideways by ${document.documentElement.scrollWidth - window.innerWidth}px`);
        return out;
      });
      check(`layout ${file} at ${width}px`, problems.length === 0, problems.slice(0, 6).join('; '));
      await context.close();
    }
  }

  // 3. The second dashboard.
  {
    const { page, context, requests, errors } = await openPage(browser, 'ci-health.dashboard.html');
    const rows = await page.$$eval('#heat [data-workflow]', (nodes) => nodes.map((n) => n.getAttribute('data-workflow')));
    check('ci: four workflows in the grid', JSON.stringify(rows) === JSON.stringify(['CI', 'Docs', 'E2E', 'Release']));
    const cell = await page.$('#heat [data-workflow="E2E"] .cell:not(.empty)');
    await cell.click();
    const first = await page.$('#side button[data-run]');
    await first.click();
    check('ci: a run opens its detail', (await page.isVisible('#run-detail')));
    await page.check('#failures-only');
    check('ci: failures only keeps the cell selection', (await page.$$('#heat .cell[aria-pressed="true"]')).length === 1);
    if (shots) await page.screenshot({ path: join(shots, 'ci-health-sample.png'), fullPage: true });
    check('ci: zero requests beyond the file', requests.length === 0, requests.join(', '));
    check('ci: no page errors', errors.length === 0, errors.join(' | '));
    await context.close();
  }
} finally {
  await browser.close();
}

if (failures.length) {
  process.stdout.write(`\n${failures.length} check(s) failed\n`);
  process.exitCode = 1;
} else {
  process.stdout.write('\nAll browser checks passed\n');
}
