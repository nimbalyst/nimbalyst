import { BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, app, shell } from 'electron';
import { safeHandle, safeOn } from '../utils/ipcRegistry';
import { registerTrackerCreationHandlers } from '../ipc/TrackerCreationHandlers';
import * as fs from 'fs/promises';
import * as path from 'path';
import type {
  Document,
  DocumentService,
  DocumentOpenOptions,
  DocumentMetadataEntry,
  MetadataChangeEvent,
  TrackerItem,
  TrackerItemChangeEvent,
  TrackerItemType,
  TrackerDerivedSignal,
} from '@nimbalyst/runtime';
import crypto from 'crypto';
import { getCurrentIdentity } from './TrackerIdentityService';
import { createNativeTrackerItem, type NativeTrackerCreatePayload } from './tracker/createNativeTrackerItem';
import { assertTrackerItemFitsRoom, pushSharedTrackerItem } from './tracker/trackerItemShareGate';
import { fileTrackerItemRowUpdateRefusal } from './tracker/fileTrackerItemSizeGate';
import { applyCommentMutation, type CommentMutation } from './tracker/commentMutations';
import { appendActivity } from './tracker/trackerActivityTrailCap';
import { writeTrackerBodyCacheVersion } from './tracker/trackerBodyCacheRetention';
import { TrackerBodyVersionConflictError } from './tracker/trackerBodyVersionConflict';
import { COLUMN_ONLY_IDENTITY_KEYS, extractItemCustomFields } from './tracker/trackerRowCustomFields';
import { fromDbBoolean } from './tracker/trackerDbValue';
import {
  getBacklinks as getRelationshipBacklinks,
  reindexItemRelationships,
  reindexItemRelationshipsAfterWrite,
  reindexItemsRelationships,
  trackerRowUpdatedToIso,
  ensureWorkspaceRelationshipIndex,
} from './tracker/trackerRelationshipIndexStore';
import { propagateInverseRelationships } from './tracker/inverseRelationshipWrites';
import { applyRelationshipFieldWrites } from './tracker/relationshipFieldWrite';
import { pinCitedRevisions } from './tracker/citationPins';
import {
  validateRelationshipReindexPayload,
  validateTrackerItemBatchPayload,
} from './tracker/trackerBatchRequests';
import {
  nestRelationshipFieldsIntoCustomFields,
  readStoredFieldValue,
  writeStoredFieldValue,
} from './tracker/relationshipFieldStorage';
import { projectionWouldChange } from './tracker/projectionUpdateGuard';
import { assignLocalKeysToRows } from './tracker/localKeyAllocator';
import { typeHasLocalNumbers } from './tracker/localNumberTypes';
import { workspaceLocalKeyStore } from './tracker/workspaceLocalKeyStore';
import { extractFrontmatter, extractCommonFields } from '../utils/frontmatterReader';
import { frontmatterHashChanged } from './documentMetadataChange';
import { resolveWorkspaceFileForOpen } from './workspaceFileForOpen';
import { PLAN_INVALID_STATUS_SIGNAL_KIND, normalizePlanStatusForProjection } from '@nimbalyst/runtime/plugins/TrackerPlugin/models/planStatusIntegrity';
import { VIRTUAL_DOCS, isVirtualPath } from '@nimbalyst/runtime/constants/virtualDocs';
import {
  updateTrackerInFrontmatter,
  updateInlineTrackerItem,
  removeInlineTrackerItem,
  EXTENSION_OWNED_KEYS,
  LEGACY_KEY_TO_TYPE,
  buildFullDocumentTrackerId,
  parseFullDocumentTrackerId,
} from '@nimbalyst/runtime/plugins/TrackerPlugin/documentHeader/frontmatterUtils';
import { globalRegistry } from '@nimbalyst/tracker-schema';
import { database } from '../database/PGLiteDatabaseWorker';
import { isExcludedFromTrackerProjection, shouldExcludeDir, shouldExcludePath } from '../utils/fileFilters';
import { isInLocalWikiFolder, localWikiFolderWithin } from './localWiki/localWikiLocation';
import { isLocalWikiItemId, refuseLocalWikiItem } from './localWiki/localWikiItemIds';
import { isRendererUnsupportedImage, resolveImageExtension, sniffImageExtension } from '../utils/imageFormat';
import { compressImage } from './ImageCompressor';
import { recordTypedPageBodySnapshot } from './tracker/typedPageBodyHistory';
import { getRegisteredExtensions } from '../extensions/RegisteredFileTypes';
import { isPathInWorkspace, getRelativeWorkspacePath } from '../utils/workspaceDetection';
import { syncTrackerItem, unsyncTrackerItem, isTrackerSyncActive } from './TrackerSyncManager';
import {
  getEffectiveTrackerSharingPolicy,
  getInitialTrackerSyncStatus,
  isTrackerItemPublished,
  shouldSyncTrackerItem,
} from './TrackerPolicyService';
import { computeFrontmatterTrackerTransition } from './tracker/frontmatterTrackerTransition';
import {
  demoteFileBackedTrackerRow,
  findRowForFrontmatterFile,
  getFileBackedPublicationContext,
  isPromotedTrackerRow,
  isPromotedOriginPath,
  migrateSharedFrontmatterItemsToStableIds,
  normalizePromotedOriginFile,
  promoteFileBackedTrackerRow,
  reconcileFrontmatterShare,
  setFileBackedTrackerItemPublished,
} from './tracker/fileBodyPublication';
import { getWorkspaceState } from '../utils/store';
import { AnalyticsService } from './analytics/AnalyticsService';
import { sendTeamAnalyticsEvent } from './analytics/TeamAnalytics';
import { toStableAnalyticsCategory } from '../../shared/analytics/teamAnalytics';
import {
  forgetTrackerMutationThrottle,
  trackTrackerMutation as emitTrackerMutation,
  type TrackerMutationAction,
} from './analytics/trackerMutationAnalytics';

const trackerAnalytics = AnalyticsService.getInstance();

function trackerCollaborationScope(
  policy: ReturnType<typeof getEffectiveTrackerSharingPolicy>,
  item: Record<string, any>,
): 'personal' | 'shared' {
  return shouldSyncTrackerItem(policy, item) ? 'shared' : 'personal';
}

function trackerMutationAction(updates: Record<string, any>): 'status_changed' | 'assigned' | 'field_changed' {
  if ('status' in updates) return 'status_changed';
  if ('owner' in updates || 'assignee' in updates || 'assignedTo' in updates) return 'assigned';
  return 'field_changed';
}

/** IPC seam: always a human action, so `actorType` is fixed to `user` here. */
function trackTrackerMutation(params: {
  itemId: string;
  action: TrackerMutationAction;
  collaborationScope: 'personal' | 'shared';
  trackerType: string;
  view: 'service' | 'detail';
}): void {
  emitTrackerMutation({ ...params, actorType: 'user', client: trackerAnalytics });
}

export interface ParsedInlineTrackerCandidate extends Omit<TrackerItem, 'id'> {
  id?: string;
  explicitId: boolean;
}

interface ExistingInlineTrackerRow {
  id: string;
  type: string;
  line_number?: number | null;
  title?: string | null;
}

interface ResolvedFullDocumentFrontmatter {
  trackerType: string;
  trackerData: Record<string, any>;
  derivedSignals?: TrackerDerivedSignal[];
}

function normalizeResolvedFullDocumentFrontmatter(
  resolved: ResolvedFullDocumentFrontmatter,
): ResolvedFullDocumentFrontmatter {
  if (resolved.trackerType !== 'plan' || typeof resolved.trackerData.status !== 'string') {
    return resolved;
  }

  const model = globalRegistry.get(resolved.trackerType);
  const statusFieldName = model?.roles?.workflowStatus ?? 'status';
  const validStatuses = model?.fields
    ?.find((field) => field.name === statusFieldName)
    ?.options
    ?.map((option) => option.value) ?? [];
  const normalization = normalizePlanStatusForProjection(
    resolved.trackerData.status,
    validStatuses,
  );

  if (!normalization.valid) {
    return {
      ...resolved,
      derivedSignals: [{
        kind: PLAN_INVALID_STATUS_SIGNAL_KIND,
        reason: 'unrecognized-status',
        status: normalization.status,
        validStatuses: [...validStatuses],
      }],
    };
  }
  if (!normalization.normalizedFrom) return resolved;
  return {
    ...resolved,
    trackerData: {
      ...resolved.trackerData,
      status: normalization.status,
    },
  };
}

function resolveFullDocumentFrontmatter(
  frontmatter: Record<string, any> | undefined,
): ResolvedFullDocumentFrontmatter | null {
  if (!frontmatter) return null;

  for (const [extKey, extType] of Object.entries(EXTENSION_OWNED_KEYS)) {
    if (frontmatter[extKey] && typeof frontmatter[extKey] === 'object') {
      const extData = frontmatter[extKey] as Record<string, any>;
      const { [extKey]: _ext, trackerStatus: _ts, ...topLevel } = frontmatter;
      return normalizeResolvedFullDocumentFrontmatter({
        trackerType: extType,
        trackerData: { ...topLevel, ...extData },
      });
    }
  }

  if (frontmatter.trackerStatus && typeof frontmatter.trackerStatus === 'object') {
    const trackerStatus = frontmatter.trackerStatus as Record<string, any>;
    const trackerType = typeof trackerStatus.type === 'string' && trackerStatus.type.trim().length > 0
      ? trackerStatus.type.trim()
      : 'plan';
    const { trackerStatus: _ts, ...topLevel } = frontmatter;
    return normalizeResolvedFullDocumentFrontmatter({
      trackerType,
      trackerData: { ...trackerStatus, ...topLevel },
    });
  }

  for (const [legacyKey, legacyType] of Object.entries(LEGACY_KEY_TO_TYPE)) {
    if (frontmatter[legacyKey] && typeof frontmatter[legacyKey] === 'object') {
      const legacyData = frontmatter[legacyKey] as Record<string, any>;
      const { [legacyKey]: _legacy, trackerStatus: _ts, ...topLevel } = frontmatter;
      return normalizeResolvedFullDocumentFrontmatter({
        trackerType: legacyType,
        trackerData: { ...legacyData, ...topLevel },
      });
    }
  }

  return null;
}

export function getCanonicalTrackerItemIdFromRow(row: { id: string; type: string; source?: string | null; source_ref?: string | null }): string {
  if (row.source === 'frontmatter' && typeof row.source_ref === 'string' && row.source_ref.length > 0) {
    return buildFullDocumentTrackerId(row.type, row.source_ref);
  }
  return row.id;
}

/**
 * Parse a column value that may be either a parsed object/array (PGLite
 * JSONB / TEXT[] semantics) or a JSON-encoded string (SQLite TEXT
 * semantics). Returns the parsed shape, or undefined on null/parse error.
 */
function parseJsonColumn<T>(value: unknown): T | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

/**
 * Parse a frontmatter date value (string/number/Date) into a valid Date, or
 * undefined if absent/unparseable. Used as a STABLE fallback for a
 * frontmatter tracker's timestamp so we never fabricate scan-time `new Date()`
 * (NIM-1559).
 */
function parseStableDate(value: unknown): Date | undefined {
  if (value === null || value === undefined) return undefined;
  const d = value instanceof Date
    ? value
    : typeof value === 'number'
      ? new Date(value)
      : new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * `tracker_items.content` is stored as JSON.stringify(markdown) (see
 * updateTrackerItemContent). Undo that encoding; legacy/plain rows without
 * JSON quoting pass through unchanged rather than becoming undefined.
 */
function parseTrackerContentColumn(raw: string): any {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * SQLite returns the encoded JSON text stored in `tracker_items.content`,
 * while PGLite's JSONB column can return the decoded value. Treat either
 * representation as equal so redundant renderer saves remain true no-ops.
 */
function trackerContentMatches(
  storedContent: unknown,
  content: unknown,
  contentJson: string | null,
): boolean {
  if (storedContent === null || storedContent === undefined) {
    return contentJson === null;
  }
  if (typeof storedContent === 'string') {
    return storedContent === content
      || storedContent === contentJson
      || JSON.stringify(parseTrackerContentColumn(storedContent)) === contentJson;
  }
  return JSON.stringify(storedContent) === contentJson;
}

function normalizeTrackerTitle(title: string | undefined): string {
  return (title || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function computeDeterministicInlineTrackerId(
  relativePath: string,
  type: string,
  lineNumber: number | undefined,
  title: string,
): string {
  const hash = crypto
    .createHash('sha1')
    .update(`${relativePath}\n${type}\n${lineNumber ?? 0}\n${normalizeTrackerTitle(title)}`)
    .digest('hex')
    .slice(0, 12);
  return `${type}_${hash}`;
}

export function resolveInlineTrackerIds(
  candidates: ParsedInlineTrackerCandidate[],
  existingRows: ExistingInlineTrackerRow[],
  relativePath: string,
): TrackerItem[] {
  const unmatchedExisting = [...existingRows];
  const candidateTitleCounts = new Map<string, number>();
  const existingTitleCounts = new Map<string, number>();

  for (const candidate of candidates) {
    const key = `${candidate.type}::${normalizeTrackerTitle(candidate.title)}`;
    candidateTitleCounts.set(key, (candidateTitleCounts.get(key) ?? 0) + 1);
  }

  for (const row of existingRows) {
    const key = `${row.type}::${normalizeTrackerTitle(row.title ?? undefined)}`;
    existingTitleCounts.set(key, (existingTitleCounts.get(key) ?? 0) + 1);
  }

  function takeMatch(
    predicate: (row: ExistingInlineTrackerRow) => boolean,
  ): ExistingInlineTrackerRow | null {
    const index = unmatchedExisting.findIndex(predicate);
    if (index === -1) return null;
    const [row] = unmatchedExisting.splice(index, 1);
    return row;
  }

  return candidates.map((candidate) => {
    if (candidate.explicitId && candidate.id) {
      takeMatch((row) => row.id === candidate.id);
      return { ...candidate, id: candidate.id };
    }

    const normalizedTitle = normalizeTrackerTitle(candidate.title);
    const titleKey = `${candidate.type}::${normalizedTitle}`;

    const exactLineMatch = takeMatch((row) =>
      row.type === candidate.type &&
      (row.line_number ?? null) === (candidate.lineNumber ?? null)
    );

    if (exactLineMatch) {
      return { ...candidate, id: exactLineMatch.id };
    }

    const canUseTitleMatch =
      (candidateTitleCounts.get(titleKey) ?? 0) === 1 &&
      (existingTitleCounts.get(titleKey) ?? 0) === 1;
    const titleMatch = canUseTitleMatch
      ? takeMatch((row) =>
          row.type === candidate.type &&
          normalizeTrackerTitle(row.title ?? undefined) === normalizedTitle
        )
      : null;

    if (titleMatch) {
      return { ...candidate, id: titleMatch.id };
    }

    let nearestIndex = -1;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < unmatchedExisting.length; i++) {
      const row = unmatchedExisting[i];
      if (row.type !== candidate.type) continue;
      if (candidate.lineNumber == null || row.line_number == null) continue;
      const distance = Math.abs(row.line_number - candidate.lineNumber);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestIndex = i;
      }
    }

    if (nearestIndex !== -1 && nearestDistance <= 3) {
      const [nearest] = unmatchedExisting.splice(nearestIndex, 1);
      return { ...candidate, id: nearest.id };
    }

    return {
      ...candidate,
      id: computeDeterministicInlineTrackerId(
        relativePath,
        candidate.type,
        candidate.lineNumber,
        candidate.title,
      ),
    };
  });
}

export class ElectronDocumentService implements DocumentService {
  private workspacePath: string;
  private documents: Document[] = [];
  private watchers: Map<string, (documents: Document[]) => void> = new Map();
  private watchInterval: NodeJS.Timeout | null = null;

  // Metadata cache
  private metadataCache: Map<string, DocumentMetadataEntry> = new Map();
  private metadataByPath: Map<string, DocumentMetadataEntry> = new Map();
  private metadataWatchers: Map<string, (change: MetadataChangeEvent) => void> = new Map();
  private fileStateCache: Map<string, { mtime: number; size: number; hash?: string }> = new Map();
  /**
   * Markdown files observed to contain no inline tracker markers and to own no
   * `tracker_items` rows, keyed by the content hash that was true of. Lets
   * `updateTrackerItemsCache` skip both of its queries for the common case.
   * TTL-bounded because other writers can create a row for a path without
   * touching the file.
   */
  private trackerItemsEmptyCache: Map<string, { hash: string; expiresAt: number }> = new Map();
  private readonly TRACKER_ITEMS_EMPTY_TTL_MS = 5 * 60 * 1000;
  private initializationPromise: Promise<void> | null = null;

  // Tracker items cache
  private trackerItemWatchers: Map<string, (change: TrackerItemChangeEvent) => void> = new Map();

  // Performance limits - balance between completeness and performance
  private static readonly MAX_FILES_TO_SCAN = 2000;   // Stop adding regular files after 2000
  private static readonly MAX_SCAN_TIME_MS = 10000;   // Default scan budget (responsive on-demand scans)
  // NIM-879: when a scan stops early, a background completion pass runs with this
  // larger budget so the tracker metadata cache is never left silently incomplete
  // (the symptom: gitignored nimbalyst-local/plans scanned after the cap = lost
  // plans). The scan yields the event loop, so a longer budget never freezes the UI.
  private static readonly EXTENDED_SCAN_TIME_MS = 120000;
  private static readonly MAX_DEPTH = 8;              // Maximum directory depth

  private isScanning = false; // Prevent concurrent scans
  /** Whether the most recent scan stopped early (hit the time/file/depth cap). */
  private lastScanStoppedEarly = false;
  /** Guards against scheduling more than one background completion pass. */
  private extendedScanScheduled = false;

  /**
   * Quick check if a markdown file contains tracker-relevant frontmatter
   * This reads only the first ~4KB of the file for performance
   */
  private async hasTrackerFrontmatter(fullPath: string): Promise<boolean> {
    try {
      const fh = await fs.open(fullPath, 'r');
      try {
        const buffer = Buffer.alloc(4096);
        const { bytesRead } = await fh.read(buffer, 0, 4096, 0);
        const content = buffer.toString('utf-8', 0, bytesRead);

        // Check for YAML frontmatter with tracker content
        // Look for planStatus:, decisionStatus:, automationStatus:, trackerStatus:,
        // or inline tracker items like #bug[, #task[, etc.
        const hasTrackerFrontmatter = /^---[\s\S]*?(planStatus|decisionStatus|automationStatus|trackerStatus):/m.test(content);
        const hasInlineTracker = /#([a-z][\w-]*)\[/.test(content);

        return hasTrackerFrontmatter || hasInlineTracker;
      } finally {
        await fh.close();
      }
    } catch {
      return false;
    }
  }

  constructor(workspacePath: string) {
    this.workspacePath = workspacePath;

    // console.log(`[DocumentService] Constructor called for workspace: ${workspacePath}`);
    // console.log(`[DocumentService] SKIPPING initial scan - scan will happen on-demand only`);

    // DON'T scan on startup - it freezes the app for large projects.
    // Metadata initialization runs lazily when metadata APIs are first called.
    this.initializationPromise = null;

    // Disable automatic background scanning - only scan on-demand
    // Background scanning was causing performance issues with large projects
    // Documents will be scanned when listDocuments() is called (e.g., when @ mention is triggered)
  }

  private async initializeAsync(): Promise<void> {
    try {
      // Perform initial document scan and metadata extraction
      await this.refreshDocuments();
      // console.log(`[DocumentService] Initial metadata cache loaded: ${this.metadataCache.size} documents`);
      // console.log('[DocumentService] Sample metadata:', Array.from(this.metadataCache.values()).slice(0, 3).map(m => ({
      //   path: m.path,
      //   hasFrontmatter: Object.keys(m.frontmatter).length > 0,
      //   frontmatterKeys: Object.keys(m.frontmatter)
      // })));
    } catch (error) {
      console.error('[DocumentService] Failed to initialize metadata cache:', error);
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initializationPromise) {
      this.initializationPromise = this.initializeAsync();
    }
    await this.initializationPromise;
  }

  /**
   * Start the background scan if not already started, but don't block on it.
   * Callers that can tolerate stale/empty data should use this instead of ensureInitialized().
   */
  private startScanIfNeeded(): void {
    if (!this.initializationPromise) {
      this.initializationPromise = this.initializeAsync();
    }
  }

  // Public method to trigger a full refresh (for tracker panel initialization, etc.)
  async refreshWorkspaceData() {
    if (!this.initializationPromise) {
      this.initializationPromise = this.refreshDocuments();
      await this.initializationPromise;
    } else {
      await this.refreshDocuments();
    }
  }

  private async refreshDocuments(
    budgetMs: number = ElectronDocumentService.MAX_SCAN_TIME_MS,
    isExtendedPass = false,
  ) {
    // Prevent concurrent scans
    if (this.isScanning) {
      return;
    }

    this.isScanning = true;
    try {
      const oldDocuments = this.documents;
      this.documents = await this.scanDocuments(budgetMs);

      // Update metadata cache
      await this.updateMetadataCache(oldDocuments, this.documents);

      // Only notify watchers if the document list actually changed
      if (this.hasDocumentListChanged(oldDocuments, this.documents)) {
        this.watchers.forEach(callback => callback(this.documents));
      }
    } finally {
      this.isScanning = false;
    }

    // NIM-879: if a default-budget scan stopped early (e.g. a slow startup under
    // load truncated the walk before reaching gitignored nimbalyst-local/plans),
    // run ONE background completion pass with an extended budget so the tracker
    // metadata cache fills in and plans aren't silently lost. Never schedule from
    // the extended pass itself (avoid an endless loop if even 120s isn't enough).
    if (!isExtendedPass) {
      this.scheduleExtendedScanIfNeeded();
    }
  }

  /**
   * Schedule a single background full re-scan (extended budget) when the last
   * default-budget scan stopped early. Re-running with the SAME budget can't
   * progress (the depth-first walk re-covers the same prefix), so the completion
   * pass needs a larger budget. The scan yields the event loop, so it never
   * freezes the UI. After it finishes, watchers + tracker consumers refresh.
   */
  private scheduleExtendedScanIfNeeded(): void {
    if (!this.lastScanStoppedEarly || this.extendedScanScheduled) return;
    this.extendedScanScheduled = true;
    const attempt = async (triesLeft: number): Promise<void> => {
      // Defer if another scan is in flight; retry a few times before giving up.
      if (this.isScanning) {
        if (triesLeft <= 0) { this.extendedScanScheduled = false; return; }
        setTimeout(() => void attempt(triesLeft - 1), 1500);
        return;
      }
      try {
        await this.refreshDocuments(ElectronDocumentService.EXTENDED_SCAN_TIME_MS, true);
        // Surface the now-complete tracker set so the Plans/tracker views update.
        try {
          const items = await this.listFullDocumentTrackerItemsFromMetadata();
          if (items.length > 0) {
            this.trackerItemWatchers.forEach(cb => cb({
              added: [], updated: items, removed: [], timestamp: new Date(),
            }));
          }
        } catch { /* best-effort UI refresh */ }
      } finally {
        this.extendedScanScheduled = false;
      }
    };
    setTimeout(() => void attempt(5), 1500);
  }

  private hasDocumentListChanged(oldDocs: Document[], newDocs: Document[]): boolean {
    if (oldDocs.length !== newDocs.length) return true;

    // Create a Set of document IDs for fast lookup
    const oldIds = new Set(oldDocs.map(d => d.id));
    const newIds = new Set(newDocs.map(d => d.id));

    // Check if any documents were added or removed
    if (oldIds.size !== newIds.size) return true;

    for (const id of newIds) {
      if (!oldIds.has(id)) return true;
    }

    return false;
  }

  private async updateMetadataCache(oldDocs: Document[], newDocs: Document[]) {
    const added: DocumentMetadataEntry[] = [];
    const updated: DocumentMetadataEntry[] = [];
    const removed: string[] = [];
    // One lookup per pass of which files own inline tracker rows, fetched on
    // first use. See updateTrackerItemsCache's `pathsWithRows`.
    let pathsWithRows: Promise<Set<string> | undefined> | undefined;
    const getPathsWithRows = () => (pathsWithRows ??= this.loadTrackerRowPaths());

    // Create maps for easier lookup
    const oldDocsMap = new Map(oldDocs.map(d => [d.id, d]));
    const newDocsMap = new Map(newDocs.map(d => [d.id, d]));

    // Check for removed documents
    for (const oldDoc of oldDocs) {
      if (!newDocsMap.has(oldDoc.id)) {
        removed.push(oldDoc.id);
        this.metadataCache.delete(oldDoc.id);
        this.metadataByPath.delete(oldDoc.path);
        this.fileStateCache.delete(oldDoc.path);
      }
    }

    // Check for added or updated documents
    for (const newDoc of newDocs) {
      const oldDoc = oldDocsMap.get(newDoc.id);
      const fullPath = path.join(this.workspacePath, newDoc.path);

      // Get current file state
      const stats = newDoc.lastModified ? { mtime: newDoc.lastModified.getTime(), size: 0 } : null;

      if (!stats) continue;

      const cachedState = this.fileStateCache.get(newDoc.path);
      const needsUpdate = !oldDoc || !cachedState ||
                         cachedState.mtime !== stats.mtime;

      if (needsUpdate) {
        // Skip directories - they don't have frontmatter
        if (newDoc.type === 'directory') {
          continue;
        }

        // TODO: Debug logging - uncomment if needed for troubleshooting
        // console.log(`[DocumentService] File needs update: ${newDoc.path} (oldDoc=${!!oldDoc}, cachedState=${!!cachedState}, mtimeChanged=${cachedState?.mtime !== stats.mtime})`);
        try {
          // Extract frontmatter
          // TODO: Debug logging - uncomment if needed for troubleshooting
          // console.log(`[DocumentService] Extracting frontmatter from: ${fullPath}`);
          const { data, hash, parseErrors } = await extractFrontmatter(fullPath);

          if (parseErrors) {
            console.warn(`[DocumentService] Parse errors for ${newDoc.path}:`, parseErrors);
          }

          // Debug: Log what we extracted for plan files
          if (newDoc.path.includes('plan')) {
            // console.log(`[DocumentService] Extracted data for ${newDoc.path}:`, data ? Object.keys(data) : 'null');
            if (data && data.planStatus) {
              // console.log(`[DocumentService] Found planStatus:`, data.planStatus);
            }
          }

          // Check if frontmatter actually changed
          if (!cachedState || frontmatterHashChanged(cachedState.hash, hash)) {
            const commonFields = data ? extractCommonFields(data) : {};

            const metadata: DocumentMetadataEntry = {
              id: newDoc.id,
              path: newDoc.path,
              workspace: newDoc.workspace,
              frontmatter: data || {},
              summary: commonFields.summary,
              tags: commonFields.tags,
              lastModified: newDoc.lastModified || new Date(),
              lastIndexed: new Date(),
              hash: hash || undefined,
              parseErrors
            };

            // Update caches
            this.metadataCache.set(newDoc.id, metadata);
            this.metadataByPath.set(newDoc.path, metadata);
            this.fileStateCache.set(newDoc.path, {
              mtime: stats.mtime,
              size: stats.size || 0,
              hash: hash || undefined
            });

            if (!oldDoc) {
              added.push(metadata);
            } else {
              updated.push(metadata);
            }

            // Capture full-document tracker status transitions from a DIRECT
            // in-session frontmatter edit (the normal way a plan/decision moves
            // through the system). During a cold-open scan, also reconcile files
            // that explicitly request team sharing. Unshared files still skip the
            // DB entirely, preserving the NIM-875 protection against a per-file
            // upsert storm while ensuring shared plans cannot remain local until
            // somebody toggles sharing off and back on (NIM-2092).
            const coldDiscoveredSharedTracker = !oldDoc && !!data &&
              isTrackerItemPublished(resolveFullDocumentFrontmatter(data)?.trackerData, true);
            if ((oldDoc || coldDiscoveredSharedTracker) && data) {
              await this.captureFrontmatterTrackerTransition(newDoc.path, data);
            }
          } else {
            // Frontmatter didn't change, but file mtime did - update mtime in cache
            this.fileStateCache.set(newDoc.path, {
              mtime: stats.mtime,
              size: stats.size || 0,
              hash: hash || undefined
            });
          }

          // Update tracker items cache whenever file content changes (mtime changed)
          // This only runs for files that actually changed, not all files
          await this.updateTrackerItemsCache(newDoc.path, { pathsWithRows: getPathsWithRows });
        } catch (error) {
          console.error(`[DocumentService] Failed to extract metadata for ${newDoc.path}:`, error);
        }
      } else {
        // console.log(`[DocumentService] Skipping file (no update needed): ${newDoc.path}`);
      }
    }

    // Notify metadata watchers if there are changes
    if (added.length > 0 || updated.length > 0 || removed.length > 0) {
      const changeEvent: MetadataChangeEvent = {
        added,
        updated,
        removed,
        timestamp: new Date()
      };

      this.metadataWatchers.forEach(callback => callback(changeEvent));
    }
  }

  // Number of fs operations between event loop yields during async scan
  private static readonly YIELD_INTERVAL = 100;

  private async scanDirectoryAsync(
    dirPath: string,
    basePath: string = '',
    depth: number = 0,
    scanState: { count: number; trackerCount: number; startTime: number; stopped: boolean; sinceYield: number; budgetMs: number }
  ): Promise<Document[]> {
    const documents: Document[] = [];

    // Check time limit BEFORE scanning this directory
    if (scanState.stopped) {
      return documents;
    }

    const elapsed = Date.now() - scanState.startTime;
    if (elapsed > scanState.budgetMs) {
      scanState.stopped = true;
      return documents;
    }

    if (depth > ElectronDocumentService.MAX_DEPTH) {
      return documents;
    }

    // Support all common text-based file types for @ mentions
    const supportedExtensions = [
      // Markdown
      '.md', '.markdown',
      // Web
      '.html', '.htm', '.css', '.scss', '.sass', '.less',
      // JavaScript/TypeScript
      '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
      // Other programming languages
      '.py', '.rb', '.php', '.java', '.c', '.cpp', '.cc', '.h', '.hpp',
      '.cs', '.go', '.rs', '.swift', '.kt', '.scala', '.r',
      // Scripting and config
      '.sh', '.bash', '.zsh', '.fish', '.ps1',
      '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
      '.xml', '.graphql', '.proto',
      // Documentation
      '.txt', '.rst', '.adoc', '.tex',
      // SQL
      '.sql',
      // Other
      '.vue', '.svelte', '.astro'
    ];

    // Extension-contributed file types. Extensions declare these via
    // `contributions.customEditors[].filePatterns` in their manifest, and
    // `initializeExtensionFileTypes` populates the central registry at
    // boot. Merge them in here so files like `*.excalidraw`, `*.mockup.html`,
    // `*.mindmap` etc. show up in the `@` typeahead without anyone editing
    // this file.
    const extensionContributedExtensions = Array.from(getRegisteredExtensions());
    const supportedExtensionsSet = new Set<string>([
      ...supportedExtensions,
      ...extensionContributedExtensions,
    ]);

    // Markdown extensions for tracker content check
    const markdownExtensions = ['.md', '.markdown'];

    try {
      const items = await fs.readdir(dirPath);

      for (const item of items) {
        // Check time limit on EVERY iteration to bail out quickly
        if (Date.now() - scanState.startTime > scanState.budgetMs) {
          scanState.stopped = true;
          break;
        }

        if (scanState.stopped) {
          break;
        }

        // Skip .DS_Store
        if (item === '.DS_Store') {
          continue;
        }

        const fullPath = path.join(dirPath, item);
        const relativePath = basePath ? path.join(basePath, item) : item;

        try {
          // Yield the event loop periodically so IPC responses aren't starved
          scanState.sinceYield++;
          if (scanState.sinceYield >= ElectronDocumentService.YIELD_INTERVAL) {
            scanState.sinceYield = 0;
            await new Promise<void>(resolve => setImmediate(resolve));
          }

          const stats = await fs.stat(fullPath);

          if (stats.isDirectory()) {
            // Use centralized directory exclusion logic (worktrees, node_modules, .git, etc.)
            if (shouldExcludeDir(item) || shouldExcludePath(fullPath)) {
              continue;
            }
            // Add directory as a mentionable document for @ mentions
            const dirId = crypto.createHash('md5').update(relativePath + '/').digest('hex');
            documents.push({
              id: dirId,
              name: item,
              path: relativePath,
              workspace: undefined,
              lastModified: stats.mtime,
              type: 'directory'
            });
            // Recursively scan subdirectories with incremented depth
            const subDocs = await this.scanDirectoryAsync(fullPath, relativePath, depth + 1, scanState);
            documents.push(...subDocs);
          } else if (stats.isFile()) {
            const ext = path.extname(item).toLowerCase();
            if (supportedExtensionsSet.has(ext)) {
              const isMarkdown = markdownExtensions.includes(ext);
              const underLimit = scanState.count < ElectronDocumentService.MAX_FILES_TO_SCAN;

              // Determine if we should add this file:
              // - Always add if under the limit
              // - For markdown files above the limit, check if they have tracker frontmatter
              let shouldAdd = underLimit;
              if (!underLimit && isMarkdown) {
                shouldAdd = await this.hasTrackerFrontmatter(fullPath);
                if (shouldAdd) {
                  scanState.trackerCount++;
                }
              }

              if (shouldAdd) {
                scanState.count++;

                const id = crypto.createHash('md5').update(relativePath).digest('hex');

                documents.push({
                  id,
                  name: item,
                  path: relativePath,
                  workspace: basePath || undefined,
                  lastModified: stats.mtime,
                  type: ext.slice(1)
                });
              }
            }
          }
        } catch (error) {
          // Skip files/dirs we can't stat (permissions, broken symlinks, etc.)
        }
      }
    } catch (error) {
      // Silent - directory scanning errors are not critical
    }

    return documents;
  }

  private async scanDocuments(budgetMs: number = ElectronDocumentService.MAX_SCAN_TIME_MS): Promise<Document[]> {
    try {
      const scanState = { count: 0, trackerCount: 0, startTime: Date.now(), stopped: false, sinceYield: 0, budgetMs };
      const docs = await this.scanDirectoryAsync(this.workspacePath, '', 0, scanState);

      // Record whether this scan was truncated so the caller can schedule a
      // background completion pass (NIM-879).
      this.lastScanStoppedEarly = scanState.stopped;

      // Log info about scan results
      const elapsed = Date.now() - scanState.startTime;
      if (scanState.stopped) {
        console.warn(
          `[DocumentService] Scan stopped early: scanned ${scanState.count} files in ${elapsed}ms. ` +
          `Time budget: ${budgetMs}ms, depth limit: ${ElectronDocumentService.MAX_DEPTH}. ` +
          `A background completion pass will run; some files may be temporarily missing.`
        );
      } else if (scanState.trackerCount > 0) {
        // console.log(
        //   `[DocumentService] Scan complete: ${scanState.count} files in ${elapsed}ms ` +
        //   `(${scanState.trackerCount} tracker files found beyond ${ElectronDocumentService.MAX_FILES_TO_SCAN} file limit)`
        // );
      }

      return docs;
    } catch (err) {
      // Silent - document scanning errors are not critical
      console.error('[DocumentService] Scan error:', err);
      return [];
    }
  }

  private lastScanTime = 0;
  private readonly SCAN_CACHE_MS = 30000; // Only rescan every 30 seconds max

  async listDocuments(): Promise<Document[]> {
    const now = Date.now();
    const timeSinceLastScan = now - this.lastScanTime;

    // Only scan if we have no documents OR it's been > 30 seconds since last scan
    if (this.documents.length === 0 || timeSinceLastScan > this.SCAN_CACHE_MS) {
      // Debug logging - comment out for production
      // console.log('[DocumentService] Scanning workspace (cache expired or empty)...');
      this.documents = await this.scanDocuments();
      this.lastScanTime = now;
      // console.log(`[DocumentService] Scan complete: found ${this.documents.length} documents`);
    } else {
      // Debug logging - comment out for production
      // console.log(`[DocumentService] Using cached documents: ${this.documents.length} (scanned ${Math.round(timeSinceLastScan/1000)}s ago)`);
    }
    return this.documents;
  }

  async searchDocuments(query: string): Promise<Document[]> {
    const documents = await this.listDocuments();
    const lowerQuery = query.toLowerCase();

    // Debug logging - comment out for production
    // console.log(`[DocumentService] searchDocuments: query="${query}", total docs=${documents.length}`);

    const results = documents.filter(doc =>
      doc.name.toLowerCase().includes(lowerQuery) ||
      doc.path.toLowerCase().includes(lowerQuery) ||
      (doc.workspace && doc.workspace.toLowerCase().includes(lowerQuery))
    );

    // Debug logging - comment out for production
    // console.log(`[DocumentService] searchDocuments: found ${results.length} matching documents`);
    return results;
  }

  async getDocument(id: string): Promise<Document | null> {
    const documents = await this.listDocuments();
    return documents.find(doc => doc.id === id) || null;
  }

  async getDocumentByPath(path: string): Promise<Document | null> {
    const normalizedPath = path.replace(/\\/g, '/');
    const documents = await this.listDocuments();
    return documents.find(doc => doc.path.replace(/\\/g, '/') === normalizedPath) || null;
  }

  watchDocuments(callback: (documents: Document[]) => void): () => void {
    const id = Date.now().toString();
    this.watchers.set(id, callback);

    // Send initial documents
    callback(this.documents);

    // Return unsubscribe function
    return () => {
      this.watchers.delete(id);
    };
  }

  async openDocument(
    documentId: string,
    fallback?: DocumentOpenOptions,
    requester?: Electron.WebContents,
  ): Promise<void> {
    let doc: Document | null = null;

    if (documentId) {
      doc = await this.getDocument(documentId);
    }

    if (!doc && fallback?.path) {
      doc = await this.getDocumentByPath(fallback.path);
    }

    if (!doc && fallback?.name) {
      const documents = await this.listDocuments();
      doc =
        documents.find(d => d.name === fallback.name) ||
        documents.find(d => d.path.split(/[\\/]/).pop() === fallback.name) ||
        null;
    }

    // The scan index is capped, so a real file can be missing from it.
    const unindexedPath =
      !doc && fallback?.path
        ? await resolveWorkspaceFileForOpen(this.workspacePath, fallback.path)
        : null;

    if (!doc && !unindexedPath) {
      throw new Error(
        `Document not found (id=${documentId || 'n/a'}, path=${fallback?.path ?? 'n/a'}, name=${fallback?.name ?? 'n/a'})`
      );
    }

    // Send message to renderer to open the document. Prefer the requesting
    // webContents — the focused window can be a different window (or none at
    // all, e.g. the app is in the background), which used to silently drop
    // the open.
    const target =
      requester && !requester.isDestroyed()
        ? requester
        : BrowserWindow.getFocusedWindow()?.webContents;
    if (target) {
      target.send('open-document', {
        path: unindexedPath ?? path.join(this.workspacePath, doc!.path)
      });
    }
  }

  // Metadata API methods
  async getDocumentMetadata(id: string): Promise<DocumentMetadataEntry | null> {
    await this.ensureInitialized();
    return this.metadataCache.get(id) || null;
  }

  async getDocumentMetadataByPath(path: string): Promise<DocumentMetadataEntry | null> {
    await this.ensureInitialized();
    return this.metadataByPath.get(path) || null;
  }

  /**
   * Returns cached metadata immediately without blocking on the scan.
   * On first call this may return an empty array. Callers that need
   * complete data must also subscribe via watchDocumentMetadata().
   */
  async listDocumentMetadata(): Promise<DocumentMetadataEntry[]> {
    this.startScanIfNeeded();
    return Array.from(this.metadataCache.values());
  }

  watchDocumentMetadata(listener: (change: MetadataChangeEvent) => void): () => void {
    const id = Date.now().toString();
    this.metadataWatchers.set(id, listener);

    // Return unsubscribe function
    return () => {
      this.metadataWatchers.delete(id);
    };
  }

  notifyFrontmatterChanged(path: string, frontmatter: Record<string, unknown>): void {
    const metadata = this.metadataByPath.get(path);
    if (!metadata) return;

    // Generate new hash - sort keys recursively for consistent hashing
    const sortedData = JSON.parse(JSON.stringify(frontmatter, (key, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return Object.keys(value).sort().reduce((sorted, key) => {
          sorted[key] = value[key];
          return sorted;
        }, {} as Record<string, any>);
      }
      return value;
    }));
    const dataString = JSON.stringify(sortedData);
    const hash = crypto.createHash('sha256').update(dataString).digest('hex');

    // Check if frontmatter actually changed
    if (metadata.hash === hash) return;

    // Extract common fields
    const commonFields = extractCommonFields(frontmatter);

    // Update metadata
    const updatedMetadata: DocumentMetadataEntry = {
      ...metadata,
      frontmatter,
      summary: commonFields.summary,
      tags: commonFields.tags,
      lastIndexed: new Date(),
      hash
    };

    // Update caches
    this.metadataCache.set(metadata.id, updatedMetadata);
    this.metadataByPath.set(path, updatedMetadata);

    // Update file state cache
    const cachedState = this.fileStateCache.get(path);
    if (cachedState) {
      cachedState.hash = hash;
    }

    // Notify watchers
    const changeEvent: MetadataChangeEvent = {
      added: [],
      updated: [updatedMetadata],
      removed: [],
      timestamp: new Date()
    };

    this.metadataWatchers.forEach(callback => callback(changeEvent));
  }

  async refreshFileMetadata(filePath: string): Promise<void> {
    await this.ensureInitialized();

    // Convert to relative path if absolute
    // Use proper path boundary checking to avoid matching snake_worktrees when workspace is snake
    const relativeFromWorkspace = getRelativeWorkspacePath(filePath, this.workspacePath);
    const relativePath = relativeFromWorkspace !== null ? relativeFromWorkspace : filePath;

    // Only process markdown files
    if (!relativePath.endsWith('.md')) {
      return;
    }

    const fullPath = path.join(this.workspacePath, relativePath);

    try {
      const stats = await fs.stat(fullPath);
      const { data, hash, parseErrors } = await extractFrontmatter(fullPath);

      if (parseErrors) {
        console.warn(`[DocumentService] Parse errors for ${relativePath}:`, parseErrors);
      }

      const cachedState = this.fileStateCache.get(relativePath);

      // Always update if hash changed or no cache exists
      if (!cachedState || frontmatterHashChanged(cachedState.hash, hash)) {
        const commonFields = data ? extractCommonFields(data) : {};

        // Find the document entry, or create one if it doesn't exist
        // (this can happen for files beyond the scan limit or newly created files)
        let doc = this.documents.find(d => d.path === relativePath);
        if (!doc) {
          // Create a document entry for this file
          const fileName = path.basename(relativePath);
          const ext = path.extname(fileName).toLowerCase();
          const id = crypto.createHash('md5').update(relativePath).digest('hex');

          const dirname = path.dirname(relativePath);
          doc = {
            id,
            name: fileName,
            path: relativePath,
            workspace: dirname && dirname !== '.' ? dirname : undefined,
            lastModified: stats.mtime,
            type: ext.slice(1)
          };

          // Add to documents list so future lookups work
          this.documents.push(doc);
          // console.log(`[DocumentService] Added document entry for agent-edited file: ${relativePath}`);
        }

        const metadata: DocumentMetadataEntry = {
          id: doc.id,
          path: relativePath,
          workspace: doc.workspace,
          frontmatter: data || {},
          summary: commonFields.summary,
          tags: commonFields.tags,
          lastModified: new Date(stats.mtime),
          lastIndexed: new Date(),
          hash: hash || undefined,
          parseErrors
        };

        // Update caches
        this.metadataCache.set(doc.id, metadata);
        this.metadataByPath.set(relativePath, metadata);
        this.fileStateCache.set(relativePath, {
          mtime: stats.mtimeMs,
          size: stats.size,
          hash: hash || undefined
        });

        // Notify watchers
        const changeEvent: MetadataChangeEvent = {
          added: [],
          updated: [metadata],
          removed: [],
          timestamp: new Date()
        };

        this.metadataWatchers.forEach(callback => callback(changeEvent));
      }

      // Also update tracker items for markdown files
      // This ensures inline tracker items (#bug, #task, etc.) are kept in sync
      await this.updateTrackerItemsCache(relativePath);
    } catch (error) {
      console.error(`[DocumentService] Failed to refresh metadata for ${relativePath}:`, error);
    }
  }

  /**
   * Load a virtual document by its path
   */
  async loadVirtualDocument(virtualPath: string): Promise<string | null> {
    if (!isVirtualPath(virtualPath)) {
      return null;
    }

    // Find the virtual document descriptor. Only built-in virtual docs (welcome,
    // tracker views, etc.) have loadable text content here. Extension-owned
    // virtual tabs (e.g. `virtual://com.nimbalyst.browser/…`) are rendered by
    // their custom editor and have no content to load, so a miss is expected --
    // return null quietly rather than logging an error on every such tab open.
    const virtualDoc = Object.values(VIRTUAL_DOCS).find(doc => doc.virtualPath === virtualPath);
    if (!virtualDoc) {
      return null;
    }

    try {
      // Determine asset path - in development use source path, in production use app resources
      let assetPath: string;
      if (app.isPackaged) {
        assetPath = path.join(process.resourcesPath, virtualDoc.assetPath);
      } else {
        // In development, use app.getAppPath() to get the package root reliably
        // (can't use __dirname because bundled chunks may be in nested directories)
        assetPath = path.join(app.getAppPath(), virtualDoc.assetPath);
      }

      // console.log('[DocumentService] Loading virtual document:', {
      //   virtualPath,
      //   assetPath,
      //   __dirname,
      //   exists: await fs.access(assetPath).then(() => true).catch(() => false)
      // });

      const content = await fs.readFile(assetPath, 'utf-8');
      return content;
    } catch (error) {
      console.error(`[DocumentService] Failed to load virtual document ${virtualPath}:`, error);
      return null;
    }
  }

  private async listFullDocumentTrackerItemsFromMetadata(): Promise<TrackerItem[]> {
    this.startScanIfNeeded();

    const items: TrackerItem[] = [];
    const wikiFolder = localWikiFolderWithin(this.workspacePath);

    for (const metadata of this.metadataCache.values()) {
      const pathLower = metadata.path.toLowerCase();
      if (pathLower.includes('/agents/') || pathLower.includes('\\agents\\')) {
        continue;
      }
      if (isExcludedFromTrackerProjection(metadata.path)) continue;
      // Local wiki pages are typed pages through @nimbalyst/local-wiki, keyed by
      // their own ids; projecting a legacy `trackerStatus` block there too would
      // list the page twice.
      if (isInLocalWikiFolder(metadata.path, wikiFolder)) continue;

      const resolved = resolveFullDocumentFrontmatter(metadata.frontmatter);
      if (!resolved) continue;

      const model = globalRegistry.get(resolved.trackerType);
      if (!model?.modes?.fullDocument) continue;

      const trackerData = resolved.trackerData;
      const title = (trackerData.title as string)
        || (metadata.frontmatter.title as string)
        || metadata.path.split('/').pop()?.replace(/\.md$/, '')
        || 'Untitled';

      const coreFieldKeys = new Set([
        'type', 'title', 'status', 'priority', 'owner', 'tags', 'created',
        'updated', 'dueDate', 'progress', 'description',
      ]);
      const customFields: Record<string, any> = {};
      for (const [key, value] of Object.entries(trackerData)) {
        if (!coreFieldKeys.has(key) && value !== undefined) {
          customFields[key] = value;
        }
      }
      if (resolved.derivedSignals?.length) {
        customFields.derivedSignals = resolved.derivedSignals;
      }

      items.push({
        id: buildFullDocumentTrackerId(resolved.trackerType, metadata.path),
        type: resolved.trackerType as TrackerItemType,
        typeTags: [resolved.trackerType],
        title,
        description: trackerData.description || undefined,
        status: ((trackerData.status || metadata.frontmatter.status || 'to-do') as string).toLowerCase() as TrackerItem['status'],
        priority: (trackerData.priority || metadata.frontmatter.priority || 'medium') as TrackerItem['priority'],
        owner: trackerData.owner || undefined,
        module: metadata.path,
        lineNumber: 0,
        workspace: this.workspacePath,
        tags: Array.isArray(trackerData.tags) ? trackerData.tags : undefined,
        created: trackerData.created ? String(trackerData.created) : undefined,
        updated: trackerData.updated ? String(trackerData.updated) : undefined,
        dueDate: trackerData.dueDate ? String(trackerData.dueDate) : undefined,
        progress: typeof trackerData.progress === 'number' ? trackerData.progress : undefined,
        // NIM-1559: this value drives the tracker table's "Updated" column/sort
        // (which uses `updatedAt || createdAt || lastIndexed`) for a plan with
        // no frontmatter `updated`/`created`. It must be a STABLE timestamp, so
        // it must NOT come from a scan-time source. `metadata.lastIndexed` is
        // the doc-scan timestamp (≈ now during cold-open, before the file mtime
        // is read) -- using it made every undated plan jump to the top as "just
        // now" on every restart. Prefer file mtime, then frontmatter dates, and
        // epoch as a last resort so undated plans sort to the bottom, not the
        // top. Never `metadata.lastIndexed` / `new Date()`.
        lastIndexed:
          metadata.lastModified
          || parseStableDate(trackerData.updated)
          || parseStableDate(trackerData.created)
          || new Date(0),
        archived: false,
        source: 'frontmatter',
        sourceRef: metadata.path,
        customFields: Object.keys(customFields).length > 0 ? customFields : undefined,
      });
    }

    return items;
  }

  private async listMergedTrackerItems(): Promise<TrackerItem[]> {
    // `deleted_at IS NULL` because a tombstone is a row, not an absence: both a
    // teammate's delta (`applyRemoteItem`) and our own queued offline delete
    // (`applyOptimistic`) mark the row rather than removing it. Without this
    // filter the deleted item vanished from the atoms via the `removed`
    // broadcast and then came back on the next full list.
    const result = await database.query<any>(
      `SELECT * FROM tracker_items WHERE workspace = $1 AND deleted_at IS NULL ORDER BY kanban_sort_order ASC NULLS LAST, last_indexed DESC`,
      [this.workspacePath]
    );
    await this.assignLocalKeysFrom(result.rows);
    const dbItems = result.rows.map(row => this.rowToTrackerItem(row));
    const metadataItems = await this.listFullDocumentTrackerItemsFromMetadata();

    const merged = new Map<string, TrackerItem>();
    for (const item of metadataItems) {
      merged.set(item.id, item);
    }
    for (const item of dbItems) {
      const existing = merged.get(item.id);
      if (existing && item.source === 'frontmatter') {
        merged.set(item.id, {
          ...item,
          title: existing.title,
          description: existing.description,
          status: existing.status,
          priority: existing.priority,
          owner: existing.owner,
          module: existing.module,
          tags: existing.tags,
          created: existing.created,
          updated: existing.updated,
          dueDate: existing.dueDate,
          progress: existing.progress,
          lastIndexed: existing.lastIndexed,
          source: existing.source,
          sourceRef: existing.sourceRef,
          customFields: {
            ...(existing.customFields || {}),
            ...(item.customFields || {}),
          },
        });
      } else {
        merged.set(item.id, item);
      }
    }

    return Array.from(merged.values());
  }

  private async resolveTrackerRowForPublicId(
    itemId: string,
    options?: { createProjectionForFullDocument?: boolean }
  ): Promise<any | null> {
    // A Local wiki item has no row, and no write path may give it one.
    if (isLocalWikiItemId(itemId)) return null;
    const direct = await database.query<any>(
      `SELECT * FROM tracker_items WHERE id = $1`,
      [itemId]
    );
    if (direct.rows.length > 0) {
      return direct.rows[0];
    }

    const parsed = parseFullDocumentTrackerId(itemId);
    if (!parsed) return null;

    const bySourceRef = await this.findRowForFrontmatterFile(parsed.relativePath, parsed.trackerType);
    if (bySourceRef) return bySourceRef;

    if (!options?.createProjectionForFullDocument) {
      return null;
    }

    await this.ensureFrontmatterProjectionRow(parsed.relativePath, parsed.trackerType);

    return await this.findRowForFrontmatterFile(parsed.relativePath, parsed.trackerType);
  }

  /**
   * The `tracker_items` row a public id names, resolving `fm:<type>:<path>`
   * aliases to the stable row the way `updateTrackerItemInFile` does. Never
   * creates a projection row.
   */
  async findTrackerRowForPublicId(itemId: string): Promise<any | null> {
    return this.resolveTrackerRowForPublicId(itemId, { createProjectionForFullDocument: false });
  }

  private async findRowForFrontmatterFile(
    relativePath: string,
    trackerType: string,
    frontmatter?: Record<string, any> | null,
  ): Promise<any | null> {
    return findRowForFrontmatterFile(this.workspacePath, relativePath, trackerType, frontmatter);
  }

  private isPromotedTrackerRow(
    row: { id?: string; source?: string | null; source_ref?: string | null; body_version?: number | string | null } | null,
    declaredId?: string,
  ): boolean {
    return isPromotedTrackerRow(row, declaredId);
  }

  private async normalizePromotedOriginFile(relativePath: string, itemId: string): Promise<void> {
    return normalizePromotedOriginFile(this.workspacePath, relativePath, itemId);
  }

  private async promoteFileBackedTrackerRow(row: any): Promise<{ newId: string; oldId: string }> {
    return promoteFileBackedTrackerRow(row);
  }

  private async demoteFileBackedTrackerRow(row: any): Promise<{ newId: string; oldId: string }> {
    return demoteFileBackedTrackerRow(this.workspacePath, row, parseTrackerContentColumn);
  }

  async migrateSharedFrontmatterItemsToStableIds(
    options?: { dryRun?: boolean },
  ): Promise<{
    dryRun: boolean;
    migrated: Array<{ oldId: string; newId: string; issueKey?: string; bodySource: string }>;
    skipped: Array<{ id: string; reason: string }>;
  }> {
    return migrateSharedFrontmatterItemsToStableIds(
      {
        workspacePath: this.workspacePath,
        parseTrackerContentColumn,
        rowToTrackerItem: row => this.rowToTrackerItem(row),
        updateTrackerItemContent: (itemId, content) => this.updateTrackerItemContent(itemId, content),
      },
      options,
    );
  }

  private async ensureFrontmatterProjectionRow(
    relativePath: string,
    expectedType?: string,
  ): Promise<TrackerItem | null> {
    if (isExcludedFromTrackerProjection(relativePath)) return null;
    if (isInLocalWikiFolder(relativePath, localWikiFolderWithin(this.workspacePath))) return null;
    const fullPath = path.join(this.workspacePath, relativePath);

    let fileContent: string;
    try {
      fileContent = await fs.readFile(fullPath, 'utf-8');
    } catch {
      return null;
    }

    const { data: frontmatter } = await extractFrontmatter(fullPath);
    if (!frontmatter) return null;

    const resolved = resolveFullDocumentFrontmatter(frontmatter);
    if (!resolved) return null;
    if (expectedType && resolved.trackerType !== expectedType) return null;

    const title = (resolved.trackerData.title as string)
      || (frontmatter.title as string)
      || relativePath.split('/').pop()?.replace(/\.md$/, '')
      || 'Untitled';
    const declaredId = typeof frontmatter.trackerId === 'string' ? frontmatter.trackerId.trim() : '';
    const existing = await this.findRowForFrontmatterFile(relativePath, resolved.trackerType, frontmatter);

    // A promoted file is an inert origin: its content and fields now live in the
    // shared item. Re-projecting would overwrite a teammate's edits with the
    // stale local file, so the scan stops here.
    if (this.isPromotedTrackerRow(existing, declaredId)) {
      // W4-C: older promoted files may still contain their pre-share body and
      // share flag. Collapse them to the same provenance-only shape as newly
      // published plans -- but `body_version` is only the cheap pre-filter here,
      // not the proof; see `normalizePromotedOriginFile`. The write is
      // idempotent, so its watcher echo stops here on the next pass.
      if (Number(existing.body_version ?? 0) > 0 && isPromotedOriginPath(existing, relativePath)) {
        await this.normalizePromotedOriginFile(relativePath, existing.id);
      }
      return this.rowToTrackerItem(existing);
    }

    const bodyMatch = fileContent.match(/^---\s*\n[\s\S]*?\n---\s*\n([\s\S]*)$/);
    const markdownBody = bodyMatch ? bodyMatch[1].trim() : '';
    // A file whose `trackerId` names an item this workspace has returned above.
    // Here the id names nothing we hold: a test fixture, a copied file, or a
    // clone whose items have not synced down yet. Binding a native row to it
    // let the reconnect drain create that id in the team tracker, so the file
    // stays a local `fm:` projection until the item itself arrives.
    const canonicalId = buildFullDocumentTrackerId(resolved.trackerType, relativePath);
    const source = 'frontmatter';

    const data: Record<string, any> = { title };
    for (const [key, value] of Object.entries(resolved.trackerData)) {
      if (key === 'type' || key === 'trackerStatus' || key === 'trackerId') continue;
      if (value !== undefined && value !== null) {
        data[key] = value;
      }
    }

    if (existing && existing.id !== canonicalId) {
      await database.query(
        `UPDATE tracker_items
         SET data = $1, content = $2, source = $5, source_ref = $3, document_path = $3, updated = NOW()
         WHERE id = $4`,
        [
          JSON.stringify(data),
          markdownBody ? JSON.stringify(markdownBody) : null,
          relativePath,
          existing.id,
          source,
        ]
      );
      const result = await database.query<any>(`SELECT * FROM tracker_items WHERE id = $1`, [existing.id]);
      return result.rows.length > 0 ? this.rowToTrackerItem(result.rows[0]) : null;
    }

    await database.query(
      `INSERT INTO tracker_items (
        id, type, data, workspace, document_path, line_number,
        created, updated, last_indexed, sync_status,
        content, archived, source, source_ref
      ) VALUES ($1, $2, $3, $4, $5, 0, NOW(), NOW(), NOW(), 'local', $6, FALSE, $7, $5)
      ON CONFLICT (id) DO UPDATE SET
        data = tracker_items.data || $3,
        content = $6,
        source = $7,
        source_ref = $5,
        document_path = $5,
        updated = NOW()`,
      [
        canonicalId,
        resolved.trackerType,
        JSON.stringify(data),
        this.workspacePath,
        relativePath,
        markdownBody ? JSON.stringify(markdownBody) : null,
        source,
      ]
    );

    const result = await database.query<any>(`SELECT * FROM tracker_items WHERE id = $1`, [canonicalId]);
    return result.rows.length > 0 ? this.rowToTrackerItem(result.rows[0]) : null;
  }

  /**
   * Capture a status/field transition for a full-document (frontmatter-backed)
   * tracker when its frontmatter is edited directly on disk. This is what gives
   * plans (and other full-document trackers) a status-over-time history even
   * when the change never went through the tracker UI/MCP update path.
   *
   * The caller gates this to in-session frontmatter edits (an already-known doc
   * whose frontmatter hash changed), so it never runs during the cold-open bulk
   * scan. It updates an existing projection row (or lazily materializes one for
   * the single edited file) and writes the full `data` payload computed in JS,
   * which is safe across both DB backends and preserves system metadata.
   */
  private async captureFrontmatterTrackerTransition(
    relativePath: string,
    frontmatter: Record<string, any>,
  ): Promise<void> {
    if (isExcludedFromTrackerProjection(relativePath)) return;
    if (isInLocalWikiFolder(relativePath, localWikiFolderWithin(this.workspacePath))) return;
    try {
      const resolved = resolveFullDocumentFrontmatter(frontmatter);
      if (!resolved) return; // not a tracker document -> nothing to do (no DB hit)
      const type = resolved.trackerType;
      const canonicalId = buildFullDocumentTrackerId(type, relativePath);

      const declaredId = typeof frontmatter.trackerId === 'string' ? frontmatter.trackerId.trim() : '';
      const row = await this.findRowForFrontmatterFile(relativePath, type, frontmatter);

      // Promoted (shared) items own their fields now -- the file is an inert
      // origin. Replaying the file's frontmatter over the row would revert a
      // teammate's status/title change on the next local save.
      if (this.isPromotedTrackerRow(row, declaredId)) {
        // A save to an old, still-open file editor cannot create a second plan:
        // once the body has provably reached the room, normalize the origin back
        // to its pointer form immediately.
        if (row && Number(row.body_version ?? 0) > 0 && isPromotedOriginPath(row, relativePath)) {
          await this.normalizePromotedOriginFile(relativePath, row.id);
        }
        return;
      }

      const existingData = row ? (parseJsonColumn<Record<string, any>>(row.data) ?? {}) : null;

      // Tracked field values from the resolved frontmatter, minus routing keys.
      // Title falls back to the filename, matching the projection path.
      const title = (resolved.trackerData.title as string)
        || (frontmatter.title as string)
        || relativePath.split('/').pop()?.replace(/\.md$/, '')
        || 'Untitled';
      const newFields: Record<string, any> = { title };
      for (const [key, value] of Object.entries(resolved.trackerData)) {
        if (key === 'type' || key === 'trackerStatus' || key === 'activity' || key === 'trackerId') continue;
        if (value !== undefined && value !== null) newFields[key] = value;
      }

      let identity: unknown = null;
      try { identity = getCurrentIdentity(this.workspacePath); } catch { identity = null; }

      const { data: nextData, changes, isNew } = computeFrontmatterTrackerTransition(
        existingData,
        newFields,
        identity,
        Date.now(),
      );

      // Reconcile the per-plan share flags explicitly from the CURRENT frontmatter.
      // The generic transition only writes keys that are present and never
      // deletes, so REMOVING the `share` block from frontmatter must clear the
      // stored flag here -- otherwise an unshare-by-deletion would never take.
      const fmShare = (resolved.trackerData as Record<string, any>).share;
      const fmShared = (resolved.trackerData as Record<string, any>).shared;
      if (fmShare !== undefined) nextData.share = fmShare; else delete nextData.share;
      if (fmShared !== undefined) nextData.shared = fmShared; else delete nextData.shared;
      // The sync round-trip nests the flag under `customFields.share`, and
      // isTrackerItemPublished lets the nested value win. Mirror the file's intent
      // there too, so removing `share` from frontmatter actually unshares (the
      // file is the source of truth for a frontmatter-backed item).
      if (nextData.customFields && typeof nextData.customFields === 'object') {
        if (fmShare !== undefined) nextData.customFields.share = fmShare;
        else delete nextData.customFields.share;
      }

      // Detect a share-flag flip (NIM-876). A pure share toggle has no tracked-field
      // change, so it must still force a write + reconcile.
      const wasShared = isTrackerItemPublished(existingData, true);
      const nowShared = isTrackerItemPublished(nextData, true);
      const shareChanged = wasShared !== nowShared;

      if (!row) {
        // No projection row yet: materialize THIS single edited file (one insert,
        // not a bulk-scan storm). content is filled in on the next full projection.
        await database.query(
          `INSERT INTO tracker_items (
            id, type, data, workspace, document_path, line_number,
            created, updated, last_indexed, sync_status,
            content, archived, source, source_ref
          ) VALUES ($1, $2, $3, $4, $5, 0, NOW(), NOW(), NOW(), 'local', NULL, FALSE, 'frontmatter', $5)
          ON CONFLICT (id) DO UPDATE SET
            data = tracker_items.data || $3,
            updated = NOW()`,
          [canonicalId, type, JSON.stringify(nextData), this.workspacePath, relativePath],
        );
      } else if (changes.length > 0 || shareChanged) {
        // Existing row + a real transition (or share toggle): persist full data.
        await database.query(
          `UPDATE tracker_items SET data = $1, updated = NOW() WHERE id = $2`,
          [JSON.stringify(nextData), row.id],
        );
      } else {
        return; // existing row, no tracked-field change, no share flip -> no write
      }

      const persisted = await database.query<any>(
        `SELECT * FROM tracker_items WHERE id = $1`,
        [row?.id ?? canonicalId],
      );
      if (persisted.rows.length > 0) {
        const persistedRow = persisted.rows[0];

        // Publishing through a direct frontmatter edit must use the same
        // promotion pipeline as the UI/tool action. Otherwise it leaves the
        // path-derived fm: id and content-bearing file alive as a second plan.
        if (
          nowShared &&
          (shareChanged || isNew) &&
          !this.isPromotedTrackerRow(persistedRow, declaredId)
        ) {
          await this.setTrackerItemPublished(persistedRow.id, true);
          return;
        }

        const item = this.rowToTrackerItem(persistedRow);
        const changeEvent: TrackerItemChangeEvent = {
          added: isNew ? [item] : [],
          updated: isNew ? [] : [item],
          removed: [],
          timestamp: new Date(),
        };
        this.trackerItemWatchers.forEach(callback => callback(changeEvent));

        // Reconcile team sharing when the share flag flipped (or a freshly
        // materialized row is already flagged). Lifecycle-share rides the
        // existing tracker sync path; the item carries its own body version.
        if (shareChanged || (isNew && nowShared)) {
          await this.reconcileFrontmatterShare(item, persistedRow.id, relativePath, nowShared);
        } else if (nowShared && changes.length > 0) {
          // NIM-880: an ALREADY-shared plan whose lifecycle field changed (no
          // share flip) must still push the updated metadata. The reconcile gate
          // above only fires on a flip/new-flag, so without this the change was
          // written locally and never reached the room (and the already-synced
          // row -- sync_id set, status 'synced' -- isn't a backfill candidate
          // either). Body is unchanged here, so no re-seed.
          await this.syncSharedFrontmatterMetadata(item, persistedRow.id);
        }
      }
    } catch (error) {
      console.error(`[DocumentService] captureFrontmatterTrackerTransition failed for ${relativePath}:`, error);
    }
  }

  private async reconcileFrontmatterShare(
    item: TrackerItem,
    rowId: string,
    relativePath: string,
    nowShared: boolean,
  ): Promise<boolean> {
    return reconcileFrontmatterShare(
      {
        workspacePath: this.workspacePath,
        rowToTrackerItem: row => this.rowToTrackerItem(row),
        updateTrackerItemContent: (itemId, content) => this.updateTrackerItemContent(itemId, content),
      },
      item,
      rowId,
      relativePath,
      nowShared,
    );
  }
  /**
   * Push the metadata of an ALREADY-shared frontmatter item to the team room
   * after a lifecycle/field change (NIM-880). No share flip and no body change,
   * so this is a metadata-only push -- it does NOT re-seed the body. Gated by the
   * per-item policy; when sync is offline the row is marked pending so the
   * reconnect backfill re-pushes the new metadata.
   */
  private async syncSharedFrontmatterMetadata(item: TrackerItem, rowId: string): Promise<void> {
    const workspace = item.workspace || this.workspacePath;
    try {
      const policy = getEffectiveTrackerSharingPolicy(workspace, item.type);
      if (!shouldSyncTrackerItem(policy, item)) return;
      if (isTrackerSyncActive(workspace)) {
        await syncTrackerItem(item);
      } else {
        await database.query(
          `UPDATE tracker_items SET sync_status = 'pending' WHERE id = $1`,
          [rowId],
        );
      }
    } catch (err) {
      console.error('[DocumentService] syncSharedFrontmatterMetadata failed:', err);
    }
  }

  /**
   * Per-item team-sync decision for a resolved tracker item: combines the
   * tracker sharing policy with the existing per-item publication flag (NIM-880). Call sites that
   * push to the room (body save, archive toggle) must gate on this -- not merely
   * on `isTrackerSyncActive` -- because `syncTrackerItem` itself does no policy
   * gating, so a draft item would otherwise leak.
   */
  private shouldSyncItemNow(item: TrackerItem): boolean {
    const workspace = item.workspace || this.workspacePath;
    const policy = getEffectiveTrackerSharingPolicy(workspace, item.type);
    return shouldSyncTrackerItem(policy, item);
  }

  // Tracker Items API methods
  /**
   * Give any unnumbered rows this project's next local numbers, reusing the
   * rows the list query just read.
   *
   * Allocation lives here rather than at each insert because eight call sites
   * write to `tracker_items`, and eight copies of a monotonic counter is how
   * one of them drifts. Rows already numbered cost nothing: in the steady
   * state `unnumbered` is empty and this returns without a query. New items
   * and the one-time backfill of items that predate local numbering are the
   * same path. Types that opt out (`localNumbers: false`) are not numbered.
   *
   * Failure is not fatal -- an item with no number still works everywhere,
   * so a broken sweep must not take the tracker list down with it.
   */
  private async assignLocalKeysFrom(rows: any[]): Promise<void> {
    const unnumbered = rows
      .filter((row) => row.local_key == null && row.deleted_at == null && typeHasLocalNumbers(row.type))
      .sort((a, b) => String(a.created).localeCompare(String(b.created)) || String(a.id).localeCompare(String(b.id)))
      .map((row) => row.id as string);
    if (unnumbered.length === 0) return;

    try {
      const assigned = await assignLocalKeysToRows(
        database,
        workspaceLocalKeyStore,
        this.workspacePath,
        unnumbered,
      );
      // Reflect the writes in the rows we are about to map, so the number shows
      // on this pass rather than the next one. The allocator returns what it
      // wrote precisely so this does not become a read per row.
      for (const row of rows) {
        const localKey = assigned.get(row.id);
        if (localKey) row.local_key = localKey;
      }
    } catch (error) {
      console.error('[DocumentService] Failed to assign local tracker numbers:', error);
    }
  }

  async listTrackerItems(): Promise<TrackerItem[]> {
    try {
      return await this.listMergedTrackerItems();
    } catch (error) {
      console.error('[DocumentService] Failed to list tracker items:', error);
      return [];
    }
  }

  async getTrackerItemsByType(type: TrackerItemType): Promise<TrackerItem[]> {
    try {
      const items = await this.listMergedTrackerItems();
      return items.filter(item => item.type === type);
    } catch (error) {
      console.error('[DocumentService] Failed to get tracker items by type:', error);
      return [];
    }
  }

  async getTrackerItemsByModule(module: string): Promise<TrackerItem[]> {
    try {
      const items = await this.listMergedTrackerItems();
      return items.filter(item => item.module === module);
    } catch (error) {
      console.error('[DocumentService] Failed to get tracker items by module:', error);
      return [];
    }
  }

  watchTrackerItems(listener: (change: TrackerItemChangeEvent) => void): () => void {
    const id = Date.now().toString();
    this.trackerItemWatchers.set(id, listener);

    // Return unsubscribe function
    return () => {
      this.trackerItemWatchers.delete(id);
    };
  }

  private rowToTrackerItem(row: any): TrackerItem {
    // Parse JSONB data field (PGLite returns object, SQLite returns JSON string)
    const data = parseJsonColumn<Record<string, any>>(row.data) ?? {};

    // type_tags from DB column; fall back to [type] for backward compat.
    // PGLite stored this as TEXT[]; SQLite stores it as a JSON-encoded string.
    const parsedTypeTags = parseJsonColumn<string[]>(row.type_tags);
    const typeTags: string[] =
      Array.isArray(parsedTypeTags) && parsedTypeTags.length > 0 ? parsedTypeTags : [row.type];

    return {
      id: getCanonicalTrackerItemIdFromRow(row),
      issueNumber: row.issue_number ?? undefined,
      issueKey: row.issue_key ?? undefined,
      localKey: row.local_key ?? undefined,
      type: row.type,
      typeTags,
      title: data.title || row.title, // Fallback to generated column
      description: data.description || undefined,
      status: data.status || row.status, // Fallback to generated column
      priority: data.priority || undefined,
      owner: data.owner || undefined,
      module: row.document_path || ((row.source === 'frontmatter' || row.source === 'import') ? row.source_ref : undefined),
      lineNumber: row.line_number || undefined,
      workspace: row.workspace,
      tags: data.tags || undefined,
      created: data.created || row.created || undefined,
      updated: data.updated || row.updated || undefined,
      dueDate: data.dueDate || undefined,
      lastIndexed: new Date(row.last_indexed),
      // Rich content (Lexical editor state). Stored as JSON.stringify(markdown);
      // undo that on read or the raw JSON-quoted string renders as literal text.
      content: row.content != null ? parseTrackerContentColumn(row.content) : undefined,
      // Archive state
      archived: fromDbBoolean(row.archived),
      archivedAt: row.archived_at ? new Date(row.archived_at).toISOString() : undefined,
      // Source tracking
      source: row.source || (row.document_path ? 'inline' : 'native'),
      sourceRef: row.source_ref || undefined,
      // Collaborative fields from JSONB data
      assigneeEmail: data.assigneeEmail || undefined,
      reporterEmail: data.reporterEmail || undefined,
      authorIdentity: data.authorIdentity || undefined,
      lastModifiedBy: data.lastModifiedBy || undefined,
      createdByAgent: data.createdByAgent || false,
      assigneeId: data.assigneeId || undefined,
      reporterId: data.reporterId || undefined,
      labels: data.labels || undefined,
      linkedSessions: data.linkedSessions || undefined,
      linkedCommitSha: data.linkedCommitSha || undefined,
      documentId: data.documentId || undefined,
      syncStatus: row.sync_status || 'local',
      // Body Y.Doc version pointer (phase 4b). BIGINT in PGLite arrives
      // as string|number depending on the driver path; normalize.
      bodyVersion: row.body_version !== undefined && row.body_version !== null
        ? Number(row.body_version)
        : undefined,
      // Pass through extra JSONB data fields (e.g. kanbanSortOrder) AND un-nest
      // a nested `data.customFields` bag so custom schema columns (e.g. prUrl)
      // survive the TrackerItem -> TrackerRecord conversion. See NIM-863.
      customFields: extractItemCustomFields(data, new Set([
        'title', 'description', 'status', 'priority', 'owner', 'tags',
        'created', 'updated', 'dueDate', 'assigneeEmail', 'reporterEmail',
        'authorIdentity', 'lastModifiedBy', 'createdByAgent', 'assigneeId',
        'reporterId', 'labels', 'linkedSessions', 'linkedCommitSha', 'documentId',
        ...COLUMN_ONLY_IDENTITY_KEYS,
      ])),
    };
  }

  /**
   * Get a single tracker item by ID, or null if not found.
   */
  async getTrackerItemById(itemId: string): Promise<TrackerItem | null> {
    const merged = await this.listMergedTrackerItems();
    const found = merged.find(item => item.id === itemId);
    if (found) return found;

    const row = await this.resolveTrackerRowForPublicId(itemId);
    return row ? this.rowToTrackerItem(row) : null;
  }

  /**
   * Ensure a backing projection row exists for a public tracker ID and return
   * the projected item. This is primarily used by MCP-facing code so
   * frontmatter-backed full-document items can participate in mutations that
   * still need a `tracker_items` row.
   */
  async ensureTrackerProjection(itemId: string): Promise<TrackerItem | null> {
    const row = await this.resolveTrackerRowForPublicId(itemId, {
      createProjectionForFullDocument: true,
    });
    return row ? this.rowToTrackerItem(row) : null;
  }

  /**
   * Update the sync_status of a tracker item.
   */
  async updateTrackerItemSyncStatus(itemId: string, syncStatus: string): Promise<void> {
    const row = await this.resolveTrackerRowForPublicId(itemId);
    if (!row) return;
    await database.query(
      `UPDATE tracker_items SET sync_status = $1 WHERE id = $2`,
      [syncStatus, row.id]
    );
    // Notify watchers
    const result = await database.query<any>(
      `SELECT * FROM tracker_items WHERE id = $1`,
      [row.id]
    );
    if (result.rows.length > 0) {
      const item = this.rowToTrackerItem(result.rows[0]);
      const changeEvent: TrackerItemChangeEvent = {
        added: [],
        updated: [item],
        removed: [],
        timestamp: new Date(),
      };
      this.trackerItemWatchers.forEach(callback => callback(changeEvent));
    }
  }

  /**
   * Update fields on a tracker item in PGLite.
   * Merges provided fields into the existing JSONB data column. `beforeWrite`
   * sees the item exactly as it is about to be stored and can refuse it by
   * throwing; nothing has been written at that point.
   */
  async updateTrackerItem(
    itemId: string,
    updates: Record<string, any>,
    options: { beforeWrite?: (item: TrackerItem) => void } = {},
  ): Promise<TrackerItem> {
    const row = await this.resolveTrackerRowForPublicId(itemId, { createProjectionForFullDocument: true });
    if (!row) {
      throw new Error(`Tracker item not found: ${itemId}`);
    }
    const data = typeof row.data === 'string' ? JSON.parse(row.data) : (row.data || {});

    // Handle typeTags separately -- stored in SQL column, not JSONB
    const newTypeTags: string[] | undefined = updates.typeTags === undefined ? undefined
      : Array.isArray(updates.typeTags) ? [...updates.typeTags] : [row.type];
    // Ensure primary type is always included
    if (newTypeTags && !newTypeTags.includes(row.type)) newTypeTags.unshift(row.type);

    // Stamp lastModifiedBy with current identity
    // getCurrentIdentity imported statically at top of file
    const modifierIdentity = getCurrentIdentity(row.workspace);
    data.lastModifiedBy = modifierIdentity;

    // "Who triaged this" is stamped here rather than sent by the caller: the
    // authoritative identity lives in main, and stamping it as an ordinary
    // update key would log an activity entry reading "[object Object]".
    if (updates.triagedAt !== undefined) {
      if (updates.triagedAt) data.triagedBy = modifierIdentity;
      else delete data.triagedBy;
    }

    const changes: Record<string, { from: any; to: any }> = {};

    // Merge remaining updates into data (skip typeTags since it's a column)
    for (const [key, value] of Object.entries(updates)) {
      if (key === 'typeTags') {
        changes[key] = { from: row.type_tags, to: value };
        continue;
      }
      changes[key] = { from: readStoredFieldValue(data, key), to: value };
      writeStoredFieldValue(data, key, value);
    }

    for (const [field, change] of Object.entries(changes)) {
      const action = field === 'status' ? 'status_changed'
        : field === 'archived' ? 'archived'
        : field === 'type' ? 'type_changed'
        : 'updated';
      appendActivity(data, modifierIdentity, action, {
        field,
        oldValue: change.from != null ? String(change.from) : undefined,
        newValue: change.to != null ? String(change.to) : undefined,
      });
    }

    const writtenFields = new Set(Object.keys(updates).filter((key) => key !== 'typeTags'));

    // Relationship values must live under data.customFields (the durable synced
    // shape). Route any relationship-typed field into the nested bag, preserving
    // sibling custom fields and clearing the top-level shadow, so the value
    // survives the sync re-serialization and inverse-write reads find it (NIM-1305).
    nestRelationshipFieldsIntoCustomFields(data, globalRegistry.get(row.type)?.fields ?? [], { writtenFields });

    options.beforeWrite?.(this.rowToTrackerItem({ ...row, data, type_tags: newTypeTags ?? row.type_tags }));
    if (newTypeTags) {
      await database.query(`UPDATE tracker_items SET type_tags = $1 WHERE id = $2`, [newTypeTags, row.id]);
    }
    const result = await database.query<any>(
      `UPDATE tracker_items SET data = $1, updated = NOW() WHERE id = $2 RETURNING *`,
      [JSON.stringify(data), row.id]
    );
    if (result.rows.length === 0) {
      throw new Error(`Tracker item not found: ${itemId}`);
    }
    const updated = this.rowToTrackerItem(result.rows[0]);

    // Keep the edge projection with the write. Without this the index is only
    // maintained by the renderer's reindex IPC, so an item written by MCP, the
    // CLI or the commit linker has relationship values and no edges.
    await reindexItemRelationshipsAfterWrite(
      row.workspace,
      row.id,
      data,
      globalRegistry.get(row.type)?.fields ?? [],
      trackerRowUpdatedToIso(result.rows[0]?.updated),
      database as any,
    );

    const changeEvent: TrackerItemChangeEvent = {
      added: [],
      updated: [updated],
      removed: [],
      timestamp: new Date(),
    };
    this.trackerItemWatchers.forEach(callback => callback(changeEvent));

    return updated;
  }

  /**
   * Materialize inverse relationship fields on target items after a source item's
   * relationship field changed (Phase 3). Shared by the IPC update handler and the
   * MCP `tracker_update` path so the two can't drift (NIM-1305 Defect A).
   *
   * Each inverse target write goes through `updateTrackerItem` (which nests the
   * value under data.customFields and broadcasts a complete record), then the same
   * sync gate + relationship reindex as the source. `propagateInverseRelationships`
   * reads the target's existing inverse array customFields-aware, so adding one
   * link preserves the target's other links. Loop-safe: targets are written via
   * `updateTrackerItem`, never by re-entering this method.
   */
  async propagateInverseForUpdate(
    source: { id: string; type: string; issueKey?: string; title?: string },
    changedFields: Record<string, unknown>,
    oldData: Record<string, unknown>,
    sharing?: 'personal' | 'team',
    draftByDefault?: boolean,
  ): Promise<void> {
    await propagateInverseRelationships(
      source,
      changedFields,
      oldData,
      {
        loadItem: async (id) => {
          const row = await database.query<any>(`SELECT id, type, data FROM tracker_items WHERE id = $1`, [id]);
          if (!row.rows[0]) return null;
          return {
            id: row.rows[0].id,
            type: row.rows[0].type,
            data: parseJsonColumn<Record<string, unknown>>(row.rows[0].data) ?? {},
          };
        },
        applyTargetUpdate: async (targetId, fieldName, value) => {
          const target = await this.updateTrackerItem(targetId, { [fieldName]: value });
          const targetPolicy = getEffectiveTrackerSharingPolicy(target.workspace, target.type, { sharing, draftByDefault });
          if (shouldSyncTrackerItem(targetPolicy, target)) {
            if (isTrackerSyncActive(target.workspace)) {
              await syncTrackerItem(target);
            } else {
              await this.updateTrackerItemSyncStatus(target.id, 'pending');
            }
          }
          const targetDefs = globalRegistry.get(target.type)?.fields ?? [];
          const targetData = await database.query<any>(`SELECT data, updated FROM tracker_items WHERE id = $1`, [target.id]);
          const td = parseJsonColumn<Record<string, unknown>>(targetData.rows[0]?.data) ?? {};
          const updatedAt = targetData.rows[0]?.updated
            ? (typeof targetData.rows[0].updated === 'string' ? targetData.rows[0].updated : new Date(targetData.rows[0].updated).toISOString())
            : null;
          await reindexItemRelationships(target.workspace, target.id, td, targetDefs, updatedAt, database as any);
        },
      },
    );
  }

  /**
   * Flip a team tracker item's existing Draft/Published bit from the UI. Writes
   * the canonical `share` flag into the item's data and reconciles the team
   * TrackerRoom: publishing pushes the item (its body rides the
   * `tracker-content/<id>` room the open detail editor seeds once it becomes
   * collaborative); returning to draft tombstones
   * it from the room and resets the local row to `local`.
   *
   * File-backed plans use the markdown flag only as the transition input. Once
   * publication succeeds, the file becomes a provenance pointer with no share
   * flag; the promoted tracker row is the sole publication state.
   */
  async setTrackerItemPublished(itemId: string, published: boolean): Promise<TrackerItem> {
    let row = await this.resolveTrackerRowForPublicId(itemId, { createProjectionForFullDocument: true });
    if (!row) {
      throw new Error(`Tracker item not found: ${itemId}`);
    }
    const shareFlag = published
      ? { status: 'team', body: 'team' }
      : { status: 'private', body: 'private' };

    const fileBackedContext = getFileBackedPublicationContext(row);
    if (fileBackedContext) {
      const finalItem = await setFileBackedTrackerItemPublished(
        {
          workspacePath: this.workspacePath,
          rowToTrackerItem: candidate => this.rowToTrackerItem(candidate),
          updateTrackerItemContent: (candidateId, content) => this.updateTrackerItemContent(candidateId, content),
          promoteFileBackedTrackerRow: candidate => this.promoteFileBackedTrackerRow(candidate),
          demoteFileBackedTrackerRow: candidate => this.demoteFileBackedTrackerRow(candidate),
          reconcileFrontmatterShare: (item, rowId, relativePath, nowShared) =>
            this.reconcileFrontmatterShare(item, rowId, relativePath, nowShared),
        },
        row,
        published,
        fileBackedContext,
      );
      this.trackerItemWatchers.forEach(callback => callback({
        added: [], updated: [finalItem], removed: [], timestamp: new Date(),
      }));
      return finalItem;
    }
    // Native (DB-backed) item. Unsharing a native item is BLOCKED for now: the
    // sync engine has no "remove from room, keep local" primitive -- unsync goes
    // through engine.deleteItem, which tombstones the local row too. A file-backed
    // plan re-projects from its file, but a native item would be permanently
    // deleted. Until a real unshare primitive lands, refuse native unshare so the
    // UI/data can't lose an item. (Native SHARE is fine.)
    if (!published) {
      throw new Error(
        'Unsharing a native tracker item is not supported yet (it would delete the item). ' +
        'Only file-backed plans/decisions can be unshared from the UI.',
      );
    }

    const data = typeof row.data === 'string' ? JSON.parse(row.data) : (row.data || {});

    // Write the flag in BOTH storage shapes. The sync round-trip stores custom
    // fields nested under `data.customFields`, and `extractItemCustomFields`
    // makes the nested value WIN over the top-level one -- so writing only the
    // top level would leave a stale nested `team` flag on unshare and the item
    // would still read as shared. Keep both consistent.
    data.share = shareFlag;
    data.customFields = {
      ...(data.customFields && typeof data.customFields === 'object' ? data.customFields : {}),
      share: shareFlag,
    };
    delete data.shared; // drop any legacy boolean flag; false would override `share`
    data.lastModifiedBy = getCurrentIdentity(row.workspace);

    await database.query(
      `UPDATE tracker_items SET data = $1, updated = NOW() WHERE id = $2`,
      [JSON.stringify(data), row.id],
    );

    // Read back for the reconcile (it needs the share flag for the policy gate).
    let result = await database.query<any>(`SELECT * FROM tracker_items WHERE id = $1`, [row.id]);
    let item = this.rowToTrackerItem(result.rows[0]);

    await this.reconcileItemShare(item, row.id, published);

    // Re-read AFTER reconcile so the emitted item carries the final sync_status
    // (synced/pending on share, local on unshare) -- otherwise the renderer's
    // "is this item shared" check would lag a beat behind on the room state.
    result = await database.query<any>(`SELECT * FROM tracker_items WHERE id = $1`, [row.id]);
    item = this.rowToTrackerItem(result.rows[0]);
    this.trackerItemWatchers.forEach(callback => callback({
      added: [],
      updated: [item],
      removed: [],
      timestamp: new Date(),
    }));

    return item;
  }

  /**
   * Push or remove a native tracker item from the team TrackerRoom when its
   * per-item `share` flag flips. Mirrors `reconcileFrontmatterShare` minus the
   * file-body seed (a native item's body is seeded by the live collaborative
   * editor that mounts once the item becomes shared).
   *
   *   - share + sync live    -> syncTrackerItem (push to room)
   *   - share + offline      -> mark pending (reconnect backfill pushes it)
   *   - unshare + sync live  -> unsyncTrackerItem + reset row to local
   *   - unshare + offline    -> mark pending (reconnect backfill tombstones it)
   */
  private async reconcileItemShare(item: TrackerItem, rowId: string, nowShared: boolean): Promise<void> {
    const workspace = item.workspace || this.workspacePath;
    try {
      if (nowShared) {
        const policy = getEffectiveTrackerSharingPolicy(workspace, item.type);
        // Respect the type policy: a `local` type never shares even if flagged.
        if (!shouldSyncTrackerItem(policy, item)) return;
        if (isTrackerSyncActive(workspace)) {
          await syncTrackerItem(item);
        } else {
          await database.query(
            `UPDATE tracker_items SET sync_status = 'pending' WHERE id = $1`,
            [rowId],
          );
        }
      } else if (isTrackerSyncActive(workspace)) {
        // Unshare (live): reset the local row FIRST so the unshare always lands
        // locally even if the room delete is slow/erroring, then remove from the
        // team room best-effort. Clearing `sync_id` keeps the backfill from
        // re-processing it.
        // console.log('[DocumentService] reconcile UNSHARE(live) resetting row', rowId);
        await database.query(
          `UPDATE tracker_items SET sync_status = 'local', sync_id = NULL WHERE id = $1`,
          [rowId],
        );
        try {
          await unsyncTrackerItem(item.id, workspace);
        } catch (unsyncErr) {
          console.error('[DocumentService] reconcile unsync (room delete) failed; local row already reset:', unsyncErr);
        }
      } else {
        // Unshare (offline): mark pending so the reconnect backfill sees a
        // previously-shared (sync_id set) but now-unflagged item and issues the
        // room tombstone (NIM-880).
        await database.query(
          `UPDATE tracker_items SET sync_status = 'pending' WHERE id = $1`,
          [rowId],
        );
      }
    } catch (err) {
      console.error('[DocumentService] reconcileItemShare failed:', err);
    }
  }

  /**
   * Update the rich content (Lexical editor state) of a tracker item.
   *
   * With `expectedBodyVersion`, the write lands only while `body_version` is
   * still that value, and otherwise throws `TrackerBodyVersionConflictError`
   * carrying the current version. Without it the write is unconditional.
   */
  async updateTrackerItemContent(itemId: string, content: any, expectedBodyVersion?: number): Promise<void> {
    const row = await this.resolveTrackerRowForPublicId(itemId, { createProjectionForFullDocument: true });
    if (!row) {
      throw new Error(`Tracker item not found: ${itemId}`);
    }
    const contentJson = content != null ? JSON.stringify(content) : null;
    if (trackerContentMatches(row.content, content, contentJson)) {
      return;
    }
    const data = typeof row.data === 'string' ? JSON.parse(row.data) : (row.data || {});
    const modifierIdentity = getCurrentIdentity(row.workspace);
    appendActivity(data, modifierIdentity, 'updated', { field: 'content' });
    // Phase 4b: every body save bumps `body_version` and writes a row
    // into `tracker_body_cache` keyed by `(item_id, body_version)`, then
    // drops the item's superseded versions (see trackerBodyCacheRetention). The
    // bumped version travels through the metadata sync envelope so
    // remote clients learn the body changed without re-fetching the Y.Doc.
    //
    // The UPDATE + cache INSERT are issued serially via the PGLite
    // worker, which serializes calls. A crash between the two leaves
    // tracker_items.body_version bumped but tracker_body_cache without
    // the new row -- on next save the bump re-fires and the cache row
    // gets a fresher version anyway, so we don't end up wedged.
    const guarded = expectedBodyVersion !== undefined;
    const updateResult = await database.query<any>(
      `UPDATE tracker_items
         SET content = $1,
             data = $2,
             body_version = COALESCE(body_version, 0) + 1,
             updated = NOW()
       WHERE id = $3${guarded ? ' AND COALESCE(body_version, 0) = $4' : ''}
       RETURNING *`,
      guarded
        ? [contentJson, JSON.stringify(data), row.id, expectedBodyVersion]
        : [contentJson, JSON.stringify(data), row.id]
    );
    if (guarded && updateResult.rows.length === 0) {
      const current = await database.query<{ body_version: string | number | null }>(
        `SELECT body_version FROM tracker_items WHERE id = $1`,
        [row.id]
      );
      throw new TrackerBodyVersionConflictError(itemId, Number(current.rows[0]?.body_version ?? 0));
    }
    const newBodyVersion = Number(updateResult.rows[0]?.body_version ?? 0);

    if (contentJson !== null && newBodyVersion > 0) {
      await writeTrackerBodyCacheVersion(database, row.id, newBodyVersion, contentJson);
    }
    // Body links are relationship edges; keep them with the write.
    await reindexItemRelationshipsAfterWrite(row.workspace, row.id, data, globalRegistry.get(row.type)?.fields ?? [],
      trackerRowUpdatedToIso(updateResult.rows[0]?.updated), database as any, content ?? null);

    if (updateResult.rows.length > 0) {
      const item = this.rowToTrackerItem(updateResult.rows[0]);
      await recordTypedPageBodySnapshot(item.id, row.type, content);
      const changeEvent: TrackerItemChangeEvent = {
        added: [],
        updated: [item],
        removed: [],
        timestamp: new Date(),
      };
      this.trackerItemWatchers.forEach(callback => callback(changeEvent));

      // Phase 4b: fire a metadata-layer sync so remote cold clients
      // learn about the bumped body_version. Warm clients with the
      // DocumentRoom Y.Doc open already see body changes directly --
      // this push exists for the "search / preview / never-opened"
      // surface, which only ever reads the metadata projection. The
      // 800ms debounce upstream keeps the burst rate reasonable.
      //
      // Gate on publication (NIM-880): `syncTrackerItem` does no policy check,
      // so a draft item's body save would otherwise leak to
      // the room. The legit frontmatter body-share path (shareFrontmatterBody)
      // still passes here because by then the row carries the share flag.
      //
      // Offline, mark the row pending instead. Without the else the bumped
      // `body_version` never reached the room, so cold peers kept reading a
      // stale body version indefinitely (NIM-3657).
      if (this.shouldSyncItemNow(item) && !isTrackerSyncActive(item.workspace)) {
        await this.updateTrackerItemSyncStatus(item.id, 'pending');
      } else if (isTrackerSyncActive(item.workspace) && this.shouldSyncItemNow(item)) {
        try {
          await syncTrackerItem(item);
        } catch (syncErr) {
          console.error('[DocumentService] updateTrackerItemContent sync failed:', syncErr);
        }
        // Intentionally NOT calling `applyHeadlessBodyMarkdown` here.
        //
        // The renderer save path that hits this IPC already wrote the
        // body to the live DocumentRoom Y.Doc through its own
        // `CollabLexicalProvider` -- the autosave fires AFTER the local
        // Y.Doc edit has propagated. Re-applying the same markdown via
        // the main-process headless peer is not just redundant: the
        // headless write does `root.clear()` + re-parse, generating
        // brand-new XmlElement IDs that the renderer's `@lexical/yjs`
        // binding sees as remote structural changes. That fires
        // `onDirtyChange` on the editor, which triggers another save,
        // which fires another headless write, and so on -- the loop
        // that just clobbered NIM-633's body cache 100+ times in 90
        // seconds with "asd" while we were debugging.
        //
        // MCP-driven body writes (handleTrackerCreate /
        // handleTrackerUpdate in trackerToolHandlers) still call
        // `applyHeadlessBodyMarkdown` themselves -- they are the path
        // that needs it because there is no live renderer peer to
        // write the Y.Doc.
      }
    }
  }

  /**
   * Read the latest body cache row for an item -- the one matching the
   * item's current `body_version`. Used by the renderer's cold-open path
   * so the editor can paint authoritative content before the
   * DocumentRoom Y.Doc finishes its initial sync. CollabLexicalProvider's
   * `deferInitialSync: true` mode ensures the bootstrap decision still
   * happens AFTER the server's initial sync response, so a non-empty
   * room won't be clobbered by this optimistic paint.
   *
   * Returns `null` when the item is missing, has never been saved
   * (body_version = 0), or the cache row was never written.
   */
  async getTrackerBodyCacheLatest(itemId: string): Promise<{ bodyVersion: number; content: any } | null> {
    const trackerRow = await this.resolveTrackerRowForPublicId(itemId);
    if (!trackerRow) return null;
    const result = await database.query<{ body_version: string | number | null; content: string | null }>(
      `SELECT t.body_version, c.content
         FROM tracker_items t
         LEFT JOIN tracker_body_cache c
           ON c.item_id = t.id AND c.body_version = t.body_version
        WHERE t.id = $1`,
      [trackerRow.id]
    );
    const row = result.rows[0];
    if (!row) return null;
    const bodyVersion = Number(row.body_version ?? 0);
    if (bodyVersion <= 0) return null;
    const raw = row.content;
    if (raw === undefined || raw === null) return null;
    let parsed: any = raw;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Not JSON -- return as-is. The cache stores whatever the host wrote.
    }
    return { bodyVersion, content: parsed };
  }

  /**
   * Get the rich content (Lexical editor state) of a tracker item.
   */
  async getTrackerItemContent(itemId: string): Promise<any | null> {
    const row = await this.resolveTrackerRowForPublicId(itemId);
    if (!row) return null;
    const result = await database.query<any>(
      `SELECT content FROM tracker_items WHERE id = $1`,
      [row.id]
    );
    if (result.rows.length === 0) return null;
    const raw = result.rows[0].content;
    return raw != null ? parseTrackerContentColumn(raw) : null;
  }

  /**
   * Archive or unarchive a tracker item.
   */
  async archiveTrackerItem(itemId: string, archive: boolean): Promise<TrackerItem> {
    const row = await this.resolveTrackerRowForPublicId(itemId, { createProjectionForFullDocument: true });
    if (!row) {
      throw new Error(`Tracker item not found: ${itemId}`);
    }

    // For inline/frontmatter items, write archived state back to the source file
    const documentPath = row.document_path || row.source_ref;
    if ((row.source === 'inline' || row.source === 'frontmatter') && documentPath) {
      try {
        await this.updateTrackerItemInFile(itemId, { archived: archive ? 'true' : null });
      } catch (err) {
        // File may be gone -- fall through to DB-only update
      }
    }

    const data = typeof row.data === 'string' ? JSON.parse(row.data) : (row.data || {});
    const wasArchived = Boolean(row.archived);
    if (wasArchived !== archive) {
      appendActivity(data, getCurrentIdentity(row.workspace), 'archived', {
        field: 'archived',
        oldValue: String(wasArchived),
        newValue: String(archive),
      });
    }

    let result;
    if (archive) {
      result = await database.query<any>(
        `UPDATE tracker_items SET data = $1, archived = TRUE, archived_at = NOW(), updated = NOW() WHERE id = $2 RETURNING *`,
        [JSON.stringify(data), row.id]
      );
    } else {
      result = await database.query<any>(
        `UPDATE tracker_items SET data = $1, archived = FALSE, archived_at = NULL, updated = NOW() WHERE id = $2 RETURNING *`,
        [JSON.stringify(data), row.id]
      );
    }
    if (result.rows.length === 0) {
      throw new Error(`Tracker item not found: ${itemId}`);
    }
    const item = this.rowToTrackerItem(result.rows[0]);

    const changeEvent: TrackerItemChangeEvent = {
      added: [],
      updated: [item],
      removed: [],
      timestamp: new Date(),
    };
    this.trackerItemWatchers.forEach(callback => callback(changeEvent));

    // Push archived state to sync server so other clients see it. Gate on the
    // per-item publication state (NIM-880) so a draft item doesn't leak to the
    // room just because it was archived. Offline, mark the row pending so the
    // reconnect drain pushes it -- without the else, an offline archive of an
    // already-synced item never entered the candidate set (NIM-3657).
    if (this.shouldSyncItemNow(item)) {
      if (isTrackerSyncActive(item.workspace)) {
        try {
          await syncTrackerItem(item);
        } catch (syncErr) {
          console.error('[DocumentService] archiveTrackerItem sync failed:', syncErr);
        }
      } else {
        await this.updateTrackerItemSyncStatus(item.id, 'pending');
      }
    }

    return item;
  }

  /**
   * Permanently delete a tracker item from the database.
   */
  async deleteTrackerItem(itemId: string): Promise<void> {
    refuseLocalWikiItem(itemId, 'deleting a database item');
    const row = await this.resolveTrackerRowForPublicId(itemId);
    const rowId = row?.id || itemId;

    // For inline items, remove the line from the source file before deleting from DB
    if (row) {
      const { source, document_path: documentPath } = row;
      if (source === 'inline' && documentPath) {
        const fullPath = path.join(this.workspacePath, documentPath);
        try {
          const fileContent = await fs.readFile(fullPath, 'utf-8');
          const updated = removeInlineTrackerItem(fileContent, rowId);
          if (updated !== null) {
            await fs.writeFile(fullPath, updated, 'utf-8');
          }
        } catch (err: any) {
          if (err?.code !== 'ENOENT') {
            console.error(`[DocumentService] Failed to remove inline item ${itemId} from file:`, err);
          }
          // ENOENT: file already gone, proceed with DB delete
        }
      }
    }

    await database.query(
      `DELETE FROM tracker_items WHERE id = $1`,
      [rowId]
    );

    // Notify sync server so other clients remove the item too.
    //
    // Deliberately NOT gated on `isTrackerSyncActive`. The local row is already
    // hard-deleted, so an offline delete that skips the engine leaves nothing
    // behind to carry the intent -- not even for the next launch's drain, which
    // selects surviving rows. Deleting the newest item also lowers
    // `MAX(sync_id)`, so the next bootstrap re-delivers it and re-inserts it
    // (NIM-3658). The engine is the right place to decide: it enqueues into
    // `tracker_transactions`, sends now if the socket is open, and otherwise
    // replays on the next reconnect and across restarts. `unsyncTrackerItem`
    // is already a no-op for a workspace with no engine.
    try {
      await unsyncTrackerItem(rowId, this.workspacePath);
    } catch (syncErr) {
      console.error('[DocumentService] deleteTrackerItem sync failed:', syncErr);
    }

    const changeEvent: TrackerItemChangeEvent = {
      added: [],
      updated: [],
      removed: [itemId],
      timestamp: new Date(),
    };
    this.trackerItemWatchers.forEach(callback => callback(changeEvent));
  }

  /**
   * Update a file-backed tracker item by writing field changes back to the file.
   * Handles both frontmatter-based items (YAML) and inline items (#type[...]).
   */
  async updateTrackerItemInFile(itemId: string, updates: Record<string, any>): Promise<TrackerItem> {
    let row = await this.resolveTrackerRowForPublicId(itemId, { createProjectionForFullDocument: false });
    const parsedFullDocumentId = parseFullDocumentTrackerId(itemId);
    if (!row && parsedFullDocumentId
      && !isInLocalWikiFolder(parsedFullDocumentId.relativePath, localWikiFolderWithin(this.workspacePath))) {
      row = {
        id: itemId,
        type: parsedFullDocumentId.trackerType,
        source: 'frontmatter',
        source_ref: parsedFullDocumentId.relativePath,
        document_path: parsedFullDocumentId.relativePath,
        data: {},
        workspace: this.workspacePath,
      };
    }
    if (!row) {
      throw new Error(`Tracker item not found: ${itemId}`);
    }

    const source = row.source; // 'inline', 'frontmatter', 'import'
    const sourceRef = row.source_ref;
    const documentPath = row.document_path;
    const trackerType = row.type;
    const fieldDefs = globalRegistry.get(trackerType)?.fields ?? [];

    // Keep the source-file representation flat, but run relationship values
    // through the same canonicalization and validation as native/store-backed
    // writes before either persistence path observes them.
    const fileUpdates = { ...updates };
    const relationshipWrite = applyRelationshipFieldWrites(fileUpdates, fieldDefs, itemId);
    if (!relationshipWrite.ok) {
      throw new Error(`Invalid relationship field "${relationshipWrite.field}": ${relationshipWrite.errors.join('; ')}`);
    }

    // Determine the file path -- inline items use document_path, frontmatter uses source_ref
    const relativePath = source === 'inline' ? documentPath : (sourceRef || documentPath);
    if (!relativePath) {
      throw new Error(`Item ${itemId} has no source file reference`);
    }

    const fullPath = path.join(this.workspacePath, relativePath);

    // Read current file content -- if the source file was deleted, fall through
    // to a DB-only update (no file to write back to)
    let fileContent: string | null = null;
    try {
      fileContent = await fs.readFile(fullPath, 'utf-8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        // Source file was deleted -- we'll just update the DB below
        // console.log(`[DocumentService] Source file ${relativePath} no longer exists, updating DB only`);
      } else {
        throw new Error(`Failed to read source file: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (fileContent !== null) {
      let updatedContent: string;
      if (source === 'inline') {
        // Inline items: rewrite #type[...] metadata in the line. Markers without
        // an explicit id: are located via the row's line + title, since the id is
        // a deterministic hash that never reaches the file (GitHub #404).
        const result = updateInlineTrackerItem(fileContent, itemId, fileUpdates, {
          lineNumber: row.line_number != null ? Number(row.line_number) : undefined,
          title: typeof row.title === 'string' ? row.title : undefined,
        });
        if (!result) {
          throw new Error(`Could not find inline item ${itemId} in ${relativePath}`);
        }
        updatedContent = result;
      } else {
        const { description, ...frontmatterUpdates } = fileUpdates;
        updatedContent = Object.keys(frontmatterUpdates).length > 0
          ? updateTrackerInFrontmatter(fileContent, trackerType, frontmatterUpdates)
          : fileContent;
        if (description !== undefined) {
          const normalizedBody = typeof description === 'string'
            ? description.replace(/\\n/g, '\n')
            : String(description ?? '');
          const frontmatterRegex = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
          const frontmatterMatch = updatedContent.match(frontmatterRegex);
          if (frontmatterMatch) {
            updatedContent = `${frontmatterMatch[0]}${normalizedBody}${normalizedBody.endsWith('\n') ? '' : '\n'}`;
          } else {
            updatedContent = normalizedBody;
          }
        }
      }

      // Write back
      await fs.writeFile(fullPath, updatedContent, 'utf-8');
    }

    // Also update the database row so the UI reflects changes immediately
    // (the file watcher will re-index later, but this gives instant feedback)
    // Only update the data JSONB column -- top-level columns (status, title, etc.)
    // are generated columns and cannot be SET directly.
    const resolvedRow = await this.resolveTrackerRowForPublicId(itemId, {
      createProjectionForFullDocument: source === 'frontmatter' || source === 'import',
    });

    let item: TrackerItem;
    if (resolvedRow) {
      const existingData = typeof resolvedRow.data === 'string' ? JSON.parse(resolvedRow.data) : (resolvedRow.data || {});
      const mergedData = { ...existingData, ...fileUpdates };
      nestRelationshipFieldsIntoCustomFields(mergedData, fieldDefs, {
        writtenFields: Object.keys(fileUpdates),
      });
      const normalizedDescription = typeof fileUpdates.description === 'string'
        ? fileUpdates.description.replace(/\\n/g, '\n')
        : undefined;
      if ((source === 'frontmatter' || source === 'import') && fileUpdates.description !== undefined) {
        delete mergedData.description;
        const contentJson = normalizedDescription != null ? JSON.stringify(normalizedDescription) : null;
        const versionResult = await database.query<{ body_version: string | number | null }>(
          `UPDATE tracker_items
             SET data = $1,
                 content = $2,
                 body_version = COALESCE(body_version, 0) + 1,
                 updated = NOW()
           WHERE id = $3
           RETURNING body_version`,
          [JSON.stringify(mergedData), contentJson, resolvedRow.id]
        );
        const newBodyVersion = Number(versionResult.rows[0]?.body_version ?? 0);
        if (contentJson !== null && newBodyVersion > 0) {
          await writeTrackerBodyCacheVersion(database, resolvedRow.id, newBodyVersion, contentJson);
        }
        await reindexItemRelationshipsAfterWrite(resolvedRow.workspace, resolvedRow.id, mergedData, fieldDefs,
          null, database as any, normalizedDescription ?? null);
      } else {
        await database.query(
          `UPDATE tracker_items SET data = $1, updated = NOW() WHERE id = $2`,
          [JSON.stringify(mergedData), resolvedRow.id]
        );
      }

      const updated = await database.query<any>(
        `SELECT * FROM tracker_items WHERE id = $1`,
        [resolvedRow.id]
      );
      item = this.rowToTrackerItem(updated.rows[0]);
    } else {
      const metadata = this.metadataByPath.get(relativePath);
      if (!metadata) {
        throw new Error(`Tracker item ${itemId} was updated in file but could not be reloaded from metadata`);
      }
      const synthesized = (await this.listFullDocumentTrackerItemsFromMetadata())
        .find(candidate => candidate.id === itemId);
      if (!synthesized) {
        throw new Error(`Tracker item ${itemId} was updated in file but could not be synthesized`);
      }
      item = synthesized;
    }

    // Notify watchers
    const changeEvent: TrackerItemChangeEvent = {
      added: [],
      updated: [item],
      removed: [],
      timestamp: new Date(),
    };
    this.trackerItemWatchers.forEach(callback => callback(changeEvent));

    return item;
  }

  /**
   * Import a single markdown file as a native tracker item.
   * Reads frontmatter for metadata and the markdown body as content.
   * Returns the created item or null if the file has no tracker frontmatter.
   */
  async importTrackerItemFromFile(relativePath: string, options?: {
    skipDuplicates?: boolean;
  }): Promise<{ item: TrackerItem | null; skipped: boolean; error?: string }> {
    // A Local wiki page is already a typed page through the wiki library.
    if (isInLocalWikiFolder(relativePath, localWikiFolderWithin(this.workspacePath))) {
      return { item: null, skipped: true, error: 'Local wiki pages are not imported into the database' };
    }
    const fullPath = path.join(this.workspacePath, relativePath);

    // Check for duplicate by source_ref
    if (options?.skipDuplicates !== false) {
      const existing = await database.query<any>(
        `SELECT id FROM tracker_items WHERE workspace = $1 AND source = 'frontmatter' AND source_ref = $2`,
        [this.workspacePath, relativePath]
      );
      if (existing.rows.length > 0) {
        return { item: null, skipped: true };
      }
    }

    // Read the full file
    let fileContent: string;
    try {
      fileContent = await fs.readFile(fullPath, 'utf-8');
    } catch (err) {
      return { item: null, skipped: false, error: `Failed to read file: ${err instanceof Error ? err.message : String(err)}` };
    }

    // Parse frontmatter
    const { data: frontmatter } = await extractFrontmatter(fullPath);
    if (!frontmatter) {
      return { item: null, skipped: false, error: 'No valid frontmatter found' };
    }

    // Use the same frontmatter resolver as live projection so imports accept
    // every supported frontmatter shape and apply the same status validation.
    const resolved = resolveFullDocumentFrontmatter(frontmatter);
    if (!resolved) {
      return { item: null, skipped: false, error: 'No tracker frontmatter found' };
    }
    const { trackerData, trackerType } = resolved;

    // Extract markdown body (everything after frontmatter)
    const bodyMatch = fileContent.match(/^---\s*\n[\s\S]*?\n---\s*\n([\s\S]*)$/);
    const markdownBody = bodyMatch ? bodyMatch[1].trim() : '';

    // Build title from frontmatter or file name
    const title = (trackerData.title as string)
      || (frontmatter.title as string)
      || relativePath.split('/').pop()?.replace(/\.md$/, '') || 'Untitled';

    // Generate stable canonical ID from tracker type + file path so UI, MCP,
    // and file-backed mutation paths all resolve the same logical item.
    const id = buildFullDocumentTrackerId(trackerType, relativePath);

    // Build JSONB data: ALL frontmatter fields go into the data bag generically.
    // No privileged field vocabulary -- the schema determines which fields matter.
    const systemKeys = new Set(['type', 'trackerStatus']);
    const data: Record<string, any> = { title };
    for (const [key, value] of Object.entries(trackerData)) {
      if (systemKeys.has(key)) continue;
      if (value !== undefined && value !== null) {
        data[key] = value;
      }
    }

    const contentJson = markdownBody ? JSON.stringify(markdownBody) : null;

    // NIM-1559: don't bump `updated` on a no-op re-import. A cold-open scan
    // re-imports every tracker markdown file; without this guard each one
    // re-stamps `updated = NOW()` even when nothing changed (and a shared
    // `fm:` item then re-syncs that bogus timestamp to the whole org). Read
    // the existing projection row and only advance `updated` when a projected
    // field or the body actually changed; otherwise refresh `last_indexed`
    // (the scan timestamp) alone.
    const existingRow = await database.query<any>(
      `SELECT data, content FROM tracker_items WHERE id = $1`,
      [id]
    );
    const hadRow = existingRow.rows.length > 0;
    const changed = !hadRow || projectionWouldChange(
      parseJsonColumn<Record<string, unknown>>(existingRow.rows[0].data) ?? {},
      data,
      existingRow.rows[0].content,
      contentJson,
    );

    if (hadRow && !changed) {
      await database.query(
        `UPDATE tracker_items SET last_indexed = NOW() WHERE id = $1`,
        [id]
      );
    } else {
      await database.query(
        `INSERT INTO tracker_items (
          id, type, data, workspace, document_path, line_number,
          created, updated, last_indexed, sync_status,
          content, archived, source, source_ref
        ) VALUES ($1, $2, $3, $4, $6, NULL, NOW(), NOW(), NOW(), 'local', $5, FALSE, 'frontmatter', $6)
        ON CONFLICT (id) DO UPDATE SET
          data = tracker_items.data || $3, content = $5, source = 'frontmatter', source_ref = $6, document_path = $6, updated = NOW(), last_indexed = NOW()`,
        [id, trackerType, JSON.stringify(data), this.workspacePath, contentJson, relativePath]
      );
    }

    const result = await database.query<any>(
      `SELECT * FROM tracker_items WHERE id = $1`,
      [id]
    );
    if (result.rows.length === 0) {
      return { item: null, skipped: false, error: 'Failed to read back created item' };
    }

    // Same reason as createTrackerItem: number the row before it is broadcast.
    await this.assignLocalKeysFrom(result.rows);

    const created = this.rowToTrackerItem(result.rows[0]);

    // Notify watchers
    const changeEvent: TrackerItemChangeEvent = {
      added: [created],
      updated: [],
      removed: [],
      timestamp: new Date(),
    };
    this.trackerItemWatchers.forEach(callback => callback(changeEvent));

    return { item: created, skipped: false };
  }

  /**
   * Bulk import markdown files from a directory as native tracker items.
   * Scans for files with tracker frontmatter and imports them.
   */
  async bulkImportTrackerItems(directory: string, options?: {
    skipDuplicates?: boolean;
    recursive?: boolean;
  }): Promise<{ imported: number; skipped: number; errors: string[] }> {
    const fullDir = path.join(this.workspacePath, directory);
    const skipDuplicates = options?.skipDuplicates ?? true;
    const recursive = options?.recursive ?? true;

    let imported = 0;
    let skipped = 0;
    const errors: string[] = [];

    // Scan directory for markdown files
    const scanDir = async (dir: string) => {
      let entries: string[];
      try {
        entries = await fs.readdir(dir);
      } catch {
        errors.push(`Cannot read directory: ${dir}`);
        return;
      }

      for (const entry of entries) {
        const fullPath = path.join(dir, entry);
        let stat;
        try {
          stat = await fs.stat(fullPath);
        } catch {
          continue;
        }

        if (stat.isDirectory() && recursive) {
          await scanDir(fullPath);
        } else if (stat.isFile()) {
          const ext = path.extname(entry).toLowerCase();
          if (ext !== '.md' && ext !== '.markdown') continue;

          const relativePath = path.relative(this.workspacePath, fullPath);
          const result = await this.importTrackerItemFromFile(relativePath, { skipDuplicates });

          if (result.skipped) {
            skipped++;
          } else if (result.item) {
            imported++;
          } else if (result.error) {
            // Only report real errors, not "no frontmatter" which is expected for non-tracker files
            if (!result.error.includes('No tracker frontmatter') && !result.error.includes('No valid frontmatter')) {
              errors.push(`${relativePath}: ${result.error}`);
            }
          }
        }
      }
    };

    await scanDir(fullDir);
    return { imported, skipped, errors };
  }

  /**
   * Create a tracker item directly in PGLite (not from markdown parsing).
   * Used for proper collaborative tracked items created from the UI.
   * These items have empty document_path and don't correspond to any file.
   */
  assertWorkspace(workspacePath: string): void {
    if (!workspacePath || path.resolve(workspacePath) !== path.resolve(this.workspacePath)) throw new Error('Workspace does not match the calling window');
  }

  async createTrackerItem(payload: NativeTrackerCreatePayload): Promise<TrackerItem> {
    return createNativeTrackerItem(payload, {
      assignLocalKeysFrom: (rows) => this.assignLocalKeysFrom(rows),
      rowToTrackerItem: (row) => this.rowToTrackerItem(row),
      notify: (change) => this.trackerItemWatchers.forEach((callback) => callback(change)),
    });
  }

  /**
   * Parse tracker items from markdown content
   * Note: This function is only called for .md and .markdown files
   */
  private parseTrackerItems(content: string, relativePath: string): ParsedInlineTrackerCandidate[] {
    try {
      const items: ParsedInlineTrackerCandidate[] = [];
      const lines = content.split('\n');

      // Anchor the tracker token on whitespace (or start-of-line) instead of
      // leading with a lazy `.+?`. The previous pattern
      // `/(.+?)\s+#([\w-]+)\[(.+?)\]/` had two unbounded lazy groups and
      // exhibited O(N^2)+ catastrophic backtracking on long lines containing
      // scattered `#`, `[`, `]` characters without a real tracker token. A
      // single inline base64 image (`![](data:image/png;base64,...)`,
      // ~300k chars on one line) locked the main process for 100+ seconds
      // during the file-watcher-driven cache refresh after AI edits.
      const trackerRegex = /(?:^|\s)#([\w-]+)\[([^\]\r\n]+)\]/;

      // Track whether we're inside a code block
      let inCodeBlock = false;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // Check for code block fences (``` or ~~~)
        if (line.trim().startsWith('```') || line.trim().startsWith('~~~')) {
          inCodeBlock = !inCodeBlock;
          continue;
        }

        // Skip lines inside code blocks
        if (inCodeBlock) {
          continue;
        }

        // Defense-in-depth: skip pathological lines before the regex runs.
        // Real tracker syntax is well under 500 chars; anything longer is an
        // inline base64 image, minified JSON, or similar — never a tracker.
        if (line.length > 4096) {
          continue;
        }

        // Cheap prefilter: a tracker token requires both `#` and `[`.
        if (line.indexOf('#') < 0 || line.indexOf('[') < 0) {
          continue;
        }

        // Skip lines that are indented code blocks (4+ spaces or tab at start)
        if (line.match(/^(\s{4,}|\t)/)) {
          continue;
        }

        const match = line.match(trackerRegex);

        if (match && match.index !== undefined) {
          // Reconstruct the title from the slice of the line preceding the
          // tag. The new regex no longer captures the title group; deriving
          // it positionally keeps the title O(N) instead of forcing the
          // engine into a lazy-prefix backtrack.
          const title = line.slice(0, match.index).trim();
          if (!title) {
            // Preserve original semantic: a tracker line must have a title.
            continue;
          }

          // Additional check: ensure the match is not inside inline code (backticks)
          // This prevents matching `#bug[...]` within inline code blocks
          const beforeMatch = line.substring(0, match.index);
          const backtickCount = (beforeMatch.match(/`/g) || []).length;

          // If odd number of backticks before the match, we're inside inline code
          if (backtickCount % 2 !== 0) {
            continue;
          }
          const [, type, propsStr] = match;

          // Parse key:value pairs
          const props: Record<string, string> = {};
          const propRegex = /(\w+):((?:"[^"]*")|(?:[^\s\]]+))/g;
          let propMatch;
          while ((propMatch = propRegex.exec(propsStr)) !== null) {
            const [, key, value] = propMatch;
            props[key] = value.startsWith('"') ? value.slice(1, -1).replace(/\\"/g, '"') : value;
          }

          // Extract description from indented lines below
          let description: string | undefined;
          const descriptionLines: string[] = [];
          let j = i + 1;
          while (j < lines.length) {
            const nextLine = lines[j];
            // Check if line is indented (starts with 2+ spaces or a tab)
            if (nextLine.match(/^(\s{2,}|\t)/)) {
              // Remove leading indentation and add to description
              descriptionLines.push(nextLine.replace(/^(\s{2,}|\t)/, ''));
              j++;
            } else {
              break;
            }
          }
          if (descriptionLines.length > 0) {
            description = descriptionLines.join('\n').trim();
          }

          items.push({
            id: props.id || undefined,
            explicitId: Boolean(props.id),
            type: type as TrackerItemType,
            title: title.replace(/^- /, '').replace(/^\[ \] /, '').replace(/^\[x\] /, ''),
            description,
            status: (props.status || 'to-do') as any,
            priority: props.priority as any,
            owner: props.owner,
            module: relativePath,
            lineNumber: i + 1,
            workspace: this.workspacePath,
            tags: props.tags ? props.tags.split(',') : undefined,
            created: props.created,
            updated: props.updated,
            dueDate: props.due || undefined,
            archived: props.archived === 'true',
            lastIndexed: new Date()
          });
        }
      }

      // console.log(`[DocumentService] Parsed ${items.length} tracker items from ${relativePath}`);
      return items;
    } catch (error) {
      console.error(`[DocumentService] Failed to parse tracker items from ${relativePath}:`, error);
      return [];
    }
  }

  /**
   * Paths in this workspace that own at least one tracker_items row, or
   * undefined when the lookup fails (callers then query per file, as before).
   */
  private async loadTrackerRowPaths(): Promise<Set<string> | undefined> {
    try {
      const result = await database.query<{ document_path: string }>(
        `SELECT DISTINCT document_path FROM tracker_items
          WHERE workspace = $1 AND document_path IS NOT NULL AND document_path != ''`,
        [this.workspacePath]
      );
      return new Set(result.rows.map(row => row.document_path));
    } catch (error) {
      console.error('[DocumentService] Failed to list tracker row paths; checking files one by one:', error);
      return undefined;
    }
  }

  /**
   * Update tracker items cache for a file
   * Only processes markdown files - tracker items are not parsed from code files
   *
   * @param opts.pathsWithRows a scan pass's lookup of which files own rows. A
   *   cold open treats every file as changed, and the per-file lookup scans
   *   every workspace row (no document_path index): 3,665 lookups, 7.8s of
   *   SQLite worker time on one launch, with 14 files owning rows (NIM-7868).
   *   A file with no markers that owns no rows needs no query at all.
   */
  private async updateTrackerItemsCache(
    relativePath: string,
    opts: { pathsWithRows?: () => Promise<Set<string> | undefined> } = {},
  ): Promise<void> {
    // Only parse tracker items from markdown files
    const ext = path.extname(relativePath).toLowerCase();
    if (ext !== '.md' && ext !== '.markdown') {
      return;
    }
    if (isExcludedFromTrackerProjection(relativePath)) {
      return;
    }

    const fullPath = path.join(this.workspacePath, relativePath);

    // TODO: Debug logging - uncomment if needed for troubleshooting
    // console.log(`[DocumentService] updateTrackerItemsCache called for: ${relativePath}`);
    // console.log(`[DocumentService] Full path: ${fullPath}`);

    // Most markdown files contain no inline tracker markers, and this runs on
    // every metadata refresh — 14,709 calls in a five-minute window (~49/s),
    // two tracker_items round trips each, on a FIFO single-lane DB worker where
    // round-trip count is the cost. Once a file is known to have no markers and
    // no rows, an unchanged copy of it has nothing to do; skip both queries.
    let content: string;
    try {
      content = await fs.readFile(fullPath, 'utf-8');
    } catch (error) {
      console.error(`[DocumentService] Failed to read ${relativePath} for tracker items:`, error);
      return;
    }
    const contentHash = crypto.createHash('md5').update(content).digest('hex');
    const nowMs = Date.now();
    const knownEmpty = this.trackerItemsEmptyCache.get(relativePath);
    if (knownEmpty && knownEmpty.hash === contentHash && knownEmpty.expiresAt > nowMs) {
      return;
    }

    try {
      // Parse tracker items from the file
      const parsedItems = this.parseTrackerItems(content, relativePath);
      if (parsedItems.length === 0 && opts.pathsWithRows) {
        const owners = await opts.pathsWithRows();
        if (owners && !owners.has(relativePath)) {
          this.trackerItemsEmptyCache.set(relativePath, {
            hash: contentHash,
            expiresAt: nowMs + this.TRACKER_ITEMS_EMPTY_TTL_MS,
          });
          return;
        }
      }
      // TODO: Debug logging - uncomment if needed for troubleshooting
      // console.log(`[DocumentService] Found ${items.length} tracker items in ${relativePath}`);
      // if (items.length > 0) {
      //   console.log(`[DocumentService] Sample tracker item:`, items[0]);
      // }

      // Get existing items for this module
      // console.log(`[DocumentService] Querying database for existing tracker items...`);
      //
      // A shared plan's row also records this file as its origin, but it is
      // not an inline item: the file never holds a marker for it, so counting
      // it here deleted the row below on the first scan after sharing. The
      // room then re-delivered it with no file path.
      const existingResult = await database.query<any>(
        `SELECT id, type, line_number, title, data, updated
         FROM tracker_items
         WHERE workspace = $1 AND document_path = $2
           AND NOT (COALESCE(source, '') = 'native' AND COALESCE(source_ref, '') = $2)`,
        [this.workspacePath, relativePath]
      );
      // console.log(`[DocumentService] Found ${existingResult.rows.length} existing tracker items in database`);
      // Nothing in the file, nothing in the table: remember it against this
      // exact content so re-refreshes of an unchanged file cost no queries.
      // The entry expires so a row written for this path by another writer
      // (MCP tracker_create, the tracker store) still gets reconciled.
      if (parsedItems.length === 0 && existingResult.rows.length === 0) {
        this.trackerItemsEmptyCache.set(relativePath, {
          hash: contentHash,
          expiresAt: nowMs + this.TRACKER_ITEMS_EMPTY_TTL_MS,
        });
      } else {
        this.trackerItemsEmptyCache.delete(relativePath);
      }
      const existingIds = new Set(existingResult.rows.map(row => row.id));
      const items = resolveInlineTrackerIds(parsedItems, existingResult.rows, relativePath);
      const newIds = new Set(items.map(item => item.id));

      // NIM-1559: look up each existing row BY ID across the workspace, not
      // scoped to this file's `document_path`. The same inline `#id[...]`
      // marker can appear in two files (e.g. a plan and its aggregated
      // `__plans.md`); the row is keyed by its unique id, so a per-file lookup
      // misses it (`document_path` currently belongs to the other file) and
      // the item looks brand-new. That made each file's scan re-home the row
      // and bump `updated`, ping-ponging it every re-index. Keyed by id, the
      // guard sees the real row and preserves `updated` when content matches.
      const resolvedIds = items.map(item => item.id).filter(Boolean) as string[];
      const existingById = new Map<string, any>();
      if (resolvedIds.length > 0) {
        const byIdResult = await database.query<any>(
          `SELECT id, type, line_number, data, updated
           FROM tracker_items
           WHERE workspace = $1 AND id = ANY($2)`,
          [this.workspacePath, resolvedIds]
        );
        for (const row of byIdResult.rows) existingById.set(row.id, row);
      }

      // Find items to remove (existed before but not anymore)
      const removedIds = Array.from(existingIds).filter(id => !newIds.has(id));

      // Remove old items
      if (removedIds.length > 0) {
        // console.log(`[DocumentService] Removing ${removedIds.length} tracker items from database`);
        await database.query(
          `DELETE FROM tracker_items WHERE id = ANY($1)`,
          [removedIds]
        );
      }

      // Upsert new/updated items.
      //
      // NIM-875: a cold open treats every markdown file as changed and used to
      // run one awaited INSERT ... ON CONFLICT per tracker item in a sequential
      // loop. On a tracker-heavy project that serial N+1 flooded the single DB
      // worker and starved the session-list query, hanging the window. Batch
      // each file's items into a single multi-row upsert (chunked to stay under
      // the SQLite bound-variable limit) so one file is one round-trip.
      //
      // Only set archived on INSERT (new items default to false). On UPDATE:
      // only set archived=true if the file explicitly says so. Never reset
      // archived to false from re-indexing -- the DB is the authority for
      // archive state when the file doesn't have an archived prop. On conflict:
      // merge file-derived fields INTO existing JSONB (preserves system metadata
      // like authorIdentity, createdByAgent, linkedSessions, activity, comments
      // that the indexer doesn't know about).
      // NIM-1559: `updated` is a per-row bound param (not an inlined NOW()) so
      // an item whose projected fields are unchanged on this re-index keeps
      // its existing `updated`, while `last_indexed` still advances. Editing
      // one line of a file must not re-stamp every tracker item in it.
      const scanNow = new Date().toISOString();
      const COLS_PER_ROW = 10; // params per row; created NOW() is inlined
      const UPSERT_CHUNK = 90; // 900 bound vars/chunk, safely under SQLite's limit
      for (let offset = 0; offset < items.length; offset += UPSERT_CHUNK) {
        const chunk = items.slice(offset, offset + UPSERT_CHUNK);
        const valuesClauses: string[] = [];
        const params: any[] = [];
        for (let i = 0; i < chunk.length; i++) {
          const item = chunk[i];
          const data = {
            title: item.title,
            description: item.description,
            status: item.status,
            priority: item.priority,
            owner: item.owner,
            tags: item.tags || [],
            dueDate: item.dueDate,
            created: item.created,
            updated: item.updated
          };
          const existing = existingById.get(item.id);
          // Only a change to projected CONTENT (or the item's type) advances
          // `updated`. Positional metadata -- line number, which file owns the
          // marker -- is written but must NOT bump `updated` (NIM-1559).
          const changed =
            !existing ||
            existing.type !== item.type ||
            projectionWouldChange(
              parseJsonColumn<Record<string, unknown>>(existing.data) ?? {},
              data,
            );
          const updatedValue = changed
            ? scanNow
            : (existing.updated != null
                ? new Date(existing.updated).toISOString()
                : scanNow);
          const isArchived = fromDbBoolean(item.archived);
          const b = i * COLS_PER_ROW;
          valuesClauses.push(
            `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, NOW(), $${b + 7}, $${b + 8}, $${b + 9}, $${b + 10})`
          );
          params.push(
            item.id,
            item.type,
            JSON.stringify(data),
            item.workspace,
            item.module, // document_path
            item.lineNumber || null,
            updatedValue,
            item.lastIndexed,
            isArchived,
            isArchived ? new Date().toISOString() : null
          );
        }
        await database.query(
          `INSERT INTO tracker_items (
            id, type, data, workspace, document_path, line_number, created, updated, last_indexed, archived, archived_at
          ) VALUES ${valuesClauses.join(', ')}
          ON CONFLICT (id) DO UPDATE SET
            type = EXCLUDED.type,
            data = tracker_items.data || EXCLUDED.data,
            workspace = EXCLUDED.workspace,
            document_path = EXCLUDED.document_path,
            line_number = EXCLUDED.line_number,
            updated = EXCLUDED.updated,
            last_indexed = EXCLUDED.last_indexed,
            archived = CASE WHEN EXCLUDED.archived = TRUE THEN TRUE ELSE tracker_items.archived END,
            archived_at = CASE WHEN EXCLUDED.archived = TRUE THEN EXCLUDED.archived_at ELSE tracker_items.archived_at END`,
          params
        );
      }

      // Notify watchers if there are changes.
      // Re-read items from DB to get authoritative archived state
      // (the upsert preserves DB archived state via CASE, but parsed items may not have it)
      if (items.length > 0 || removedIds.length > 0) {
        const itemIds = items.map(item => item.id);
        let dbItems: TrackerItem[] = items;
        if (itemIds.length > 0) {
          try {
            const dbResult = await database.query<any>(
              `SELECT * FROM tracker_items WHERE id = ANY($1)`,
              [itemIds]
            );
            dbItems = dbResult.rows.map((row: any) => this.rowToTrackerItem(row));
          } catch {
            // Fall back to parsed items if DB read fails
          }
        }
        const changeEvent: TrackerItemChangeEvent = {
          added: dbItems.filter(item => !existingIds.has(item.id)),
          updated: dbItems.filter(item => existingIds.has(item.id)),
          removed: removedIds,
          timestamp: new Date()
        };

        // console.log(`[DocumentService] Notifying ${this.trackerItemWatchers.size} watchers of tracker item changes`);
        this.trackerItemWatchers.forEach(callback => callback(changeEvent));
      }

      // console.log(`[DocumentService] updateTrackerItemsCache completed successfully for ${relativePath}`);
    } catch (error) {
      console.error(`[DocumentService] Failed to update tracker items cache for ${relativePath}:`, error);
    }
  }

  // Asset management methods
  async storeAsset(buffer: Buffer, mimeType: string, documentPath?: string): Promise<{ hash: string, extension: string, relativePath: string }> {
    const { buffer: assetBuffer, mimeType: assetMimeType } = await this.transcodeUnsupportedImage(buffer, mimeType);

    // Hash the stored bytes so deduplication keys off what actually lands on disk
    const hash = crypto.createHash('sha256').update(assetBuffer).digest('hex');

    const extension = resolveImageExtension(assetMimeType, assetBuffer);
    const filename = `${hash}.${extension}`;

    // Determine asset storage location based on document path
    let assetsDir: string;
    let relativePath: string;

    if (documentPath) {
      // Store in assets/ folder adjacent to the document
      const documentDir = path.dirname(documentPath);
      assetsDir = path.join(documentDir, 'assets');
      relativePath = `assets/${filename}`;
    } else {
      // Fallback to workspace-level storage (for backward compatibility)
      assetsDir = path.join(this.workspacePath, '.nimbalyst', 'assets');
      relativePath = `.nimbalyst/assets/${filename}`;
    }

    // Ensure assets directory exists
    await fs.mkdir(assetsDir, { recursive: true });

    // Write file with hash as name
    const assetPath = path.join(assetsDir, filename);

    // Only write if file doesn't already exist (deduplication)
    try {
      await fs.access(assetPath);
      // console.log(`[DocumentService] Asset ${filename} already exists at ${assetsDir}, skipping write`);
    } catch {
      await fs.writeFile(assetPath, assetBuffer);
      // console.log(`[DocumentService] Stored asset ${filename} at ${assetsDir} (${assetBuffer.length} bytes)`);
    }

    return { hash, extension, relativePath };
  }

  /**
   * Convert images Chromium cannot decode (HEIC/HEIF from Apple devices) into a web-renderable
   * format. Without this the raw bytes are stored under whatever extension the MIME map produced
   * and the document shows a permanently broken image (NIM-2211).
   *
   * Detection uses the bytes as well as the MIME type because some drag sources report an empty
   * `File.type`.
   */
  private async transcodeUnsupportedImage(
    buffer: Buffer,
    mimeType: string
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const needsTranscode = isRendererUnsupportedImage(mimeType) || sniffImageExtension(buffer) === 'heic';
    if (!needsTranscode) {
      return { buffer, mimeType };
    }

    try {
      // Pass an explicit HEIC type so the decoder is selected even when the source MIME was blank.
      const result = await compressImage(buffer, 'image/heic', {
        maxDimension: 4096,
        targetSizeBytes: 8 * 1024 * 1024
      });
      return { buffer: result.buffer, mimeType: result.mimeType };
    } catch (error) {
      // Keep the original bytes; resolveImageExtension will name them .heic so the file stays
      // openable outside the app rather than masquerading as a png.
      console.warn('[DocumentService] Failed to convert HEIC asset, storing original', error);
      return { buffer, mimeType: mimeType || 'image/heic' };
    }
  }

  async getAssetPath(hash: string): Promise<string | null> {
    const assetsDir = path.join(this.workspacePath, '.nimbalyst', 'assets');

    // Try common extensions
    const extensions = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'tiff', 'heic'];
    for (const ext of extensions) {
      const assetPath = path.join(assetsDir, `${hash}.${ext}`);
      try {
        await fs.access(assetPath);
        return assetPath;
      } catch {
        // File doesn't exist, try next extension
      }
    }

    return null;
  }

  async garbageCollectAssets(): Promise<number> {
    const assetsDir = path.join(this.workspacePath, '.nimbalyst', 'assets');

    try {
      // Check if assets directory exists
      await fs.access(assetsDir);
    } catch {
      // No assets directory, nothing to collect
      return 0;
    }

    // Scan all markdown files for asset references
    const referencedHashes = new Set<string>();
    const assetRegex = /\.nimbalyst\/assets\/([a-f0-9]+)\./g;

    for (const doc of this.documents) {
      const fullPath = path.join(this.workspacePath, doc.path);
      try {
        const content = await fs.readFile(fullPath, 'utf-8');
        let match;
        while ((match = assetRegex.exec(content)) !== null) {
          referencedHashes.add(match[1]);
        }
      } catch (error) {
        console.error(`[DocumentService] Failed to scan ${doc.path} for asset refs:`, error);
      }
    }

    // Get all asset files
    const assetFiles = await fs.readdir(assetsDir);
    let deletedCount = 0;

    for (const file of assetFiles) {
      // Extract hash from filename (before the extension)
      const hash = file.split('.')[0];

      if (!referencedHashes.has(hash)) {
        const assetPath = path.join(assetsDir, file);
        await shell.trashItem(assetPath);
        // console.log(`[DocumentService] Deleted unreferenced asset: ${file}`);
        deletedCount++;
      }
    }

    return deletedCount;
  }

  destroy() {
    if (this.watchInterval) {
      clearInterval(this.watchInterval);
      this.watchInterval = null;
    }
    this.watchers.clear();
    this.metadataWatchers.clear();
    this.trackerItemWatchers.clear();
    this.metadataCache.clear();
    this.metadataByPath.clear();
    this.fileStateCache.clear();
  }
}

// `workspacePath` is optional: most channels still answer for the window's active
// project. A channel that names its project passes it so the answer does not
// depend on which project the rail has marked active at that instant (#1822).
type DocumentServiceResolver = (
  event: IpcMainEvent | IpcMainInvokeEvent,
  workspacePath?: string,
) => ElectronDocumentService | null;

let handlersRegistered = false;
let resolveDocumentService: DocumentServiceResolver | null = null;

function requireDocumentService(event: IpcMainEvent | IpcMainInvokeEvent, workspacePath?: string): ElectronDocumentService {
  if (!resolveDocumentService) {
    throw new Error('[DocumentService] Resolver not registered');
  }
  const service = resolveDocumentService(event, workspacePath);
  if (!service) {
    throw new Error(
      workspacePath
        ? `[DocumentService] No document service for ${workspacePath}: this window does not have it open`
        : '[DocumentService] No document service available for sender',
    );
  }
  return service;
}

// IPC handler setup
export function setupDocumentServiceHandlers(resolver: DocumentServiceResolver) {
  resolveDocumentService = resolver;

  if (handlersRegistered) {
    return;
  }
  handlersRegistered = true;

  safeHandle('document-service:list', async (event) => {
    try {
      // Debug logging - comment out for production
      // console.log('[DocumentService IPC] list handler called');
      const docs = await requireDocumentService(event).listDocuments();
      // console.log('[DocumentService IPC] list returning', docs.length, 'documents');
      return docs;
    } catch (error) {
      console.error('[DocumentService] list failed:', error);
      return [];
    }
  });

  safeHandle('document-service:search', async (event, query: string) => {
    try {
      // Debug logging - comment out for production
      // console.log('[DocumentService IPC] search handler called with query:', query);
      const results = await requireDocumentService(event).searchDocuments(query);
      // console.log('[DocumentService IPC] search returning', results.length, 'results');
      return results;
    } catch (error) {
      console.error('[DocumentService] search failed:', error);
      return [];
    }
  });

  safeHandle('document-service:get', async (event, id: string) => {
    try {
      return await requireDocumentService(event).getDocument(id);
    } catch (error) {
      console.error('[DocumentService] get failed:', error);
      return null;
    }
  });

  safeHandle('document-service:get-by-path', async (event, path: string) => {
    try {
      return await requireDocumentService(event).getDocumentByPath(path);
    } catch (error) {
      console.error('[DocumentService] getByPath failed:', error);
      return null;
    }
  });

  safeHandle('document-service:open', async (event, payload: { documentId: string; fallback?: DocumentOpenOptions }) => {
    try {
      const { documentId, fallback } = payload ?? { documentId: '' };
      return await requireDocumentService(event).openDocument(documentId, fallback, event.sender);
    } catch (error) {
      console.error('[DocumentService] open failed:', error);
      throw error;
    }
  });

  // Handle watch subscriptions
  safeOn('document-service:watch', (event) => {
    let unsubscribe: (() => void) | undefined;
    try {
      const service = requireDocumentService(event);
      unsubscribe = service.watchDocuments((documents) => {
        event.sender.send('document-service:documents-changed', documents);
      });
    } catch (error) {
      console.error('[DocumentService] watch failed to start:', error);
      event.sender.send('document-service:documents-changed', []);
    }

    if (unsubscribe) {
      // Clean up when renderer is destroyed
      event.sender.once('destroyed', unsubscribe);
    }
  });

  // Metadata IPC handlers
  safeHandle('document-service:metadata-get', async (event, id: string) => {
    try {
      return await requireDocumentService(event).getDocumentMetadata(id);
    } catch (error) {
      console.error('[DocumentService] metadata-get failed:', error);
      return null;
    }
  });

  safeHandle('document-service:metadata-get-by-path', async (event, path: string) => {
    try {
      return await requireDocumentService(event).getDocumentMetadataByPath(path);
    } catch (error) {
      console.error('[DocumentService] metadata-get-by-path failed:', error);
      return null;
    }
  });

  safeHandle('document-service:metadata-list', async (event) => {
    try {
      // console.log('[DocumentService] metadata-list IPC handler called');
      const service = requireDocumentService(event);
      // console.log('[DocumentService] Got service:', !!service);
      const result = await service.listDocumentMetadata();
      // console.log('[DocumentService] Returning metadata:', result.length);
      return result;
    } catch (error) {
      console.error('[DocumentService] metadata-list failed:', error);
      return [];
    }
  });

  safeHandle('document-service:notify-frontmatter-changed', async (event, payload: { path: string; frontmatter: Record<string, unknown> }) => {
    try {
      const { path, frontmatter } = payload;
      requireDocumentService(event).notifyFrontmatterChanged(path, frontmatter);
      return { success: true };
    } catch (error) {
      console.error('[DocumentService] notify-frontmatter-changed failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  safeHandle('document-service:refresh-file-metadata', async (event, filePath: string) => {
    try {
      await requireDocumentService(event).refreshFileMetadata(filePath);
      return { success: true };
    } catch (error) {
      console.error('[DocumentService] refresh-file-metadata failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Handle metadata watch subscriptions
  // Track per-sender metadata watch subscriptions to prevent stacking on HMR
  const metadataWatchBySender = new WeakMap<Electron.WebContents, () => void>();

  safeOn('document-service:metadata-watch', (event) => {
    // Unsubscribe previous watcher for this sender (prevents stacking on HMR)
    const prevUnsub = metadataWatchBySender.get(event.sender);
    if (prevUnsub) prevUnsub();

    let unsubscribe: (() => void) | undefined;
    try {
      const service = requireDocumentService(event);
      unsubscribe = service.watchDocumentMetadata((change) => {
        event.sender.send('document-service:metadata-changed', change);
      });
    } catch (error) {
      console.error('[DocumentService] metadata-watch failed to start:', error);
    }

    if (unsubscribe) {
      metadataWatchBySender.set(event.sender, unsubscribe);
      event.sender.once('destroyed', () => {
        unsubscribe!();
        metadataWatchBySender.delete(event.sender);
      });
    }
  });

  // Refresh workspace data (scan documents and update tracker/metadata caches)
  safeHandle('document-service:refresh-workspace', async (event) => {
    try {
      await requireDocumentService(event).refreshWorkspaceData();
      return { success: true };
    } catch (error) {
      console.error('[DocumentService] refresh-workspace failed:', error);
      return { success: false, error: String(error) };
    }
  });

  // Virtual document handler
  safeHandle('document-service:load-virtual', async (event, virtualPath: string) => {
    try {
      return await requireDocumentService(event).loadVirtualDocument(virtualPath);
    } catch (error) {
      console.error('[DocumentService] load-virtual failed:', error);
      return null;
    }
  });

  // Tracker items handlers
  // The request names its project (#1822). Without it, a request that arrived
  // just after a rail switch was answered from the previous project. A missing
  // path, or a path this window does not have open, throws so the caller sees the
  // failure instead of getting another project's items. A database failure is
  // different: listTrackerItems() logs it and returns [], so the board shows empty.
  safeHandle('document-service:tracker-items-list', async (event, workspacePath: string) => {
    if (typeof workspacePath !== 'string' || workspacePath.length === 0) {
      throw new Error('[DocumentService] tracker-items-list requires a workspacePath');
    }
    const service = requireDocumentService(event, workspacePath);
    try {
      return await service.listTrackerItems();
    } catch (error) {
      console.error('[DocumentService] tracker-items-list failed:', error);
      return [];
    }
  });

  safeHandle('document-service:tracker-items-by-type', async (event, type: TrackerItemType) => {
    try {
      return await requireDocumentService(event).getTrackerItemsByType(type);
    } catch (error) {
      console.error('[DocumentService] tracker-items-by-type failed:', error);
      return [];
    }
  });

  safeHandle('document-service:tracker-items-by-module', async (event, module: string) => {
    try {
      return await requireDocumentService(event).getTrackerItemsByModule(module);
    } catch (error) {
      console.error('[DocumentService] tracker-items-by-module failed:', error);
      return [];
    }
  });

  // Track per-sender tracker item watch subscriptions to prevent stacking on HMR
  const trackerWatchBySender = new WeakMap<Electron.WebContents, () => void>();

  safeOn('document-service:tracker-items-watch', (event) => {
    // Unsubscribe previous watcher for this sender (prevents stacking on HMR)
    const prevUnsub = trackerWatchBySender.get(event.sender);
    if (prevUnsub) prevUnsub();

    let unsubscribe: (() => void) | undefined;
    try {
      const service = requireDocumentService(event);
      unsubscribe = service.watchTrackerItems((change: TrackerItemChangeEvent) => {
        event.sender.send('document-service:tracker-items-changed', change);
      });
    } catch (error) {
      console.error('[DocumentService] tracker-items-watch failed to start:', error);
    }

    if (unsubscribe) {
      trackerWatchBySender.set(event.sender, unsubscribe);
      event.sender.once('destroyed', () => {
        unsubscribe!();
        trackerWatchBySender.delete(event.sender);
      });
    }
  });

  // Tracker item sync status update
  safeHandle('document-service:tracker-item-update-sync-status', async (event, payload: { itemId: string; syncStatus: string }) => {
    try {
      const { itemId, syncStatus } = payload;
      await requireDocumentService(event).updateTrackerItemSyncStatus(itemId, syncStatus);
      return { success: true };
    } catch (error) {
      console.error('[DocumentService] tracker-item-update-sync-status failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Get the current user's TrackerIdentity for "my items" filtering
  safeHandle('document-service:get-current-identity', async (event) => {
    try {
      // getCurrentIdentity imported statically at top of file
      const service = resolveDocumentService?.(event);
      // Pass workspace path for git config resolution if available
      const workspacePath = (service as any)?.workspacePath as string | undefined;
      return { success: true, identity: getCurrentIdentity(workspacePath) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  registerTrackerCreationHandlers(requireDocumentService, (item, shared) => {
    trackTrackerMutation({ itemId: item.id, action: 'created', collaborationScope: shared ? 'shared' : 'personal', trackerType: item.type, view: 'service' });
  });

  /**
   * Update one tracker item's stored fields, then sync, propagate inverse
   * relationships, and record the mutation. Shared by the single-item handler and
   * the batch handler so a bulk board action cannot take a different write path
   * than a single edit.
   */
  async function applyTrackerItemUpdate(event: IpcMainInvokeEvent, payload: {
    itemId: string;
    updates: Record<string, any>;
    sharing?: 'personal' | 'team';
    draftByDefault?: boolean;
  }): Promise<{ success: boolean; item?: TrackerItem; error?: string }> {
    try {
      // console.log('[DocumentService] update-tracker-item:', {
      //   itemId: payload.itemId,
      //   requestedSharing: payload.sharing,
      //   updateKeys: Object.keys(payload.updates),
      // });
      const svc = requireDocumentService(event);

      // Capture the pre-update relationship values so inverse propagation (below)
      // can diff added/dropped targets. Best-effort by canonical id; if the row
      // can't be read here we simply skip inverse propagation for this update.
      let oldData: Record<string, unknown> = {};
      let oldType: string | null = null;
      let oldWorkspace: string | null = null;
      try {
        const oldRow = await database.query<any>(`SELECT type, data, workspace FROM tracker_items WHERE id = $1`, [payload.itemId]);
        if (oldRow.rows[0]) {
          oldType = oldRow.rows[0].type ?? null;
          oldWorkspace = oldRow.rows[0].workspace ?? null;
          oldData = parseJsonColumn<Record<string, unknown>>(oldRow.rows[0].data) ?? {};
        }
      } catch { /* skip inverse propagation if old data is unavailable */ }

      const updates = { ...payload.updates };
      if (oldType) {
        const relWrite = applyRelationshipFieldWrites(
          updates,
          globalRegistry.get(oldType)?.fields ?? [],
          payload.itemId,
        );
        if (!relWrite.ok) {
          throw new Error(`Invalid relationship field "${relWrite.field}": ${relWrite.errors.join('; ')}`);
        }
        if (oldWorkspace) await pinCitedRevisions(database, oldWorkspace, payload.itemId, updates, globalRegistry.get(oldType)?.fields ?? []);
      }

      // A shared item its room would refuse is refused here, before the save.
      const isShared = (candidate: TrackerItem) =>
        shouldSyncTrackerItem(getEffectiveTrackerSharingPolicy(candidate.workspace, candidate.type, payload), candidate);
      const item = await svc.updateTrackerItem(payload.itemId, updates, {
        beforeWrite: candidate => { if (isShared(candidate)) assertTrackerItemFitsRoom(candidate); },
      });
      const sharingPolicy = getEffectiveTrackerSharingPolicy(item.workspace, item.type, payload);

      if (shouldSyncTrackerItem(sharingPolicy, item)) {
        await pushSharedTrackerItem(item, itemId => svc.updateTrackerItemSyncStatus(itemId, 'pending'));
      } else {
        // console.log('[DocumentService] update-tracker-item no sync: sharing =', sharingPolicy.sharing);
      }

      // Phase 3: materialize inverse relationship fields on target items via the
      // shared, customFields-aware helper (same path the MCP tracker_update handler
      // uses, so the two can't drift — NIM-1305 Defect A).
      try {
        await svc.propagateInverseForUpdate(
          { id: item.id, type: item.type, issueKey: item.issueKey, title: item.title },
          updates,
          oldData,
          payload.sharing,
          payload.draftByDefault,
        );
      } catch (invErr) {
        console.error('[DocumentService] inverse relationship propagation failed:', invErr);
      }

      trackTrackerMutation({
        itemId: item.id,
        action: trackerMutationAction(updates),
        collaborationScope: trackerCollaborationScope(sharingPolicy, item),
        trackerType: item.type,
        view: 'service',
      });

      return { success: true, item };
    } catch (error) {
      console.error('[DocumentService] update-tracker-item failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Update tracker item fields
  safeHandle('document-service:update-tracker-item', async (event, payload: {
    itemId: string;
    updates: Record<string, any>;
    sharing?: 'personal' | 'team';
    draftByDefault?: boolean;
  }) => applyTrackerItemUpdate(event, payload));

  // Manual one-shot: promote items that were already shared under an `fm:` id.
  // Deliberately not a startup sweep -- see
  // migrateSharedFrontmatterItemsToStableIds.
  safeHandle('document-service:migrate-shared-frontmatter-ids', async (event, payload?: { dryRun?: boolean }) => {
    try {
      const report = await requireDocumentService(event).migrateSharedFrontmatterItemsToStableIds({
        dryRun: payload?.dryRun,
      });
      return { success: true, ...report };
    } catch (error) {
      console.error('[DocumentService] migrate-shared-frontmatter-ids failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Existing per-item bit, exposed as Draft/Published.
  safeHandle('document-service:set-tracker-item-published', async (event, payload: {
    itemId: string;
    published: boolean;
  }) => {
    try {
      const item = await requireDocumentService(event).setTrackerItemPublished(payload.itemId, payload.published);
      const policy = getEffectiveTrackerSharingPolicy(item.workspace, item.type);
      const teamVisible = shouldSyncTrackerItem(policy, item);
      sendTeamAnalyticsEvent(trackerAnalytics, 'tracker_item_scope_changed', {
        surface: 'desktop',
        actorType: 'user',
        fromScope: payload.published ? 'personal' : 'shared',
        toScope: payload.published ? 'shared' : 'personal',
        trackerType: toStableAnalyticsCategory(item.type),
      });
      return { success: true, item, teamVisible };
    } catch (error) {
      console.error('[DocumentService] set-tracker-item-published failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Update tracker item content (Lexical editor state)
  safeHandle('document-service:tracker-item-update-content', async (event, payload: {
    itemId: string;
    content: any;
    /** Write only while the stored body is at this version; see updateTrackerItemContent. */
    expectedBodyVersion?: number;
  }) => {
    try {
      await requireDocumentService(event).updateTrackerItemContent(payload.itemId, payload.content, payload.expectedBodyVersion);

      // Trigger sync; the new sync engine orders writes by server-assigned syncId.
      try {
        const row = await database.query<any>(
          `SELECT workspace, type FROM tracker_items WHERE id = $1`,
          [payload.itemId],
        );
        if (row.rows.length > 0) {
          // Deliberately un-instrumented: this handler is reached by the
          // tracker body editor's 800ms autosave debounce, so emitting here
          // would produce one analytics event per typing pause. Body edits are
          // covered by `collab_document_first_edited` at the editor lifecycle;
          // `tracker_item_mutated` stays reserved for discrete mutations.
          await syncAfterCommentMutation(event, payload.itemId, row.rows[0].workspace, row.rows[0].type);
        }
      } catch (syncErr) {
        console.error('[DocumentService] content sync failed:', syncErr);
      }

      return { success: true };
    } catch (error) {
      if (error instanceof TrackerBodyVersionConflictError) {
        return { success: false, conflict: true, bodyVersion: error.bodyVersion, error: error.message };
      }
      console.error('[DocumentService] tracker-item-update-content failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Get tracker item content (Lexical editor state)
  safeHandle('document-service:tracker-item-get-content', async (event, payload: {
    itemId: string;
  }) => {
    try {
      const content = await requireDocumentService(event).getTrackerItemContent(payload.itemId);
      return { success: true, content };
    } catch (error) {
      console.error('[DocumentService] tracker-item-get-content failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Latest body cache row for an item -- cold-open paint path. Returns
  // { bodyVersion, content } so the renderer can paint authoritative
  // content while the DocumentRoom Y.Doc connects in the background.
  safeHandle('document-service:get-tracker-body-cache-for-detail', async (event, payload: {
    itemId: string;
  }) => {
    try {
      const row = await requireDocumentService(event).getTrackerBodyCacheLatest(payload.itemId);
      return { success: true, row };
    } catch (error) {
      console.error('[DocumentService] get-tracker-body-cache-for-detail failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Archive/unarchive tracker item
  safeHandle('document-service:tracker-item-archive', async (event, payload: {
    itemId: string;
    archive: boolean;
  }) => {
    try {
      const item = await requireDocumentService(event).archiveTrackerItem(payload.itemId, payload.archive);
      const policy = getEffectiveTrackerSharingPolicy(item.workspace, item.type);
      trackTrackerMutation({
        itemId: payload.itemId,
        // Archive/unarchive is a discrete lifecycle decision, not a text edit,
        // so it reports as a status change rather than the throttled catch-all.
        action: 'status_changed',
        collaborationScope: trackerCollaborationScope(policy, item),
        trackerType: item.type,
        view: 'detail',
      });
      return { success: true, item };
    } catch (error) {
      console.error('[DocumentService] tracker-item-archive failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Delete tracker item permanently
  safeHandle('document-service:tracker-item-delete', async (event, payload: {
    itemId: string;
  }) => {
    try {
      const service = requireDocumentService(event);
      const row = await database.query<any>(
        `SELECT type, workspace, data FROM tracker_items WHERE id = $1 OR issue_key = $1 LIMIT 1`,
        [payload.itemId],
      );
      await service.deleteTrackerItem(payload.itemId);
      const deleted = row.rows[0];
      if (deleted) {
        const policy = getEffectiveTrackerSharingPolicy(deleted.workspace, deleted.type);
        const data = parseJsonColumn<Record<string, any>>(deleted.data) ?? {};
        trackTrackerMutation({
          itemId: payload.itemId,
          action: 'deleted',
          collaborationScope: trackerCollaborationScope(policy, data),
          trackerType: deleted.type,
          view: 'detail',
        });
        forgetTrackerMutationThrottle(payload.itemId);
      }
      return { success: true };
    } catch (error) {
      console.error('[DocumentService] tracker-item-delete failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  /**
   * Update one file-backed tracker item's frontmatter, then propagate inverse
   * relationships. Shared by the single-item handler and the batch handler.
   */
  async function applyTrackerItemUpdateInFile(event: IpcMainInvokeEvent, payload: {
    itemId: string;
    updates: Record<string, any>;
  }): Promise<{ success: boolean; item?: TrackerItem; error?: string }> {
    try {
      const svc = requireDocumentService(event);

      // Capture pre-update relationship values so inverse propagation (below) can
      // diff added/dropped targets. Same best-effort read as the non-file update
      // handler: no old row means we skip propagation rather than guess.
      // Resolved the way the write resolves it, so an `fm:<type>:<path>` alias
      // reaches the same row (and the size check below) as its stable id.
      let oldData: Record<string, unknown> = {};
      let oldRowValue: any = null;
      try {
        oldRowValue = await svc.findTrackerRowForPublicId(payload.itemId);
        if (oldRowValue) oldData = parseJsonColumn<Record<string, unknown>>(oldRowValue.data) ?? {};
      } catch { /* skip inverse propagation if old data is unavailable */ }

      // A shared item its room would refuse is refused here, before the file is
      // written. With no row there is nothing the room holds for it yet.
      if (oldRowValue?.workspace) {
        const refusal = fileTrackerItemRowUpdateRefusal(oldRowValue, payload.updates);
        if (refusal) return { success: false, error: refusal };
      }

      const item = await svc.updateTrackerItemInFile(payload.itemId, payload.updates);
      const policy = getEffectiveTrackerSharingPolicy(item.workspace, item.type);

      // A file-backed item's relationship fields have the same inverses as a
      // native one's: assigning a frontmatter-backed plan to a milestone must
      // still add that plan to the milestone's members. Without this the
      // Collection chip looked like it worked but only wrote the member side.
      try {
        await svc.propagateInverseForUpdate(
          { id: item.id, type: item.type, issueKey: item.issueKey, title: item.title },
          payload.updates,
          oldData,
        );
      } catch (invErr) {
        console.error('[DocumentService] inverse relationship propagation failed (in-file):', invErr);
      }
      trackTrackerMutation({
        itemId: payload.itemId,
        action: trackerMutationAction(payload.updates),
        collaborationScope: trackerCollaborationScope(policy, item),
        trackerType: item.type,
        view: 'detail',
      });
      return { success: true, item };
    } catch (error) {
      console.error('[DocumentService] tracker-item-update-in-file failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Update tracker item in source file (frontmatter)
  safeHandle('document-service:tracker-item-update-in-file', async (event, payload: {
    itemId: string;
    updates: Record<string, any>;
  }) => applyTrackerItemUpdateInFile(event, payload));

  /**
   * Update many tracker items in one call.
   *
   * A bulk board action (assign fifty plans to a milestone) would otherwise be
   * one IPC round trip per item, each one paying the renderer-to-main hop for a
   * write main was going to do anyway. Each entry names its own routing, so a
   * batch may mix frontmatter-backed and store-backed items. The per-item writes
   * stay sequential: they hit the same tables, the same collection's inverse
   * field, and -- for file-backed items -- the same document pipeline.
   */
  safeHandle('document-service:update-tracker-items', async (event, payload: unknown) => {
    const validation = validateTrackerItemBatchPayload(payload);
    if (!validation.ok) return { success: false, error: validation.error };

    const results: Array<{ itemId: string; success: boolean; error?: string }> = [];
    for (const entry of validation.value) {
      const failures: string[] = [];
      if (entry.fileUpdates && Object.keys(entry.fileUpdates).length > 0) {
        const result = await applyTrackerItemUpdateInFile(event, {
          itemId: entry.itemId,
          updates: entry.fileUpdates,
        });
        if (!result.success) failures.push(result.error ?? 'file update failed');
      }
      if (entry.storeUpdates && Object.keys(entry.storeUpdates).length > 0) {
        const result = await applyTrackerItemUpdate(event, {
          itemId: entry.itemId,
          updates: entry.storeUpdates,
          sharing: entry.sharing,
          draftByDefault: entry.draftByDefault,
        });
        if (!result.success) failures.push(result.error ?? 'store update failed');
      }
      results.push(failures.length === 0
        ? { itemId: entry.itemId, success: true }
        : { itemId: entry.itemId, success: false, error: failures.join('; ') });
    }

    return { success: results.every(result => result.success), results };
  });

  // Import tracker item from file
  safeHandle('document-service:tracker-item-import-file', async (event, payload: {
    relativePath: string;
    skipDuplicates?: boolean;
  }) => {
    try {
      const result = await requireDocumentService(event).importTrackerItemFromFile(
        payload.relativePath,
        { skipDuplicates: payload.skipDuplicates }
      );
      return { success: true, ...result };
    } catch (error) {
      console.error('[DocumentService] tracker-item-import-file failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Bulk import tracker items from directory
  safeHandle('document-service:tracker-item-bulk-import', async (event, payload: {
    directory: string;
    skipDuplicates?: boolean;
    recursive?: boolean;
  }) => {
    try {
      const result = await requireDocumentService(event).bulkImportTrackerItems(
        payload.directory,
        { skipDuplicates: payload.skipDuplicates, recursive: payload.recursive }
      );
      return { success: true, ...result };
    } catch (error) {
      console.error('[DocumentService] tracker-item-bulk-import failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  /** Trigger sync for a tracker item after a local mutation (same pattern as update-tracker-item) */
  async function syncAfterCommentMutation(event: IpcMainInvokeEvent, itemId: string, workspace: string, itemType: string): Promise<void> {
    try {
      const sharingPolicy = getEffectiveTrackerSharingPolicy(workspace, itemType as any);
      const service = requireDocumentService(event);
      const item = await service.getTrackerItemById(itemId);
      // Per-item decision (NIM-876): team drafts sync only once published.
      if (item && shouldSyncTrackerItem(sharingPolicy, item)) {
        if (isTrackerSyncActive(workspace)) {
          await syncTrackerItem(item);
        } else {
          await service.updateTrackerItemSyncStatus(itemId, 'pending');
        }
      }
    } catch (syncErr) {
      console.error('[DocumentService] comment sync failed:', syncErr);
    }
  }

  /** Re-read a tracker item from DB and broadcast change to the event sender */
  async function broadcastTrackerItemUpdate(event: IpcMainInvokeEvent, itemId: string): Promise<void> {
    try {
      const result = await database.query<any>(`SELECT * FROM tracker_items WHERE id = $1`, [itemId]);
      if (result.rows.length === 0) return;
      const r = result.rows[0];
      const d = parseJsonColumn<Record<string, any>>(r.data) ?? {};
      const parsedTags = parseJsonColumn<string[]>(r.type_tags);
      const typeTags: string[] =
        Array.isArray(parsedTags) && parsedTags.length > 0 ? parsedTags : [r.type];
      const item: TrackerItem = {
        id: r.id, issueNumber: r.issue_number ?? undefined, issueKey: r.issue_key ?? undefined,
        type: r.type, typeTags, title: d.title || r.title, description: d.description || undefined,
        status: d.status || r.status, priority: d.priority || undefined, owner: d.owner || undefined,
        module: r.document_path, lineNumber: r.line_number || undefined, workspace: r.workspace,
        tags: d.tags || undefined, created: d.created || r.created || undefined,
        updated: d.updated || r.updated || undefined, dueDate: d.dueDate || undefined,
        lastIndexed: new Date(r.last_indexed), content: r.content || undefined,
        archived: fromDbBoolean(r.archived),
        archivedAt: r.archived_at ? new Date(r.archived_at).toISOString() : undefined,
        source: r.source || (r.document_path ? 'inline' : 'native'),
        sourceRef: r.source_ref || undefined,
        authorIdentity: d.authorIdentity || undefined, lastModifiedBy: d.lastModifiedBy || undefined,
        createdByAgent: d.createdByAgent || false,
        assigneeEmail: d.assigneeEmail || undefined, reporterEmail: d.reporterEmail || undefined,
        assigneeId: d.assigneeId || undefined, reporterId: d.reporterId || undefined,
        labels: d.labels || undefined, linkedSessions: d.linkedSessions || undefined,
        linkedCommitSha: d.linkedCommitSha || undefined, documentId: d.documentId || undefined,
        syncStatus: r.sync_status || 'local',
      };
      // Pass through extra JSONB data fields (activity, comments, etc.) AND
      // un-nest a nested `data.customFields` bag so custom schema columns
      // survive the TrackerItem -> TrackerRecord conversion. See NIM-863.
      // Uses the item's own keys as the "known" set -- no hardcoded list.
      const itemKeys = new Set(Object.keys(item));
      const cf = extractItemCustomFields(d, itemKeys);
      if (cf) (item as any).customFields = cf;
      event.sender.send('document-service:tracker-items-changed', {
        added: [], updated: [item], removed: [], timestamp: new Date(),
      });
    } catch { /* best-effort */ }
  }

  // Comment management handlers
  safeHandle('document-service:tracker-item-add-comment', async (event, payload: {
    itemId: string;
    body: string;
  }) => {
    if (typeof payload?.body !== 'string' || !payload.body.trim()) {
      return { success: false, error: 'A non-empty comment body is required.' };
    }
    try {
      const row = await database.query<any>(`SELECT * FROM tracker_items WHERE id = $1`, [payload.itemId]);
      if (row.rows.length === 0) return { success: false, error: 'Item not found' };

      const data = typeof row.rows[0].data === 'string' ? JSON.parse(row.rows[0].data) : row.rows[0].data || {};
      // getCurrentIdentity imported statically at top of file
      const authorIdentity = getCurrentIdentity(row.rows[0].workspace);

      const comments = data.comments || data.customFields?.comments || [];
      const commentId = `comment_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      comments.push({
        id: commentId,
        authorIdentity,
        body: payload.body,
        createdAt: Date.now(),
        updatedAt: null,
        deleted: false,
      });
      data.comments = comments;
      if (data.customFields?.comments) {
        delete data.customFields.comments;
        if (Object.keys(data.customFields).length === 0) delete data.customFields;
      }
      data.lastModifiedBy = authorIdentity;

      // Record activity for the comment
      appendActivity(data, authorIdentity, 'commented');

      await database.query(
        `UPDATE tracker_items SET data = $1, updated = NOW() WHERE id = $2`,
        [JSON.stringify(data), payload.itemId]
      );

      // Re-read updated row and broadcast so UI refreshes
      await broadcastTrackerItemUpdate(event, payload.itemId);

      // Trigger sync
      await syncAfterCommentMutation(event, payload.itemId, row.rows[0].workspace, row.rows[0].type);

      trackTrackerMutation({
        itemId: payload.itemId,
        action: 'commented',
        collaborationScope: trackerCollaborationScope(
          getEffectiveTrackerSharingPolicy(row.rows[0].workspace, row.rows[0].type),
          data,
        ),
        trackerType: row.rows[0].type,
        view: 'detail',
      });

      return { success: true, commentId };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  safeHandle('document-service:tracker-item-update-comment', async (event, payload: {
    itemId: string;
    commentId: string;
    body?: string;
    deleted?: boolean;
  }) => {
    try {
      const row = await database.query<any>(`SELECT * FROM tracker_items WHERE id = $1`, [payload.itemId]);
      if (row.rows.length === 0) return { success: false, error: 'Item not found' };

      const data = typeof row.rows[0].data === 'string' ? JSON.parse(row.rows[0].data) : row.rows[0].data || {};
      const comments = data.comments || data.customFields?.comments || [];

      // NIM-360: edit/delete are author-only. Build the requested mutation
      // (delete wins over edit if both are set) and let the pure guard enforce
      // authorship + LWW stamping. Fails closed for non-authors / unknown ids.
      const actor = getCurrentIdentity(row.rows[0].workspace);
      const mutation: CommentMutation | null =
        payload.deleted === true
          ? { kind: 'delete' }
          : payload.body !== undefined
            ? { kind: 'edit', body: payload.body }
            : null;
      if (!mutation) return { success: false, error: 'No comment change requested' };

      const result = applyCommentMutation(comments, payload.commentId, mutation, actor, Date.now());
      if (!result.ok) {
        return { success: false, error: result.error, code: result.code };
      }
      data.comments = result.comments;
      data.lastModifiedBy = actor;
      if (data.customFields?.comments) {
        delete data.customFields.comments;
        if (Object.keys(data.customFields).length === 0) delete data.customFields;
      }
      appendActivity(
        data,
        actor,
        mutation.kind === 'edit' ? 'comment_updated' : 'comment_deleted',
        {
          field: 'comment',
          oldValue: result.previous.body,
          newValue: mutation.kind === 'edit' ? result.comment.body : undefined,
        },
      );

      await database.query(
        `UPDATE tracker_items SET data = $1, updated = NOW() WHERE id = $2`,
        [JSON.stringify(data), payload.itemId]
      );

      // Re-read updated row and broadcast so UI refreshes
      await broadcastTrackerItemUpdate(event, payload.itemId);

      // Trigger sync
      await syncAfterCommentMutation(event, payload.itemId, row.rows[0].workspace, row.rows[0].type);

      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Relationship backlinks (Epic C Phase 2). The tracker_relationship_index is a
  // local, rebuildable projection of relationship field values; build it lazily
  // per workspace on first request, then return incoming links for an item. The
  // UI resolves source titles from its already-loaded items map, so we return
  // only the edge identity.
  // Rebuilds are throttled per workspace (shared with the Links section IPC).
  const ensureRelationshipIndex = (workspace: string) => ensureWorkspaceRelationshipIndex(
    workspace,
    (type) => globalRegistry.get(type)?.fields ?? [],
    database as any,
  );

  safeHandle('document-service:tracker-item-backlinks', async (_event, payload: { itemId: string }) => {
    try {
      const row = await database.query<any>(`SELECT workspace FROM tracker_items WHERE id = $1`, [payload.itemId]);
      const workspace = row.rows[0]?.workspace;
      if (!workspace) return { success: true, backlinks: [] };
      await ensureRelationshipIndex(workspace);
      const backlinks = await getRelationshipBacklinks(workspace, payload.itemId, database as any);
      return {
        success: true,
        backlinks: backlinks.map((b) => ({
          sourceItemId: b.sourceItemId,
          sourceFieldId: b.sourceFieldId,
          relationshipTypeKey: b.relationshipTypeKey,
        })),
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error), backlinks: [] };
    }
  });

  // Incremental reindex of an item's outgoing relationship edges. Called by the
  // renderer after a relationship field changes so backlinks update without a
  // full workspace rebuild. Idempotent. Accepts `itemIds` so a bulk board action
  // reindexes its whole selection in one call.
  safeHandle('document-service:tracker-item-reindex-relationships', async (_event, payload: unknown) => {
    const validation = validateRelationshipReindexPayload(payload);
    if (!validation.ok) return { success: false, error: validation.error };
    const itemIds = validation.value;
    try {
      const placeholders = itemIds.map((_, index) => `$${index + 1}`).join(', ');
      const rows = await database.query<any>(
        `SELECT id, type, data, workspace, updated FROM tracker_items WHERE id IN (${placeholders})`,
        itemIds,
      );
      if (rows.rows.length === 0) return { success: false, error: 'Item not found' };
      await reindexItemsRelationships(rows.rows.map((r: any) => ({
        workspace: r.workspace,
        sourceItemId: r.id,
        fields: parseJsonColumn<Record<string, unknown>>(r.data) ?? {},
        fieldDefs: globalRegistry.get(r.type)?.fields ?? [],
        sourceUpdatedAt: typeof r.updated === 'string'
          ? r.updated
          : (r.updated ? new Date(r.updated).toISOString() : null),
      })), database as any);
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Asset management handlers
  safeHandle('document-service:store-asset', async (event, payload: { buffer: number[]; mimeType: string; documentPath?: string }) => {
    try {
      const { buffer, mimeType, documentPath } = payload;
      const bufferObj = Buffer.from(buffer);
      return await requireDocumentService(event).storeAsset(bufferObj, mimeType, documentPath);
    } catch (error) {
      console.error('[DocumentService] store-asset failed:', error);
      throw error;
    }
  });

  safeHandle('document-service:get-asset-path', async (event, hash: string) => {
    try {
      return await requireDocumentService(event).getAssetPath(hash);
    } catch (error) {
      console.error('[DocumentService] get-asset-path failed:', error);
      return null;
    }
  });

  safeHandle('document-service:gc-assets', async (event) => {
    try {
      return await requireDocumentService(event).garbageCollectAssets();
    } catch (error) {
      console.error('[DocumentService] gc-assets failed:', error);
      return 0;
    }
  });
}
