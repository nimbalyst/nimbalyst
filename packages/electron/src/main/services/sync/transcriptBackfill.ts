import { store } from '../../utils/store';
import { resolveProjectPath } from '../../utils/workspaceDetection';

/**
 * Durable intent to upload transcripts this desktop withheld while their
 * project was not enabled for sync (NIM-7545).
 *
 * - `projects`: enabled since the last reconcile read the server. Their
 *   sessions keep publishing `transcriptSyncDisabled`, because the flag on the
 *   server row is how that reconcile finds which sessions lack a transcript.
 * - `sessions`: found by a reconcile and owed their whole transcript. Each
 *   stays here, keeps its flag, and is re-requested from timestamp 0 on every
 *   reconcile until the provider reports the upload delivered.
 *
 * - `resend`: sessions whose live transcript writes were dropped while
 *   personal sync held uploads for want of another device (otherDeviceGate.ts).
 *   Reconcile requests them from timestamp 0, mid-turn or not, until delivered,
 *   like `sessions`, but they do not mark the row "transcript not synced": the
 *   server may already hold the rest of the transcript.
 * - `resendAll`: set when `resend` would pass MAX_RESEND_SESSIONS. Instead of
 *   dropping unresolved entries, the next full reconcile treats every local
 *   session inside the transcript window as owed from timestamp 0, and the
 *   obligation clears only when that pass has delivered all of them. It is a
 *   generation number: a drop recorded while a pass runs bumps it, so that
 *   pass cannot clear an obligation it did not cover.
 *
 * Persisted so a restart, a failed upload, or a publish that clears the flag
 * cannot lose the history. Memory only moves after the write succeeds.
 */
export interface TranscriptBackfillState {
  projects: string[];
  sessions: string[];
  resend: string[];
  /** 0 when there is no obligation; see the module comment. */
  resendAll: number;
}

/** Past this many, `resend` stops growing and becomes the `resendAll` obligation, so a desktop that never pairs cannot grow the record without bound. */
export const MAX_RESEND_SESSIONS = 500;

export interface TranscriptBackfillStorage {
  read(): unknown;
  write(state: TranscriptBackfillState): void;
}

const appStoreStorage: TranscriptBackfillStorage = {
  read: () => store.get('transcriptBackfill'),
  write: state => store.set('transcriptBackfill', state),
};

function normalize(raw: unknown): TranscriptBackfillState {
  const value = raw as Partial<Record<keyof TranscriptBackfillState, unknown>> | undefined;
  const strings = (list: unknown) => Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];
  const resendAll = typeof value?.resendAll === 'number' && value.resendAll > 0 ? value.resendAll : 0;
  return { projects: strings(value?.projects), sessions: strings(value?.sessions), resend: strings(value?.resend), resendAll };
}

export type TranscriptBackfill = ReturnType<typeof createTranscriptBackfill>;

export function createTranscriptBackfill(
  storage: TranscriptBackfillStorage = appStoreStorage,
  resolve: (workspaceId: string) => string = resolveProjectPath,
) {
  let state: TranscriptBackfillState | undefined;
  const current = () => (state ??= normalize(storage.read()));
  const commit = (next: TranscriptBackfillState) => { storage.write(next); state = next; };
  /** Sessions already recorded under the current `resendAll` generation, so each costs one write. */
  let coveredByResendAll = new Set<string>();
  /**
   * In memory, per run: how many dropped writes each session has had, and in
   * total. A reconcile snapshots these before it loads local sessions and may
   * only settle, prune or clear what its snapshot covered; a drop recorded
   * while it ran changes them. A restart ends every pass, so they need not persist.
   */
  const revisions = new Map<string, number>();
  let drops = 0;

  return {
    /** Before the enabled list is saved, so no publish sees the project enabled without its hold. */
    holdProjects(paths: readonly string[]): void {
      const held = current();
      const projects = [...new Set([...held.projects, ...paths])];
      if (projects.length !== held.projects.length) commit({ ...held, projects });
    },
    heldProjects(): ReadonlySet<string> {
      return new Set(current().projects);
    },
    /** Sessions whose whole transcript is requested again on every reconcile until delivered. */
    pendingSessions(): ReadonlySet<string> {
      const { sessions, resend } = current();
      return new Set([...sessions, ...resend]);
    },
    /**
     * A live transcript write for these sessions was dropped. One write, only
     * when something is new. Nothing is ever evicted: past
     * MAX_RESEND_SESSIONS the record becomes the `resendAll` obligation.
     */
    resendFromStart(sessionIds: readonly string[]): void {
      drops += 1;
      for (const id of sessionIds) revisions.set(id, (revisions.get(id) ?? 0) + 1);
      const held = current();
      if (held.resendAll > 0) {
        const fresh = sessionIds.filter(id => !held.resend.includes(id) && !coveredByResendAll.has(id));
        if (fresh.length === 0) return;
        commit({ ...held, resendAll: held.resendAll + 1 });
        for (const id of fresh) coveredByResendAll.add(id);
        return;
      }
      const added = [...new Set(sessionIds.filter(id => !held.resend.includes(id)))];
      if (added.length === 0) return;
      if (held.resend.length + added.length > MAX_RESEND_SESSIONS) {
        commit({ ...held, resendAll: 1 });
        coveredByResendAll = new Set(added);
        return;
      }
      commit({ ...held, resend: [...held.resend, ...added] });
    },
    /** Dropped writes recorded for this session in this run (see `revisions`). */
    debtRevision(sessionId: string): number {
      return revisions.get(sessionId) ?? 0;
    },
    /** Dropped writes recorded in this run, for any session. */
    dropCount(): number {
      return drops;
    },
    /** The current `resendAll` generation, 0 when there is no obligation. */
    resendAllGeneration(): number {
      return current().resendAll;
    },
    /**
     * A full pass that started under this generation delivered every session
     * it owed. With `dropsAtSnapshot`, refused if any drop was recorded since.
     */
    clearResendAll(generation: number, dropsAtSnapshot?: number): boolean {
      const held = current();
      if (generation <= 0 || held.resendAll !== generation) return false;
      if (dropsAtSnapshot !== undefined && drops !== dropsAtSnapshot) return false;
      commit({ ...held, resendAll: 0 });
      coveredByResendAll = new Set();
      return true;
    },
    /** Whether the session must keep its flag: its project is held, or its transcript is still owed. */
    isWithheld(projectId: string, sessionId: string): boolean {
      const { projects, sessions } = current();
      if (sessions.includes(sessionId)) return true;
      return projects.length > 0 && (projects.includes(projectId) || projects.includes(resolve(projectId)));
    },
    /**
     * One write per reconcile: add the sessions it found owing history,
     * release the holds it covered, and drop entries for sessions that no
     * longer exist anywhere.
     */
    recordReconcile(found: readonly string[], releasedProjects: ReadonlySet<string>, exists: (sessionId: string) => boolean): void {
      const held = current();
      const sessions = [...new Set([...held.sessions.filter(exists), ...found])];
      const projects = held.projects.filter(path => !releasedProjects.has(path));
      const resend = held.resend.filter(exists);
      if (sessions.length === held.sessions.length && sessions.every((id, i) => id === held.sessions[i])
        && projects.length === held.projects.length && resend.length === held.resend.length) return;
      commit({ ...held, projects, sessions, resend });
    },
    /** The provider reported the upload delivered, or that it can never be delivered. */
    settle(sessionId: string, revisionAtSnapshot?: number): boolean {
      // A drop recorded after the pass took its snapshot is not covered by this delivery.
      if (revisionAtSnapshot !== undefined && (revisions.get(sessionId) ?? 0) !== revisionAtSnapshot) return false;
      const held = current();
      if (!held.sessions.includes(sessionId) && !held.resend.includes(sessionId)) return false;
      commit({ ...held, sessions: held.sessions.filter(id => id !== sessionId), resend: held.resend.filter(id => id !== sessionId) });
      return true;
    },
  };
}

export const transcriptBackfill = createTranscriptBackfill();
