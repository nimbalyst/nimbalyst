/**
 * Where in our own shipped bundle an error was thrown.
 *
 * Only file names our build produces are reported, and only from our output
 * folders: an extension's file name, or anything else on the user's disk, is
 * `external`. With `nimbalyst_version`, bundle plus line and column is enough
 * to find the source.
 */
export interface BundleLocation {
  /** Bundle name without its content hash, `external`, or `unknown`. */
  errorSource: string;
  errorLine?: number;
  errorColumn?: number;
}

const FRAME = /((?:file:\/\/|app:\/\/|\/|[A-Za-z]:[\\/])[^\n()]*?\.(?:m?js|cjs)):(\d+):(\d+)/g;
const OWN_BUNDLE = /[\\/]out[\\/](main|renderer|preload)[\\/](?:(?:assets|chunks)[\\/])?([A-Za-z0-9_.-]+)\.(?:m?js|cjs)$/;
/** Builds kept outside the shipped `out/` root, such as installed extensions, never match. */
const EXTENSION_PATH = /[\\/]extensions?[\\/]/i;

function ownBundle(file: string): string | null {
  if (EXTENSION_PATH.test(file)) return null;
  const match = file.match(OWN_BUNDLE);
  if (!match) return null;
  const name = match[2].replace(/-[A-Za-z0-9_-]{8}$/, '');
  return `${match[1]}/${name}`.toLowerCase().slice(0, 64);
}

/** The first frame in our own bundle, else `external` when there were other frames. */
export function bundleLocation(stack: string | undefined | null): BundleLocation {
  let sawFrame = false;
  for (const [, file, line, column] of (stack ?? '').slice(0, 8_000).matchAll(FRAME)) {
    sawFrame = true;
    const errorSource = ownBundle(file);
    if (errorSource) return { errorSource, errorLine: Number(line), errorColumn: Number(column) };
  }
  return { errorSource: sawFrame ? 'external' : 'unknown' };
}

const ERROR_NAMES = new Set([
  'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'URIError', 'EvalError',
  'AggregateError', 'AbortError', 'TimeoutError', 'SystemError', 'SqliteError', 'DOMException',
]);

/** The error's class, when it is a standard one. */
export function safeErrorName(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return ERROR_NAMES.has(name) ? name : 'other';
}

/** A Node-style code such as ENOENT or ERR_STREAM_DESTROYED, else `none`. */
export function safeErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && /^(?:E[A-Z0-9]{2,20}|ERR_[A-Z0-9_]{1,40}|SQLITE_[A-Z_]{1,40})$/.test(code) ? code : 'none';
}
