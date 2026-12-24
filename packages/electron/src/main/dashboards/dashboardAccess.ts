/**
 * Pure rules for what a dashboard page may receive. A page names a source by
 * alias only; the host resolves it to a report the user chose in trusted UI,
 * and delivers a bounded copy of the fields the user approved. Paths, report
 * identities and detailed errors never reach the page.
 */

/** The report shape a local collector writes (see the Effort 11 contract). */
export interface DashboardReport {
  sourceTime: string;
  complete: boolean;
  rows: Array<Record<string, DashboardScalar>>;
}

export type DashboardScalar = string | number | boolean | null;

export type DashboardSnapshot =
  | {
    status: 'ok';
    sourceTime: string;
    complete: boolean;
    rows: Array<Record<string, DashboardScalar>>;
    stale?: boolean;
    previousVisit?: string;
  }
  | { status: 'unavailable' };

export const DASHBOARD_UNAVAILABLE: DashboardSnapshot = Object.freeze({ status: 'unavailable' }) as DashboardSnapshot;

export const DASHBOARD_LIMITS = {
  reportBytes: 4 * 1024 * 1024,
  rows: 10_000,
  fieldsPerRow: 64,
  fieldNames: 128,
  stringLength: 8_192,
  aliasesPerView: 16,
  targetLength: 256,
} as const;

const ALIAS = /^[a-z][a-z0-9_-]{0,31}$/;
const FIELD = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

export function isDashboardAlias(value: unknown): value is string {
  return typeof value === 'string' && ALIAS.test(value) && !RESERVED.has(value);
}

export function isDashboardFieldName(value: unknown): value is string {
  return typeof value === 'string' && FIELD.test(value) && !RESERVED.has(value);
}

/** Suggested read intervals for the example aliases; any other alias uses 15 minutes. */
const INTERVALS: Record<string, number> = {
  reviews: 15 * 60_000,
  work: 5 * 60_000,
  adoption: 60 * 60_000,
  releases: 24 * 60 * 60_000,
  news: 24 * 60 * 60_000,
};

export function intervalForAlias(alias: string): number {
  return INTERVALS[alias] ?? 15 * 60_000;
}

function isScalar(value: unknown): value is DashboardScalar {
  return value === null || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))
    || (typeof value === 'string' && value.length <= DASHBOARD_LIMITS.stringLength);
}

/**
 * Validate an untrusted parsed report. Returns the report or a reason for the
 * host toolbar. The extension backend validates too; main checks again because
 * it is the side that delivers to the page.
 */
export function validateDashboardReport(value: unknown): { report: DashboardReport } | { error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'The report is not a JSON object.' };
  const { sourceTime, complete, rows } = value as Record<string, unknown>;
  if (typeof sourceTime !== 'string' || sourceTime.length > 64 || !Number.isFinite(Date.parse(sourceTime))) {
    return { error: 'The report has no valid sourceTime.' };
  }
  if (typeof complete !== 'boolean') return { error: 'The report has no complete flag.' };
  if (!Array.isArray(rows)) return { error: 'The report has no rows array.' };
  if (rows.length > DASHBOARD_LIMITS.rows) return { error: `The report has more than ${DASHBOARD_LIMITS.rows} rows.` };
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: `Row ${index + 1} is not an object.` };
    const entries = Object.entries(row);
    if (entries.length > DASHBOARD_LIMITS.fieldsPerRow) return { error: `Row ${index + 1} has too many fields.` };
    for (const [name, field] of entries) {
      if (!isDashboardFieldName(name)) return { error: `Row ${index + 1} has an invalid field name.` };
      if (!isScalar(field)) return { error: `Field "${name}" in row ${index + 1} is not a short string, number, boolean or null.` };
    }
  }
  return { report: { sourceTime, complete, rows: rows as DashboardReport['rows'] } };
}

/** Field names in order of first appearance, for the access review. */
export function reportFieldNames(report: DashboardReport): string[] {
  const names = new Set<string>();
  for (const row of report.rows) {
    for (const name of Object.keys(row)) {
      if (names.size >= DASHBOARD_LIMITS.fieldNames) return [...names];
      if (isDashboardFieldName(name)) names.add(name);
    }
  }
  return [...names];
}

/** A fresh copy holding only approved fields. A report never widens access. */
export function shapeSnapshot(
  report: DashboardReport,
  fields: readonly string[],
  meta: { stale?: boolean; previousVisit?: string } = {},
): Extract<DashboardSnapshot, { status: 'ok' }> {
  const allowed = new Set(fields);
  const rows = report.rows.map(row => {
    const copy: Record<string, DashboardScalar> = {};
    for (const name of allowed) {
      if (!Object.prototype.hasOwnProperty.call(row, name)) continue;
      const value = row[name];
      if (isScalar(value)) copy[name] = value;
    }
    return copy;
  });
  return {
    status: 'ok',
    sourceTime: report.sourceTime,
    complete: report.complete,
    rows,
    ...(meta.stale ? { stale: true } : {}),
    ...(meta.previousVisit ? { previousVisit: meta.previousVisit } : {}),
  };
}

/**
 * A bundled collector declares what it reads in one reserved row,
 * `{"kind":"source","target":"github.com/example/demo"}`. The label comes from
 * the file, so it cannot prove where the data came from; it only lets the user
 * see what a report claims to be and lets the host notice when that claim
 * changes. A report with no such row is a plain local file (`target: null`).
 * The row is removed before field review and never reaches the page.
 */
/**
 * Split off the reserved source row from a parsed, not yet validated report. The
 * identity is judged first, so a malformed identity (a nested or oversized target,
 * an extra field of any type, more than one row) is an identity error rather than
 * an ordinary invalid report. Returns the envelope with the row removed for general
 * validation, or null when the envelope has no rows array to look in.
 */
export function classifyReportSource(value: unknown): { target: string | null; rest: unknown; known: boolean } | { identityError: string } {
  // No rows array: the envelope says nothing about identity (`known: false`).
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { target: null, rest: value, known: false };
  const rows = (value as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) return { target: null, rest: value, known: false };
  const isSource = (row: unknown) => !!row && typeof row === 'object' && !Array.isArray(row) && (row as { kind?: unknown }).kind === 'source';
  const sources = rows.filter(isSource) as Array<Record<string, unknown>>;
  const rest = { ...(value as object), rows: rows.filter(row => !isSource(row)) };
  if (!sources.length) return { target: null, rest, known: true };
  if (sources.length > 1) return { identityError: 'The report declares more than one source.' };
  const [row] = sources;
  const target = row.target;
  const valid = Object.keys(row).every(name => name === 'kind' || name === 'target')
    && typeof target === 'string' && target.trim().length > 0 && target.length <= DASHBOARD_LIMITS.targetLength
    && !/[\u0000-\u001f\u007f]/.test(target);
  if (!valid) return { identityError: 'The report has a malformed source row.' };
  return { target, rest, known: true };
}

export function describeTarget(target: string | null): string {
  return target === null ? 'no declared source' : `"${target}"`;
}
