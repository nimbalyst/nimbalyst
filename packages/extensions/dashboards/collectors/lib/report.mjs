// Shared pieces for dashboard collectors.
//
// A collector is ordinary project code that a person runs explicitly (a
// terminal, Run Manager, a scheduled job). It writes one local JSON report:
//
//   { sourceTime: ISO 8601 string, complete: boolean, rows: [{ kind, ...scalars }] }
//
// Every value in a row is a string, a finite number, a boolean or null. Each
// collector names the fields it emits per row kind and copies only those, so a
// new upstream field never leaks into a report by accident. Text is kept as
// data: never interpreted, only bounded and stripped of control characters.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LIMITS = Object.freeze({ rows: 5000, text: 1000, fieldsPerRow: 40 });

const CONTROL = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`, 'g');

/** One scalar, bounded. Anything that is not a scalar becomes null. */
export function scalar(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const clean = value.replace(CONTROL, ' ');
    return clean.length > LIMITS.text ? clean.slice(0, LIMITS.text - 1) + '…' : clean;
  }
  return null;
}

/** A row containing exactly `fields` from `values`, in order. */
export function row(kind, values, fields) {
  if (fields.length + 1 > LIMITS.fieldsPerRow) throw new Error(`too many fields for ${kind}`);
  const out = { kind };
  for (const field of fields) out[field] = scalar(values[field]);
  return out;
}

/** Validates the envelope before anything is written. Throws on any violation. */
export function buildReport({ sourceTime, complete, rows }) {
  if (typeof sourceTime !== 'string' || Number.isNaN(Date.parse(sourceTime))) throw new Error('sourceTime must be an ISO 8601 time');
  if (typeof complete !== 'boolean') throw new Error('complete must be a boolean');
  if (!Array.isArray(rows)) throw new Error('rows must be an array');
  if (rows.length > LIMITS.rows) throw new Error(`more than ${LIMITS.rows} rows`);
  for (const item of rows) {
    if (!item || typeof item !== 'object' || typeof item.kind !== 'string') throw new Error('every row needs a kind');
    for (const [key, value] of Object.entries(item)) {
      if (scalar(value) !== value) throw new Error(`row field ${key} is not a bounded scalar`);
    }
  }
  return { sourceTime, complete, rows };
}

/**
 * Writes the report atomically and privately.
 *
 * The temporary sibling has an unpredictable name and is created exclusively
 * (O_CREAT | O_EXCL) with mode 0600, so a file or symlink someone else placed
 * there is never opened, overwritten or removed. It is flushed, then renamed
 * over the target, which therefore ends up 0600 too. A reader sees the old
 * report or the new one, never a partial file. On failure only the temporary
 * file this call created is removed. `-` writes to stdout instead.
 *
 * `hooks.beforeRename` exists for tests that need a failure after the
 * temporary file is written.
 */
export function writeReport(path, report, hooks = {}) {
  const text = JSON.stringify(buildReport(report), null, 2) + '\n';
  if (path === '-') {
    process.stdout.write(text);
    return;
  }
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let temp = null;
  let fd = null;
  for (let attempt = 0; fd === null; attempt++) {
    const candidate = join(dir, `.${basename(path)}.${randomBytes(12).toString('hex')}.tmp`);
    try {
      fd = openSync(candidate, 'wx', 0o600);
      temp = candidate;
    } catch (error) {
      if (error.code !== 'EEXIST' || attempt >= 4) throw error;
    }
  }
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (hooks.beforeRename) hooks.beforeRename();
    renameSync(temp, path);
  } catch (error) {
    if (fd !== null) closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
  // Make the rename itself durable where the platform allows it.
  try {
    const dirFd = openSync(dir, 'r');
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch { /* not supported on every platform */ }
}

/** `--flag value` and repeated flags. Unknown flags are an error. */
export function parseArgs(argv, spec) {
  const out = {};
  for (const [name, def] of Object.entries(spec)) if (def.multiple) out[name] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${token}`);
    const name = token.slice(2);
    const def = spec[name];
    if (!def) throw new Error(`unknown option --${name}`);
    if (def.boolean) { out[name] = true; continue; }
    const value = argv[++i];
    if (value === undefined) throw new Error(`--${name} needs a value`);
    if (def.multiple) out[name].push(value);
    else out[name] = value;
  }
  for (const [name, def] of Object.entries(spec)) {
    if (def.required && (out[name] === undefined || (def.multiple && out[name].length === 0))) throw new Error(`--${name} is required`);
    if (out[name] === undefined && 'default' in def) out[name] = def.default;
  }
  return out;
}

export function integerOption(value, name, { min = 1, max = 10000 } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  return n;
}

/** The collection time: `--now` for reproducible fixtures, otherwise the clock. */
export function nowFrom(option) {
  const time = option ? Date.parse(option) : Date.now();
  if (Number.isNaN(time)) throw new Error('--now must be an ISO 8601 time');
  return time;
}

export function iso(time) {
  return new Date(time).toISOString().replace('.000Z', 'Z');
}

export function isoOrNull(value) {
  if (typeof value !== 'string' || !value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : iso(time);
}

export function hoursBetween(from, to) {
  return Math.max(0, Math.round((to - from) / 3600000));
}

/**
 * An https URL whose host is one of `hosts`, normalised, or null. Report
 * consumers can then show it as text without re-checking its scheme.
 */
export function safeUrl(value, hosts) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (hosts && !hosts.includes(url.hostname)) return null;
  return url.toString();
}

/**
 * Runs a CLI with a deadline and parses its JSON output. Arguments are passed
 * as an array, never through a shell.
 */
export function runJson(command, args, { timeoutMs = 60000, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const reason = String(stderr || error.message).trim().split('\n')[0];
        reject(new Error(`${command} ${args.slice(0, 2).join(' ')} failed: ${reason}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`${command} ${args.slice(0, 2).join(' ')} did not print JSON`));
      }
    });
  });
}

/**
 * Entry point: parse, collect, write. Any thrown error exits 1 without
 * touching the existing report, so a consumer keeps showing the last good
 * result with its own source time.
 */
export async function main(spec, collect, usage) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(usage + '\n');
    return;
  }
  let options;
  try {
    options = parseArgs(argv, spec);
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${usage}\n`);
    process.exitCode = 2;
    return;
  }
  try {
    const report = await collect(options);
    writeReport(options.out, report);
    if (options.out !== '-') {
      process.stderr.write(`Wrote ${report.rows.length} rows to ${options.out}${report.complete ? '' : ' (partial)'}\n`);
    }
  } catch (error) {
    process.stderr.write(`Report not written: ${error.message}\n`);
    process.exitCode = 1;
  }
}

/** True when the module was run directly (`node collector.mjs`), not imported by a test. */
export function isMain(moduleUrl) {
  return Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(moduleUrl);
}
