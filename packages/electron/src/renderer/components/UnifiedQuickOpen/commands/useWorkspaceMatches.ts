import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { TrackerItem } from '@nimbalyst/runtime/core/DocumentService';
import { sessionRegistryAtom, type SessionMeta } from '../../../store/atoms/sessions';
import { getFileName, getRelativeDir } from '../../../utils/pathUtils';
import { getRelativeTimeString } from '../../../utils/dateFormatting';
import { findTrackersByIssueKey, parseIssueKeyQuery } from '../issueKeyLookup';
import type { PaletteEntry } from './types';

const FILE_SEARCH_DEBOUNCE_MS = 120;
const MIN_QUERY = 2;

export interface WorkspaceMatches {
  trackers: PaletteEntry[];
  sessions: PaletteEntry[];
  files: PaletteEntry[];
}

interface WorkspaceMatchesInput {
  /** Empty turns every source off. */
  query: string;
  workspacePath: string;
  onFileSelect: (filePath: string) => void;
  onSessionSelect: (sessionId: string) => void;
  onTrackerSelect: (trackerId: string) => void;
}

/** A reply tagged with the query it answers, so a late one is never shown for another. */
interface Reply<T> {
  query: string;
  items: T[];
}

/**
 * Workspace objects whose name matches: loaded session titles, file names, and
 * a tracker whose issue key was typed. File contents, transcripts and semantic
 * search stay in their own tabs.
 */
export function useWorkspaceMatches({
  query,
  workspacePath,
  onFileSelect,
  onSessionSelect,
  onTrackerSelect,
}: WorkspaceMatchesInput): WorkspaceMatches {
  const registry = useAtomValue(sessionRegistryAtom);
  const [files, setFiles] = useState<Reply<string>>({ query: '', items: [] });
  const [trackers, setTrackers] = useState<Reply<TrackerItem>>({ query: '', items: [] });
  const q = query.length >= MIN_QUERY ? query : '';

  useEffect(() => {
    if (!q) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      window.electronAPI.searchWorkspaceFileNames(workspacePath, q)
        .then((results) => {
          if (cancelled || !Array.isArray(results)) return;
          setFiles({
            query: q,
            items: results.filter((result) => result.type !== 'directory').map((result) => result.path),
          });
        })
        .catch(() => {});
    }, FILE_SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q, workspacePath]);

  useEffect(() => {
    if (!q || !parseIssueKeyQuery(q)) return;
    let cancelled = false;
    window.electronAPI.invoke('document-service:tracker-items-list', workspacePath)
      .then((items: TrackerItem[] | null) => {
        if (cancelled || !Array.isArray(items)) return;
        setTrackers({ query: q, items: findTrackersByIssueKey(q, items) });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [q, workspacePath]);

  const sessionEntries = useMemo(() => {
    if (!q) return [];
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    return [...registry.values()]
      .filter((session: SessionMeta) => {
        const title = (session.title || '').toLowerCase();
        return !session.isArchived && tokens.every((token) => title.includes(token));
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map<PaletteEntry>((session) => ({
        id: `session:${session.id}`,
        source: 'sessions',
        title: session.title,
        subtitle: getRelativeTimeString(session.updatedAt),
        icon: 'chat_bubble',
        badge: session.worktreeId ? 'Worktree' : undefined,
        primaryLabel: 'Open session',
        run: () => onSessionSelect(session.id),
      }));
  }, [q, registry, onSessionSelect]);

  const fileEntries = useMemo(() => (files.query === q ? files.items : []).map<PaletteEntry>((path) => ({
    id: `file:${path}`,
    source: 'files',
    title: getFileName(path),
    subtitle: getRelativeDir(path, workspacePath),
    icon: 'description',
    primaryLabel: 'Open file',
    run: () => onFileSelect(path),
  })), [files, q, workspacePath, onFileSelect]);

  const trackerEntries = useMemo(() => (trackers.query === q ? trackers.items : []).map<PaletteEntry>((item) => ({
    id: `tracker:${item.id}`,
    source: 'trackers',
    title: `${item.issueKey ?? ''} ${item.title ?? ''}`.trim(),
    subtitle: item.type,
    icon: 'assignment',
    badge: item.status,
    primaryLabel: 'Open item',
    run: () => onTrackerSelect(item.id),
  })), [trackers, q, onTrackerSelect]);

  return { trackers: trackerEntries, sessions: sessionEntries, files: fileEntries };
}
