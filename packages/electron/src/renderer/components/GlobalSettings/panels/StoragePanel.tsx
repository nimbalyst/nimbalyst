/**
 * Settings > Storage: prompt image cleanup (automatic policy and a one-time
 * preview/confirm run), backup copies kept, and opt-in compaction.
 *
 * Unsupported backends answer `{ success: false, unsupported: true }` or have
 * no handler at all (PGLite); both render as a limit, not an error.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { requestConfirmation } from '../../../dialogs/requestConfirmation';
import { formatBytes, formatDuration } from './database/dbFormat';

type RetentionDays = 0 | 30 | 90 | 180;

interface MaintenanceSettings {
  backupCopiesKept: number;
  backupIntervalHours?: number;
  promptImageRetentionDays?: number;
}

interface ImagePreview {
  previewId: string;
  retentionDays: number;
  /** Distinct pictures (same bytes = one picture) within this preview's scope. */
  imageCount: number;
  /** Stored copies of image bytes; one picture can be saved several times. */
  payloadCopies?: number;
  /** Bytes across all copies. */
  payloadBytes: number;
}

interface ImageRunResult {
  imageCount: number;
  payloadCopies?: number;
  payloadBytes: number;
  preview: ImagePreview;
}

interface VacuumResult {
  durationMs: number;
  freelistPagesBefore: number;
  /** Logical size change: page count before and after, times page size. */
  bytesReclaimed: number;
  /** Measured change in database file + WAL size on disk; null when not measured. Negative means it grew. */
  diskBytesReclaimed?: number | null;
  /** True: the post-VACUUM checkpoint could not finish; false: it did; null/absent: unknown. */
  walCheckpointPending?: boolean | null;
}

/** Normalized outcome of one invoke. */
type IpcOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'unsupported'; message: string }
  | { kind: 'error'; message: string };

const POLICY_CHOICES: { value: RetentionDays; label: string }[] = [
  { value: 0, label: 'Forever' },
  { value: 30, label: '30 days' },
  { value: 90, label: '90 days' },
  { value: 180, label: '180 days' },
];

const CLEANUP_CHOICES: RetentionDays[] = [30, 90, 180];
const COPIES_CHOICES = [1, 2, 3];

const UNSUPPORTED_MESSAGE = 'Not available on this install’s database.';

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
async function callIpc<T>(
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

function pluralImages(n: number): string {
  return `${n.toLocaleString()} ${n === 1 ? 'image' : 'images'}`;
}

function optionalCount(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** "3 images (5 saved copies)", or just "3 images" when copies equal images or are unknown. */
function describeImages(imageCount: number, payloadCopies: number | undefined): string {
  if (payloadCopies === undefined || payloadCopies === imageCount) return pluralImages(imageCount);
  return `${pluralImages(imageCount)} (${payloadCopies.toLocaleString()} saved ${payloadCopies === 1 ? 'copy' : 'copies'})`;
}

function policyLabel(days: number): string {
  return POLICY_CHOICES.find((c) => c.value === days)?.label ?? `${days} days`;
}

const WAL_UNKNOWN =
  'The files on disk catch up when SQLite next merges its write-ahead log, at the latest when Nimbalyst quits.';
const WAL_PENDING =
  'The write-ahead log could not be fully merged yet because another read was in progress; more space returns at the next merge, at the latest when Nimbalyst quits.';
const WAL_DONE = 'The write-ahead log was fully merged, so this is the final size.';

function describeCompaction(r: VacuumResult): string {
  const inside = r.bytesReclaimed > 0
    ? `Inside the database, ${formatBytes(r.bytesReclaimed)} of free space was removed (page count before and after).`
    : 'The database had no free space to remove (page count before and after).';
  const took = `Took ${formatDuration(r.durationMs)}.`;
  const wal = r.walCheckpointPending === true ? WAL_PENDING : r.walCheckpointPending === false ? WAL_DONE : WAL_UNKNOWN;
  const disk = r.diskBytesReclaimed;
  let diskText: string;
  if (typeof disk !== 'number' || !Number.isFinite(disk)) {
    diskText = 'Disk usage was not measured.';
  } else if (disk > 0) {
    diskText = `On disk, the database and its write-ahead log now take ${formatBytes(disk)} less.`;
  } else if (disk === 0) {
    diskText = 'On disk, the database and its write-ahead log take the same space as before.';
  } else {
    diskText = `On disk, the database and its write-ahead log take ${formatBytes(-disk)} more${r.walCheckpointPending === false ? '' : ' for now'}.`;
  }
  return `${inside} ${diskText} ${wal} ${took}`;
}

const selectClass =
  'text-sm bg-nim-primary border border-[var(--nim-border)] rounded px-2 py-1 text-[var(--nim-text)] disabled:opacity-50';
const buttonClass =
  'text-sm px-3 py-1 rounded border border-[var(--nim-border)] hover:bg-nim-hover disabled:opacity-50 disabled:cursor-not-allowed';
const sectionClass =
  'provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0';
const sectionTitleClass = 'provider-panel-section-title text-base font-semibold mb-2 text-[var(--nim-text)]';
const mutedClass = 'text-sm leading-relaxed text-[var(--nim-text-muted)]';

export function StoragePanel(): React.ReactElement {
  const [settings, setSettings] = useState<MaintenanceSettings | null>(null);
  const [settingsUnsupported, setSettingsUnsupported] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [savingSetting, setSavingSetting] = useState(false);

  const [cleanupDays, setCleanupDays] = useState<RetentionDays>(90);
  const [preview, setPreview] = useState<ImagePreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<ImageRunResult | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [cleanupUnsupported, setCleanupUnsupported] = useState<string | null>(null);

  const [compacting, setCompacting] = useState(false);
  const [compactResult, setCompactResult] = useState<VacuumResult | null>(null);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactUnsupported, setCompactUnsupported] = useState<string | null>(null);

  // Bumped when cleanup inputs change; a late preview for old inputs is dropped.
  const previewGeneration = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    void (async () => {
      const out = await callIpc('database:maintenance:get', (res) => res.settings as MaintenanceSettings);
      if (!mounted.current) return;
      if (out.kind === 'ok') setSettings(out.value);
      else if (out.kind === 'unsupported') setSettingsUnsupported(out.message);
      else setSettingsError(out.message);
    })();
  }, []);

  const backupCopies = settings?.backupCopiesKept ?? 2;
  const policyDays = settings?.promptImageRetentionDays;
  const policySupported = typeof policyDays === 'number';

  const saveSettings = useCallback(async (patch: Partial<MaintenanceSettings>): Promise<boolean> => {
    setSavingSetting(true);
    setSettingsError(null);
    const out = await callIpc('database:maintenance:set', (res) => res.settings as MaintenanceSettings, patch);
    if (!mounted.current) return false;
    setSavingSetting(false);
    if (out.kind === 'ok') {
      setSettings(out.value);
      return true;
    }
    if (out.kind === 'unsupported') setSettingsUnsupported(out.message);
    else setSettingsError(`Could not save: ${out.message}`);
    return false;
  }, []);

  const onPolicyChange = async (next: RetentionDays) => {
    const current = policyDays ?? 0;
    if (next === current) return;
    // Enabling or shortening removes more data, so it needs consent.
    const removesMore = next !== 0 && (current === 0 || next < current);
    if (removesMore) {
      const ok = await requestConfirmation({
        title: `Remove prompt images after ${policyLabel(next)}?`,
        message:
          `Nimbalyst will regularly remove pictures saved inside prompts older than ${policyLabel(next)}. ` +
          'Your prompt text, the rest of the conversation, PDFs, and files in your projects are kept, and each removed picture leaves a marker in the transcript. ' +
          `Removed pictures stay in older database backups until those rotate out (${backupCopies} ${backupCopies === 1 ? 'copy' : 'copies'} kept).`,
        confirmLabel: 'Turn on cleanup',
        destructive: true,
      });
      if (!ok) return;
    }
    await saveSettings({ promptImageRetentionDays: next });
  };

  const onCleanupDaysChange = (days: RetentionDays) => {
    previewGeneration.current++;
    setCleanupDays(days);
    setPreview(null);
    setCleanupResult(null);
    setCleanupError(null);
  };

  const runPreview = async () => {
    const generation = ++previewGeneration.current;
    const days = cleanupDays;
    setPreviewing(true);
    setPreview(null);
    setCleanupResult(null);
    setCleanupError(null);
    const out = await callIpc(
      'database:promptImageRetention:preview',
      (res) => ({
        previewId: String(res.previewId ?? ''),
        retentionDays: days,
        imageCount: Number(res.imageCount ?? 0),
        payloadCopies: optionalCount(res.payloadCopies),
        payloadBytes: Number(res.payloadBytes ?? 0),
      }),
      { retentionDays: days },
    );
    if (!mounted.current || generation !== previewGeneration.current) return;
    setPreviewing(false);
    if (out.kind === 'ok') {
      if (!out.value.previewId && out.value.imageCount > 0) {
        setCleanupError('The estimate came back without an id, so it cannot be applied. Try again.');
        return;
      }
      setPreview(out.value);
    } else if (out.kind === 'unsupported') {
      setCleanupUnsupported(out.message);
    } else {
      setCleanupError(`Could not estimate: ${out.message}`);
    }
  };

  const runCleanup = async () => {
    if (!preview || preview.imageCount === 0) return;
    const target = preview;
    const generation = previewGeneration.current;
    const ok = await requestConfirmation({
      title: `Remove ${pluralImages(target.imageCount)}?`,
      message:
        `This removes ${describeImages(target.imageCount, target.payloadCopies)}, ${formatBytes(target.payloadBytes)} of image data, from prompts older than ${policyLabel(target.retentionDays)}. ` +
        'A verified backup is made first; if it cannot be, nothing is removed. ' +
        'Prompt text, PDFs, and files in your projects are kept, and each removed picture leaves a marker in the transcript. ' +
        `This cannot be undone from Nimbalyst. The pictures remain in older database backups until those rotate out (${backupCopies} ${backupCopies === 1 ? 'copy' : 'copies'} kept).`,
      confirmLabel: 'Remove images',
      destructive: true,
    });
    if (!ok || !mounted.current) return;
    // Inputs changed while the dialog was open.
    if (generation !== previewGeneration.current) return;

    setCleaning(true);
    setCleanupError(null);
    const out = await callIpc(
      'database:promptImageRetention:run',
      (res) => ({
        imageCount: Number(res.imageCount ?? 0),
        payloadCopies: optionalCount(res.payloadCopies),
        payloadBytes: Number(res.payloadBytes ?? 0),
        preview: target,
      }),
      { previewId: target.previewId },
    );
    if (!mounted.current) return;
    setCleaning(false);
    // A preview is single-use either way.
    setPreview(null);
    if (out.kind === 'ok') {
      setCleanupResult(out.value);
    } else if (out.kind === 'unsupported') {
      setCleanupUnsupported(out.message);
    } else {
      setCleanupError(`Nothing was removed: ${out.message}. Estimate again before removing.`);
    }
  };

  const runCompact = async () => {
    const ok = await requestConfirmation({
      title: 'Compact the database?',
      message:
        'Compaction rewrites the whole database file so freed space is returned to your disk. ' +
        'It needs free disk space about the size of the database while it runs, and Nimbalyst may pause until it finishes. Nothing is deleted.',
      confirmLabel: 'Compact',
    });
    if (!ok || !mounted.current) return;
    setCompacting(true);
    setCompactError(null);
    setCompactResult(null);
    const out = await callIpc('database:vacuum', (res) => res.result as VacuumResult);
    if (!mounted.current) return;
    setCompacting(false);
    if (out.kind === 'ok') setCompactResult(out.value);
    else if (out.kind === 'unsupported') setCompactUnsupported(out.message);
    else setCompactError(`Compaction failed: ${out.message}`);
  };

  const cleanupBusy = previewing || cleaning;

  return (
    <div className="provider-panel flex flex-col storage-panel">
      <div className="provider-panel-header mb-6 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-2 text-[var(--nim-text)]">Storage</h3>
        <p className="provider-panel-description text-sm leading-relaxed text-[var(--nim-text-muted)]">
          Some pictures you add to prompts also have a copy of their image data saved in Nimbalyst&apos;s local session
          database. Cleanup removes only those saved copies; image files elsewhere on your computer are not touched.
          Compact the database afterwards to give the space back to your disk.
        </p>
      </div>

      {settingsUnsupported && (
        <div className={`${mutedClass} mb-4`} data-testid="storage-unsupported">
          {settingsUnsupported} Storage controls need the SQLite session database.
        </div>
      )}

      <div className={sectionClass}>
        <h4 className={sectionTitleClass}>Automatic prompt image cleanup</h4>
        <p className={`${mutedClass} mb-3`}>
          Keeps image data saved in the database for the chosen time, then removes it and leaves a marker in the
          transcript. Prompt text, the rest of the conversation, PDFs, and files in your projects are always kept.
        </p>
        <label className="flex items-center justify-between gap-3">
          <span className="text-sm text-[var(--nim-text)]">Keep prompt images</span>
          <select
            aria-label="Keep prompt images"
            className={selectClass}
            value={policyDays ?? 0}
            disabled={!policySupported || savingSetting}
            onChange={(e) => void onPolicyChange(Number(e.target.value) as RetentionDays)}
          >
            {POLICY_CHOICES.map((c) => (
              <option key={c.value} value={c.value}>{c.label}</option>
            ))}
          </select>
        </label>
        {settings && !policySupported && (
          <p className={`${mutedClass} mt-2`}>Automatic cleanup is not available in this version of the database service.</p>
        )}
      </div>

      <div className={sectionClass}>
        <h4 className={sectionTitleClass}>Clean up now</h4>
        <p className={`${mutedClass} mb-3`}>
          A one-time cleanup. It does not change the automatic setting above.
        </p>
        {cleanupUnsupported ? (
          <p className={mutedClass} data-testid="cleanup-unsupported">{cleanupUnsupported}</p>
        ) : (
          <>
            <div className="flex items-center gap-2 flex-wrap">
              <label className="flex items-center gap-2">
                <span className="text-sm text-[var(--nim-text)]">Images older than</span>
                <select
                  aria-label="Images older than"
                  className={selectClass}
                  value={cleanupDays}
                  disabled={cleanupBusy}
                  onChange={(e) => onCleanupDaysChange(Number(e.target.value) as RetentionDays)}
                >
                  {CLEANUP_CHOICES.map((d) => (
                    <option key={d} value={d}>{policyLabel(d)}</option>
                  ))}
                </select>
              </label>
              <button type="button" className={buttonClass} onClick={() => void runPreview()} disabled={cleanupBusy}>
                {previewing ? 'Estimating…' : 'Estimate'}
              </button>
              {preview && preview.imageCount > 0 && (
                <button type="button" className={buttonClass} onClick={() => void runCleanup()} disabled={cleanupBusy}>
                  {cleaning ? 'Removing…' : `Remove ${pluralImages(preview.imageCount)}`}
                </button>
              )}
            </div>

            {preview && (
              <p className={`${mutedClass} mt-2`} data-testid="cleanup-preview">
                {preview.imageCount > 0 ? (
                  <>
                    {describeImages(preview.imageCount, preview.payloadCopies)} in prompts older than{' '}
                    {policyLabel(preview.retentionDays)}, {formatBytes(preview.payloadBytes)} of image data across all
                    copies. A picture saved more than once in this range counts as one image.
                  </>
                ) : (
                  <>No pictures saved in prompts older than {policyLabel(preview.retentionDays)}.</>
                )}
              </p>
            )}

            {cleanupResult && (
              <p className={`${mutedClass} mt-2`} data-testid="cleanup-result">
                Removed {describeImages(cleanupResult.imageCount, cleanupResult.payloadCopies)},{' '}
                {formatBytes(cleanupResult.payloadBytes)} of image data.
                {cleanupResult.imageCount !== cleanupResult.preview.imageCount &&
                  ` The estimate was ${pluralImages(cleanupResult.preview.imageCount)}; the database changed in between.`}
                {' '}The space is free inside the database file; compact the database below to return it to your disk.
              </p>
            )}
          </>
        )}
        {cleanupError && (
          <p className="text-sm text-[var(--nim-error)] mt-2" role="alert">{cleanupError}</p>
        )}
      </div>

      <div className={sectionClass}>
        <h4 className={sectionTitleClass}>Backups</h4>
        <p className={`${mutedClass} mb-3`}>
          Each backup is a full copy of the database. Removed pictures stay in older backups until those copies are
          replaced, so keeping fewer copies frees the space sooner.
        </p>
        <label className="flex items-center justify-between gap-3">
          <span className="text-sm text-[var(--nim-text)]">Backup copies kept</span>
          <select
            aria-label="Backup copies kept"
            className={selectClass}
            value={backupCopies}
            disabled={!settings || savingSetting}
            onChange={(e) => void saveSettings({ backupCopiesKept: Number(e.target.value) })}
          >
            {COPIES_CHOICES.map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>
      </div>

      {settingsError && (
        <p className="text-sm text-[var(--nim-error)] mb-4" role="alert">{settingsError}</p>
      )}

      <div className={sectionClass}>
        <h4 className={sectionTitleClass}>Compact database</h4>
        <p className={`${mutedClass} mb-3`}>
          Cleanup frees space inside the database, but the file does not shrink on its own. Compacting rewrites the
          database without the free space.
        </p>
        {compactUnsupported ? (
          <p className={mutedClass} data-testid="compact-unsupported">{compactUnsupported}</p>
        ) : (
          <button type="button" className={buttonClass} onClick={() => void runCompact()} disabled={compacting}>
            {compacting ? 'Compacting…' : 'Compact database'}
          </button>
        )}
        {compactResult && (
          <p className={`${mutedClass} mt-2`} data-testid="compact-result">
            {describeCompaction(compactResult)}
          </p>
        )}
        {compactError && (
          <p className="text-sm text-[var(--nim-error)] mt-2" role="alert">{compactError}</p>
        )}
      </div>
    </div>
  );
}
