/**
 * Dashboard collectors: a source entry in the local `connections.json` may name a
 * Run Manager target (`runTarget`). Refresh then runs that target to completion
 * before rereading the report. The page never starts anything; only host Refresh,
 * Refresh all and the approved visible-only schedule do.
 *
 * Consent binds the target id, its exact command, cwd and env from
 * `.nimbalyst/run.json`, and the SHA-256 of every file in the named collector
 * script's folder tree (`collectorArtifacts`). Any change refuses the run until the
 * user reviews again. Accepted residual risk: a file replaced between the digest
 * check and the process reading it runs once (no snapshot execution).
 */
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const RUN_TARGET_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const DEFAULT_COLLECTOR_TIMEOUT_MS = 120_000;
export const MAX_COLLECTOR_TIMEOUT_MS = 600_000;

export interface DescribedRunTarget {
  id: string;
  name: string;
  command: string;
  cwd: string | null;
  env: Record<string, string>;
}

export type DescribeResult = { ok: true; target: DescribedRunTarget } | { ok: false; message: string };
/** `output`: the latest run's bounded output, when it did not succeed. */
export type CollectorRunResult = { ok: true } | { ok: false; message: string; output?: string };

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

/** Bare interpreter names allowed before the entry script. */
export const INTERPRETERS = new Set(['node', 'deno', 'bun', 'python', 'python3', 'sh', 'bash', 'zsh', 'tsx']);

const WRAPPER_REMEDY = 'Put the command in a script inside the collector\'s folder (for example collectors/run.sh) and name that script as the command.';
/** Shell syntax the binding cannot follow: anything that could run code other than the entry script. */
const SHELL_SYNTAX = /[;&|<>()`$\\\r\n]/;
/** Plain path characters only, so quoting cannot change what the shell sees as the first words. */
const PATH_WORD = '([A-Za-z0-9_@+.,/-]+)';
const DENO_RUN = new RegExp(`^deno\\s+run\\s+${PATH_WORD}(?:\\s|$)`);
const INTERPRETER_SCRIPT = new RegExp(`^${PATH_WORD}\\s+${PATH_WORD}(?:\\s|$)`);
const SCRIPT = new RegExp(`^${PATH_WORD}(?:\\s|$)`);

export type EntryScript = { ok: true; script: string } | { ok: false; reason: string };

/**
 * The entry script of a collector command, read from the raw string. Only three literal
 * shapes qualify, with no flags before the script:
 *
 * - `<script> [arguments]`, where the script contains a `/`
 * - `<interpreter> <script> [arguments]`, a bare name from `INTERPRETERS`, the script containing a `/` or `.`
 * - `deno run <script> [arguments]`
 *
 * Any shell syntax anywhere in the command refuses it. Everything else stays read-only.
 */
export function entryScript(command: string): EntryScript {
  const trimmed = command.trim();
  if (SHELL_SYNTAX.test(trimmed)) {
    return { ok: false, reason: `The command uses shell syntax (; & | < > ( ) \` $ \\ or a line break), so the code it runs cannot be bound. ${WRAPPER_REMEDY}` };
  }
  const usable = (script: string | undefined, needs: RegExp) => !!script && !script.startsWith('-') && needs.test(script);
  const deno = DENO_RUN.exec(trimmed);
  if (deno && usable(deno[1], /./)) return { ok: true, script: deno[1] };
  const pair = INTERPRETER_SCRIPT.exec(trimmed);
  if (pair && INTERPRETERS.has(pair[1]) && usable(pair[2], /[/.]/)) return { ok: true, script: pair[2] };
  const single = SCRIPT.exec(trimmed);
  if (single && !INTERPRETERS.has(single[1]) && usable(single[1], /\//)) return { ok: true, script: single[1] };
  return {
    ok: false,
    reason: `The command must be a project script (collectors/run.sh), one of ${[...INTERPRETERS].join(', ')} followed by a project script, or deno run followed by one, with no flags before the script, so the code it runs can be bound. ${WRAPPER_REMEDY}`,
  };
}

/** Bounds on the reviewed collector code: every file under each named script's folder. */
export const COLLECTOR_TREE_LIMITS = { files: 200, bytes: 8 * 1024 * 1024 } as const;

export type CollectorArtifacts =
  | { ok: true; scripts: Array<{ path: string; digest: string }> }
  | { ok: false; reason: string };

/**
 * The code a collector command runs, bound by digest. The command's entry script
 * (`entryScript`) must be a regular file inside the project. Every file in the entry
 * script's folder and its subfolders is hashed, so a helper such as `collectors/lib/*`
 * is covered. Fails closed: no named script, a folder over the bounds, a link, or any
 * unreadable entry means the source cannot get recurring collector consent.
 */
export async function collectorArtifacts(projectPath: string, command: string, cwd: string | null): Promise<CollectorArtifacts> {
  const root = await realpath(projectPath).catch(() => null);
  if (!root) return { ok: false, reason: 'The project folder cannot be read.' };
  const base = cwd ? resolve(root, cwd) : root;
  const entry = entryScript(command);
  if (!entry.ok) return { ok: false, reason: entry.reason };
  const folders = new Set<string>();
  const candidate = await realpath(isAbsolute(entry.script) ? entry.script : join(base, entry.script)).catch(() => null);
  const info = candidate && inside(root, candidate) ? await lstat(candidate).catch(() => null) : null;
  if (candidate && info?.isFile()) folders.add(dirname(candidate));
  if (!folders.size) return { ok: false, reason: `${entry.script} is not a file inside the project, so the code it runs cannot be bound. ${WRAPPER_REMEDY}` };
  if (folders.has(root)) return { ok: false, reason: 'The collector script is at the project root; move it into its own folder so its code can be bound.' };
  const scripts = new Map<string, string>();
  let bytes = 0;
  const walk = async (folder: string): Promise<string | null> => {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => null);
    if (!entries) return `${folder} cannot be read.`;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(folder, entry.name);
      if (entry.isSymbolicLink()) return `${path} is a link, which cannot be bound.`;
      if (entry.isDirectory()) {
        const problem = await walk(path);
        if (problem) return problem;
        continue;
      }
      if (!entry.isFile()) return `${path} is not a regular file.`;
      if (scripts.has(path)) continue;
      if (scripts.size >= COLLECTOR_TREE_LIMITS.files) return `The collector folder has more than ${COLLECTOR_TREE_LIMITS.files} files.`;
      // The budget is checked from the size on disk before anything is read.
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile()) return `${path} cannot be read.`;
      bytes += info.size;
      if (bytes > COLLECTOR_TREE_LIMITS.bytes) return `The collector folder is larger than ${COLLECTOR_TREE_LIMITS.bytes / (1024 * 1024)} MB.`;
      const content = await readFile(path).catch(() => null);
      if (!content) return `${path} cannot be read.`;
      if (content.length !== info.size) return `${path} changed while it was being read.`;
      scripts.set(path, createHash('sha256').update(content).digest('hex'));
    }
    return null;
  };
  for (const folder of folders) {
    const problem = await walk(folder);
    if (problem) return { ok: false, reason: problem };
  }
  return { ok: true, scripts: [...scripts].map(([path, digest]) => ({ path, digest })).sort((a, b) => a.path.localeCompare(b.path)) };
}

export function collectorTimeoutMs(seconds: unknown): number {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return DEFAULT_COLLECTOR_TIMEOUT_MS;
  return Math.min(Math.round(seconds * 1000), MAX_COLLECTOR_TIMEOUT_MS);
}

export function sameEnv(a: Record<string, string>, b: Record<string, string>): boolean {
  const sorted = (env: Record<string, string>) => JSON.stringify(Object.entries(env).sort(([x], [y]) => x.localeCompare(y)));
  return sorted(a) === sorted(b);
}
