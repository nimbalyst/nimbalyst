/**
 * `nim-asset://` custom protocol — local-image bridge for the renderer.
 *
 * Issue #146: the main BrowserWindow currently runs with `webSecurity: false`
 * because four components render local images via `<img src="file://...">`,
 * and `file://` is cross-origin to the renderer's `http://localhost:5273` /
 * `file:///.../index.html` origins. To restore `webSecurity: true`, we serve
 * those images through a registered custom scheme that the renderer can load
 * same-origin.
 *
 * URL shape:
 *   `nim-asset://local/<base64url-encoded-absolute-path>`
 *
 * The handler decodes the absolute path, resolves it (defending against
 * `..` and symlink escapes), and only serves it if:
 *   1. The resolved path lives under one of the allowlisted root prefixes
 *      (open workspace paths + `<userData>/chat-attachments`).
 *   2. The file extension is in the image allowlist.
 *
 * Both gates are required. The allowlist is populated dynamically as
 * workspaces are registered/unregistered.
 */
import { protocol, app, net } from "electron";
import { realpath, stat } from "fs/promises";
import { createReadStream, realpathSync } from "fs";
import { dirname, isAbsolute, relative, resolve, sep, extname } from "path";
import { pathToFileURL } from "url";

export const NIM_ASSET_SCHEME = "nim-asset";
export const NIM_ASSET_HOST = "local";

const IMAGE_EXTENSIONS = new Set<string>([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".ico",
]);

/**
 * Media types served with byte-range support (see `parseRangeHeader`).
 *
 * Video is not just "an image that moves" as far as this handler is concerned.
 * Chromium's media loader reads an mp4's `moov` atom before it can report
 * duration, and `ffmpeg` only writes `moov` up front when asked for
 * `+faststart` -- screen recorders and cameras generally do not, so `moov`
 * lands after the payload. Serving the file as one sequential 200 response
 * means the media element never reaches `moov` and fails outright with
 * `MEDIA_ELEMENT_ERROR` code 4. A file that *does* start with `moov` loads,
 * but then seeks silently resolve to 0: the `seeked` event fires as though it
 * worked and `currentTime` never leaves the start.
 */
const MEDIA_EXTENSIONS = new Set<string>([".mp4", ".webm", ".mov", ".m4v", ".ogv"]);

const MEDIA_CONTENT_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".ogv": "video/ogg",
};

/** Extensions this scheme will serve at all. */
const SERVABLE_EXTENSIONS = new Set<string>([
  ...IMAGE_EXTENSIONS,
  ...MEDIA_EXTENSIONS,
]);

const allowedRoots = new Set<string>();
// Unlike general roots, these only admit saved session images. Keep the trusted
// temp/custom base so a redirected project or saved directory cannot grant access.
const savedImageRoots = new Map<string, string>();

export function addSavedImageRoot(workspace: string, base: string, saved: string): void {
  if (isPathInsideNimAssetRoot(resolve(saved), resolve(workspace))) return;
  savedImageRoots.set(normalizeNimAssetKey(saved), base);
}

/**
 * Individual files explicitly opened by the user (e.g. via `FileOpener` or a
 * `file://` link in a transcript) that may live outside an open workspace root.
 * Stored normalized via `normalizeNimAssetKey` so lookups are case-insensitive
 * on Windows.
 */
const allowedAssetFiles = new Set<string>();

/**
 * Strip spurious leading slashes before a Windows drive letter (e.g.
 * `/C:/Users/...` produced by `URL.pathname` on `file:///C:/Users/...`).
 */
export function normalizeNimAssetRequestedPath(
  requestedAbsPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32" && /^\/+[A-Za-z]:[\\/]/.test(requestedAbsPath)) {
    return requestedAbsPath.replace(/^\/+/, "");
  }
  return requestedAbsPath;
}

function normalizeNimAssetKey(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = resolve(normalizeNimAssetRequestedPath(filePath, platform));
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isServableNimAssetExtension(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return SERVABLE_EXTENSIONS.has(ext);
}

/**
 * Allow `nim-asset://` to serve a single explicitly opened image/media file
 * even when it lives outside an active workspace root. Idempotent.
 *
 * The opened path admits the request; the target it resolves to now is what
 * the request is finally authorized against. If the path is later swapped for
 * a symlink elsewhere, its new target is not on the list.
 */
export function addNimAssetFile(fileAbsolutePath: string): void {
  if (!fileAbsolutePath || !isServableNimAssetExtension(fileAbsolutePath)) return;
  try {
    const real = realpathSync(normalizeNimAssetRequestedPath(fileAbsolutePath));
    if (!isServableNimAssetExtension(real)) return;
    allowedAssetFiles.add(normalizeNimAssetKey(fileAbsolutePath));
    allowedAssetFiles.add(normalizeNimAssetKey(real));
  } catch {
    // A file that cannot be resolved now was not opened; authorize nothing.
  }
}

/**
 * For tests.
 */
export function clearNimAssetFiles(): void {
  allowedAssetFiles.clear();
}

function isPathInsideNimAssetRoot(
  candidatePath: string,
  rootPath: string,
  platform: NodeJS.Platform = process.platform,
  pathSep: string = sep,
): boolean {
  const candidate = platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const root = platform === "win32" ? rootPath.toLowerCase() : rootPath;
  if (candidate === root) return true;
  const prefix = root.endsWith(pathSep) ? root : root + pathSep;
  return candidate.startsWith(prefix);
}

/**
 * Add a root prefix that `nim-asset://` is allowed to serve files from. Idempotent.
 * The path is resolved (but not realpath'd -- realpath happens at request time
 * so newly-created symlinks within the root are still resolved correctly).
 */
export function addNimAssetRoot(rootAbsolutePath: string): void {
  if (!rootAbsolutePath) return;
  allowedRoots.add(resolve(rootAbsolutePath));
}

/**
 * Remove a previously-added root. Idempotent.
 */
export function removeNimAssetRoot(rootAbsolutePath: string): void {
  if (!rootAbsolutePath) return;
  allowedRoots.delete(resolve(rootAbsolutePath));
}

/**
 * For tests.
 */
export function clearNimAssetRoots(): void {
  allowedRoots.clear();
  savedImageRoots.clear();
}

/**
 * For tests.
 */
export function getNimAssetRoots(): string[] {
  return [...allowedRoots];
}

/**
 * Encode an absolute path into the `nim-asset://local/<encoded>` URL.
 * Used by the renderer-side helper to build URLs that round-trip cleanly.
 */
export function encodeNimAssetUrl(absolutePath: string): string {
  const encoded = Buffer.from(absolutePath, "utf8").toString("base64url");
  return `${NIM_ASSET_SCHEME}://${NIM_ASSET_HOST}/${encoded}`;
}

/**
 * Decode a `nim-asset://local/<encoded>` URL back into the path it names.
 *
 * Args:
 *     url (string): The URL the renderer shows the image with.
 *
 * Returns:
 *     string | null: The decoded path, or null when the URL is not a
 *         `nim-asset://local/` URL or carries no path. The path is not
 *         authorized here; pass it to `resolveAuthorizedNimAssetPath`.
 */
export function decodeNimAssetUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${NIM_ASSET_SCHEME}:` || parsed.host !== NIM_ASSET_HOST) return null;
  let encoded: string;
  try {
    encoded = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  } catch {
    return null;
  }
  if (!encoded) return null;
  const decoded = Buffer.from(encoded, "base64url").toString("utf8");
  return decoded || null;
}

/**
 * Pure-function path validator. Exposed for unit tests.
 *
 * Rejects with `null` if:
 *   - `requestedAbsPath` is empty / not absolute / contains null bytes
 *   - resolved path escapes every allowed root
 *   - file extension is not in the servable allowlist
 *
 * Returns the resolved (but NOT yet realpath'd) absolute path on success.
 * Realpath checking is async and happens in the request handler.
 */
export function validateNimAssetPath(
  requestedAbsPath: string,
  roots: Iterable<string>,
  allowedFiles?: Iterable<string>,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!requestedAbsPath) return null;
  if (requestedAbsPath.includes("\0")) return null;

  const normalizedReq = normalizeNimAssetRequestedPath(requestedAbsPath, platform);

  // Reject `..` traversal explicitly. We split on both POSIX and Windows
  // separators because the renderer may emit a mixed-separator path
  // (e.g. on Windows, `C:\Users\me\doc/assets/img.png`) -- a
  // `normalize() === input` check would over-reject those legitimate
  // paths, so we look for `..` segments directly.
  const segments = normalizedReq.split(/[/\\]+/);
  if (segments.includes("..")) return null;

  const resolved = resolve(normalizedReq);

  const ext = extname(resolved).toLowerCase();
  if (!SERVABLE_EXTENSIONS.has(ext)) return null;

  const resolvedKey = platform === "win32" ? resolved.toLowerCase() : resolved;
  if (allowedFiles) {
    for (const file of allowedFiles) {
      const fileKey = normalizeNimAssetKey(file, platform);
      if (resolvedKey === fileKey) {
        return resolved;
      }
    }
  }

  let matched = false;
  for (const root of roots) {
    const rootResolved = resolve(normalizeNimAssetRequestedPath(root, platform));
    if (isPathInsideNimAssetRoot(resolved, rootResolved, platform)) {
      matched = true;
      break;
    }
  }
  if (!matched) return null;

  return resolved;
}

/** An inclusive byte range, as `Content-Range` reports it. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parse a single-range HTTP `Range` header against a known file size.
 *
 * Pure so the interesting cases are testable without an Electron process --
 * this branch only ever runs behind a real `protocol.handle`, which is exactly
 * the shape of code that never gets exercised under observation.
 *
 * Returns:
 *   - `null` when there is no range to honor (absent, non-`bytes`, malformed,
 *     or multi-range). The caller serves a normal 200.
 *   - `"unsatisfiable"` when the range is well-formed but outside the file.
 *     The caller must answer 416, not 200 -- a media element treats a 200 here
 *     as a redelivered stream and mis-seeks.
 *   - a clamped inclusive `{ start, end }` otherwise.
 *
 * Multi-range (`bytes=0-9,20-29`) is deliberately declined rather than
 * half-honored: a multipart/byteranges response is a different body format,
 * and Chromium's media loader never asks for one.
 */
export function parseRangeHeader(
  header: string | null | undefined,
  size: number,
): ByteRange | "unsatisfiable" | null {
  if (!header) return null;

  const match = /^bytes=(.*)$/i.exec(header.trim());
  if (!match) return null;

  const spec = match[1].trim();
  if (!spec || spec.includes(",")) return null;

  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (!parts) return null;

  const [, rawStart, rawEnd] = parts;
  if (!rawStart && !rawEnd) return null;

  // An empty file cannot satisfy any range, including a suffix range.
  if (size <= 0) return "unsatisfiable";

  let start: number;
  let end: number;

  if (!rawStart) {
    // Suffix form `bytes=-N`: the last N bytes. `bytes=-0` asks for nothing.
    const suffixLength = Number(rawEnd);
    if (suffixLength <= 0) return "unsatisfiable";
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(rawStart);
    if (start >= size) return "unsatisfiable";
    end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1;
    if (end < start) return "unsatisfiable";
  }

  return { start, end };
}

/**
 * Register the `nim-asset` scheme as standard/secure with Chromium. Must be
 * called BEFORE `app.whenReady` resolves -- per Electron docs, schemes must
 * be registered as privileged before the app is ready.
 */
export function registerNimAssetSchemeAsPrivileged(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: NIM_ASSET_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        bypassCSP: false,
        // Avoid the default same-origin restriction: the scheme is treated
        // as standard/secure, which is enough for `<img src=>` to load it
        // from any origin in the renderer.
        corsEnabled: true,
        // Required by Electron so Chromium streams `<video>` byte-range
        // responses incrementally instead of buffering the whole payload.
        stream: true,
      },
    },
  ]);
}

/**
 * Stream a media file, honoring `Range`. `net.fetch` on a `file://` URL does
 * not answer range requests, so media is read here instead: the range is
 * parsed against the real size and only the requested slice is streamed, which
 * is what lets a media element reach a trailing `moov` atom and seek.
 */
export async function serveMediaWithRange(
  absolutePath: string,
  ext: string,
  rangeHeader: string | null,
  method = "GET",
): Promise<Response> {
  const contentType = MEDIA_CONTENT_TYPES[ext] ?? "application/octet-stream";

  const { size } = await stat(absolutePath);
  const range = parseRangeHeader(rangeHeader, size);

  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: {
        "Content-Range": `bytes */${size}`,
        "Accept-Ranges": "bytes",
      },
    });
  }

  if (size === 0 || method.toUpperCase() === "HEAD") {
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": range ? String(range.end - range.start + 1) : String(size),
    };
    if (range) {
      headers["Content-Range"] = `bytes ${range.start}-${range.end}/${size}`;
    }
    return new Response(null, {
      status: range ? 206 : 200,
      headers,
    });
  }

  const { start, end } = range ?? { start: 0, end: Math.max(0, size - 1) };
  const rs = createReadStream(absolutePath, { start, end });
  let closed = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      rs.on("data", (chunk: Buffer | string) => {
        if (closed) return;
        try {
          controller.enqueue(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            rs.pause();
          }
        } catch {
          closed = true;
          rs.destroy();
        }
      });
      rs.on("end", () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // Stream already closed/cancelled.
        }
      });
      rs.on("error", (err) => {
        if (closed) return;
        closed = true;
        try {
          controller.error(err);
        } catch {
          // Stream already closed/cancelled.
        }
      });
    },
    pull() {
      if (!closed && rs.isPaused()) {
        rs.resume();
      }
    },
    cancel() {
      closed = true;
      rs.destroy();
    },
  });

  if (!range) {
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(size),
        // Advertised even on the full response so the media element knows it
        // may seek at all -- without it Chromium will not issue a range request.
        "Accept-Ranges": "bytes",
      },
    });
  }

  return new Response(body, {
    status: 206,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(end - start + 1),
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Accept-Ranges": "bytes",
    },
  });
}

async function resolveSavedImage(decoded: string): Promise<string | null | "not-found"> {
  if (!savedImageRoots.size || !isAbsolute(decoded) || !IMAGE_EXTENSIONS.has(extname(decoded).toLowerCase())) return null;
  // AttachmentService writes saved/<session>/<file>. Only touch the matching drive.
  const saved = dirname(dirname(normalizeNimAssetKey(decoded)));
  const base = savedImageRoots.get(saved);
  if (!base) return null;
  const file = validateNimAssetPath(decoded, [saved]);
  if (!file) return null;
  try {
    const expected = resolve(await realpath(base), relative(base, file));
    const real = await realpath(file);
    return normalizeNimAssetKey(real) === normalizeNimAssetKey(expected) ? real : null;
  } catch {
    return "not-found";
  }
}

/**
 * Decide whether a decoded `nim-asset://` path may be served. Returns the
 * realpath to serve, `null` when forbidden, or `"not-found"` when the file
 * does not exist. Authorization is checked against the realpath, so a symlink
 * cannot point an allowed path outside the allowed roots.
 */
export async function resolveAuthorizedNimAssetPath(
  decoded: string,
): Promise<string | null | "not-found"> {
  const resolved = validateNimAssetPath(decoded, allowedRoots, allowedAssetFiles);
  if (!resolved) return resolveSavedImage(decoded);

  // realpath throws if the file does not exist.
  let real: string;
  try {
    real = await realpath(resolved);
  } catch {
    return "not-found";
  }

  const ext = extname(real).toLowerCase();
  if (!SERVABLE_EXTENSIONS.has(ext)) return null;

  if (allowedAssetFiles.has(normalizeNimAssetKey(real))) return real;
  for (const root of allowedRoots) {
    const rootResolved = await realpath(root).catch(() => resolve(root));
    if (isPathInsideNimAssetRoot(real, rootResolved)) return real;
  }
  return null;
}

/** Wire up the handler once after `app.whenReady`. */
export function registerNimAssetProtocolHandler(): void {
  // Auto-allow chat-attachments (the renderer's AttachmentPreview component
  // points at files under here).
  const userData = app.getPath("userData");
  addNimAssetRoot(`${userData}${sep}chat-attachments`);

  protocol.handle(NIM_ASSET_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);

      if (url.host !== NIM_ASSET_HOST) {
        return new Response("Not found", { status: 404 });
      }

      // url.pathname starts with "/<encoded>"; trim the leading slash.
      const encoded = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
      if (!encoded) {
        return new Response("Bad request", { status: 400 });
      }

      let decoded: string;
      try {
        decoded = Buffer.from(encoded, "base64url").toString("utf8");
      } catch {
        return new Response("Bad request", { status: 400 });
      }

      const authorized = await resolveAuthorizedNimAssetPath(decoded);
      if (authorized === "not-found") {
        return new Response("Not found", { status: 404 });
      }
      if (!authorized) {
        return new Response("Forbidden", { status: 403 });
      }
      const real = authorized;
      const ext = extname(real).toLowerCase();

      if (MEDIA_EXTENSIONS.has(ext)) {
        return serveMediaWithRange(real, ext, request.headers.get("range"), request.method);
      }

      // Hand the read off to net.fetch on the file:// URL. This streams the
      // file with the right content-type and avoids reading into a Buffer.
      return net.fetch(pathToFileURL(real).toString());
    } catch (err) {
      console.error("[nim-asset] handler error:", err);
      return new Response("Internal error", { status: 500 });
    }
  });
}
