/**
 * Recurring dashboard access, stored in this installation's app data and never
 * in the document or a synced folder. A grant binds the user's choice to the
 * project, the canonical document path, the SHA-256 of the exact bytes served,
 * the alias, the report file the user chose, the approved fields and the read
 * interval. Any change to the document's bytes means no grant matches, so a
 * copy or a pull request never inherits access. The one exception is a write
 * Nimbalyst itself made (an editor save or a verified agent edit, see
 * `dashboardWriteAttribution.ts`): `carryForward` moves the document's grants
 * from the bytes it replaced to the bytes it wrote, unchanged otherwise.
 *
 * Visit times ("since your last visit") live here too, keyed by document and
 * alias. Report rows are never written.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface DashboardGrant {
  projectPath: string;
  documentPath: string;
  digest: string;
  alias: string;
  reportPath: string;
  /** The source the report declared when approved, or null for a plain local file. */
  target: string | null;
  fields: string[];
  intervalMs: number;
  approvedAt: string;
  /** Set when Nimbalyst wrote the document after approval and the grant moved to the new bytes. */
  changedInNimbalyst?: DashboardChangeRecord;
  /** The Run Manager target the user approved to run before each refresh, bound to its exact command. */
  collector?: DashboardCollectorConsent;
}

/** The canonical document an owned write was bound to, and the canonical projects whose grants it may move. */
export interface DashboardOwnedDocument {
  projectPaths: string[];
  documentPath: string;
}

export interface DashboardChangeRecord {
  at: string;
  via: 'editor' | 'agent';
}

export interface DashboardCollectorConsent {
  runTarget: string;
  command: string;
  cwd: string | null;
  env: Record<string, string>;
  /** Project files the command names, with the SHA-256 of their bytes at approval. */
  scripts: Array<{ path: string; digest: string }>;
  timeoutMs: number;
}

export interface DashboardDocumentIdentity {
  projectPath: string;
  documentPath: string;
}

interface StoreFile {
  version: 1;
  grants: DashboardGrant[];
  visits: Record<string, string>;
}

const empty = (): StoreFile => ({ version: 1, grants: [], visits: {} });
const visitKey = (doc: DashboardDocumentIdentity, alias: string) => JSON.stringify([doc.projectPath, doc.documentPath, alias]);
const sameDoc = (grant: DashboardGrant, doc: DashboardDocumentIdentity, alias: string) =>
  grant.projectPath === doc.projectPath && grant.documentPath === doc.documentPath && grant.alias === alias;

function isGrant(value: unknown): value is DashboardGrant {
  const grant = value as DashboardGrant;
  return !!grant && typeof grant === 'object' && typeof grant.projectPath === 'string' && typeof grant.documentPath === 'string'
    && typeof grant.digest === 'string' && typeof grant.alias === 'string' && typeof grant.reportPath === 'string'
    && Array.isArray(grant.fields) && grant.fields.every(field => typeof field === 'string')
    && typeof grant.intervalMs === 'number' && typeof grant.approvedAt === 'string'
    // A grant saved before identities were bound has no target; it is ignored, not guessed.
    && (grant.target === null || typeof grant.target === 'string')
    && (grant.changedInNimbalyst === undefined || isChange(grant.changedInNimbalyst))
    // A malformed collector consent drops the whole grant rather than running something unreviewed.
    && (grant.collector === undefined || isCollector(grant.collector));
}

function isChange(value: unknown): value is DashboardChangeRecord {
  const change = value as DashboardChangeRecord;
  return !!change && typeof change.at === 'string' && (change.via === 'editor' || change.via === 'agent');
}

function isCollector(value: unknown): value is DashboardCollectorConsent {
  const c = value as DashboardCollectorConsent;
  return !!c && typeof c === 'object' && typeof c.runTarget === 'string' && typeof c.command === 'string'
    && (c.cwd === null || typeof c.cwd === 'string') && typeof c.timeoutMs === 'number'
    && !!c.env && typeof c.env === 'object' && Object.values(c.env).every(v => typeof v === 'string')
    && Array.isArray(c.scripts) && c.scripts.every(s => !!s && typeof s.path === 'string' && typeof s.digest === 'string');
}

const copyGrant = (grant: DashboardGrant): DashboardGrant => ({
  ...grant,
  fields: [...grant.fields],
  ...(grant.changedInNimbalyst ? { changedInNimbalyst: { ...grant.changedInNimbalyst } } : {}),
  ...(grant.collector ? { collector: { ...grant.collector, env: { ...grant.collector.env }, scripts: grant.collector.scripts.map(s => ({ ...s })) } } : {}),
});

export function createDashboardGrantStore(filePath: () => string) {
  let cache: StoreFile | null = null;
  let writing: Promise<void> = Promise.resolve();

  async function load(): Promise<StoreFile> {
    if (cache) return cache;
    try {
      const parsed = JSON.parse(await readFile(filePath(), 'utf8')) as Partial<StoreFile>;
      cache = {
        version: 1,
        grants: Array.isArray(parsed.grants) ? parsed.grants.filter(isGrant) : [],
        visits: parsed.visits && typeof parsed.visits === 'object' ? { ...parsed.visits } : {},
      };
    } catch {
      // Missing or unreadable: start with no access. Nothing is deleted.
      cache = empty();
    }
    return cache;
  }

  function persist(state: StoreFile): Promise<void> {
    const target = filePath();
    const next = writing.then(async () => {
      await mkdir(dirname(target), { recursive: true });
      const temp = `${target}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
      await rename(temp, target);
    });
    writing = next.catch(() => undefined);
    return next;
  }

  return {
    async find(doc: DashboardDocumentIdentity & { digest: string }, alias: string): Promise<DashboardGrant | null> {
      const state = await load();
      const grant = state.grants.find(item => sameDoc(item, doc, alias) && item.digest === doc.digest);
      return grant ? copyGrant(grant) : null;
    },
    /** True when this document and alias were approved for different bytes. */
    async hasOtherDigest(doc: DashboardDocumentIdentity & { digest: string }, alias: string): Promise<boolean> {
      const state = await load();
      return state.grants.some(item => sameDoc(item, doc, alias) && item.digest !== doc.digest);
    },
    async aliasesFor(doc: DashboardDocumentIdentity): Promise<string[]> {
      const state = await load();
      return [...new Set(state.grants.filter(item => item.projectPath === doc.projectPath && item.documentPath === doc.documentPath)
        .map(item => item.alias))];
    },
    async save(grant: DashboardGrant): Promise<void> {
      const state = await load();
      state.grants = [...state.grants.filter(item => !sameDoc(item, grant, grant.alias)), copyGrant(grant)];
      await persist(state);
    },
    /**
     * Nimbalyst replaced the bytes `from` with `to` for this document: move every grant of
     * the bound projects approved for `from` to `to`, keeping alias, report, fields, cadence
     * and collector. Grants of other projects or other bytes are untouched. Returns how many moved.
     */
    async carryForward(owned: DashboardOwnedDocument, from: string, to: string, change: DashboardChangeRecord): Promise<number> {
      if (from === to || !owned.projectPaths.length) return 0;
      const state = await load();
      let moved = 0;
      state.grants = state.grants.map(item => {
        if (item.documentPath !== owned.documentPath || !owned.projectPaths.includes(item.projectPath) || item.digest !== from) return item;
        moved++;
        return { ...item, digest: to, changedInNimbalyst: { ...change } };
      });
      if (moved) await persist(state);
      return moved;
    },
    async remove(doc: DashboardDocumentIdentity, alias: string): Promise<void> {
      const state = await load();
      state.grants = state.grants.filter(item => !sameDoc(item, doc, alias));
      await persist(state);
    },
    /** Resolves once every write so far has reached disk. */
    flush(): Promise<void> {
      return writing;
    },
    async getVisit(doc: DashboardDocumentIdentity, alias: string): Promise<string | undefined> {
      return (await load()).visits[visitKey(doc, alias)];
    },
    async setVisit(doc: DashboardDocumentIdentity, alias: string, at: string): Promise<void> {
      const state = await load();
      state.visits[visitKey(doc, alias)] = at;
      await persist(state);
    },
  };
}

export type DashboardGrantStore = ReturnType<typeof createDashboardGrantStore>;
