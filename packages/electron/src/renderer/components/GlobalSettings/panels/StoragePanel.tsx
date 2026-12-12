/**
 * Settings > Storage: database size, a one-time cleanup by category (tool
 * outputs, tool metadata, output images, prompt images) with a preview/confirm run, the
 * automatic cleanup policies, backup copies kept, and opt-in compaction.
 *
 * One-time cleanup contract (`database:promptImageRetention:preview|run`):
 * preview takes `{ retentionDays, category }` and computes that category only;
 * run takes `{ previewId }` only and applies exactly the frozen scope. A main
 * process that predates categories ignores `category` and answers with a
 * prompt image preview without a `category` field, so a non-prompt preview
 * without the matching `category` is refused here rather than shown under the
 * wrong label.
 *
 * Unsupported backends answer `{ success: false, unsupported: true }` or have
 * no handler at all (PGLite); both render as a limit, not an error.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { requestConfirmation } from '../../../dialogs/requestConfirmation';
import { formatBytes, formatDuration } from './database/dbFormat';

type PolicyDays = 0 | 30 | 90 | 180;
type CleanupDays = 7 | 14 | 30 | 90 | 180;
type CleanupCategory = 'toolOutputs' | 'toolMetadata' | 'outputImages' | 'promptImages';

interface MaintenanceSettings {
  backupCopiesKept: number;
  backupIntervalHours?: number;
  /** Absent on a main process that predates the setting. 0 = off. */
  toolOutputRetentionDays?: number;
  promptImageRetentionDays?: number;
}

interface CleanupPreview {
  previewId: string;
  category: CleanupCategory;
  retentionDays: CleanupDays;
  /** Net stored bytes the run would free. */
  payloadBytes: number;
  /** Distinct pictures within this preview's scope. */
  imageCount: number;
  /** Stored copies of image bytes; one picture can be saved several times. */
  payloadCopies?: number;
  /** Messages in scope; absent from a main process that predates categories. */
  matchingRows?: number;
}

interface CleanupRunResult {
  payloadBytes: number;
  imageCount: number;
  payloadCopies?: number;
  /** Messages the run actually rewrote; the run reports `rowsRewritten`, not `matchingRows`. */
  rowsRewritten?: number;
  preview: CleanupPreview;
}

interface StorageSummary {
  databaseBytes: number;
  reusableBytes: number;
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

const POLICY_CHOICES: { value: PolicyDays; label: string }[] = [
  { value: 0, label: 'Forever' },
  { value: 30, label: '30 days' },
  { value: 90, label: '90 days' },
  { value: 180, label: '180 days' },
];

/**
 * The automatic tool output pass accepts any day count. 7 and 14 are offered
 * because the default 30-day pass already leaves nothing older to clean.
 */
const TOOL_POLICY_CHOICES: { value: number; label: string }[] = [
  { value: 0, label: 'Forever' },
  { value: 7, label: '7 days' },
  { value: 14, label: '14 days' },
  { value: 30, label: '30 days' },
  { value: 90, label: '90 days' },
  { value: 180, label: '180 days' },
];

const CLEANUP_DAYS: CleanupDays[] = [7, 14, 30, 90, 180];
// The default automatic tool output policy already covers 30 days and older,
// so 7 days is the window where a one-time cleanup still finds something.
const DEFAULT_CLEANUP_DAYS: CleanupDays = 7;
const COPIES_CHOICES = [1, 2, 3];

interface CategoryInfo {
  id: CleanupCategory;
  title: string;
  /** One line under the title. */
  summary: string;
  /** What the cleanup keeps; shown once the category is selected. */
  scope: string;
  /** Overlap with another category, if any. */
  overlap?: string;
}

const CATEGORIES: CategoryInfo[] = [
  {
    id: 'toolOutputs',
    title: 'Tool outputs',
    summary: 'Large command, file read, and search results, including images inside them.',
    scope:
      'Each result is replaced with a short marker. Tool names, arguments, status, file diffs, your prompts, and the agent’s replies are kept.',
    overlap: 'Includes images returned by tools, so it overlaps with Output images. Estimates do not add up.',
  },
  {
    id: 'toolMetadata',
    title: 'Tool metadata',
    summary: 'Saved lists of available tools, and verified duplicate copies of tool call inputs.',
    scope:
      'Only those two are removed. The tools actually called, their arguments, commands, paths, edits, and status stay available, along with the conversation.',
  },
  {
    id: 'outputImages',
    title: 'Output images',
    summary: 'Screenshots and images from tools and the agent.',
    scope:
      'Each removed picture leaves a marker. Text, tool names, arguments, and diffs are kept.',
    overlap: 'Tool screenshots are also part of Tool outputs. Estimates do not add up.',
  },
  {
    id: 'promptImages',
    title: 'Prompt images',
    summary: 'Pictures you pasted or attached to prompts.',
    scope:
      'Each removed picture leaves a marker. Prompt text, PDFs, and files in your projects are kept.',
  },
];

function categoryInfo(id: CleanupCategory): CategoryInfo {
  return CATEGORIES.find((c) => c.id === id) ?? CATEGORIES[0];
}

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

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

function pluralImages(n: number): string {
  return plural(n, 'image', 'images');
}

function optionalCount(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function finiteCount(v: unknown): number {
  return optionalCount(v) ?? 0;
}

/** "3 images (5 saved copies)", or just "3 images" when copies equal images or are unknown. */
function describeImages(imageCount: number, payloadCopies: number | undefined): string {
  if (payloadCopies === undefined || payloadCopies === imageCount) return pluralImages(imageCount);
  return `${pluralImages(imageCount)} (${plural(payloadCopies, 'saved copy', 'saved copies')})`;
}

function daysLabel(days: number): string {
  return days === 0 ? 'Forever' : plural(days, 'day', 'days');
}

function hasWork(p: CleanupPreview): boolean {
  return p.payloadBytes > 0 || p.imageCount > 0 || (p.matchingRows ?? 0) > 0;
}

/** The scope line of a preview or result, without the byte total. */
function describeScope(category: CleanupCategory, counts: { imageCount: number; payloadCopies?: number; matchingRows?: number }, days: number): string {
  const age = `older than ${daysLabel(days)}`;
  // An unreported count is left out rather than shown as 0.
  const rows = counts.matchingRows;
  if (category === 'toolMetadata') {
    return rows === undefined ? `messages ${age}` : `${plural(rows, 'message', 'messages')} ${age}`;
  }
  if (category === 'toolOutputs') {
    const images = counts.imageCount > 0 ? `, including ${pluralImages(counts.imageCount)}` : '';
    return `${rows === undefined ? 'tool results' : plural(rows, 'tool result', 'tool results')} ${age}${images}`;
  }
  const images = describeImages(counts.imageCount, counts.payloadCopies);
  if (category === 'outputImages') {
    return rows === undefined ? `${images} ${age}` : `${images} in ${plural(rows, 'message', 'messages')} ${age}`;
  }
  return `${images} in prompts ${age}`;
}

/** Any reported count that does not match the estimate, including rows skipped by the run. */
function differsFromEstimate(r: CleanupRunResult): boolean {
  const p = r.preview;
  return r.payloadBytes !== p.payloadBytes
    || r.imageCount !== p.imageCount
    || (r.rowsRewritten !== undefined && p.matchingRows !== undefined && r.rowsRewritten !== p.matchingRows);
}

function runLabel(p: CleanupPreview): string {
  if (p.category === 'toolOutputs') return 'Remove tool output';
  if (p.category === 'toolMetadata') return 'Remove tool metadata';
  return `Remove ${pluralImages(p.imageCount)}`;
}

/** Text categories are named by age; image categories by count. */
function confirmTitle(p: CleanupPreview): string {
  if (p.category === 'toolOutputs') return `Remove tool output older than ${daysLabel(p.retentionDays)}?`;
  if (p.category === 'toolMetadata') return `Remove tool metadata older than ${daysLabel(p.retentionDays)}?`;
  return `Remove ${pluralImages(p.imageCount)}?`;
}

function confirmButtonLabel(p: CleanupPreview): string {
  return p.category === 'toolOutputs' || p.category === 'toolMetadata' ? runLabel(p) : 'Remove images';
}

function backupsNote(copies: number): string {
  return `Removed data stays in older database backups until those rotate out (${plural(copies, 'copy', 'copies')} kept).`;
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
const primaryButtonClass =
  'text-sm px-3 py-1 rounded border border-[var(--nim-error)] text-[var(--nim-error)] hover:bg-nim-hover disabled:opacity-50 disabled:cursor-not-allowed';
const sectionClass =
  'provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0';
const sectionTitleClass = 'provider-panel-section-title text-base font-semibold mb-2 text-[var(--nim-text)]';
const mutedClass = 'text-sm leading-relaxed text-[var(--nim-text-muted)]';
const smallMutedClass = 'text-xs leading-relaxed text-[var(--nim-text-muted)]';
const errorClass = 'text-sm text-[var(--nim-error)] mt-2';

export function StoragePanel(): React.ReactElement {
  const [settings, setSettings] = useState<MaintenanceSettings | null>(null);
  const [settingsUnsupported, setSettingsUnsupported] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [savingSetting, setSavingSetting] = useState(false);

  const [summary, setSummary] = useState<StorageSummary | null>(null);

  const [category, setCategory] = useState<CleanupCategory>('toolOutputs');
  const [cleanupDays, setCleanupDays] = useState<CleanupDays>(DEFAULT_CLEANUP_DAYS);
  const [preview, setPreview] = useState<CleanupPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<CleanupRunResult | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [cleanupUnsupported, setCleanupUnsupported] = useState<string | null>(null);

  const [compacting, setCompacting] = useState(false);
  const [compactResult, setCompactResult] = useState<VacuumResult | null>(null);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactUnsupported, setCompactUnsupported] = useState<string | null>(null);

  // Bumped when cleanup inputs change; a late preview for old inputs is dropped.
  const previewGeneration = useRef(0);
  const summaryGeneration = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Best effort: an older main process or another backend has no summary, and
  // a malformed answer is hidden rather than shown as a wrong number.
  const refreshSummary = useCallback(async () => {
    const generation = ++summaryGeneration.current;
    const out = await callIpc('database:storageSummary', (res) => {
      const databaseBytes = optionalCount(res.databaseBytes);
      const reusableBytes = optionalCount(res.reusableBytes);
      return databaseBytes === undefined || reusableBytes === undefined ? null : { databaseBytes, reusableBytes };
    });
    if (!mounted.current || generation !== summaryGeneration.current) return;
    setSummary(out.kind === 'ok' ? out.value : null);
  }, []);

  useEffect(() => {
    void (async () => {
      const out = await callIpc('database:maintenance:get', (res) => res.settings as MaintenanceSettings);
      if (!mounted.current) return;
      if (out.kind === 'ok') setSettings(out.value);
      else if (out.kind === 'unsupported') setSettingsUnsupported(out.message);
      else setSettingsError(out.message);
    })();
    void refreshSummary();
  }, [refreshSummary]);

  const backupCopies = settings?.backupCopiesKept ?? 2;
  const promptPolicyDays = settings?.promptImageRetentionDays;
  const promptPolicySupported = typeof promptPolicyDays === 'number';
  const toolPolicyDays = settings?.toolOutputRetentionDays;
  const toolPolicySupported = typeof toolPolicyDays === 'number' && Number.isFinite(toolPolicyDays) && toolPolicyDays >= 0;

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

  /** Enabling or shortening a policy removes more data, so it needs consent. */
  const removesMore = (current: number, next: number) => next !== 0 && (current === 0 || next < current);

  const onPromptPolicyChange = async (next: number) => {
    const current = promptPolicyDays ?? 0;
    if (next === current) return;
    if (removesMore(current, next)) {
      const ok = await requestConfirmation({
        title: `Remove prompt images after ${daysLabel(next)}?`,
        message:
          `Nimbalyst will regularly remove pictures saved inside prompts older than ${daysLabel(next)}. ` +
          'Your prompt text, the rest of the conversation, PDFs, and files in your projects are kept, and each removed picture leaves a marker in the transcript. ' +
          backupsNote(backupCopies),
        confirmLabel: 'Turn on cleanup',
        destructive: true,
      });
      if (!ok) return;
    }
    await saveSettings({ promptImageRetentionDays: next });
  };

  const onToolPolicyChange = async (next: number) => {
    const current = toolPolicyDays ?? 0;
    if (next === current) return;
    if (removesMore(current, next)) {
      const ok = await requestConfirmation({
        title: `Remove tool output after ${daysLabel(next)}?`,
        message:
          `Each day, Nimbalyst will replace the stored output of tool results older than ${daysLabel(next)} with a short marker, including images inside those results. ` +
          'Tool names, arguments, file diffs, your prompts, and the agent’s replies are kept. ' +
          backupsNote(backupCopies),
        confirmLabel: current === 0 ? 'Turn on cleanup' : `Keep ${daysLabel(next)}`,
        destructive: true,
      });
      if (!ok) return;
    }
    // Only the changed key is sent: sending the tool output value on any other
    // save would record the default as a user choice.
    await saveSettings({ toolOutputRetentionDays: next });
  };

  const resetCleanup = () => {
    previewGeneration.current++;
    setPreview(null);
    setCleanupResult(null);
    setCleanupError(null);
  };

  const onCategoryChange = (next: CleanupCategory) => {
    if (next === category) return;
    resetCleanup();
    setCategory(next);
  };

  const onCleanupDaysChange = (days: CleanupDays) => {
    resetCleanup();
    setCleanupDays(days);
  };

  const runPreview = async () => {
    const generation = ++previewGeneration.current;
    const days = cleanupDays;
    const selected = category;
    setPreviewing(true);
    setPreview(null);
    setCleanupResult(null);
    setCleanupError(null);
    const out = await callIpc(
      'database:promptImageRetention:preview',
      (res) => ({
        responseCategory: res.category,
        preview: {
          previewId: typeof res.previewId === 'string' ? res.previewId : '',
          category: selected,
          retentionDays: days,
          payloadBytes: finiteCount(res.payloadBytes),
          imageCount: finiteCount(res.imageCount),
          payloadCopies: optionalCount(res.payloadCopies),
          matchingRows: optionalCount(res.matchingRows),
        } satisfies CleanupPreview,
      }),
      { retentionDays: days, category: selected },
    );
    if (!mounted.current || generation !== previewGeneration.current) return;
    setPreviewing(false);
    if (out.kind === 'unsupported') {
      setCleanupUnsupported(out.message);
      return;
    }
    if (out.kind === 'error') {
      setCleanupError(`Could not estimate: ${out.message}`);
      return;
    }
    const { responseCategory, preview: next } = out.value;
    // A main process without categories answers every request with a prompt
    // image preview and no category. Only prompt images may omit it.
    const categoryMatches = responseCategory === selected || (responseCategory === undefined && selected === 'promptImages');
    if (!categoryMatches) {
      setCleanupError(
        `This version of the database service cannot estimate ${categoryInfo(selected).title.toLowerCase()}. Nothing was changed.`,
      );
      return;
    }
    if (!next.previewId && hasWork(next)) {
      setCleanupError('The estimate came back without an id, so it cannot be applied. Try again.');
      return;
    }
    setPreview(next);
  };

  const runCleanup = async () => {
    if (!preview || !hasWork(preview)) return;
    const target = preview;
    const generation = previewGeneration.current;
    const info = categoryInfo(target.category);
    const ok = await requestConfirmation({
      title: confirmTitle(target),
      message:
        `This frees ${formatBytes(target.payloadBytes)} from ${describeScope(target.category, target, target.retentionDays)}. ` +
        `${info.scope} ` +
        'A verified backup is made first; if it cannot be, nothing is removed. ' +
        `This cannot be undone from Nimbalyst. ${backupsNote(backupCopies)}`,
      confirmLabel: confirmButtonLabel(target),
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
        payloadBytes: finiteCount(res.payloadBytes),
        imageCount: finiteCount(res.imageCount),
        payloadCopies: optionalCount(res.payloadCopies),
        rowsRewritten: optionalCount(res.rowsRewritten),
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
      void refreshSummary();
    } else if (out.kind === 'unsupported') {
      setCleanupUnsupported(out.message);
    } else {
      // The run works in chunks, so a failure partway through can follow
      // chunks that were already applied; the new estimate shows what remains.
      setCleanupError(
        `Cleanup did not finish: ${out.message}. Some data may already have been removed. Estimate again to see what remains.`,
      );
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
    if (out.kind === 'ok') {
      setCompactResult(out.value);
      void refreshSummary();
    } else if (out.kind === 'unsupported') setCompactUnsupported(out.message);
    else setCompactError(`Compaction failed: ${out.message}`);
  };

  const cleanupBusy = previewing || cleaning;
  const selectedInfo = categoryInfo(category);

  // A saved value outside the list (set by an older build or by hand) is shown
  // as-is so opening this panel never changes it.
  const toolPolicyChoices: { value: number; label: string }[] =
    toolPolicySupported && !TOOL_POLICY_CHOICES.some((c) => c.value === toolPolicyDays)
      ? [...TOOL_POLICY_CHOICES, { value: toolPolicyDays, label: daysLabel(toolPolicyDays) }].sort((a, b) => a.value - b.value)
      : TOOL_POLICY_CHOICES;

  return (
    <div className="provider-panel flex flex-col storage-panel">
      <div className="provider-panel-header mb-6 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-2 text-[var(--nim-text)]">Storage</h3>
        <p className="provider-panel-description text-sm leading-relaxed text-[var(--nim-text-muted)]">
          Free space in Nimbalyst&apos;s local session database. Files in your projects are never touched.
        </p>
        {summary && (
          <div className="storage-summary flex gap-6 mt-3" data-testid="storage-summary">
            <div>
              <div className={smallMutedClass}>Database size</div>
              <div className="text-lg font-semibold text-[var(--nim-text)] select-text" data-testid="storage-summary-database">
                {formatBytes(summary.databaseBytes)}
              </div>
            </div>
            <div>
              <div className={smallMutedClass}>Free inside the file</div>
              <div className="text-lg font-semibold text-[var(--nim-text)] select-text" data-testid="storage-summary-reusable">
                {formatBytes(summary.reusableBytes)}
              </div>
            </div>
          </div>
        )}
        {summary && summary.reusableBytes > 0 && (
          <p className={`${smallMutedClass} mt-1`}>Compact the database to return free space to your disk.</p>
        )}
      </div>

      {settingsUnsupported && (
        <div className={`${mutedClass} mb-4`} data-testid="storage-unsupported">
          {settingsUnsupported} Storage controls need the SQLite session database.
        </div>
      )}

      <div className={`${sectionClass} storage-cleanup`}>
        <h4 className={sectionTitleClass}>Free up space</h4>
        <p className={`${mutedClass} mb-3`}>
          A one-time cleanup. Estimate first; nothing is removed until you confirm.
        </p>
        {cleanupUnsupported ? (
          <p className={mutedClass} data-testid="storage-cleanup-unsupported">{cleanupUnsupported}</p>
        ) : (
          <>
            <div role="radiogroup" aria-label="What to clean up" className="storage-cleanup-categories flex flex-col gap-2 mb-3">
              {CATEGORIES.map((c) => {
                const selected = c.id === category;
                return (
                  <label
                    key={c.id}
                    data-testid={`storage-cleanup-category-${c.id}`}
                    className={selected
                      ? 'storage-cleanup-category flex items-start gap-2 p-2 rounded border border-[var(--nim-primary)] bg-nim-secondary cursor-pointer'
                      : 'storage-cleanup-category flex items-start gap-2 p-2 rounded border border-[var(--nim-border)] cursor-pointer hover:bg-nim-hover'}
                  >
                    <input
                      type="radio"
                      name="storage-cleanup-category"
                      className="mt-1"
                      value={c.id}
                      checked={selected}
                      disabled={cleanupBusy}
                      onChange={() => onCategoryChange(c.id)}
                    />
                    <span className="flex flex-col">
                      <span className="text-sm font-medium text-[var(--nim-text)]">{c.title}</span>
                      <span className={smallMutedClass}>{c.summary}</span>
                    </span>
                  </label>
                );
              })}
            </div>

            <p className={`${smallMutedClass} mb-1`} data-testid="storage-cleanup-scope">{selectedInfo.scope}</p>
            {selectedInfo.overlap && (
              <p className={`${smallMutedClass} mb-3`} data-testid="storage-cleanup-overlap">{selectedInfo.overlap}</p>
            )}

            <div className="flex items-center gap-2 flex-wrap mt-2">
              <label className="flex items-center gap-2">
                <span className="text-sm text-[var(--nim-text)]">Older than</span>
                <select
                  aria-label="Older than"
                  data-testid="storage-cleanup-age"
                  className={selectClass}
                  value={cleanupDays}
                  disabled={cleanupBusy}
                  onChange={(e) => onCleanupDaysChange(Number(e.target.value) as CleanupDays)}
                >
                  {CLEANUP_DAYS.map((d) => (
                    <option key={d} value={d}>{daysLabel(d)}</option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                data-testid="storage-cleanup-estimate"
                className={buttonClass}
                onClick={() => void runPreview()}
                disabled={cleanupBusy}
              >
                {previewing ? 'Estimating…' : 'Estimate'}
              </button>
              {preview && hasWork(preview) && (
                <button
                  type="button"
                  data-testid="storage-cleanup-run"
                  className={primaryButtonClass}
                  onClick={() => void runCleanup()}
                  disabled={cleanupBusy}
                >
                  {cleaning ? 'Removing…' : runLabel(preview)}
                </button>
              )}
            </div>

            {preview && (
              <div className="storage-cleanup-preview mt-3 select-text" data-testid="storage-cleanup-preview">
                {hasWork(preview) ? (
                  <>
                    <div className="text-lg font-semibold text-[var(--nim-text)]" data-testid="storage-cleanup-bytes">
                      Frees {formatBytes(preview.payloadBytes)}
                    </div>
                    <div className={mutedClass}>
                      From {describeScope(preview.category, preview, preview.retentionDays)}.
                    </div>
                  </>
                ) : (
                  <div className={mutedClass}>
                    Nothing to remove: no {categoryInfo(preview.category).title.toLowerCase()} older than{' '}
                    {daysLabel(preview.retentionDays)}.
                  </div>
                )}
              </div>
            )}

            {cleanupResult && (
              <p className={`${mutedClass} mt-3 select-text`} data-testid="storage-cleanup-result">
                Freed {formatBytes(cleanupResult.payloadBytes)} from{' '}
                {describeScope(
                  cleanupResult.preview.category,
                  { ...cleanupResult, matchingRows: cleanupResult.rowsRewritten },
                  cleanupResult.preview.retentionDays,
                )}.
                {differsFromEstimate(cleanupResult) &&
                  ` The estimate was ${formatBytes(cleanupResult.preview.payloadBytes)} from ${describeScope(cleanupResult.preview.category, cleanupResult.preview, cleanupResult.preview.retentionDays)}; the database changed in between.`}
                {' '}Compact the database below to return the space to your disk.
              </p>
            )}
          </>
        )}
        {cleanupError && (
          <p className={errorClass} role="alert" data-testid="storage-cleanup-error">{cleanupError}</p>
        )}
      </div>

      <div className={`${sectionClass} storage-automatic`}>
        <h4 className={sectionTitleClass}>Automatic cleanup</h4>
        <p className={`${mutedClass} mb-3`}>
          A daily pass that removes data older than the chosen age and leaves a marker in the transcript.
        </p>
        <div className="flex flex-col gap-2">
          <label className="flex items-center justify-between gap-3">
            <span className="flex flex-col">
              <span className="text-sm text-[var(--nim-text)]">Keep tool output</span>
              <span className={smallMutedClass}>Tool names, arguments, and diffs are always kept.</span>
            </span>
            <select
              aria-label="Keep tool output"
              data-testid="storage-auto-tool-output"
              className={selectClass}
              value={toolPolicySupported ? toolPolicyDays : 0}
              disabled={!toolPolicySupported || savingSetting}
              onChange={(e) => void onToolPolicyChange(Number(e.target.value))}
            >
              {toolPolicyChoices.map((c) => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="flex flex-col">
              <span className="text-sm text-[var(--nim-text)]">Keep prompt images</span>
              <span className={smallMutedClass}>Prompt text, PDFs, and project files are always kept.</span>
            </span>
            <select
              aria-label="Keep prompt images"
              data-testid="storage-auto-prompt-images"
              className={selectClass}
              value={promptPolicyDays ?? 0}
              disabled={!promptPolicySupported || savingSetting}
              onChange={(e) => void onPromptPolicyChange(Number(e.target.value))}
            >
              {POLICY_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
            </select>
          </label>
        </div>
        {settings && (!toolPolicySupported || !promptPolicySupported) && (
          <p className={`${mutedClass} mt-2`} data-testid="storage-auto-unavailable">
            Some automatic cleanup settings are not available in this version of the database service.
          </p>
        )}
      </div>

      <div className={sectionClass}>
        <h4 className={sectionTitleClass}>Backups</h4>
        <p className={`${mutedClass} mb-3`}>
          Each backup is a full copy of the database. Removed data stays in older backups until they are replaced.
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

      <div className={`${sectionClass} storage-compact`}>
        <h4 className={sectionTitleClass}>Compact database</h4>
        <p className={`${mutedClass} mb-3`}>
          Cleanup frees space inside the database file. Compacting rewrites the file so your disk gets it back.
        </p>
        {compactUnsupported ? (
          <p className={mutedClass} data-testid="compact-unsupported">{compactUnsupported}</p>
        ) : (
          <button
            type="button"
            data-testid="storage-compact"
            className={buttonClass}
            onClick={() => void runCompact()}
            disabled={compacting}
          >
            {compacting ? 'Compacting…' : 'Compact database'}
          </button>
        )}
        {compactResult && (
          <p className={`${mutedClass} mt-2`} data-testid="compact-result">
            {describeCompaction(compactResult)}
          </p>
        )}
        {compactError && (
          <p className={errorClass} role="alert">{compactError}</p>
        )}
      </div>
    </div>
  );
}
