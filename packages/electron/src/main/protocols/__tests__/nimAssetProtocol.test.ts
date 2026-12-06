import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve, sep } from "path";
import {
  addNimAssetFile,
  addNimAssetRoot,
  clearNimAssetFiles,
  clearNimAssetRoots,
  encodeNimAssetUrl,
  resolveAuthorizedNimAssetPath,
  normalizeNimAssetRequestedPath,
  parseRangeHeader,
  serveMediaWithRange,
  validateNimAssetPath,
  NIM_ASSET_SCHEME,
  NIM_ASSET_HOST,
} from "../nimAssetProtocol";

const ROOT = `${sep}tmp${sep}allowed-root`;
const OTHER = `${sep}tmp${sep}allowed-other`;

describe("nimAssetProtocol", () => {
  describe("encodeNimAssetUrl", () => {
    it("produces a parseable nim-asset URL with base64url-encoded path", () => {
      const url = encodeNimAssetUrl(`${ROOT}/foo/bar baz.png`);
      expect(url).toMatch(new RegExp(`^${NIM_ASSET_SCHEME}://${NIM_ASSET_HOST}/[A-Za-z0-9_-]+$`));

      // round-trip: decode the base64url back and confirm we got the path
      const encoded = url.replace(`${NIM_ASSET_SCHEME}://${NIM_ASSET_HOST}/`, "");
      const decoded = Buffer.from(encoded, "base64url").toString("utf8");
      expect(decoded).toBe(`${ROOT}/foo/bar baz.png`);
    });

    it("does not introduce slashes in the encoded segment", () => {
      const url = encodeNimAssetUrl(`${ROOT}/deeply/nested/dir/image.jpg`);
      const encoded = url.replace(`${NIM_ASSET_SCHEME}://${NIM_ASSET_HOST}/`, "");
      expect(encoded).not.toContain("/");
    });
  });

  describe("validateNimAssetPath", () => {
    const roots = [ROOT, OTHER];

    it("accepts a PNG inside the first allowlisted root", () => {
      expect(validateNimAssetPath(`${ROOT}/img.png`, roots)).toBe(resolve(`${ROOT}/img.png`));
    });

    it("accepts a JPG inside another allowlisted root", () => {
      expect(validateNimAssetPath(`${OTHER}/sub/x.jpg`, roots)).toBe(resolve(`${OTHER}/sub/x.jpg`));
    });

    it("accepts each image extension in the allowlist", () => {
      for (const ext of [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]) {
        expect(validateNimAssetPath(`${ROOT}/x${ext}`, roots)).toBe(resolve(`${ROOT}/x${ext}`));
      }
    });

    it("rejects when no roots are configured", () => {
      expect(validateNimAssetPath(`${ROOT}/img.png`, [])).toBeNull();
    });

    it("rejects a path outside every allowlisted root", () => {
      expect(validateNimAssetPath(`${sep}etc${sep}passwd.png`, roots)).toBeNull();
    });

    it("rejects a path that uses .. to traverse out of an allowlisted root", () => {
      expect(validateNimAssetPath(`${ROOT}/../etc/passwd.png`, roots)).toBeNull();
    });

    it("rejects .. traversal expressed with backslash separators", () => {
      // Defense must hold regardless of which separator the caller uses,
      // because on Windows the renderer emits backslash-separated paths.
      // The earlier `normalize() === input` guard happened to catch this
      // on POSIX but is gone; this test pins the explicit `..` segment
      // check that replaced it.
      expect(validateNimAssetPath(`${ROOT}\\..\\etc\\passwd.png`, roots)).toBeNull();
    });

    it("rejects null-byte injection", () => {
      expect(validateNimAssetPath(`${ROOT}/img.png\0.txt`, roots)).toBeNull();
    });

    it("rejects an empty string", () => {
      expect(validateNimAssetPath("", roots)).toBeNull();
    });

    it("rejects a non-image file extension (markdown)", () => {
      expect(validateNimAssetPath(`${ROOT}/README.md`, roots)).toBeNull();
    });

    it("rejects a non-image file extension (text)", () => {
      expect(validateNimAssetPath(`${ROOT}/secret.txt`, roots)).toBeNull();
    });

    it("rejects an extensionless file", () => {
      expect(validateNimAssetPath(`${ROOT}/Makefile`, roots)).toBeNull();
    });

    it("normalizes the file extension comparison case-insensitively", () => {
      expect(validateNimAssetPath(`${ROOT}/IMG.PNG`, roots)).toBe(resolve(`${ROOT}/IMG.PNG`));
    });

    it("requires the root prefix match to be a directory boundary, not a substring prefix", () => {
      // The path-prefix check must use a separator boundary so that
      // /tmp/allowed-root-evil does not match /tmp/allowed-root.
      const evil = `${ROOT}-evil${sep}img.png`;
      expect(validateNimAssetPath(evil, roots)).toBeNull();
    });

    it("accepts the root itself if the root is the file (edge case, won't happen in practice)", () => {
      // Documenting current behavior: if requestedAbsPath === root and the
      // root has an image extension, it passes. Realistic roots are
      // directories so this never triggers in production.
      expect(validateNimAssetPath(`${ROOT}.png`, [`${ROOT}.png`])).toBe(resolve(`${ROOT}.png`));
    });

    it("serves .mp4 and additional video formats, but still rejects other binaries", () => {
      for (const ext of [".mp4", ".webm", ".mov", ".m4v", ".ogv"]) {
        expect(validateNimAssetPath(`${ROOT}/clip${ext}`, [ROOT])).toBe(resolve(`${ROOT}/clip${ext}`));
      }
      expect(validateNimAssetPath(`${ROOT}/archive.zip`, [ROOT])).toBeNull();
      expect(validateNimAssetPath(`${ROOT}/secrets.env`, [ROOT])).toBeNull();
    });

    it("accepts explicitly allowlisted external image/video files while keeping other external paths blocked", () => {
      const externalClip = `${sep}external${sep}renders${sep}demo.mp4`;
      const externalImage = `${sep}external${sep}renders${sep}thumb.png`;
      const otherExternal = `${sep}external${sep}renders${sep}other.png`;
      const allowedFiles = [externalClip, externalImage];

      expect(validateNimAssetPath(externalClip, [ROOT], allowedFiles)).toBe(resolve(externalClip));
      expect(validateNimAssetPath(externalImage, [ROOT], allowedFiles)).toBe(resolve(externalImage));
      expect(validateNimAssetPath(otherExternal, [ROOT], allowedFiles)).toBeNull();
      expect(validateNimAssetPath(`${sep}external${sep}renders${sep}secret.txt`, [ROOT], [`${sep}external${sep}renders${sep}secret.txt`])).toBeNull();
    });

    it("compares roots case-insensitively on win32", () => {
      const upperCandidate = `${ROOT.toUpperCase()}${sep}img.png`;
      expect(validateNimAssetPath(upperCandidate, [ROOT], undefined, "win32")).toBe(resolve(upperCandidate));
    });

    it("normalizes leading-slash Windows drive paths on win32 only", () => {
      expect(normalizeNimAssetRequestedPath("/C:/Users/me/demo.mp4", "win32")).toBe("C:/Users/me/demo.mp4");
      expect(normalizeNimAssetRequestedPath("///D:\\Media\\clip.webm", "win32")).toBe("D:\\Media\\clip.webm");
      expect(normalizeNimAssetRequestedPath("/C:/Users/me/demo.mp4", "darwin")).toBe("/C:/Users/me/demo.mp4");
    });
  });

  describe("parseRangeHeader", () => {
    const SIZE = 1000;

    it("declines when there is no single byte range to honor", () => {
      // Each of these must fall through to a normal 200, not a 206.
      expect(parseRangeHeader(null, SIZE)).toBeNull();
      expect(parseRangeHeader("", SIZE)).toBeNull();
      expect(parseRangeHeader("items=0-99", SIZE)).toBeNull();
      expect(parseRangeHeader("bytes=abc", SIZE)).toBeNull();
      expect(parseRangeHeader("bytes=-", SIZE)).toBeNull();
      // Multi-range needs a multipart body we do not produce.
      expect(parseRangeHeader("bytes=0-9,20-29", SIZE)).toBeNull();
    });

    it("parses an explicit range and clamps the end to the last byte", () => {
      expect(parseRangeHeader("bytes=0-99", SIZE)).toEqual({ start: 0, end: 99 });
      expect(parseRangeHeader("bytes=500-499999", SIZE)).toEqual({ start: 500, end: 999 });
    });

    it("treats an open-ended range as running to the end of the file", () => {
      // Chromium's media loader opens with exactly this.
      expect(parseRangeHeader("bytes=0-", SIZE)).toEqual({ start: 0, end: 999 });
      expect(parseRangeHeader("bytes=900-", SIZE)).toEqual({ start: 900, end: 999 });
    });

    it("reads a suffix range from the end of the file", () => {
      // This is the request that reaches a trailing mp4 `moov` atom; getting it
      // wrong is the difference between a video opening and failing outright.
      expect(parseRangeHeader("bytes=-100", SIZE)).toEqual({ start: 900, end: 999 });
      // A suffix longer than the file is the whole file, not a negative start.
      expect(parseRangeHeader("bytes=-5000", SIZE)).toEqual({ start: 0, end: 999 });
    });

    it("reports unsatisfiable rather than falling back to a 200", () => {
      // A 200 here reads to the media element as a redelivered stream and
      // makes it mis-seek, so these must stay distinguishable from `null`.
      expect(parseRangeHeader("bytes=1000-", SIZE)).toBe("unsatisfiable");
      expect(parseRangeHeader("bytes=1500-1600", SIZE)).toBe("unsatisfiable");
      expect(parseRangeHeader("bytes=-0", SIZE)).toBe("unsatisfiable");
      expect(parseRangeHeader("bytes=0-", 0)).toBe("unsatisfiable");
    });
  });

  describe("serveMediaWithRange", () => {
    it("streams byte ranges, handles HEAD and 0-byte files, and cancels cleanly", async () => {
      const dir = mkdtempSync(join(tmpdir(), "nim-asset-media-"));
      try {
        const videoPath = join(dir, "sample.webm");
        const payload = Buffer.from("0123456789abcdef");
        writeFileSync(videoPath, payload);

        const partial = await serveMediaWithRange(videoPath, ".webm", "bytes=4-9", "GET");
        expect(partial.status).toBe(206);
        expect(partial.headers.get("Content-Type")).toBe("video/webm");
        expect(partial.headers.get("Content-Range")).toBe("bytes 4-9/16");
        expect(partial.headers.get("Content-Length")).toBe("6");
        expect(await partial.text()).toBe("456789");

        const head = await serveMediaWithRange(videoPath, ".webm", null, "HEAD");
        expect(head.status).toBe(200);
        expect(head.headers.get("Content-Length")).toBe("16");
        expect(head.body).toBeNull();

        const full = await serveMediaWithRange(videoPath, ".webm", null, "GET");
        expect(full.status).toBe(200);
        await full.body?.cancel();

        const emptyPath = join(dir, "empty.mp4");
        writeFileSync(emptyPath, Buffer.alloc(0));
        const emptyResp = await serveMediaWithRange(emptyPath, ".mp4", null, "GET");
        expect(emptyResp.status).toBe(200);
        expect(emptyResp.headers.get("Content-Length")).toBe("0");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("resolveAuthorizedNimAssetPath", () => {
    it("authorizes an opened file by its real target, so retargeting it with a symlink cannot reach outside files", async () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "nim-asset-auth-")));
      try {
        const workspace = join(base, "workspace");
        const outside = join(base, "outside");
        const opened = join(base, "opened");
        for (const d of [workspace, outside, opened]) mkdirSync(d);
        clearNimAssetFiles();
        clearNimAssetRoots();
        addNimAssetRoot(workspace);

        // A file opened from outside the workspace is served.
        const preview = join(opened, "preview.png");
        writeFileSync(preview, "png");
        addNimAssetFile(preview);
        expect(await resolveAuthorizedNimAssetPath(preview)).toBe(preview);

        // Swapped for a symlink to another outside file: the opened path no longer authorizes it.
        const secret = join(outside, "private.png");
        writeFileSync(secret, "secret");
        unlinkSync(preview);
        symlinkSync(secret, preview);
        expect(await resolveAuthorizedNimAssetPath(preview)).toBeNull();

        // An opened symlink is authorized for the target it pointed at when opened.
        const linkTarget = join(outside, "clip.mp4");
        writeFileSync(linkTarget, "mp4");
        const link = join(opened, "clip.mp4");
        symlinkSync(linkTarget, link);
        addNimAssetFile(link);
        expect(await resolveAuthorizedNimAssetPath(link)).toBe(linkTarget);
      } finally {
        clearNimAssetFiles();
        clearNimAssetRoots();
        rmSync(base, { recursive: true, force: true });
      }
    });
  });
});
