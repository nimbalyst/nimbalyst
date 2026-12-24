/**
 * Ready-made PGlite databases for tests, without paying initdb per test.
 *
 * Opening a fresh PGlite runs initdb inside the WASM build: 650-900ms for an
 * on-disk dataDir and ~300ms in memory on an idle machine, several times more
 * under a loaded full-suite run. Copying an already-initialized data
 * directory and opening it costs ~200ms; loading an in-memory instance from a
 * `dumpDataDir` tarball costs ~100ms. (Loading a tarball INTO an on-disk
 * dataDir costs ~500-600ms, no better than initdb, so on-disk callers copy.)
 *
 * The template is built lazily by the PGlite that is installed right now and
 * is keyed by that install (real path, version, package.json mtime), so it
 * cannot drift from the library. It lives under os.tmpdir() and is shared by
 * every process using the same install: vitest kills fork workers without an
 * `exit` event, so a per-process directory cannot be cleaned up and leaked
 * ~26MB per worker per run. Builds go to a private directory and are renamed
 * into place, so concurrent workers never see a partial template; a loser of
 * the race discards its copy. Templates unused for a day are swept.
 *
 * Do NOT use this for a test whose subject is first boot: initdb itself,
 * recovery, corruption handling, a missing or empty dataDir. Those tests
 * need the real thing.
 */
import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'crypto';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';

const ROOT_PREFIX = 'nim-pglite-template-';
const DUMP_PREFIX = 'nim-pglite-dump-';
const STALE_MS = 24 * 60 * 60 * 1000;

interface TemplateState {
  templateDir: Promise<string>;
  dump?: Promise<Blob>;
  /** In-memory dumps of the template after running a given schema, keyed by the exact SQL. */
  schemaDumps?: Map<string, Promise<Blob>>;
}

const STATE_KEY = Symbol.for('nimbalyst.test.pgliteTemplate');

/** Identifies the installed PGlite build this module actually imports. */
function installKey(): string {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@electric-sql/pglite');
  let dir = path.dirname(entry);
  while (!fs.existsSync(path.join(dir, 'package.json')) && path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
  }
  const pkgPath = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
  const stamp = [fs.realpathSync(dir), pkg.version, fs.statSync(pkgPath).mtimeMs].join('|');
  return createHash('sha1').update(stamp).digest('hex').slice(0, 16);
}

/**
 * Best-effort removal of leftovers older than STALE_MS: templates of other
 * installs nobody has used for a day, build dirs abandoned by killed workers,
 * and dump scratch dirs. Never touches `keep` (the current template); anything
 * younger than a day (a build or dump in progress, a template another checkout
 * is using) is left alone.
 */
function sweepStale(keep: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(os.tmpdir());
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of entries) {
    if (!(name.startsWith(ROOT_PREFIX) || name.startsWith(DUMP_PREFIX)) || name === keep) continue;
    const full = path.join(os.tmpdir(), name);
    try {
      if (now - fs.statSync(full).mtimeMs < STALE_MS) continue;
    } catch {
      continue;
    }
    try {
      fs.rmSync(full, { recursive: true, force: true });
    } catch {
      // Best effort; another process may be sweeping the same entry.
    }
  }
}

const isTemplate = (dir: string): boolean => fs.existsSync(path.join(dir, 'PG_VERSION'));

/**
 * Publish a built template by renaming it into place.
 *
 * A directory already at `finalDir` is one of two things. A complete template
 * another worker published first is equivalent, and is kept. Otherwise it is a
 * damaged one: the OS temp cleaner deletes files it has not seen read for a few
 * days but leaves the directories, which removes PG_VERSION and leaves a
 * non-empty shell that no rename can replace. That failed every PGLite test
 * until the folder was deleted by hand. A damaged one is moved aside first, so
 * no reader sees a half-removed tree at the real path, then the rename retried.
 */
function publishTemplate(buildDir: string, finalDir: string): void {
  try {
    fs.renameSync(buildDir, finalDir);
    return;
  } catch (err) {
    if (isTemplate(finalDir)) return;
    const damaged = `${buildDir}.damaged`;
    try {
      fs.renameSync(finalDir, damaged);
    } catch {
      // Another worker moved it aside first.
    }
    fs.rmSync(damaged, { recursive: true, force: true });
    try {
      fs.renameSync(buildDir, finalDir);
    } catch (retryErr) {
      if (!isTemplate(finalDir)) throw retryErr;
    }
  }
}

async function ensureTemplate(): Promise<string> {
  const name = `${ROOT_PREFIX}${installKey()}`;
  const finalDir = path.join(os.tmpdir(), name);
  // Once per process (this runs once per process via state()), hit or miss.
  sweepStale(name);
  if (!isTemplate(finalDir)) {
    const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}.build-${process.pid}-`));
    try {
      const db = new PGlite({ dataDir: buildDir });
      await db.waitReady;
      await db.close();
      publishTemplate(buildDir, finalDir);
    } finally {
      fs.rmSync(buildDir, { recursive: true, force: true });
    }
  }
  // Mark as in use so the stale sweep leaves it alone.
  const now = new Date();
  fs.utimesSync(finalDir, now, now);
  return finalDir;
}

function state(): TemplateState {
  const g = globalThis as unknown as Record<symbol, TemplateState | undefined>;
  let s = g[STATE_KEY];
  if (!s) {
    s = { templateDir: ensureTemplate() };
    // A failed build must not poison every later caller in this process.
    s.templateDir.catch(() => {
      if (g[STATE_KEY] === s) g[STATE_KEY] = undefined;
    });
    g[STATE_KEY] = s;
  }
  return s;
}

/** Path of the shared, initialized template data directory. Read-only: never open it, copy it. */
export function getPGliteTemplateDir(): Promise<string> {
  return state().templateDir;
}

/**
 * Populate `targetDir` with a copy of the initialized template so a
 * `new PGlite({ dataDir: targetDir })` skips initdb. `targetDir` must be
 * absent or empty.
 */
export async function copyPGliteTemplate(targetDir: string): Promise<string> {
  const templateDir = await getPGliteTemplateDir();
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    throw new Error(`copyPGliteTemplate: target is not empty: ${targetDir}`);
  }
  fs.cpSync(templateDir, targetDir, { recursive: true });
  return targetDir;
}

async function templateDump(): Promise<Blob> {
  const s = state();
  if (!s.dump) {
    s.dump = (async () => {
      // Never open the shared template itself: opening and closing rewrites
      // files that other workers may be copying at that moment.
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), DUMP_PREFIX));
      try {
        const db = await openPGliteFromTemplate(path.join(scratch, 'db'));
        try {
          return await db.dumpDataDir('none');
        } finally {
          await db.close();
        }
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    })();
  }
  return s.dump;
}

/**
 * A ready PGlite equivalent to a freshly initialized one.
 *
 * - `openPGliteFromTemplate()` replaces `new PGlite()` (in memory).
 * - `openPGliteFromTemplate(dir)` replaces `new PGlite({ dataDir: dir })` for
 *   a dir that would otherwise be created fresh; the data lands on disk at
 *   `dir` and can be reopened from there with a plain `new PGlite`.
 */
export async function openPGliteFromTemplate(dataDir?: string): Promise<PGlite> {
  if (dataDir) {
    await copyPGliteTemplate(dataDir);
    const db = new PGlite({ dataDir });
    await db.waitReady;
    return db;
  }
  const db = new PGlite({ loadDataDir: await templateDump() });
  await db.waitReady;
  return db;
}

/**
 * In-memory PGlite equivalent to `new PGlite()` followed by
 * `await db.exec(schemaSql)`. The post-schema state is built once per worker
 * per distinct SQL string (exact text match) and loaded from a dump after that.
 */
export async function openPGliteWithSchema(schemaSql: string): Promise<PGlite> {
  const s = state();
  s.schemaDumps ??= new Map();
  let dump = s.schemaDumps.get(schemaSql);
  if (!dump) {
    dump = (async () => {
      const db = new PGlite({ loadDataDir: await templateDump() });
      await db.waitReady;
      try {
        await db.exec(schemaSql);
        return await db.dumpDataDir('none');
      } finally {
        await db.close();
      }
    })();
    // A failed build must not poison later callers with the same SQL.
    dump.catch(() => s.schemaDumps?.delete(schemaSql));
    s.schemaDumps.set(schemaSql, dump);
  }
  const db = new PGlite({ loadDataDir: await dump });
  await db.waitReady;
  return db;
}
