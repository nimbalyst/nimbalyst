/**
 * Per-view dashboard access: which aliases the page asked for, which the user
 * approved, the latest delivered snapshot, refresh scheduling and "since your
 * last visit". Main owns all of it; the renderer only relays page messages
 * and renders the toolbar from `state()`.
 *
 * Authority rules:
 * - The page names an alias. Only the user's choice in the host toolbar picks
 *   a report path, and only for this document's exact bytes (`doc.digest`).
 * - Every delivery re-checks that the view is current and that the alias's
 *   grant generation is unchanged, so a read that finishes after a disconnect,
 *   an edit (a new view), a disabled extension or a closed tab is discarded.
 * - Reports are re-validated here and copied down to the approved fields.
 * - Repeated page reads return the latest snapshot; only the host reads the
 *   report again (on approval, Refresh, or the interval while visible).
 */
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { DashboardAccessState, DashboardAliasState, DashboardCollectorReview, DashboardReportReview } from '../../shared/dashboardView';
import { DASHBOARD_ACCESS_CHANGED_EVENT, DASHBOARD_ACCESS_EVENT, DASHBOARD_SNAPSHOT_EVENT } from '../../shared/dashboardView';
import {
  DASHBOARD_LIMITS,
  DASHBOARD_UNAVAILABLE,
  describeTarget,
  intervalForAlias,
  isDashboardAlias,
  reportFieldNames,
  shapeSnapshot,
  classifyReportSource,
  validateDashboardReport,
  type DashboardReport,
  type DashboardSnapshot,
} from './dashboardAccess';
import type { DashboardCollectorConsent, DashboardDocumentIdentity, DashboardGrantStore } from './dashboardGrantStore';
import { RUN_TARGET_ID, collectorTimeoutMs, sameEnv, type CollectorArtifacts, type CollectorRunResult, type DescribeResult } from './dashboardCollector';

export type DashboardReportRead = { ok: true; report: unknown } | { ok: false; message: string };

export interface DashboardAccessDeps {
  store: DashboardGrantStore;
  reportsDirectory?: string;
  /** Trusted file selection in main; resolves to the chosen path or null. */
  chooseReport: (alias: string) => Promise<string | null>;
  /** The extension backend reader. */
  readReport: (path: string) => Promise<DashboardReportRead>;
  now: () => Date;
  /** A reason reads cannot run right now (untrusted project, disabled extension), or null. */
  blockedReason?: () => Promise<string | null>;
  /** Run Manager, for sources whose connection names a `runTarget`. Absent: such sources only reread. */
  collectors?: {
    describe: (runTarget: string) => Promise<DescribeResult>;
    /** The collector code the command runs, bound by digest, or why it cannot be bound. */
    scripts: (command: string, cwd: string | null) => Promise<CollectorArtifacts>;
    /**
     * Run to completion in the background within the consent's deadline. Never starts a second
     * run of the same target. Aborting withdraws this caller; Run Manager stops the run only if
     * nobody else waits for it and it did not start elsewhere.
     */
    run: (consent: DashboardCollectorConsent, signal: AbortSignal) => Promise<CollectorRunResult>;
  };
}

export interface DashboardViewBinding {
  handle: string;
  doc: DashboardDocumentIdentity & { digest: string };
  /** Owner window, frame, project and extension are all still the ones bound to this view. */
  isCurrent: () => boolean;
  send: (channel: string, payload: unknown) => void;
}

interface Grant {
  mode: 'once' | 'refresh';
  reportPath: string;
  /** Bound to consent: every later read must declare exactly this, or nothing when null. */
  target: string | null;
  /** Fields the user saw in the review, known only for a grant made in this view; never persisted. */
  reviewed?: string[];
  fields: string[];
  intervalMs: number;
  /** The approved collector Refresh runs first, bound to its command and script digests. */
  collector?: DashboardCollectorConsent;
}

interface Pending {
  report: DashboardReport;
  review: DashboardReportReview;
}

interface Entry {
  alias: string;
  generation: number;
  grant: Grant | null;
  pending: Pending | null;
  latest: DashboardReport | null;
  lastReadAt: number;
  /** The page may trigger one first read per grant; later reads come only from the host. */
  attempted: boolean;
  stale: boolean;
  reading: Promise<void> | null;
  error?: string;
  notice?: string;
  previousVisit?: string;
  visitRecorded: boolean;
  changedSinceApproval?: { at: string; via: 'editor' | 'agent' };
  running: boolean;
  /** Withdraws the collector run in progress, if any. */
  runAbort: AbortController | null;
  /** The run in progress came from the schedule (cancelled when the page is hidden). */
  runScheduled: boolean;
  /** Bounded output of the latest collector run that did not succeed. */
  collectorOutput?: string;
}

const MAX_COLLECTOR_OUTPUT = 16 * 1024;

interface Connection {
  label: string;
  path: string;
  runTarget?: string;
  timeoutMs: number;
}

// Only the local host can prepare connections. Neither the page nor a project
// file supplies paths. The mapping is a convenience for review, never a grant.
async function connectionsFor(directory: string, doc: DashboardDocumentIdentity) {
  const connections = new Map<string, Connection>();
  try {
    const root = await realpath(directory);
    const file = join(root, 'connections.json');
    const info = await lstat(file);
    if (!info.isFile() || info.size > 256 * 1024) return connections;
    const config: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(config)) return connections;
    const match = config.find(entry => entry?.projectPath === doc.projectPath && entry?.documentPath === doc.documentPath);
    if (!Array.isArray(match?.sources)) return connections;
    for (const source of match.sources) {
      if (!isDashboardAlias(source?.alias) || typeof source.label !== 'string' || !source.label.trim()
        || source.label.length > 80 || typeof source.file !== 'string'
        || !/^(?:[\w-]+\/)*[\w-]+\.json$/.test(source.file) || source.file === 'connections.json') continue;
      // `runTarget` names a Run Manager target in this project's .nimbalyst/run.json. A malformed one
      // drops the whole entry rather than offering the source without its collector.
      if (source.runTarget !== undefined && (typeof source.runTarget !== 'string' || !RUN_TARGET_ID.test(source.runTarget))) continue;
      connections.set(source.alias, {
        label: source.label, path: join(root, source.file),
        ...(source.runTarget ? { runTarget: source.runTarget } : {}),
        timeoutMs: collectorTimeoutMs(source.runTimeoutSeconds),
      });
    }
  } catch {
    // A missing or unreadable optional mapping leaves the native picker available.
  }
  return connections;
}

export function createDashboardAccess(deps: DashboardAccessDeps) {
  return {
    attach(view: DashboardViewBinding) {
      const entries = new Map<string, Entry>();
      let connections: Awaited<ReturnType<typeof connectionsFor>> | undefined;
      let visible = false;
      let disposed = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      const live = () => !disposed && view.isCurrent();

      function entry(alias: string): Entry {
        let found = entries.get(alias);
        if (!found) {
          found = { alias, generation: 0, grant: null, pending: null, latest: null, lastReadAt: 0, attempted: false, stale: false, reading: null, visitRecorded: false, running: false, runAbort: null, runScheduled: false };
          entries.set(alias, found);
        }
        return found;
      }

      // Recheck saved grants for these exact bytes on open.
      const ready = (async () => {
        if (deps.reportsDirectory) connections = await connectionsFor(deps.reportsDirectory, view.doc);
        for (const alias of await deps.store.aliasesFor(view.doc)) {
          if (!isDashboardAlias(alias) || entries.size >= DASHBOARD_LIMITS.aliasesPerView) continue;
          const item = entry(alias);
          item.previousVisit = await deps.store.getVisit(view.doc, alias);
          await restoreSaved(item);
        }
        schedule();
      })();

      /** Use the saved grant for these exact bytes, if any. Returns whether one was found. */
      async function restoreSaved(item: Entry): Promise<boolean> {
        const saved = await deps.store.find(view.doc, item.alias);
        if (saved) {
          item.grant = {
            mode: 'refresh', reportPath: saved.reportPath, target: saved.target, fields: saved.fields, intervalMs: saved.intervalMs,
            ...(saved.collector ? { collector: saved.collector } : {}),
          };
          item.changedSinceApproval = saved.changedInNimbalyst;
          item.notice = undefined;
          return true;
        }
        if (await deps.store.hasOtherDigest(view.doc, item.alias)) {
          item.notice = 'This dashboard changed since you allowed access. Review access again to connect it.';
        }
        return false;
      }

      function reviewOf(consent: DashboardCollectorConsent): DashboardCollectorReview {
        return {
          runTarget: consent.runTarget, command: consent.command, cwd: consent.cwd, env: { ...consent.env },
          scripts: consent.scripts.map(script => ({ ...script })), timeoutMs: consent.timeoutMs,
        };
      }

      /** What the connection's collector would run now, for the access review. */
      async function describeCollector(connection: Connection): Promise<DashboardCollectorReview | undefined> {
        const runTarget = connection.runTarget;
        if (!runTarget) return undefined;
        const base = { runTarget, timeoutMs: connection.timeoutMs };
        if (!deps.collectors) return { ...base, problem: 'Run Manager is not available, so Refresh only rereads the report.' };
        const described = await deps.collectors.describe(runTarget).catch((error: unknown) =>
          ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }));
        if (!described.ok) return { ...base, problem: `${described.message} Refresh only rereads the report.` };
        const { target } = described;
        const shown = { ...base, name: target.name, command: target.command, cwd: target.cwd, env: { ...target.env } };
        const artifacts = await deps.collectors.scripts(target.command, target.cwd).catch((error: unknown) =>
          ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) }));
        // Fail closed: code that cannot be bound never gets recurring run consent.
        if (!artifacts.ok) return { ...shown, problem: `${artifacts.reason} This source stays read-only: Refresh rereads the report without running anything.` };
        return { ...shown, scripts: artifacts.scripts };
      }

      /** Withdraw the collector run in progress for this alias. Late results are discarded by generation. */
      function cancelRun(item: Entry): void {
        item.runAbort?.abort();
        item.runAbort = null;
        item.runScheduled = false;
      }

      /**
       * Run the approved collector. Returns null when it ran and exited cleanly, or the reason
       * the report was not reread. Runs nothing unless the local connection, the target's
       * command, cwd and env, and every script digest are still the approved ones.
       */
      async function runCollector(item: Entry, consent: DashboardCollectorConsent, authorized: () => boolean): Promise<string | null> {
        const review = 'Review access again to run it.';
        const revoked = 'Access changed before the collector started, so it did not run.';
        if (!deps.collectors) return 'Run Manager is not available, so the collector did not run.';
        if (deps.reportsDirectory) connections = await connectionsFor(deps.reportsDirectory, view.doc);
        if (connections?.get(item.alias)?.runTarget !== consent.runTarget) {
          return `connections.json no longer names the collector "${consent.runTarget}" for this source. ${review}`;
        }
        if (!authorized()) return revoked;
        const described = await deps.collectors.describe(consent.runTarget);
        if (!authorized()) return revoked;
        if (!described.ok) return described.message;
        const { target } = described;
        if (target.command !== consent.command || target.cwd !== consent.cwd || !sameEnv(target.env, consent.env)) {
          return `The collector "${consent.runTarget}" changed in .nimbalyst/run.json since you approved it. ${review}`;
        }
        const artifacts = await deps.collectors.scripts(target.command, target.cwd).catch(() => null);
        if (!authorized()) return revoked;
        const scripts = artifacts?.ok ? artifacts.scripts : null;
        const same = !!scripts && scripts.length === consent.scripts.length
          && consent.scripts.every(script => scripts.some(now => now.path === script.path && now.digest === script.digest));
        if (!same) return `The collector code changed since you approved it. ${review}`;
        const blocked = await deps.blockedReason?.();
        if (blocked) return blocked;
        // Last check immediately before dispatch: the grant, its generation and the live view still hold.
        if (!authorized()) return revoked;
        const controller = new AbortController();
        item.runAbort = controller;
        const result: CollectorRunResult = await deps.collectors.run(consent, controller.signal).catch((error: unknown) =>
          ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }));
        if (item.runAbort === controller) item.runAbort = null;
        if (result.ok) {
          item.collectorOutput = undefined;
          return null;
        }
        item.collectorOutput = result.output ? result.output.slice(-MAX_COLLECTOR_OUTPUT) : undefined;
        return result.message;
      }

      /** Omitted fields, labelled only as far as this view knows why they were omitted. */
      function unsharedLabels(grant: Grant, omitted: string[]): Pick<DashboardAliasState, 'excludedFields' | 'newFields' | 'unsharedFields'> {
        if (!omitted.length) return {};
        const reviewed = grant.reviewed;
        if (!reviewed) return { unsharedFields: omitted };
        const excludedFields = omitted.filter(name => reviewed.includes(name));
        const newFields = omitted.filter(name => !reviewed.includes(name));
        return { ...(excludedFields.length ? { excludedFields } : {}), ...(newFields.length ? { newFields } : {}) };
      }

      function aliasState(item: Entry): DashboardAliasState {
        const grant = item.grant;
        return {
          alias: item.alias,
          connectionLabel: connections?.get(item.alias)?.label,
          mode: grant?.mode ?? 'none',
          intervalMs: grant?.intervalMs ?? intervalForAlias(item.alias),
          ...(grant ? { report: { name: basename(grant.reportPath), path: grant.reportPath }, target: grant.target, fields: [...grant.fields] } : {}),
          ...(grant && item.latest ? {
            sourceTime: item.latest.sourceTime,
            complete: item.latest.complete,
            rowCount: item.latest.rows.length,
            ...unsharedLabels(grant, reportFieldNames(item.latest).filter(name => !grant.fields.includes(name))),
          } : {}),
          stale: item.stale,
          reading: !!item.reading,
          ...(item.error ? { error: item.error } : {}),
          ...(item.notice ? { notice: item.notice } : {}),
          ...(grant?.collector ? {
            collector: reviewOf(grant.collector), running: item.running,
            ...(item.collectorOutput ? { collectorOutput: item.collectorOutput } : {}),
          } : {}),
          ...(grant && item.changedSinceApproval ? { changedSinceApproval: { ...item.changedSinceApproval } } : {}),
          ...(item.pending ? { review: item.pending.review } : {}),
        };
      }

      async function state(): Promise<DashboardAccessState> {
        await ready;
        const blocked = await deps.blockedReason?.();
        return { handle: view.handle, aliases: [...entries.values()].map(aliasState), ...(blocked ? { blocked } : {}) };
      }

      function publishState(): void {
        void state().then(next => { if (live()) view.send(DASHBOARD_ACCESS_EVENT, next); });
      }

      function snapshotFor(item: Entry): DashboardSnapshot {
        if (!item.grant || !item.latest) return DASHBOARD_UNAVAILABLE;
        return shapeSnapshot(item.latest, item.grant.fields, { stale: item.stale, previousVisit: item.previousVisit });
      }

      /** The only place a snapshot leaves for the page, and the only place a visit is recorded. */
      function deliver(item: Entry, snapshot: DashboardSnapshot): DashboardSnapshot {
        if (!live()) return DASHBOARD_UNAVAILABLE;
        if (snapshot.status === 'ok' && visible && !snapshot.stale && !item.visitRecorded) {
          item.visitRecorded = true;
          void deps.store.setVisit(view.doc, item.alias, deps.now().toISOString());
        }
        return snapshot;
      }

      function push(item: Entry): void {
        if (!live()) return;
        const send = (snapshot: DashboardSnapshot) => {
          if (live()) view.send(DASHBOARD_SNAPSHOT_EVENT, { handle: view.handle, alias: item.alias, snapshot });
        };
        const snapshot = snapshotFor(item);
        if (snapshot.status !== 'ok' || !deps.blockedReason) {
          send(snapshot.status === 'ok' ? deliver(item, snapshot) : snapshot);
          return;
        }
        // Rows leave only while access holds; recheck at delivery time.
        const generation = item.generation;
        void deps.blockedReason().then(blocked => {
          if (item.generation !== generation) return;
          send(blocked ? DASHBOARD_UNAVAILABLE : deliver(item, snapshotFor(item)));
        });
      }

      /**
       * `target` on an error is the identity the report declared even though its data was
       * invalid, so a known identity change is never mistaken for an ordinary failed read.
       */
      type ReadResult =
        | { report: DashboardReport; target: string | null }
        | { error: string; target?: string | null }
        | { identityError: string };

      /** Read, validate and split off the declared source row. `report` never contains that row. */
      async function readValidated(path: string): Promise<ReadResult> {
        const blocked = await deps.blockedReason?.();
        if (blocked) return { error: blocked };
        const result = await deps.readReport(path);
        // Access can be lost while the backend reads (trust revoked, extension off).
        const blockedAfter = await deps.blockedReason?.();
        if (blockedAfter) return { error: blockedAfter };
        if (!result.ok) return { error: result.message };
        // Identity first: a malformed source row is changed access, not an invalid report.
        const classified = classifyReportSource(result.report);
        if ('identityError' in classified) return classified;
        const validated = validateDashboardReport(classified.rest);
        if ('error' in validated) return classified.known ? { error: validated.error, target: classified.target } : validated;
        return { target: classified.target, report: validated.report };
      }

      /**
       * The report no longer declares the source the user approved. Stop delivery, drop
       * cached rows and the saved grant, and have the renderer retire the frame. Only a
       * new review reconnects. The label is untrusted, so this only ever removes access.
       */
      async function teardown(item: Entry, notice: string): Promise<void> {
        item.generation++;
        cancelRun(item);
        const hadSaved = item.grant?.mode === 'refresh';
        item.grant = null;
        item.pending = null;
        item.latest = null;
        item.stale = false;
        item.error = undefined;
        item.reading = null;
        item.notice = notice;
        schedule();
        if (hadSaved) await deps.store.remove(view.doc, item.alias);
        publishState();
        push(item);
        if (live()) view.send(DASHBOARD_ACCESS_CHANGED_EVENT, { handle: view.handle, alias: item.alias, notice });
      }

      function identityNotice(grant: Grant, result: ReadResult): string | null {
        if ('identityError' in result) return `${result.identityError} Access was removed. Review access again to connect it.`;
        if (result.target === undefined || result.target === grant.target) return null;
        return `The report now declares ${describeTarget(result.target)} instead of ${describeTarget(grant.target)}. `
          + 'Access was removed. Review access again to connect it.';
      }

      /**
       * `run`: the host asked (Refresh, Refresh all, the visible schedule), so run the approved
       * collector first. `scheduled`: it came from the schedule, so it needs the page visible.
       */
      function load(item: Entry, options: { run?: boolean; scheduled?: boolean } = {}): Promise<void> {
        if (item.reading) return item.reading;
        const grant = item.grant;
        if (!grant || grant.mode !== 'refresh') return Promise.resolve();
        const generation = item.generation;
        item.attempted = true;
        const reading = (async () => {
          // A grant names one file. If the path now resolves elsewhere, do not follow it.
          const resolved = await realpath(grant.reportPath).catch(() => grant.reportPath);
          if (resolved !== grant.reportPath) {
            if (item.generation !== generation || !live()) return;
            // The approved path now points at another file: a source change, not a failed read.
            await teardown(item, 'The report path now points to a different file. Access was removed. Review access again to connect it.');
            return;
          }
          if (options.run && grant.collector) {
            item.running = true;
            item.runScheduled = !!options.scheduled;
            publishState();
            // The authorization this run was started under: same grant, same generation, live view,
            // and for scheduled work a visible page. Rechecked through validation and before dispatch.
            const authorized = () => item.generation === generation && item.grant === grant && live() && (!options.scheduled || visible);
            const problem = await runCollector(item, grant.collector, authorized).finally(() => {
              item.running = false;
              item.runScheduled = false;
            });
            // Withdrawn meanwhile (disconnect, closed view, lost trust, hidden for scheduled work): no change.
            if (!authorized()) return;
            if (problem) {
              // A failed, refused or timed-out run keeps the last good report, marked stale.
              item.lastReadAt = Date.now();
              item.stale = !!item.latest;
              item.error = problem;
              return;
            }
          }
          const result = await readValidated(grant.reportPath);
          if (item.generation !== generation || !live()) return;
          item.lastReadAt = Date.now();
          // Identity first: a changed or removed declared source retires access even if the data is also invalid.
          const changed = identityNotice(grant, result);
          if (changed) {
            await teardown(item, changed);
            return;
          }
          if ('report' in result) {
            item.latest = result.report;
            item.stale = false;
            item.error = undefined;
          } else if ('error' in result) {
            item.stale = !!item.latest;
            item.error = result.error;
          }
        })().finally(() => {
          if (item.reading === reading) item.reading = null;
          if (item.generation !== generation) return;
          publishState();
          push(item);
        });
        item.reading = reading;
        publishState();
        return reading;
      }

      function schedule(): void {
        if (timer) clearInterval(timer);
        timer = undefined;
        if (disposed || !visible) return;
        const intervals = [...entries.values()].filter(item => item.grant?.mode === 'refresh').map(item => item.grant!.intervalMs);
        if (!intervals.length) return;
        // One tick at the shortest interval; each alias reads when its own interval has passed.
        timer = setInterval(() => {
          for (const item of entries.values()) {
            if (item.grant?.mode === 'refresh' && Date.now() - item.lastReadAt >= item.grant.intervalMs - 1_000) void load(item, { run: true, scheduled: true });
          }
        }, Math.min(...intervals));
      }

      return {
        state,

        async read(alias: unknown): Promise<DashboardSnapshot> {
          if (!isDashboardAlias(alias)) return DASHBOARD_UNAVAILABLE;
          await ready;
          if (!entries.has(alias)) {
            if (entries.size >= DASHBOARD_LIMITS.aliasesPerView) return DASHBOARD_UNAVAILABLE;
            entry(alias).previousVisit = await deps.store.getVisit(view.doc, alias);
            publishState();
          }
          const item = entry(alias);
          if (!item.grant) return DASHBOARD_UNAVAILABLE;
          if (await deps.blockedReason?.()) return DASHBOARD_UNAVAILABLE;
          const generation = item.generation;
          // Only the first attempt for this grant is page-driven. After a failure, the page waits
          // for Refresh, the visible interval or the visibility catch-up like everyone else.
          if (!item.latest && !item.attempted) await load(item);
          if (item.generation !== generation) return DASHBOARD_UNAVAILABLE;
          // Checked again: the cache must not leave while access is lost.
          if (await deps.blockedReason?.()) return DASHBOARD_UNAVAILABLE;
          return deliver(item, snapshotFor(item));
        },

        setVisible(next: boolean): void {
          visible = next;
          // Scheduled work needs a visible page: a hidden page withdraws its scheduled runs.
          if (!visible) for (const item of entries.values()) if (item.runScheduled) cancelRun(item);
          if (visible) {
            for (const item of entries.values()) {
              if (item.grant?.mode === 'refresh' && item.lastReadAt && Date.now() - item.lastReadAt >= item.grant.intervalMs) void load(item, { run: true, scheduled: true });
            }
          }
          schedule();
        },

        async choose(alias: unknown, prepared = false): Promise<DashboardReportReview | { error: string }> {
          if (!isDashboardAlias(alias)) return { error: 'Unknown source.' };
          await ready;
          if (prepared && (!entries.has(alias) || !connections?.has(alias) || !live())) return { error: 'No local connection for this source.' };
          const chosen = prepared ? connections?.get(alias)?.path : await deps.chooseReport(alias);
          if (!chosen || !live()) return { error: 'No report was chosen.' };
          const path = await realpath(chosen).catch(() => null);
          if (!path) return { error: 'The chosen report cannot be found.' };
          if (prepared && (path !== chosen || !(await lstat(path).catch(() => null))?.isFile())) {
            return { error: 'The configured report must be a regular file in the reports folder.' };
          }
          const result = await readValidated(path);
          if (!live()) return { error: 'This dashboard was closed.' };
          if ('error' in result) return { error: result.error };
          if ('identityError' in result) return { error: result.identityError };
          const item = entry(alias);
          const review: DashboardReportReview = {
            // A new id per review: the toolbar keeps the user's field choices for this id only.
            id: randomUUID(),
            name: basename(path), path, fields: reportFieldNames(result.report), rowCount: result.report.rows.length,
            sourceTime: result.report.sourceTime, complete: result.report.complete, intervalMs: intervalForAlias(alias),
            target: result.target,
          };
          const connection = prepared ? connections?.get(alias) : undefined;
          const collector = connection ? await describeCollector(connection) : undefined;
          if (!live()) return { error: 'This dashboard was closed.' };
          if (collector) review.collector = collector;
          item.pending = { report: result.report, review };
          publishState();
          return review;
        },

        cancelReview(alias: unknown): void {
          const item = isDashboardAlias(alias) ? entries.get(alias) : undefined;
          if (!item?.pending) return;
          item.pending = null;
          publishState();
        },

        async grant(alias: unknown, request: { mode: unknown; fields: unknown; reviewId?: unknown }): Promise<DashboardAccessState> {
          const item = isDashboardAlias(alias) ? entries.get(alias) : undefined;
          const pending = item?.pending;
          // The fields must come from the review the user is looking at, not an earlier or later one.
          if (!item || !pending || request.reviewId !== pending.review.id
            || (request.mode !== 'once' && request.mode !== 'refresh') || !Array.isArray(request.fields)) {
            throw new Error('Review a report before allowing access.');
          }
          // Only fields the user saw in this review; never more.
          const fields = [...new Set(request.fields)].filter((field): field is string =>
            typeof field === 'string' && pending.review.fields.includes(field));
          if (!fields.length) throw new Error('Choose at least one field to share.');
          const blocked = await deps.blockedReason?.();
          if (blocked) {
            item.pending = null;
            publishState();
            throw new Error(blocked);
          }
          // The report delivered now is the one the user reviewed, so its declared target is the reviewed one.
          const grant: Grant = {
            mode: request.mode, reportPath: pending.review.path, target: pending.review.target, fields, intervalMs: pending.review.intervalMs,
            reviewed: [...pending.review.fields],
          };
          const reviewed = pending.review.collector;
          // Only a collector the user saw resolved, with its exact command, is bound. One with a problem is not.
          if (grant.mode === 'refresh' && reviewed && !reviewed.problem && reviewed.command !== undefined) {
            grant.collector = {
              runTarget: reviewed.runTarget, command: reviewed.command, cwd: reviewed.cwd ?? null, env: { ...(reviewed.env ?? {}) },
              scripts: (reviewed.scripts ?? []).map(script => ({ ...script })), timeoutMs: reviewed.timeoutMs,
            };
          }
          if (grant.mode === 'refresh') {
            await deps.store.save({
              ...view.doc, alias: item.alias, reportPath: grant.reportPath, target: grant.target, fields, intervalMs: grant.intervalMs,
              approvedAt: deps.now().toISOString(),
              ...(grant.collector ? { collector: grant.collector } : {}),
            });
          }
          if (!live()) throw new Error('This dashboard was closed.');
          item.generation++;
          cancelRun(item);
          item.grant = grant;
          item.pending = null;
          item.latest = pending.report;
          item.lastReadAt = Date.now();
          item.stale = false;
          item.error = undefined;
          item.notice = undefined;
          item.changedSinceApproval = undefined;
          schedule();
          publishState();
          push(item);
          return state();
        },

        async refresh(alias: unknown): Promise<void> {
          const item = isDashboardAlias(alias) ? entries.get(alias) : undefined;
          if (item?.grant?.mode === 'refresh') await load(item, { run: true });
        },

        async disconnect(alias: unknown): Promise<void> {
          if (!isDashboardAlias(alias)) return;
          await ready;
          const item = entries.get(alias);
          if (item) {
            // Bump first: anything still reading is discarded when it returns.
            item.generation++;
            cancelRun(item);
            item.grant = null;
            item.pending = null;
            item.latest = null;
            item.stale = false;
            item.error = undefined;
            item.reading = null;
            item.notice = 'Disconnected. This dashboard gets no data from this source until you allow access again.';
            schedule();
          }
          // An explicit Disconnect forgets saved consent for this document and alias,
          // whatever this view held (allowed once, edited bytes, a cancelled review).
          await deps.store.remove(view.doc, alias);
          if (item) {
            publishState();
            push(item);
          }
        },

        /**
         * Another view of the same document disconnected this alias: drop the grant,
         * cached rows, pending review and in-flight reads here too, and retire the frame.
         */
        async revokeAlias(alias: string, notice: string): Promise<void> {
          const item = entries.get(alias);
          if (!item) return;
          if (!(item.grant || item.pending || item.latest || item.reading)) {
            item.notice = notice;
            publishState();
            return;
          }
          await teardown(item, notice);
        },

        /**
         * Nimbalyst wrote this document and moved its grants to these bytes, possibly after
         * this view opened without them. Pick them up and read, as on open.
         */
        async reloadSaved(): Promise<void> {
          await ready;
          if (!live()) return;
          for (const alias of await deps.store.aliasesFor(view.doc)) {
            if (!isDashboardAlias(alias)) continue;
            if (!entries.has(alias) && entries.size >= DASHBOARD_LIMITS.aliasesPerView) continue;
            const item = entry(alias);
            if (item.grant || item.pending || item.reading) continue;
            if (!(await restoreSaved(item)) || !live()) continue;
            item.generation++;
            cancelRun(item);
            item.attempted = false;
            void load(item);
          }
          schedule();
          publishState();
        },

        /** True while this view holds a grant, a pending review, cached rows or a read. */
        holdsAccess(): boolean {
          return [...entries.values()].some(item => !!(item.grant || item.pending || item.latest || item.reading));
        },

        /**
         * Lost access (trust revoked): discard grants, pending reviews, cached rows and
         * in-flight results in this view. The saved grant stays for when access returns.
         */
        revoke(notice: string): void {
          for (const item of entries.values()) {
            item.generation++;
            cancelRun(item);
            item.grant = null;
            item.pending = null;
            item.latest = null;
            item.stale = false;
            item.error = undefined;
            item.reading = null;
            item.notice = notice;
          }
          schedule();
          publishState();
        },

        dispose(): void {
          disposed = true;
          if (timer) clearInterval(timer);
          timer = undefined;
          for (const item of entries.values()) {
            item.generation++;
            cancelRun(item);
            item.latest = null;
            item.pending = null;
          }
          entries.clear();
        },
      };
    },
  };
}

export type DashboardViewAccess = ReturnType<ReturnType<typeof createDashboardAccess>['attach']>;
