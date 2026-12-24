/**
 * Parsers for the Antigravity CLI's account probes: `agy usage --json`
 * (quota) and `agy login --status` (sign-in). Pure, so they are unit-tested
 * against captured agy output; the runner lives on `GeminiCodingAgentProvider`.
 *
 * Shapes observed on agy 1.5.31:
 *   - `agy usage --json` prints one JSON object whose quota is under
 *     `command.data.groups[]`, each `{name, description, buckets[]}`, each
 *     bucket `{id, name, description?, window, remaining_fraction, reset_time?}`.
 *   - `agy login --status` exits 0 printing `Signed in as <email> (...)`, and
 *     exits 1 when signed out.
 */

export interface AgyQuotaBucket { id: string; name: string; window: string; remainingFraction: number; resetTime?: string; description?: string }
export interface AgyQuotaGroup { name: string; description?: string; buckets: AgyQuotaBucket[] }
export interface AgyUsageSnapshot { groups: AgyQuotaGroup[]; fetchedAt: number }
export interface AgyLoginStatus { signedIn: boolean; email?: string }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function parseBucket(value: unknown): AgyQuotaBucket | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  const id = optionalString(raw.id);
  const fraction = raw.remaining_fraction;
  if (!id || typeof fraction !== 'number' || !Number.isFinite(fraction)) return undefined;
  const bucket: AgyQuotaBucket = {
    id,
    name: optionalString(raw.name) ?? id,
    window: optionalString(raw.window) ?? '',
    remainingFraction: Math.min(1, Math.max(0, fraction)),
  };
  const resetTime = optionalString(raw.reset_time);
  if (resetTime) bucket.resetTime = resetTime;
  const description = optionalString(raw.description);
  if (description) bucket.description = description;
  return bucket;
}

/**
 * The quota groups in `agy usage --json` output, or null when the output is
 * not that shape. A group with no readable bucket is dropped; a snapshot with
 * no groups is still a snapshot (the account reports no quota).
 */
export function parseAgyUsageJson(stdout: string, now: number = Date.now()): AgyUsageSnapshot | null {
  // agy may print a banner line before the object; parse from the first brace.
  const start = stdout.indexOf('{');
  if (start < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(start));
  } catch {
    return null;
  }
  const groupsRaw = asRecord(asRecord(asRecord(parsed)?.command)?.data)?.groups;
  if (!Array.isArray(groupsRaw)) return null;
  const groups: AgyQuotaGroup[] = [];
  for (const entry of groupsRaw) {
    const raw = asRecord(entry);
    const name = optionalString(raw?.name);
    if (!raw || !name) continue;
    const buckets = (Array.isArray(raw.buckets) ? raw.buckets : [])
      .map(parseBucket)
      .filter((bucket): bucket is AgyQuotaBucket => !!bucket);
    if (!buckets.length) continue;
    const group: AgyQuotaGroup = { name, buckets };
    const description = optionalString(raw.description);
    if (description) group.description = description;
    groups.push(group);
  }
  return { groups, fetchedAt: now };
}

/** Sign-in state from `agy login --status`: exit 0 is signed in, anything else is not. */
export function parseAgyLoginStatus(stdout: string, exitCode: number): AgyLoginStatus {
  if (exitCode !== 0) return { signedIn: false };
  const email = /Signed in as\s+(\S+@\S+?)(?=[\s.(]*(?:\(|$))/m.exec(stdout)?.[1];
  return email ? { signedIn: true, email } : { signedIn: true };
}
