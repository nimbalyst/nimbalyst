// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { DASHBOARD_PAGE_BOOTSTRAP, withDashboardBootstrap } from '../dashboardPageBootstrap';

const probe = '<script>window.__seen = typeof window.nimbalystDashboard + ":" + typeof (window.nimbalystDashboard || {}).read</script>';

/** Run the served page's scripts and report what the first authored script saw. */
function firstScriptSaw(authored: string): unknown {
  // The bootstrap is inert at top level, so serve the page into a child frame as the host does.
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const child = frame.contentWindow!;
  child.document.open();
  child.document.write(withDashboardBootstrap(authored));
  child.document.close();
  const seen = (child as unknown as { __seen?: string }).__seen;
  frame.remove();
  return seen;
}

it('installs the page API before the first authored script, wherever that script sits', () => {
  const layouts = [
    `<!doctype html><html><head>${probe}</head><body></body></html>`,
    `<!doctype html>${probe}<html><head></head><body></body></html>`,
    `<!doctype html><html>${probe}<head></head><body></body></html>`,
    `<!-- note --><!doctype html>${probe}<title>t</title>`,
    `${probe}<html><body></body></html>`,
    `﻿<!doctype html>${probe}`,
  ];
  for (const layout of layouts) expect(firstScriptSaw(layout), layout).toBe('object:function');
});

it('keeps the authored bytes intact and standards mode', () => {
  const authored = `<!doctype html>${probe}<html lang="en"><head><title>t</title></head><body>x</body></html>`;
  const served = withDashboardBootstrap(authored);
  expect(served.replace(DASHBOARD_PAGE_BOOTSTRAP, '')).toBe(authored);
  const parsed = document.implementation.createHTMLDocument('');
  parsed.open();
  parsed.write(served);
  parsed.close();
  expect(parsed.compatMode).toBe('CSS1Compat');
});
