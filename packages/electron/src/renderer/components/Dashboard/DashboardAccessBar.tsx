/**
 * The host toolbar above a dashboard frame. It is Nimbalyst UI, outside the
 * page: the page cannot draw into it, read it or click it. It lists the
 * sources the page asked for, lets the user choose a local report for one,
 * shows the file, its fields and the refresh interval before access is
 * allowed, and offers Refresh and Disconnect afterwards.
 */
import { useEffect, useState, type JSX } from 'react';
import type { DashboardAccessState, DashboardAliasState, DashboardCollectorReview, DashboardReportReview } from '../../../shared/dashboardView';

export interface DashboardAccessActions {
  choose(alias: string, prepared?: boolean): Promise<DashboardReportReview | { error: string }>;
  cancelReview(alias: string): void;
  grant(alias: string, mode: 'once' | 'refresh', fields: string[], reviewId: string): Promise<void>;
  refresh(alias: string): void;
  disconnect(alias: string): void;
  /** Mount a fresh frame after the view was closed for lost access. */
  reload(): void;
  /** Open the document's local history to see what changed. */
  viewChanges?(): void;
}

const BUTTON = 'dashboard-access-button px-2 py-0.5 rounded border border-nim bg-nim text-nim cursor-pointer disabled:opacity-50 disabled:cursor-default';
const PRIMARY = 'px-3 py-1 rounded font-medium bg-nim-primary text-white hover:bg-nim-primary-hover disabled:opacity-50';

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
      <RunKind collector={review.collector} testId="dashboard-access-review-kind" />
      {review.collector ? <Collector collector={review.collector} testId="dashboard-access-review-collector" /> : null}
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
          {entry.collector ? <Collector collector={entry.collector} testId="dashboard-access-collector" /> : null}
          {entry.collectorOutput ? (
            <details data-testid="dashboard-access-collector-output">
              <summary className="cursor-pointer text-nim-warning">Show the output of the last failed run</summary>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all select-text text-nim-muted">{entry.collectorOutput}</pre>
            </details>
          ) : null}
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
                {entry.running ? 'Running collector…' : entry.reading ? 'Reading…' : 'Refresh'}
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

/**
 * The Run Manager target Refresh runs before rereading the report: its exact command,
 * folder, environment and the scripts bound by digest. Shown in trusted host UI only.
 */
function Collector({ collector, testId }: { collector: DashboardCollectorReview; testId: string }) {
  const env = Object.entries(collector.env ?? {});
  return (
    <div className="dashboard-access-collector flex flex-col gap-0.5 text-nim-muted" data-testid={testId} data-run-target={collector.runTarget}>
      {collector.problem ? (
        <div className="text-nim-warning">Collector <code>{collector.runTarget}</code>: {collector.problem}</div>
      ) : (
        <>
          <div>
            Refresh first runs, in the background, <span className="font-medium text-nim">{collector.name ?? collector.runTarget}</span> (<code>{collector.runTarget}</code>)
            {' '}and waits up to {Math.round(collector.timeoutMs / 1000)} seconds:
          </div>
          <code className="break-all select-text text-nim" data-testid={`${testId}-command`}>{collector.command}</code>
          {collector.cwd ? <div>In <code className="break-all select-text">{collector.cwd}</code></div> : null}
          {env.length ? <div className="break-all select-text">Environment: {env.map(([key, value]) => `${key}=${value}`).join(' ')}</div> : null}
          {collector.scripts?.length ? (
            <div className="break-all select-text" title={collector.scripts.map(script => script.path).join('\n')}>
              Bound to {collector.scripts.length} file{collector.scripts.length === 1 ? '' : 's'} of collector code
              {' '}({collector.scripts[0].path}{collector.scripts.length > 1 ? ' and others in its folder' : ''}).
              A change to the command or any of these files needs a new review.
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** Whether recurring access to this source runs project code, or only reads a file. */
function RunKind({ collector, testId }: { collector?: DashboardCollectorReview; testId: string }) {
  const runs = !!collector && !collector.problem;
  return (
    <div className={`dashboard-access-kind font-medium ${runs ? 'text-nim-warning' : 'text-nim-muted'}`} data-testid={testId}
      data-runs={runs ? 'true' : 'false'}>
      {runs ? 'Allow refresh also runs this command in the background on Refresh and on schedule.' : 'Read only: Refresh rereads the file and runs nothing.'}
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

interface Connection {
  alias: string;
  label: string;
  review?: DashboardReportReview;
  error?: string;
  selected: boolean;
  fields: string[];
}

export function DashboardAccessBar({ state, notice, closed = false, actions }: {
  state: DashboardAccessState | null;
  notice: string | null;
  /** The frame was destroyed because access was lost; offer to load it again. */
  closed?: boolean;
  actions: DashboardAccessActions;
}): JSX.Element {
  const [open, setOpen] = useState<string | null>(null);
  const [batch, setBatch] = useState<Connection[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const aliases = state?.aliases ?? [];
  const available = aliases.filter(entry => entry.connectionLabel && entry.mode === 'none');
  const selected = batch?.filter(item => item.selected && item.review) ?? [];
  const connect = async () => {
    setOpen(null);
    setBatch([]);
    setBusy(true);
    setMessage('');
    const rows = await Promise.all(available.map(async entry => {
      const base = { alias: entry.alias, label: entry.connectionLabel! };
      try {
        const review = await actions.choose(entry.alias, true);
        if ('error' in review) return { ...base, selected: false, fields: [], error: review.error };
        return { ...base, review, selected: review.fields.length > 0, fields: review.fields };
      } catch (error) {
        return { ...base, selected: false, fields: [], error: String(error) };
      }
    }));
    setBatch(rows);
    setBusy(false);
  };
  const change = (row: Connection, update: Partial<Connection>) =>
    setBatch(current => current?.map(item => item.alias === row.alias ? { ...item, ...update } : item) ?? null);
  const finish = async (mode?: 'once' | 'refresh') => {
    setBusy(true);
    const errors: string[] = [];
    for (const item of batch ?? []) {
      if (!item.review) continue;
      if (!mode || !item.selected) {
        actions.cancelReview(item.alias);
        continue;
      }
      try {
        await actions.grant(item.alias, mode, item.fields, item.review.id);
      } catch (error) {
        actions.cancelReview(item.alias);
        errors.push(item.label + ' — ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    setBatch(null);
    setBusy(false);
    setMessage(errors.join(' '));
  };
  const changed = aliases.filter(entry => entry.mode !== 'none' && entry.changedSinceApproval)
    .map(entry => entry.changedSinceApproval!).sort((a, b) => b.at.localeCompare(a.at))[0];
  // A saved grant that cannot be used right now (untrusted project) is not a connection.
  const connected = !state?.blocked && aliases.some(entry => entry.mode !== 'none');
  const refreshable = aliases.filter(entry => entry.mode === 'refresh');
  const reading = refreshable.some(entry => entry.reading);
  // Open the review automatically when the user just chose a report.
  useEffect(() => {
    const reviewing = aliases.find(entry => entry.review);
    if (reviewing && !batch) setOpen(reviewing.alias);
  }, [aliases, batch]);
  const current = aliases.find(entry => entry.alias === open) ?? null;
  return (
    <div className="dashboard-access-bar flex flex-col bg-nim-secondary border-b border-nim text-[12px]" data-testid="dashboard-access-bar"
      data-connected={connected ? 'true' : 'false'}>
      <div className="flex items-center gap-2 px-3 py-1.5 flex-wrap">
        <span className="dashboard-access-badge px-1.5 rounded border border-nim text-nim font-medium" data-testid="dashboard-access-badge">
          {connected ? 'Connected' : 'Preview only'}
        </span>
        {available.length > 0 && !state?.blocked && !closed && !batch && (
          <button type="button" className={PRIMARY} data-testid="dashboard-connect" onClick={connect}>
            Connect dashboard
          </button>
        )}
        <span className="text-nim-muted">
          {connected ? 'Approved local reports only. No network.' : 'No project data or network.'}
        </span>
        {connected && !closed && !batch && refreshable.length > 0 && (
          <button type="button" className={BUTTON} data-testid="dashboard-refresh-all"
            title={refreshable.some(entry => entry.collector && !entry.collector.problem)
              ? 'Run the approved collectors, then reread every local report approved for refresh.'
              : 'Reread all local reports approved for refresh.'}
            disabled={reading} onClick={() => refreshable.forEach(entry => actions.refresh(entry.alias))}>
            {reading ? 'Refreshing…' : 'Refresh all'}
          </button>
        )}
        {!batch && aliases.map(entry => (
          <button key={entry.alias} type="button"
            className={`dashboard-access-source px-2 py-0.5 rounded border ${open === entry.alias ? 'border-nim-focus' : 'border-nim'} text-nim`}
            data-testid="dashboard-access-source" data-alias={entry.alias} data-mode={entry.mode} data-stale={entry.stale ? 'true' : 'false'}
            aria-expanded={open === entry.alias}
            onClick={() => setOpen(open === entry.alias ? null : entry.alias)}>
            {entry.connectionLabel ?? <code>{entry.alias}</code>}
            <span className="text-nim-muted"> · {entry.mode === 'none' ? (entry.review ? 'review' : 'not connected') : entry.stale ? 'stale' : entry.mode === 'once' ? 'once' : 'connected'}</span>
          </button>
        ))}
      </div>
      {batch && !closed && (
        <div className="flex flex-col gap-2 px-3 pb-2" data-testid="dashboard-connection-review">
          <strong className="text-nim">{busy && !batch.length ? 'Checking local sources…' : 'Choose what to share with this dashboard'}</strong>
          <span className="text-nim-muted">Only selected fields are shared. Expand a source to see its file, its collector command and change fields. Recurring access rereads local files, after running the approved collector, while this tab is visible.</span>
          {batch.map(item => {
            const { review } = item;
            return (
              <div key={item.alias} className="flex items-start gap-2">
                <input type="checkbox" aria-label={item.label} data-connection={item.alias} checked={item.selected}
                  disabled={busy || !review} onChange={() => change(item, { selected: !item.selected })} />
                {review ? (
                  <div className="min-w-0 grow flex flex-col gap-1">
                  <RunKind collector={review.collector} testId="dashboard-connection-kind" />
                  {/* The command stays visible for every source that will run one; only fields collapse. */}
                  {review.collector ? <Collector collector={review.collector} testId="dashboard-connection-collector" /> : null}
                  <details className="min-w-0" data-connection-fields={item.alias}>
                    <summary className="cursor-pointer text-nim">
                      <strong>{item.label}</strong> · {item.fields.length} of {review.fields.length} fields · {every(review.intervalMs)}
                      {review.complete ? '' : ' · partial'}
                      {review.target && <span className="text-nim-muted break-all"> · Declared by file: {review.target}</span>}
                    </summary>
                    <div className="break-all select-text text-nim-muted">{review.path}</div>
                    <div className="text-nim-muted">{review.rowCount} rows · {when(review.sourceTime)}</div>
                    <fieldset disabled={busy || !item.selected} className="flex flex-wrap gap-x-3 gap-y-1">
                      {review.fields.map(field => (
                        <label key={field} className="inline-flex gap-1 items-center text-nim">
                          <input type="checkbox" data-field={field} checked={item.fields.includes(field)}
                            onChange={event => change(item, { fields: event.target.checked
                              ? [...item.fields, field] : item.fields.filter(f => f !== field) })} />
                          {field}
                        </label>
                      ))}
                    </fieldset>
                  </details>
                  </div>
                ) : <span className="text-nim-warning">{item.label} — {item.error}</span>}
              </div>
            );
          })}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={PRIMARY} data-testid="dashboard-allow-selected"
              disabled={busy || !!state?.blocked || !selected.length || selected.some(row => !row.fields.length)}
              onClick={() => finish('refresh')}>Allow refresh for {selected.length} {selected.length === 1 ? 'source' : 'sources'}</button>
            <button type="button" className={BUTTON} disabled={busy || !!state?.blocked || !selected.length || selected.some(row => !row.fields.length)}
              onClick={() => finish('once')}>Allow once</button>
            <button type="button" className={BUTTON} disabled={busy} onClick={() => finish()}>Cancel</button>
          </div>
        </div>
      )}
      {message && <div className="px-3 pb-2 text-nim-error" role="alert">{message}</div>}
      {changed && !closed ? (
        <div className="flex items-center gap-2 px-3 pb-1.5" data-testid="dashboard-access-changed" data-via={changed.via}>
          <span className="text-nim-muted">
            {changed.via === 'agent' ? 'An agent in Nimbalyst' : 'You'} changed this page since access was approved
            ({when(changed.at)}). Access was kept.
          </span>
          {actions.viewChanges ? (
            <button type="button" className={BUTTON} data-testid="dashboard-view-changes" onClick={() => actions.viewChanges!()}>View changes</button>
          ) : null}
        </div>
      ) : null}
      {state?.blocked ? <div className="px-3 pb-1.5 text-nim-warning" data-testid="dashboard-access-blocked">{state.blocked}</div> : null}
      {notice || closed ? (
        <div className="flex items-center gap-2 px-3 pb-1.5">
          {notice ? <span className="text-nim-muted" data-testid="dashboard-access-view-notice">{notice}</span> : null}
          {closed ? <button type="button" className={BUTTON} onClick={() => actions.reload()}>Reload dashboard</button> : null}
        </div>
      ) : null}
      {current && !batch ? <Detail entry={current} actions={actions} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}
