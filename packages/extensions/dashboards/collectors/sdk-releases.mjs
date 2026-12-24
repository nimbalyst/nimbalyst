#!/usr/bin/env node
// Compares the SDK versions a pnpm lockfile resolves with each package's
// stable release on the npm registry (`npm view`). Read-only.
//
//   node sdk-releases.mjs --lockfile pnpm-lock.yaml --package @anthropic-ai/claude-agent-sdk --out reports/sdk-releases.json
//
// Rows (kind: fields):
//   source:  target                                   lockfile:<file name>
//   package: name, locked, lockedVersions, lockedPublishedAt, stable,
//            stablePublishedAt, behind, status, notesUrl
//   gap:     part                                     npm:<name> when the registry could not be read
//
// `stable` is the `latest` dist-tag. `behind` counts stable (non-prerelease)
// versions newer than the locked one, up to `stable`. `status` is current,
// behind, ahead, not_locked or unknown. Like channels only: a prerelease
// never counts as an available upgrade.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { buildReport, iso, isoOrNull, isMain, main, nowFrom, row, runJson, safeUrl } from './lib/report.mjs';

const USAGE = `Usage: node sdk-releases.mjs --lockfile pnpm-lock.yaml --package NAME [--package NAME ...] --out FILE

  --lockfile FILE   pnpm lockfile to read (required)
  --package NAME    npm package to compare (required, repeatable)
  --out FILE        report path, written atomically; - for stdout (required)
  --npm COMMAND     npm executable (default npm)
  --now ISO         collection time, for reproducible runs`;

const SPEC = {
  lockfile: { required: true },
  package: { required: true, multiple: true },
  out: { required: true },
  npm: { default: 'npm' },
  now: {},
};

const FIELDS = ['name', 'locked', 'lockedVersions', 'lockedPublishedAt', 'stable', 'stablePublishedAt', 'behind', 'status', 'notesUrl'];

export const ROW_FIELDS = { source: ['target'], package: FIELDS, gap: ['part'] };

export function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(String(version));
  return match ? { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] || null } : null;
}

export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  for (let i = 0; i < 3; i++) if (x.parts[i] !== y.parts[i]) return x.parts[i] - y.parts[i];
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** Resolved versions per package from the `packages:` and `snapshots:` keys of a pnpm v6-v9 lockfile. */
export function lockedVersions(text) {
  const versions = new Map();
  let section = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) section = line.replace(/:.*$/, '');
    if (section !== 'packages' && section !== 'snapshots') continue;
    const match = /^ {2}'?\/?((?:@[^/@'\s]+\/)?[^/@'\s]+)@(\d+\.\d+\.\d+[^('":\s]*)/.exec(line);
    if (!match) continue;
    const [, name, version] = match;
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(version);
  }
  return versions;
}

function releasesUrl(repository) {
  const raw = typeof repository === 'string' ? repository : repository?.url;
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^git\+/, '').replace(/\.git$/, '');
  const url = safeUrl(cleaned, ['github.com']);
  if (!url) return null;
  const parts = new URL(url).pathname.split('/').filter(Boolean);
  return parts.length >= 2 ? `https://github.com/${parts[0]}/${parts[1]}/releases` : null;
}

async function collect(options) {
  const now = nowFrom(options.now);
  const locked = lockedVersions(readFileSync(options.lockfile, 'utf8'));
  const rows = [row('source', { target: `lockfile:${basename(options.lockfile)}` }, ['target'])];
  const gaps = [];
  for (const name of options.package) {
    if (!/^(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/.test(name)) throw new Error(`not an npm package name: ${name}`);
    const resolved = [...(locked.get(name) || [])].filter((v) => parseSemver(v)).sort(compareSemver);
    const current = resolved.length ? resolved[resolved.length - 1] : null;
    let meta = null;
    try {
      meta = await runJson(options.npm, ['view', name, 'dist-tags', 'time', 'repository.url', '--json']);
    } catch {
      gaps.push(`npm:${name}`);
    }
    const stable = meta?.['dist-tags']?.latest;
    const time = meta?.time || {};
    const known = typeof stable === 'string' && parseSemver(stable) && !parseSemver(stable).pre;
    let behind = null;
    let status = 'unknown';
    if (known && current) {
      behind = Object.keys(time).filter((v) => {
        const parsed = parseSemver(v);
        return parsed && !parsed.pre && compareSemver(v, current) > 0 && compareSemver(v, stable) <= 0;
      }).length;
      const order = compareSemver(current, stable);
      status = order === 0 ? 'current' : order < 0 ? 'behind' : 'ahead';
    } else if (known && !current) {
      status = 'not_locked';
    }
    rows.push(row('package', {
      name,
      locked: current,
      lockedVersions: resolved.join(', ') || null,
      lockedPublishedAt: current ? isoOrNull(time[current]) : null,
      stable: known ? stable : null,
      stablePublishedAt: known ? isoOrNull(time[stable]) : null,
      behind,
      status,
      notesUrl: meta ? releasesUrl(meta['repository.url'] ?? meta.repository) : null,
    }, FIELDS));
  }
  for (const part of gaps) rows.push(row('gap', { part }, ['part']));
  return buildReport({ sourceTime: iso(now), complete: gaps.length === 0, rows });
}

if (isMain(import.meta.url)) main(SPEC, collect, USAGE);
