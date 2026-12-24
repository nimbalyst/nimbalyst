// Loads a sample dashboard into its own jsdom window, optionally with a fake
// `window.nimbalystDashboard` installed before the page's scripts run, the
// way the Nimbalyst host installs it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';

export const SAMPLES = join(__dirname, '..');

export type Snapshot = Record<string, unknown>;

export interface FakeHost {
  reads: string[];
  push(alias: string, snapshot: Snapshot): void;
  subscribers(alias: string): number;
}

export interface OpenedPage {
  window: JSDOM['window'];
  document: Document;
  host: FakeHost | null;
  network: string[];
  close(): void;
}

export function readFixture(name: string) {
  return JSON.parse(readFileSync(join(SAMPLES, 'fixtures', `${name}.json`), 'utf8'));
}

/** A collector report as the host would deliver it: the identity row is stripped. */
export function snapshot(report: { sourceTime: string; complete: boolean; rows: Array<Record<string, unknown>> }, extra: Snapshot = {}): Snapshot {
  return { status: 'ok', sourceTime: report.sourceTime, complete: report.complete, rows: report.rows.filter((row) => row.kind !== 'source'), ...extra };
}

export function openPage(file: string, options: { host?: Record<string, Snapshot | (() => Promise<Snapshot>)> } = {}): OpenedPage {
  const html = readFileSync(join(SAMPLES, file), 'utf8');
  const network: string[] = [];
  const subs = new Map<string, Set<(value: Snapshot) => void>>();
  const reads: string[] = [];
  let fake: FakeHost | null = null;
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    url: 'https://dashboard.invalid/page.html',
    beforeParse(window) {
      const record = (kind: string) => (...args: unknown[]) => { network.push(`${kind} ${String(args[0])}`); throw new Error('blocked'); };
      Object.defineProperty(window, 'fetch', { value: record('fetch') });
      Object.defineProperty(window, 'XMLHttpRequest', { value: function XMLHttpRequest() { record('xhr')(''); } });
      Object.defineProperty(window, 'WebSocket', { value: function WebSocket(url: string) { record('websocket')(url); } });
      Object.defineProperty(window, 'open', { value: record('window.open') });
      Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: record('clipboard'), write: record('clipboard') } });
      window.document.execCommand = record('execCommand') as never;
      if (!options.host) return;
      const sources = options.host;
      const copy = (value: unknown) => JSON.parse(JSON.stringify(value));
      window.nimbalystDashboard = {
        read(alias: string) {
          reads.push(alias);
          const source = sources[alias];
          if (typeof source === 'function') return source();
          return Promise.resolve(copy(source ?? { status: 'unavailable' }));
        },
        subscribe(alias: string, callback: (value: Snapshot) => void) {
          if (!subs.has(alias)) subs.set(alias, new Set());
          subs.get(alias)!.add(callback);
          return () => subs.get(alias)!.delete(callback);
        },
      };
      fake = {
        reads,
        push(alias, value) { for (const callback of subs.get(alias) ?? []) callback(copy(value)); },
        subscribers(alias) { return subs.get(alias)?.size ?? 0; },
      };
    },
  });
  return { window: dom.window, document: dom.window.document, host: fake, network, close: () => dom.window.close() };
}

/** Lets host promises and the page's coalesced render run. */
export async function settle() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

export function click(node: Element | null) {
  if (!node) throw new Error('nothing to click');
  node.dispatchEvent(new node.ownerDocument.defaultView!.MouseEvent('click', { bubbles: true }));
}

export function queueIds(document: Document) {
  return Array.from(document.querySelectorAll('#queue [data-id]')).map((node) => node.getAttribute('data-id'));
}

export function text(node: Element | null) {
  return (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
}
