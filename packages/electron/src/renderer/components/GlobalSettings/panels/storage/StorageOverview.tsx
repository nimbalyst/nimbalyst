/**
 * The top of Settings > Storage: what Nimbalyst's data takes on disk and what
 * is inside the session database. Read-only; cleanup lives below it.
 *
 * Contracts (all channels take no arguments):
 * - `database:storageSummary` -> `{ databaseBytes, reusableBytes }`: database
 *   pages (page_count * page_size) and free pages inside the file.
 * - `database:storageFiles` -> `{ totalBytes, partial, files[] }`: every file
 *   and directory in the app profile that holds session data, measured on
 *   disk. Read on open and after each change; it stats files, it does not scan
 *   the database.
 * - `database:storageAnalysis` -> page sizes by table/index (`groups`, which
 *   sum to `databaseBytes`) and stored message bytes by type (`messages`, a
 *   subset of those pages, not additive with them). It reads the whole
 *   database, so it runs only when the user asks.
 * - `database:storageAnalysisProgress` -> `{ stage, processed, total }`,
 *   polled only while an analysis request is pending and this view is mounted.
 *
 * Labels come from main and never contain message content or file names from
 * the user's database.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { callIpc, formatDate, formatShare, formatSize, optionalCount, plural } from './storageIpc';

type FileKind = 'database' | 'journal' | 'backup' | 'legacy' | 'recovery' | 'other';

interface StorageFile {
  kind: FileKind;
  label: string;
  bytes: number;
  modifiedAt: string | null;
}

interface StorageSummary {
  databaseBytes: number;
  reusableBytes: number;
}

type FilesState =
  | { kind: 'loading' }
  | { kind: 'ok'; totalBytes: number; partial: boolean; files: StorageFile[] }
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string };

interface SizeEntry {
  label: string;
  bytes: number;
}

interface StorageAnalysis {
  databaseBytes: number;
  groups: SizeEntry[];
  messages: SizeEntry[];
  messageCount: number;
  unclassifiedCount: number;
  unclassifiedBytes: number;
  analyzedAt: string | null;
  groupsUnavailable: boolean;
}

interface AnalysisProgress {
  stage: 'idle' | 'pages' | 'messages';
  processed: number;
  total: number;
}

const PROGRESS_POLL_MS = 500;
const FILE_KINDS: FileKind[] = ['database', 'journal', 'backup', 'legacy', 'recovery', 'other'];

function parseFiles(res: Record<string, unknown>): FilesState {
  const raw = Array.isArray(res.files) ? res.files : [];
  const files: StorageFile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Record<string, unknown>;
    const bytes = optionalCount(f.bytes);
    if (bytes === undefined) continue;
    files.push({
      kind: FILE_KINDS.includes(f.kind as FileKind) ? (f.kind as FileKind) : 'other',
      label: typeof f.label === 'string' && f.label ? f.label : 'Unnamed item',
      bytes,
      modifiedAt: typeof f.modifiedAt === 'string' ? f.modifiedAt : null,
    });
  }
  const listed = files.reduce((sum, f) => sum + f.bytes, 0);
  // The reported total can include items main did not list; never show less than the parts.
  const totalBytes = Math.max(optionalCount(res.totalBytes) ?? 0, listed);
  return { kind: 'ok', totalBytes, partial: res.partial === true, files };
}

function parseEntries(v: unknown): SizeEntry[] {
  if (!Array.isArray(v)) return [];
  const out: SizeEntry[] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    const bytes = optionalCount(e.bytes);
    if (bytes === undefined || typeof e.label !== 'string' || !e.label) continue;
    out.push({ label: e.label, bytes });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

function parseAnalysis(res: Record<string, unknown>): StorageAnalysis | null {
  const databaseBytes = optionalCount(res.databaseBytes);
  if (databaseBytes === undefined) return null;
  return {
    databaseBytes,
    groups: parseEntries(res.groups),
    messages: parseEntries(res.messages),
    messageCount: optionalCount(res.messageCount) ?? 0,
    unclassifiedCount: optionalCount(res.unclassifiedCount) ?? 0,
    unclassifiedBytes: optionalCount(res.unclassifiedBytes) ?? 0,
    analyzedAt: typeof res.analyzedAt === 'string' ? res.analyzedAt : null,
    groupsUnavailable: res.groupsUnavailable === true,
  };
}

function parseProgress(res: Record<string, unknown>): AnalysisProgress {
  const stage = res.stage === 'pages' || res.stage === 'messages' ? res.stage : 'idle';
  return { stage, processed: optionalCount(res.processed) ?? 0, total: optionalCount(res.total) ?? 0 };
}

function sumBytes(files: StorageFile[]): number {
  return files.reduce((sum, f) => sum + f.bytes, 0);
}

/** Newest first; undated items last. */
function byNewest(a: StorageFile, b: StorageFile): number {
  const ta = a.modifiedAt ? Date.parse(a.modifiedAt) : NaN;
  const tb = b.modifiedAt ? Date.parse(b.modifiedAt) : NaN;
  if (Number.isNaN(ta) && Number.isNaN(tb)) return b.bytes - a.bytes;
  if (Number.isNaN(ta)) return 1;
  if (Number.isNaN(tb)) return -1;
  return tb - ta;
}

interface Segment {
  key: string;
  label: string;
  bytes: number;
  color: string;
  opacity?: number;
}

const FILE_COLORS = {
  database: 'var(--nim-primary)',
  backups: 'var(--nim-success)',
  legacy: 'var(--nim-warning)',
  recovery: 'var(--nim-warning)',
  other: 'var(--nim-text-faint)',
};

/** Rank shades of one hue: the largest part is the most saturated. */
const RANK_OPACITY = [1, 0.78, 0.6, 0.46, 0.36, 0.28, 0.22];

function rankOpacity(i: number): number {
  return RANK_OPACITY[Math.min(i, RANK_OPACITY.length - 1)];
}

function StackedBar({ segments, total, label, testId }: { segments: Segment[]; total: number; label: string; testId: string }) {
  const visible = segments.filter((s) => s.bytes > 0);
  return (
    <div
      className="storage-stacked-bar flex w-full h-3 rounded overflow-hidden bg-[var(--nim-bg-tertiary)]"
      role="img"
      aria-label={`${label}: ${visible.map((s) => `${s.label} ${formatSize(s.bytes)}`).join(', ')}`}
      data-testid={testId}
    >
      {visible.map((s) => (
        <div
          key={s.key}
          className="storage-stacked-bar-segment h-full border-r border-[var(--nim-bg)] last:border-r-0"
          title={`${s.label}: ${formatSize(s.bytes)} (${formatShare(s.bytes, total)})`}
          style={{
            width: `${total > 0 ? (s.bytes / total) * 100 : 0}%`,
            minWidth: 2,
            backgroundColor: s.color,
            opacity: s.opacity ?? 1,
          }}
        />
      ))}
    </div>
  );
}

function Swatch({ color, opacity }: { color: string; opacity?: number }) {
  return (
    <span
      aria-hidden
      className="storage-swatch inline-block w-2.5 h-2.5 rounded-sm shrink-0"
      style={{ backgroundColor: color, opacity: opacity ?? 1 }}
    />
  );
}

function RefreshButton({ refreshing, onClick }: { refreshing: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      data-testid="storage-refresh"
      className="storage-refresh flex items-center gap-1 text-xs px-1.5 py-0.5 rounded text-[var(--nim-text-muted)] hover:bg-nim-hover hover:text-[var(--nim-text)] disabled:opacity-50 disabled:cursor-not-allowed"
      onClick={onClick}
      disabled={refreshing}
      title="Measure file sizes again. Does not analyze the database."
    >
      <MaterialSymbol icon="refresh" size={14} />
      {refreshing ? 'Refreshing…' : 'Refresh'}
    </button>
  );
}

const smallMutedClass = 'text-xs leading-relaxed text-[var(--nim-text-muted)]';
const mutedClass = 'text-sm leading-relaxed text-[var(--nim-text-muted)]';
const sizeClass = 'text-sm tabular-nums text-[var(--nim-text)] whitespace-nowrap';
const buttonClass =
  'text-sm px-3 py-1 rounded border border-[var(--nim-border)] hover:bg-nim-hover disabled:opacity-50 disabled:cursor-not-allowed';

/** One labeled line: swatch, name, size, share of the whole. */
function PartHeader({ color, opacity, label, bytes, total }: { color: string; opacity?: number; label: React.ReactNode; bytes: number; total: number }) {
  return (
    <div className="flex items-center gap-2">
      <Swatch color={color} opacity={opacity} />
      <span className="text-sm font-medium text-[var(--nim-text)] flex-1 min-w-0">{label}</span>
      <span className={sizeClass}>{formatSize(bytes)}</span>
      <span className={`${smallMutedClass} w-10 text-right tabular-nums`}>{formatShare(bytes, total)}</span>
    </div>
  );
}

function FileList({ files, testId }: { files: StorageFile[]; testId?: string }) {
  return (
    <ul className="storage-file-list flex flex-col gap-0.5 mt-1 ml-[18px]">
      {files.map((f, i) => {
        const date = formatDate(f.modifiedAt);
        return (
          <li key={`${f.label}-${i}`} className="flex items-baseline gap-2 text-xs text-[var(--nim-text-muted)]" data-testid={testId}>
            <span className="flex-1 min-w-0 break-words">
              {f.label}
              {date ? `, ${date}` : ''}
            </span>
            <span className="tabular-nums whitespace-nowrap">{formatSize(f.bytes)}</span>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Logical size from SQLite (page_count * page_size), which excludes the
 * write-ahead log. Worded as pages so it is never read as the on-disk size.
 */
function SummaryFigures({ summary }: { summary: StorageSummary }) {
  return (
    <p className={`storage-summary ${smallMutedClass}`} data-testid="storage-summary">
      Database pages{' '}
      <span className="font-semibold text-[var(--nim-text)] tabular-nums" data-testid="storage-summary-database">
        {formatSize(summary.databaseBytes)}
      </span>
      {' · '}
      <span className="font-semibold text-[var(--nim-text)] tabular-nums" data-testid="storage-summary-reusable">
        {formatSize(summary.reusableBytes)}
      </span>{' '}
      available for reuse.
      {summary.reusableBytes > 0 && ' Compact the database to return unused space to disk.'}
    </p>
  );
}

function progressText(p: AnalysisProgress | null): string {
  if (!p || p.stage === 'idle') return 'Starting analysis…';
  const what = p.stage === 'pages' ? 'Measuring tables and indexes' : 'Measuring stored messages';
  if (p.total <= 0) return `${what}…`;
  return `${what}… ${Math.min(100, Math.floor((p.processed / p.total) * 100))}%`;
}

export interface StorageOverviewProps {
  /** Bumped by the panel after anything that can change sizes on disk. */
  refreshToken: number;
  /** The kept-copies setting, when the backend reports it. */
  backupCopiesKept: number | undefined;
}

export function StorageOverview({ refreshToken, backupCopiesKept }: StorageOverviewProps): React.ReactElement {
  const [summary, setSummary] = useState<StorageSummary | null>(null);
  const [files, setFiles] = useState<FilesState>({ kind: 'loading' });
  const [analysis, setAnalysis] = useState<StorageAnalysis | null>(null);
  const [analysisToken, setAnalysisToken] = useState(0);
  const [analyzing, setAnalyzing] = useState(false);
  const [progress, setProgress] = useState<AnalysisProgress | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [analysisUnsupported, setAnalysisUnsupported] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Counts summary reads, so an analysis is compared only with sizes read after it finished.
  const [summarySeq, setSummarySeq] = useState(0);
  const [analysisSummarySeq, setAnalysisSummarySeq] = useState(0);

  const mounted = useRef(true);
  const generation = useRef(0);
  const refreshTokenRef = useRef(refreshToken);
  refreshTokenRef.current = refreshToken;
  const summarySeqRef = useRef(0);
  const analyzingRef = useRef(false);
  const cancelled = useRef(false);
  const stopPolling = useRef<(() => void) | null>(null);

  const cancelAnalysis = useCallback(() => {
    if (!analyzingRef.current || cancelled.current) return;
    cancelled.current = true;
    void callIpc('database:storageAnalysisCancel', () => undefined);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelAnalysis();
      stopPolling.current?.();
      stopPolling.current = null;
    };
  }, [cancelAnalysis]);

  // Best effort: an older main process or another backend may answer neither;
  // a malformed summary is hidden rather than shown as a wrong number.
  const refresh = useCallback(async () => {
    const gen = ++generation.current;
    // Numbered at the start: a read already in flight when an analysis
    // finishes is never compared with it.
    const seq = ++summarySeqRef.current;
    setRefreshing(true);
    const [summaryOut, filesOut] = await Promise.all([
      callIpc('database:storageSummary', (res) => {
        const databaseBytes = optionalCount(res.databaseBytes);
        const reusableBytes = optionalCount(res.reusableBytes);
        return databaseBytes === undefined || reusableBytes === undefined ? null : { databaseBytes, reusableBytes };
      }),
      callIpc('database:storageFiles', parseFiles),
    ]);
    if (!mounted.current || gen !== generation.current) return;
    setRefreshing(false);
    setSummary(summaryOut.kind === 'ok' ? summaryOut.value : null);
    setSummarySeq(seq);
    if (filesOut.kind === 'ok') setFiles(filesOut.value);
    else if (filesOut.kind === 'unsupported') setFiles({ kind: 'unsupported' });
    else setFiles({ kind: 'error', message: filesOut.message });
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshToken]);

  const runAnalysis = async () => {
    if (analyzingRef.current) return;
    analyzingRef.current = true;
    cancelled.current = false;
    const startedAt = refreshTokenRef.current;
    setAnalyzing(true);
    setProgress(null);
    setAnalysisError(null);

    let polling = true;
    let inFlight = false;
    const poll = async () => {
      if (!polling || inFlight) return;
      inFlight = true;
      const out = await callIpc('database:storageAnalysisProgress', parseProgress);
      inFlight = false;
      if (!polling || !mounted.current) return;
      if (out.kind === 'ok') setProgress(out.value);
      // A main process without progress reporting: stop asking.
      else if (out.kind === 'unsupported') stop();
    };
    const timer = setInterval(() => void poll(), PROGRESS_POLL_MS);
    const stop = () => {
      polling = false;
      clearInterval(timer);
    };
    stopPolling.current = stop;
    void poll();

    const out = await callIpc('database:storageAnalysis', parseAnalysis);
    stop();
    if (stopPolling.current === stop) stopPolling.current = null;
    analyzingRef.current = false;
    if (!mounted.current) return;
    setAnalyzing(false);
    setProgress(null);
    if (cancelled.current) return;
    if (out.kind === 'unsupported') {
      setAnalysisUnsupported(out.message);
    } else if (out.kind === 'error') {
      setAnalysisError(`Could not analyze the database: ${out.message}`);
    } else if (!out.value) {
      setAnalysisError('The analysis came back incomplete, so it is not shown.');
    } else {
      setAnalysis(out.value);
      setAnalysisToken(startedAt);
      setAnalysisSummarySeq(summarySeqRef.current);
    }
  };

  // Stale when cleanup, compaction, or a backup setting changed things after
  // the analysis started, or when a size read after it finished differs from
  // what it measured (sessions keep writing to the database).
  let staleReason: string | null = null;
  if (analysis && analysisToken !== refreshToken) {
    staleReason = 'Measured before the latest change.';
  } else if (analysis && summary && summarySeq > analysisSummarySeq && summary.databaseBytes !== analysis.databaseBytes) {
    staleReason = `The database is now ${formatSize(summary.databaseBytes)}. It was ${formatSize(analysis.databaseBytes)} when measured.`;
  }

  return (
    <div className="storage-overview flex flex-col gap-3 mt-3 select-text" data-testid="storage-overview">
      {files.kind === 'ok' ? (
        <FileAccounting
          files={files}
          summary={summary}
          backupCopiesKept={backupCopiesKept}
          refreshButton={<RefreshButton refreshing={refreshing} onClick={() => void refresh()} />}
        />
      ) : (
        <>
          {files.kind !== 'unsupported' && (
            <div className="flex justify-end">
              <RefreshButton refreshing={refreshing} onClick={() => void refresh()} />
            </div>
          )}
          {summary && <SummaryFigures summary={summary} />}
          {files.kind === 'loading' && <p className={smallMutedClass}>Measuring files on disk…</p>}
          {files.kind === 'error' && (
            <p className={smallMutedClass} data-testid="storage-files-error">
              Could not measure Nimbalyst&apos;s files on disk: {files.message}
            </p>
          )}
        </>
      )}

      <div className="storage-inside flex flex-col gap-2 pt-3 border-t border-[var(--nim-border)]">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-semibold text-[var(--nim-text)]">Inside the database</span>
          {!analysisUnsupported && (
            <button
              type="button"
              data-testid="storage-analyze"
              className={buttonClass}
              onClick={() => void runAnalysis()}
              disabled={analyzing}
            >
              {analyzing ? 'Analyzing…' : analysis ? 'Analyze again' : 'Analyze database'}
            </button>
          )}
        </div>
        {analysisUnsupported ? (
          <p className={smallMutedClass} data-testid="storage-analysis-unsupported">{analysisUnsupported}</p>
        ) : !analysis && !analyzing ? (
          <p className={smallMutedClass}>
            Measures each table and index, and stored messages by type. It reads the whole database, so it runs only when you ask.
          </p>
        ) : null}
        {analyzing && (
          <div className="storage-analysis-progress flex flex-col gap-1" data-testid="storage-analysis-progress">
            <div className="flex items-center justify-between">
              <span className={smallMutedClass}>{progressText(progress)}</span>
              <button type="button" className={buttonClass} onClick={cancelAnalysis}>Cancel analysis</button>
            </div>
            {progress && progress.total > 0 ? (
              <progress className="w-full h-1.5" value={Math.min(progress.processed, progress.total)} max={progress.total} />
            ) : (
              <progress className="w-full h-1.5" />
            )}
          </div>
        )}
        {analysisError && (
          <p className="text-sm text-[var(--nim-error)]" role="alert" data-testid="storage-analysis-error">{analysisError}</p>
        )}
        {analysis && <AnalysisResults analysis={analysis} staleReason={staleReason} />}
      </div>
    </div>
  );
}

function FileAccounting({
  files,
  summary,
  backupCopiesKept,
  refreshButton,
}: {
  files: Extract<FilesState, { kind: 'ok' }>;
  summary: StorageSummary | null;
  backupCopiesKept: number | undefined;
  refreshButton: React.ReactNode;
}) {
  const of = (...kinds: FileKind[]) => files.files.filter((f) => kinds.includes(f.kind));
  const dbFiles = of('database', 'journal');
  const backups = of('backup').sort(byNewest);
  const legacy = of('legacy').sort(byNewest);
  const recovery = of('recovery').sort(byNewest);
  const other = of('other').sort((a, b) => b.bytes - a.bytes);

  const dbBytes = sumBytes(dbFiles);
  const backupBytes = sumBytes(backups);
  const legacyBytes = sumBytes(legacy);
  const recoveryBytes = sumBytes(recovery);
  const olderBytes = legacyBytes + recoveryBytes;
  const otherBytes = sumBytes(other);
  const total = files.totalBytes;

  const segments: Segment[] = [
    { key: 'database', label: 'Active database', bytes: dbBytes, color: FILE_COLORS.database },
    { key: 'backups', label: 'Backups', bytes: backupBytes, color: FILE_COLORS.backups },
    { key: 'legacy', label: 'Earlier database versions', bytes: legacyBytes, color: FILE_COLORS.legacy },
    { key: 'recovery', label: 'Recovery copies', bytes: recoveryBytes, color: FILE_COLORS.recovery, opacity: 0.55 },
    { key: 'other', label: 'Other', bytes: otherBytes, color: FILE_COLORS.other },
  ];

  let retention: string | null = null;
  if (backupCopiesKept !== undefined) {
    retention = backups.length > backupCopiesKept
      ? `${backups.length} on disk. The setting below keeps ${backupCopiesKept}.`
      : `The setting below keeps ${backupCopiesKept}.`;
  }

  return (
    <div className="storage-file-accounting flex flex-col gap-3">
      <div>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-baseline gap-2">
            <span className="text-sm text-[var(--nim-text)]">Local databases and backups</span>
            <span className="text-xl font-semibold text-[var(--nim-text)] tabular-nums" data-testid="storage-total">
              {formatSize(total)}
            </span>
            <span className={smallMutedClass}>on disk</span>
          </div>
          {refreshButton}
        </div>
        {files.partial && (
          <p className={smallMutedClass} data-testid="storage-files-partial">
            Some files could not be measured. The total may be higher.
          </p>
        )}
      </div>

      <StackedBar segments={segments} total={total} label="Local databases and backups on disk" testId="storage-files-bar" />

      <div className="storage-parts flex flex-col gap-3">
        <div className="storage-part" data-testid="storage-part-database">
          <PartHeader
            color={FILE_COLORS.database}
            label={<>Active database <span className={`${smallMutedClass} font-normal`}>on disk, with write-ahead log</span></>}
            bytes={dbBytes}
            total={total}
          />
          <FileList files={dbFiles} />
          {summary && (
            <div className="ml-[18px] mt-1">
              <SummaryFigures summary={summary} />
            </div>
          )}
        </div>

        <div className="storage-part" data-testid="storage-part-backups">
          <PartHeader
            color={FILE_COLORS.backups}
            label={<span data-testid="storage-backup-count">{plural(backups.length, 'backup', 'backups')}</span>}
            bytes={backupBytes}
            total={total}
          />
          {backups.length > 0 && <FileList files={backups} testId="storage-backup-row" />}
          <p className={`${smallMutedClass} ml-[18px]`}>
            Backups keep removed data until they are replaced.
            {retention ? ` ${retention}` : ''}
          </p>
        </div>

        {olderBytes > 0 && (
          <div className="storage-part" data-testid="storage-part-older">
            <div className="flex items-center gap-2">
              <span className="w-2.5 shrink-0" aria-hidden />
              <span className="text-sm font-medium text-[var(--nim-text)] flex-1">Older copies</span>
              <span className={sizeClass}>{formatSize(olderBytes)}</span>
              <span className={`${smallMutedClass} w-10 text-right tabular-nums`}>{formatShare(olderBytes, total)}</span>
            </div>
            <p className={`${smallMutedClass} ml-[18px]`}>
              The backup setting leaves these migration and recovery copies in place.
            </p>
            <div className="flex flex-col gap-1 mt-1">
              {legacy.length > 0 && (
                <OlderGroup testId="storage-part-legacy" label="Earlier database versions" files={legacy} bytes={legacyBytes} total={total} color={FILE_COLORS.legacy} />
              )}
              {recovery.length > 0 && (
                <OlderGroup testId="storage-part-recovery" label="Recovery copies" files={recovery} bytes={recoveryBytes} total={total} color={FILE_COLORS.recovery} opacity={0.55} />
              )}
            </div>
          </div>
        )}

        {otherBytes > 0 && (
          <div className="storage-part" data-testid="storage-part-other">
            <PartHeader color={FILE_COLORS.other} label="Other database and backup files" bytes={otherBytes} total={total} />
            {other.length > 1 && <FileList files={other} />}
          </div>
        )}
      </div>
    </div>
  );
}

function OlderGroup({ testId, label, files, bytes, total, color, opacity }: {
  testId: string;
  label: string;
  files: StorageFile[];
  bytes: number;
  total: number;
  color: string;
  opacity?: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="storage-older-group ml-[18px]"
      data-testid={testId}
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary
        className="flex items-center gap-1.5 cursor-pointer list-none [&::-webkit-details-marker]:hidden rounded hover:bg-nim-hover"
        aria-label={`${label}, ${plural(files.length, 'item', 'items')}, ${formatSize(bytes)}. ${open ? 'Hide' : 'Show'} items`}
      >
        <MaterialSymbol
          icon="chevron_right"
          size={16}
          className={open ? 'text-[var(--nim-text-muted)] transition-transform rotate-90' : 'text-[var(--nim-text-muted)] transition-transform'}
        />
        <Swatch color={color} opacity={opacity} />
        <span className="text-sm text-[var(--nim-text)] flex-1">
          {label} <span className={smallMutedClass}>{plural(files.length, 'item', 'items')}</span>
        </span>
        <span className={sizeClass}>{formatSize(bytes)}</span>
        <span className={`${smallMutedClass} w-10 text-right tabular-nums`}>{formatShare(bytes, total)}</span>
      </summary>
      <div className="ml-[22px]">
        <FileList files={files} />
      </div>
    </details>
  );
}

function AnalysisResults({ analysis, staleReason }: { analysis: StorageAnalysis; staleReason: string | null }) {
  const measured = formatDate(analysis.analyzedAt);
  const largestMessage = analysis.messages[0]?.bytes ?? 0;
  const groupRows = analysis.groups.map((g, i) => (
    <PartHeader
      key={`${g.label}-${i}`}
      color="var(--nim-primary)"
      opacity={rankOpacity(i)}
      label={<span className="font-normal break-words">{g.label}</span>}
      bytes={g.bytes}
      total={analysis.databaseBytes}
    />
  ));
  const groupSegments: Segment[] = analysis.groups.map((g, i) => ({
    key: `${g.label}-${i}`,
    label: g.label,
    bytes: g.bytes,
    color: 'var(--nim-primary)',
    opacity: rankOpacity(i),
  }));

  return (
    <div className="storage-analysis-results flex flex-col gap-4">
      {staleReason && (
        <p className={smallMutedClass} data-testid="storage-analysis-stale">
          {staleReason} Analyze again to update.
        </p>
      )}

      {analysis.groupsUnavailable ? (
        <p className={smallMutedClass} data-testid="storage-analysis-groups-unavailable">
          Table and index sizes are not available on this database build. Stored messages are measured below.
        </p>
      ) : (
        <div className="storage-analysis flex flex-col gap-2" data-testid="storage-analysis">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-sm text-[var(--nim-text)]">Database pages by table and index</span>
            <span className={smallMutedClass}>
              {formatSize(analysis.databaseBytes)}{measured ? `, measured ${measured}` : ''}
            </span>
          </div>
          <StackedBar segments={groupSegments} total={analysis.databaseBytes} label="Database pages" testId="storage-analysis-bar" />
          <div className="flex flex-col gap-1">
            {groupRows.slice(0, 5)}
            {groupRows.length > 5 && (
              <details>
                <summary className={`${smallMutedClass} cursor-pointer`}>{plural(groupRows.length - 5, 'more group', 'more groups')}</summary>
                <div className="flex flex-col gap-1 mt-1">{groupRows.slice(5)}</div>
              </details>
            )}
          </div>
        </div>
      )}

      <div className="storage-message-breakdown flex flex-col gap-2" data-testid="storage-message-breakdown">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-sm text-[var(--nim-text)]">Stored messages by type</span>
          <span className={smallMutedClass}>{plural(analysis.messageCount, 'message', 'messages')}</span>
        </div>
        <p className={smallMutedClass}>
          These sizes include content, metadata and extracted search text within the database. Images are counted separately when identified. Preview cleanup to see how much you can remove.
        </p>
        {analysis.unclassifiedCount > 0 && (
          <p className={smallMutedClass} data-testid="storage-unclassified">
            {plural(analysis.unclassifiedCount, 'message', 'messages')} ({formatSize(analysis.unclassifiedBytes)}) exceeded the size limit for detailed analysis. Their bytes are included, but images and tool activity within them may be undercounted.
          </p>
        )}
        {analysis.messages.length === 0 ? (
          <p className={mutedClass}>No stored messages.</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {analysis.messages.map((m, i) => (
              <div
                key={`${m.label}-${i}`}
                className="storage-message-row grid grid-cols-[minmax(6rem,14rem)_minmax(3rem,1fr)_auto] items-center gap-x-2"
              >
                <span className="text-sm text-[var(--nim-text)] min-w-0 break-words">{m.label}</span>
                <span className="h-2 rounded bg-[var(--nim-bg-tertiary)] overflow-hidden" aria-hidden>
                  <span
                    className="block h-full rounded bg-[var(--nim-info)]"
                    style={{ width: `${largestMessage > 0 ? (m.bytes / largestMessage) * 100 : 0}%`, minWidth: m.bytes > 0 ? 2 : 0 }}
                  />
                </span>
                <span className={`${sizeClass} text-right`}>{formatSize(m.bytes)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
