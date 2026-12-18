// @vitest-environment node
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MAX_REPORT_BYTES, readReport } from '../readReport';

let dir = '';
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'dashboard-report-')); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

it('reads a report and reports each failure without the page-facing details', async () => {
  const report = { sourceTime: '2026-12-18T08:00:00Z', complete: true, rows: [{ kind: 'pr', number: 42 }] };
  await writeFile(join(dir, 'reviews.json'), JSON.stringify(report));
  await expect(readReport({ path: join(dir, 'reviews.json') })).resolves.toMatchObject({ ok: true, report });

  await writeFile(join(dir, 'bad.json'), '{ nope');
  await expect(readReport({ path: join(dir, 'bad.json') })).resolves.toMatchObject({ ok: false, code: 'invalid-json' });
  await writeFile(join(dir, 'huge.json'), Buffer.alloc(MAX_REPORT_BYTES + 1, 32));
  await expect(readReport({ path: join(dir, 'huge.json') })).resolves.toMatchObject({ ok: false, code: 'too-large' });
  await mkdir(join(dir, 'folder.json'));
  await expect(readReport({ path: join(dir, 'folder.json') })).resolves.toMatchObject({ ok: false, code: 'not-file' });
  await expect(readReport({ path: join(dir, 'gone.json') })).resolves.toMatchObject({ ok: false, code: 'missing' });
  await expect(readReport({ path: 'relative.json' })).resolves.toMatchObject({ ok: false, code: 'unreadable' });
});
