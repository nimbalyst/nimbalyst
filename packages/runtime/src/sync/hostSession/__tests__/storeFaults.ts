/**
 * Test helpers for the file store's durability tables: a file system shim
 * over the real one that fails, short-writes, interleaves or "kills the
 * process" at one chosen call, and the checks every table cell makes.
 *
 * Process death is simulated: from the faulted call on, every call through
 * the shim throws `ProcessDied` without touching the disk, so no cleanup a
 * dead process could not have run reaches it. The test then abandons the
 * store and opens the directory again with the real file system.
 */

import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import type { FileHostClientStoreOptions, FileStoreFs, FileStoreReport } from '../fileHostClientStore';

/**
 * `fsyncSync` that checks its fd and returns. Tests cannot observe whether a
 * write survives a power cut, and a real fsync per write makes the tables
 * slow; everything else is the real file system.
 */
export const fastFsync = (fd: number): void => { nodeFs.fstatSync(fd); };
export const FAST_FS: Partial<FileStoreFs> = { fsyncSync: fastFsync };

export class ProcessDied extends Error {
  constructor() {
    super('The process died here (simulated).');
    this.name = 'ProcessDied';
  }
}

export type FsOp = keyof FileStoreFs;
/**
 * `throwAfter`: the call is made, then reports EIO (a rename that landed on a
 * file system that says it failed). `missing`: the call reports ENOENT for a
 * file that is there. `false`: the call returns false (an existence check
 * that hides an access failure).
 */
export type FaultKind = 'throw' | 'throwAfter' | 'dieBefore' | 'dieAfter' | 'shortWrite' | 'lyingShortWrite' | 'missing' | 'false';

export interface FaultSpec {
  /** The call to fault: by operation (with `nth` and `on`), or by its index among all calls (`at`, 1-based). */
  op?: FsOp;
  at?: number;
  kind: FaultKind;
  /** Which matching call, 1-based. */
  nth?: number;
  /** Only calls on a path this accepts count (for fd calls, the path the fd was opened on). */
  on?: (file: string) => boolean;
  /** Armed once this fault fires, counting from the next call. */
  then?: FaultSpec;
  /** For `persist`: fire only when this says so (a seeded coin, say). */
  when?: () => boolean;
}

export interface FsCall { op: FsOp; path: string | null }

export interface FaultFs {
  fs: Partial<FileStoreFs>;
  readonly calls: FsCall[];
  readonly dead: boolean;
  /** Whether the fault was reached. */
  readonly hit: boolean;
  /** How many faults fired since the last `arm` (a `then` chain counts each one). */
  readonly hits: number;
  /** Replace the fault, counting from the next call. */
  arm(spec: FaultSpec | undefined): void;
  /** A fault that fires on every matching call (where `when` agrees) until the returned function turns it off. `nth` and `at` are ignored. */
  persist(spec: FaultSpec): () => void;
}

const OPS: FsOp[] = ['closeSync', 'existsSync', 'fsyncSync', 'fstatSync', 'mkdirSync', 'openSync', 'readdirSync', 'readFileSync', 'renameSync', 'rmSync', 'statSync', 'unlinkSync', 'writeSync'];

/**
 * The real file system with one fault. `before` runs before every call (after
 * the dead check), so a test can run another contender at that point.
 */
export function faultFs(initial?: FaultSpec, before?: (call: FsCall, index: number) => void): FaultFs {
  let spec = initial;
  let hits = 0;
  const persistent: FaultSpec[] = [];
  const fdPath = new Map<number, string>();
  const calls: FsCall[] = [];
  let dead = false;
  let hit = false;
  let matches = 0;
  const real = nodeFs as unknown as Record<FsOp, (...args: unknown[]) => unknown>;
  const fs: Record<string, (...args: unknown[]) => unknown> = {};
  for (const op of OPS) {
    fs[op] = (...args: unknown[]) => {
      if (dead) throw new ProcessDied();
      const target = typeof args[0] === 'number' ? fdPath.get(args[0]) ?? null : typeof args[0] === 'string' ? args[0] : null;
      const call: FsCall = { op, path: target };
      calls.push(call);
      before?.(call, calls.length);
      const isFault = !!spec && (spec.at !== undefined
        ? calls.length === spec.at
        : spec.op === op && (!spec.on || (target !== null && spec.on(target))) && ++matches === (spec.nth ?? 1));
      const lasting = isFault ? undefined : persistent.find((p) => p.op === op && (!p.on || (target !== null && p.on(target))) && (!p.when || p.when()));
      const fired = isFault ? spec! : lasting;
      if (isFault) {
        hit = true;
        hits += 1;
        spec = fired!.then;
        matches = 0;
      }
      if (fired) {
        if (fired.kind === 'throw') throw Object.assign(new Error(`EIO: i/o error, ${op} (injected)`), { code: 'EIO' });
        if (fired.kind === 'dieBefore') { dead = true; throw new ProcessDied(); }
        if (fired.kind === 'missing') throw Object.assign(new Error(`ENOENT: no such file or directory, ${op} (injected)`), { code: 'ENOENT' });
        if (fired.kind === 'false') return false;
        if (fired.kind === 'shortWrite' || fired.kind === 'lyingShortWrite') {
          const [fd, data, offset, length] = args as [number, string | Uint8Array, number | undefined, number | undefined];
          const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
          const start = typeof data === 'string' ? 0 : (offset ?? 0);
          const wanted = typeof data === 'string' ? bytes.length : (length ?? bytes.length - start);
          const written = Math.max(1, Math.floor(wanted / 2));
          nodeFs.writeSync(fd, bytes, start, written);
          // A short write that says so, or a file system that claims all of it.
          return fired.kind === 'shortWrite' ? written : wanted;
        }
      }
      const result = op === 'fsyncSync' ? fastFsync(args[0] as number) : real[op](...args);
      if (op === 'openSync' && typeof result === 'number' && typeof args[0] === 'string') fdPath.set(result, args[0]);
      if (op === 'closeSync' && typeof args[0] === 'number') fdPath.delete(args[0]);
      if (fired?.kind === 'dieAfter') { dead = true; throw new ProcessDied(); }
      if (fired?.kind === 'throwAfter') throw Object.assign(new Error(`EIO: i/o error, ${op} (injected, after the call took effect)`), { code: 'EIO' });
      return result;
    };
  }
  return {
    fs: fs as unknown as Partial<FileStoreFs>,
    calls,
    get dead() { return dead; },
    get hit() { return hit; },
    get hits() { return hits; },
    arm(next) { spec = next; hit = false; hits = 0; matches = 0; },
    persist(next) {
      persistent.push(next);
      return () => { const index = persistent.indexOf(next); if (index >= 0) persistent.splice(index, 1); };
    },
  };
}

/** Every file under `dir`, with its text. */
export function filesUnder(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!nodeFs.existsSync(dir)) return out;
  const walk = (at: string) => {
    for (const name of nodeFs.readdirSync(at)) {
      const file = path.join(at, name);
      if (nodeFs.statSync(file).isDirectory()) walk(file);
      else out.set(file, nodeFs.readFileSync(file, 'utf8'));
    }
  };
  walk(dir);
  return out;
}

export function recoveredFiles(dir: string): string[] {
  const at = path.join(dir, 'recovered');
  return nodeFs.existsSync(at) ? nodeFs.readdirSync(at).map((name) => path.join(at, name)).sort() : [];
}

/**
 * Where each text is after a reopen: in `client.json`, or in a kept copy a
 * report named. Returns the texts that are in neither.
 */
export function lostTexts(dir: string, texts: Iterable<string>, reports: readonly FileStoreReport[]): string[] {
  const client = path.join(dir, 'client.json');
  const clientText = nodeFs.existsSync(client) ? nodeFs.readFileSync(client, 'utf8') : '';
  const named = reports.map((r) => r.preservedAt).filter((p): p is string => !!p && nodeFs.existsSync(p)).map((p) => nodeFs.readFileSync(p, 'utf8'));
  return [...texts].filter((text) => !clientText.includes(text) && !named.some((copy) => copy.includes(text)));
}

/** The texts from `candidates` that appear in any file under `dir`. */
export function textsOnDisk(dir: string, candidates: Iterable<string>): Set<string> {
  const all = [...filesUnder(dir).values()];
  return new Set([...candidates].filter((text) => all.some((content) => content.includes(text))));
}

export type StoreOptionsWithFs = FileHostClientStoreOptions & { fs?: Partial<FileStoreFs> };
