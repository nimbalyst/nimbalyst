/**
 * IPC and number helpers shared by Settings > Storage.
 *
 * Sizes are shown in decimal units (1 GB = 1,000,000,000 bytes), the unit
 * Finder and disk utilities use, so the totals here match what the user sees
 * for the same files elsewhere on their Mac.
 */

/** Normalized outcome of one invoke. */
export type IpcOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'unsupported'; message: string }
  | { kind: 'error'; message: string };

export const UNSUPPORTED_MESSAGE = 'Not available on this install’s database.';

function isMissingHandler(err: unknown): boolean {
  return /No handler registered/i.test(String(err instanceof Error ? err.message : err));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Invoke a channel and fold every failure mode (rejection, missing handler,
 * `success: false`, `unsupported: true`) into one discriminated result.
 */
export async function callIpc<T>(
  channel: string,
  pick: (res: Record<string, unknown>) => T,
  ...args: unknown[]
): Promise<IpcOutcome<T>> {
  try {
    const res = (await window.electronAPI.invoke(channel, ...args)) as Record<string, unknown> | undefined;
    if (!res || typeof res !== 'object') {
      return { kind: 'error', message: 'No response from the database service.' };
    }
    if (res.unsupported === true) {
      return { kind: 'unsupported', message: typeof res.error === 'string' && res.error ? res.error : UNSUPPORTED_MESSAGE };
    }
    if (res.success !== true) {
      return { kind: 'error', message: typeof res.error === 'string' && res.error ? res.error : 'The request failed.' };
    }
    return { kind: 'ok', value: pick(res) };
  } catch (err) {
    if (isMissingHandler(err)) return { kind: 'unsupported', message: UNSUPPORTED_MESSAGE };
    return { kind: 'error', message: errorText(err) };
  }
}

export function optionalCount(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

export function finiteCount(v: unknown): number {
  return optionalCount(v) ?? 0;
}

export function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** Decimal units: 1 KB = 1,000 bytes, 1 GB = 1,000,000,000 bytes. */
export function formatSize(bytes: number): string {
  const sign = bytes < 0 ? '-' : '';
  const b = Math.abs(bytes);
  if (b < 1e3) return `${sign}${Math.round(b)} B`;
  if (b < 1e6) return `${sign}${(b / 1e3).toFixed(1)} KB`;
  if (b < 1e9) return `${sign}${(b / 1e6).toFixed(1)} MB`;
  if (b < 1e12) return `${sign}${(b / 1e9).toFixed(2)} GB`;
  return `${sign}${(b / 1e12).toFixed(2)} TB`;
}

/** Share of a whole as a whole percent; a nonzero sliver reads "<1%", never "0%". */
export function formatShare(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return '0%';
  const pct = (part / whole) * 100;
  if (pct < 1) return '<1%';
  return `${Math.round(pct)}%`;
}

export function formatDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString();
}
