/**
 * The host toolbar above a dashboard frame. It is Nimbalyst UI, outside the
 * page: the page cannot draw into it, read it or click it. It lists the
 * sources the page asked for, lets the user choose a local report for one,
 * shows the file, its fields and the refresh interval before access is
 * allowed, and offers Refresh and Disconnect afterwards.
 */
import { useEffect, useState, type JSX } from 'react';
import type { DashboardAccessState, DashboardAliasState, DashboardReportReview } from '../../../shared/dashboardView';

export interface DashboardAccessActions {
  choose(alias: string): Promise<DashboardReportReview | { error: string }>;
  cancelReview(alias: string): void;
  grant(alias: string, mode: 'once' | 'refresh', fields: string[], reviewId: string): Promise<void>;
  refresh(alias: string): void;
  disconnect(alias: string): void;
  /** Mount a fresh frame after the view was closed for lost access. */
  reload(): void;
}

const BUTTON = 'dashboard-access-button px-2 py-0.5 rounded border border-nim bg-nim text-nim cursor-pointer disabled:opacity-50 disabled:cursor-default';

function every(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 1440 && minutes % 1440 === 0) return minutes === 1440 ? 'daily' : `every ${minutes / 1440} days`;
  if (minutes >= 60 && minutes % 60 === 0) return minutes === 60 ? 'every hour' : `every ${minutes / 60} hours`;
  return `every ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

function when(iso: string | undefined): string {
  if (!iso) return 'unknown';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function Review({ entry, review, actions, onError }: {
  entry: DashboardAliasState; review: DashboardReportReview; actions: DashboardAccessActions; onError: (message: string) => void;
}): JSX.Element {
  // Keyed by review id by the caller: state publications for other reasons keep these choices.
  const [fields, setFields] = useState<string[]>(review.fields);
  const toggle = (field: string) => setFields(current =>
    current.includes(field) ? current.filter(item => item !== field) : [...current, field]);
  const allow = (mode: 'once' | 'refresh') => {
    void actions.grant(entry.alias, mode, fields, review.id).catch((error: unknown) =>
      onError(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error)));
  };
  return (
    <div className="dashboard-access-review flex flex-col gap-2" data-testid="dashboard-access-review">
      <div>
        <span className="text-nim-muted">Report </span>
        <span className="font-medium text-nim">{review.name}</span>
        <div className="text-nim-faint break-all select-text" data-testid="dashboard-access-review-path">{review.path}</div>
      </div>
      <DeclaredTarget target={review.target} testId="dashboard-access-review-target" />
      <div className="text-nim-muted">
        {review.rowCount} row{review.rowCount === 1 ? '' : 's'}, {review.complete ? 'complete' : 'partial'}, source time {when(review.sourceTime)}.
        {' '}With recurring access the host reads it again {every(review.intervalMs)} while this dashboard is visible.
      </div>
      <fieldset className="flex flex-wrap gap-x-3 gap-y-1" data-testid="dashboard-access-fields">
        <legend className="text-nim-muted mb-1">Fields shared with the page</legend>
        {review.fields.map(field => (
          <label key={field} className="inline-flex items-center gap-1 text-nim">
            <input type="checkbox" checked={fields.includes(field)} onChange={() => toggle(field)} data-field={field} />
            <code>{field}</code>
          </label>
        ))}
      </fieldset>
      <div className="flex gap-2">
        <button type="button" className={BUTTON} disabled={!fields.length} onClick={() => allow('once')}>Allow once</button>
        <button type="button" className={`${BUTTON} border-nim-focus`} disabled={!fields.length} onClick={() => allow('refresh')}>
          Allow refresh
        </button>
        <button type="button" className={BUTTON} onClick={() => actions.cancelReview(entry.alias)}>Cancel</button>
      </div>
    </div>
  );
}

function Detail({ entry, actions, onClose }: { entry: DashboardAliasState; actions: DashboardAccessActions; onClose: () => void }): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const choose = () => {
    setError(null);
    void actions.choose(entry.alias).then(result => { if ('error' in result) setError(result.error); });
  };
  return (
    <div className="dashboard-access-detail flex flex-col gap-2 px-3 py-2 border-t border-nim text-[12px]" data-testid="dashboard-access-detail" data-alias={entry.alias}>
      {entry.notice ? <div className="text-nim-warning" data-testid="dashboard-access-notice">{entry.notice}</div> : null}
      {error ? <div className="text-nim-error" role="alert" data-testid="dashboard-access-error">{error}</div> : null}
      {entry.review ? (
        <Review key={entry.review.id} entry={entry} review={entry.review} actions={actions} onError={setError} />
      ) : entry.mode === 'none' ? (
        <div className="flex flex-col gap-2">
          <div className="text-nim-muted">
            This dashboard asks for <code>{entry.alias}</code>. It gets no data until you choose a local report and allow access.
          </div>
          <div><button type="button" className={BUTTON} onClick={choose}>Choose report…</button></div>
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <div className="text-nim">
            {entry.mode === 'once' ? 'Allowed once: ' : `Refreshing ${every(entry.intervalMs)} while visible: `}
            <span className="font-medium">{entry.report?.name}</span>
          </div>
          <div className="text-nim-faint break-all select-text">{entry.report?.path}</div>
          {entry.target !== undefined && <DeclaredTarget target={entry.target} testId="dashboard-access-target" />}
          <div className="text-nim-muted">Fields shared: {entry.fields?.join(', ') || 'none'}</div>
          <div className="text-nim-muted" data-testid="dashboard-access-source-time">
            Source time {when(entry.sourceTime)}{entry.rowCount !== undefined ? `, ${entry.rowCount} rows` : ''}{entry.complete === false ? ', partial' : ''}
          </div>
          {entry.stale ? (
            <div className="text-nim-warning" data-testid="dashboard-access-stale">
              The last read failed{entry.error ? `: ${entry.error}` : '.'} The page shows the earlier result, marked stale.
            </div>
          ) : entry.error ? <div className="text-nim-error">{entry.error}</div> : null}
          {entry.excludedFields?.length ? (
            <div className="text-nim-muted" data-testid="dashboard-access-excluded-fields">
              Not shared (you left these out): {entry.excludedFields.join(', ')}.
            </div>
          ) : null}
          {entry.newFields?.length ? (
            <div className="text-nim-muted" data-testid="dashboard-access-new-fields">
              Not shared (new in the report since you reviewed it): {entry.newFields.join(', ')}. Review access again to share them.
            </div>
          ) : null}
          {entry.unsharedFields?.length ? (
            <div className="text-nim-muted" data-testid="dashboard-access-unshared-fields">
              Not shared: {entry.unsharedFields.join(', ')}. Review access again to share them.
            </div>
          ) : null}
          <div className="flex gap-2 pt-1">
            {entry.mode === 'refresh' ? (
              <button type="button" className={BUTTON} disabled={entry.reading} onClick={() => actions.refresh(entry.alias)}>
                {entry.reading ? 'Reading…' : 'Refresh'}
              </button>
            ) : null}
            <button type="button" className={BUTTON} onClick={() => actions.disconnect(entry.alias)}>Disconnect</button>
          </div>
        </div>
      )}
      <div>
        <button type="button" className={BUTTON} onClick={onClose}>Hide details</button>
      </div>
    </div>
  );
}

/** The report's own source label. It comes from the file, so it is shown as declared, not verified. */
function DeclaredTarget({ target, testId }: { target: string | null; testId: string }) {
  return (
    <div className="dashboard-access-target text-nim-muted" data-testid={testId} data-target={target ?? ''}>
      {target === null
        ? 'No declared source. Approved as a local file.'
        : <>Declared source <span className="font-medium text-nim break-all select-text">{target}</span> (stated by the file, not verified)</>}
    </div>
  );
}

export function DashboardAccessBar({ state, notice, closed = false, actions }: {
  state: DashboardAccessState | null;
  notice: string | null;
  /** The frame was destroyed because access was lost; offer to load it again. */
  closed?: boolean;
  actions: DashboardAccessActions;
}): JSX.Element {
  const [open, setOpen] = useState<string | null>(null);
  const aliases = state?.aliases ?? [];
  // A saved grant that cannot be used right now (untrusted project) is not a connection.
  const connected = !state?.blocked && aliases.some(entry => entry.mode !== 'none');
  const refreshable = aliases.filter(entry => entry.mode === 'refresh');
  const reading = refreshable.some(entry => entry.reading);
  // Open the review automatically when the user just chose a report.
  useEffect(() => {
    const reviewing = aliases.find(entry => entry.review);
    if (reviewing) setOpen(reviewing.alias);
  }, [aliases]);
  const current = aliases.find(entry => entry.alias === open) ?? null;
  return (
    <div className="dashboard-access-bar flex flex-col bg-nim-secondary border-b border-nim text-[12px]" data-testid="dashboard-access-bar"
      data-connected={connected ? 'true' : 'false'}>
      <div className="flex items-center gap-2 px-3 py-1.5 flex-wrap">
        <span className="dashboard-access-badge px-1.5 rounded border border-nim text-nim font-medium" data-testid="dashboard-access-badge">
          {connected ? 'Connected' : 'Preview only'}
        </span>
        <span className="text-nim-muted">
          {connected ? 'Approved local reports only. No network.' : 'No project data or network.'}
        </span>
        {connected && !closed && refreshable.length > 0 && (
          <button type="button" className={BUTTON} data-testid="dashboard-refresh-all"
            title="Reread all local reports approved for refresh. Collectors run separately."
            disabled={reading} onClick={() => refreshable.forEach(entry => actions.refresh(entry.alias))}>
            {reading ? 'Refreshing…' : 'Refresh all'}
          </button>
        )}
        {aliases.map(entry => (
          <button key={entry.alias} type="button"
            className={`dashboard-access-source px-2 py-0.5 rounded border ${open === entry.alias ? 'border-nim-focus' : 'border-nim'} text-nim`}
            data-testid="dashboard-access-source" data-alias={entry.alias} data-mode={entry.mode} data-stale={entry.stale ? 'true' : 'false'}
            aria-expanded={open === entry.alias}
            onClick={() => setOpen(open === entry.alias ? null : entry.alias)}>
            <code>{entry.alias}</code>
            <span className="text-nim-muted"> · {entry.mode === 'none' ? (entry.review ? 'review' : 'not connected') : entry.stale ? 'stale' : entry.mode === 'once' ? 'once' : 'connected'}</span>
          </button>
        ))}
      </div>
      {state?.blocked ? <div className="px-3 pb-1.5 text-nim-warning" data-testid="dashboard-access-blocked">{state.blocked}</div> : null}
      {notice || closed ? (
        <div className="flex items-center gap-2 px-3 pb-1.5">
          {notice ? <span className="text-nim-muted" data-testid="dashboard-access-view-notice">{notice}</span> : null}
          {closed ? <button type="button" className={BUTTON} onClick={() => actions.reload()}>Reload dashboard</button> : null}
        </div>
      ) : null}
      {current ? <Detail entry={current} actions={actions} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}
