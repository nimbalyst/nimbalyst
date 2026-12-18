import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const COLLECTORS = dirname(here);
export const FIXTURES = join(here, 'fixtures');
export const NOW = '2026-12-18T08:00:00Z';

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-collector-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Runs a collector as its own process with the fake `gh`, `nim` and `npm`
 * first on PATH, exactly as a user would run it from a terminal.
 */
export function runCollector(script, args, { env = {}, dir } = {}) {
  const log = join(dir, 'calls.jsonl');
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [join(COLLECTORS, script), ...args],
      {
        cwd: dir,
        env: {
          ...process.env,
          PATH: join(here, 'bin') + delimiter + process.env.PATH,
          FAKE_FIXTURES: FIXTURES,
          FAKE_LOG: log,
          ...env,
        },
      },
      (error, stdout, stderr) => {
        const calls = existsSync(log)
          ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
          : [];
        resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr, calls });
      },
    );
  });
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function rowsOf(report, kind) {
  return report.rows.filter((row) => row.kind === kind);
}
