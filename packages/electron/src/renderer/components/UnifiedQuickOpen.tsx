import { track } from '../analytics/track';
/**
 * UnifiedQuickOpen
 *
 * One dialog combining command, file, content, session, prompt, project, tracker,
 * semantic, and shared-team navigation behind one search input + tab strip.
 *
 * Each pane owns its own data loading and keyboard handling (when active);
 * the shell owns the shared search query, the tab strip, and the global
 * shortcut routing that lets each dedicated shortcut jump between tabs while
 * the dialog is open.
 */
import React, {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useCallback,
  memo,
} from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { ProviderIcon } from '@nimbalyst/runtime/ui/icons/ProviderIcons';
import { getFileName, getRelativeDir } from '../utils/pathUtils';
import { getRelativeTimeString } from '../utils/dateFormatting';
import { revealFolderAtom } from '../store';
import {
  sessionOrChildProcessingAtom,
  sessionUnreadAtom,
  sessionPendingPromptAtom,
} from '../store';
import { fileMentionOptionsAtom, searchFileMentionAtom } from '../store/atoms/fileMention';
import { setWindowModeAtom } from '../store/atoms/windowMode';
import { setTrackerModeLayoutAtom } from '../store/atoms/trackers';
import {
  activeCollabScopeAtom,
  pendingCollabDocumentAtom,
  sharedDocumentsAtom,
  sharedFoldersAtom,
  workspaceHasTeamAtom,
  type SharedDocument,
} from '../store/atoms/collabDocuments';
import {
  changedDocIdsAtom,
  collabFavoritesAtom,
  recentSharedDocsAtom,
} from '../store/atoms/collabDiscovery';
import { getCollabParentPath, getSharedDocumentDisplayName } from './CollabMode/collabTree';
import { searchSharedDocuments } from '../utils/sharedDocumentSearch';
import type { TypeaheadOption } from './Typeahead/GenericTypeahead';
import type { SessionMeta as SessionItem } from '../store';
import { KeyboardShortcuts, getShortcutDisplay } from '../../shared/KeyboardShortcuts';
import { quickOpenTabForKey } from './quickOpenTabKeys';
import { getDisabledShortcuts } from '../keyboard/isShortcut';
import {
  FilterChip,
  type FilterChipHandle,
  type FilterChipOption,
} from './UnifiedQuickOpen/FilterChip';
import { useRecentHistory } from './UnifiedQuickOpen/useRecentHistory';
import {
  findTrackersByIssueKey,
  matchesTrackerText,
  mergeIssueKeyMatches,
  parseIssueKeyQuery,
  type QuickOpenSearchResult,
} from './UnifiedQuickOpen/issueKeyLookup';
import { getTypeIcon } from '@nimbalyst/runtime/plugins/TrackerPlugin/components/trackerColumns';
import { revealEditorPosition } from './TabEditor/editorRevealCommand';
import { parseFileMask, matchesFileMask } from '@nimbalyst/extension-sdk/file-mask';
import type { TrackerItem } from '@nimbalyst/runtime/core/DocumentService';

import { CommandsPane } from './UnifiedQuickOpen/commands/CommandsPane';
import { captureFocus, type FocusSnapshot } from './UnifiedQuickOpen/commands/focusSnapshot';
import { attachWorkspaceFolderWithPicker } from '../store/actions/workspaceFolders';
import { openFolderAsProject, switchToProject, PROJECT_LIMIT_WARNING } from '../store/actions/railProjects';
import { errorNotificationService } from '../services/ErrorNotificationService';

const isMac =
  typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

// -----------------------------------------------------------------------------
// Types & constants
// -----------------------------------------------------------------------------

export type UnifiedQuickOpenTab =
  | 'commands'
  | 'search'
  | 'files'
  | 'in-files'
  | 'sessions'
  | 'prompts'
  | 'projects'
  | 'trackers'
  | 'team';

interface TabSpec {
  id: UnifiedQuickOpenTab;
  label: string;
  /** KeyboardShortcuts.* value, or undefined for tabs with no global shortcut. */
  shortcut?: string;
}

interface DisabledTabSpec {
  id: string;
  label: string;
  soon: true;
}

// Project-memory tab. Appended to the tab strip only when the nimbalyst-memory
// engine is running (soft launch — hidden otherwise).
const MEMORY_TAB_SPEC: TabSpec = {
  id: 'search',
  label: 'Memory',
  shortcut: KeyboardShortcuts.window.globalSearch,
};

const TEAM_TAB_SPEC: TabSpec = {
  id: 'team',
  label: 'Team',
  shortcut: KeyboardShortcuts.window.teamQuickOpen,
};

const TAB_SPECS: TabSpec[] = [
  { id: 'commands', label: 'Commands', shortcut: KeyboardShortcuts.window.commandPalette },
  { id: 'files', label: 'Files', shortcut: KeyboardShortcuts.file.open },
  { id: 'in-files', label: 'In Files', shortcut: KeyboardShortcuts.window.contentSearch },
  { id: 'sessions', label: 'Sessions', shortcut: KeyboardShortcuts.window.sessionQuickOpen },
  { id: 'prompts', label: 'Prompts', shortcut: KeyboardShortcuts.window.promptQuickOpen },
  { id: 'projects', label: 'Projects', shortcut: KeyboardShortcuts.window.projectQuickOpen },
  { id: 'trackers', label: 'Trackers' },
];

/** Tabs that search text, where a leading `>` is part of what to look for. */
const TEXT_SEARCH_TABS: ReadonlySet<UnifiedQuickOpenTab> = new Set(['in-files', 'prompts']);

const FUTURE_TABS: DisabledTabSpec[] = [];

type ShortcutPart =
  | { type: 'modifier'; icon: string }
  | { type: 'key'; label: string };

function getShortcutParts(shortcut: string): ShortcutPart[] {
  return shortcut.split('+').map((part) => {
    if (part === 'Cmd') {
      return {
        type: 'modifier',
        icon: isMac ? 'keyboard_command_key' : 'keyboard_control_key',
      };
    }
    if (part === 'Ctrl') {
      return { type: 'modifier', icon: 'keyboard_control_key' };
    }
    if (part === 'Shift') {
      return { type: 'modifier', icon: 'shift' };
    }
    if (part === 'Option' || part === 'Alt') {
      return { type: 'modifier', icon: 'keyboard_option_key' };
    }
    return { type: 'key', label: part };
  });
}

// File mask options for the Files / In Files filter chip. Values are
// comma-separated glob patterns — same syntax as the git extension's file
// mask. The curated list covers common languages; users can type any custom
// glob (e.g. "*.vue", "src/**/*.test.ts", "*.ts,*.tsx") via free-text input.
const FILE_EXT_OPTIONS: FilterChipOption[] = [
  { value: '*.ts,*.tsx', label: 'TypeScript' },
  { value: '*.js,*.jsx,*.mjs,*.cjs', label: 'JavaScript' },
  { value: '*.md,*.mdx', label: 'Markdown' },
  { value: '*.json', label: 'JSON' },
  { value: '*.css,*.scss,*.less', label: 'Styles' },
  { value: '*.html,*.htm', label: 'HTML' },
  { value: '*.py', label: 'Python' },
  { value: '*.go', label: 'Go' },
  { value: '*.rs', label: 'Rust' },
  { value: '*.swift', label: 'Swift' },
  { value: '*.yaml,*.yml,*.toml', label: 'Config' },
];

// Default tracker types shown in the Trackers tab filter chip. Fetched
// dynamically from `trackerSchema.getAll()` at runtime; this is the fallback.
const DEFAULT_TRACKER_TYPE_OPTIONS: FilterChipOption[] = [
  { value: 'bug', label: 'Bug', icon: 'bug_report' },
  { value: 'task', label: 'Task', icon: 'task_alt' },
  { value: 'plan', label: 'Plan', icon: 'flag' },
  { value: 'idea', label: 'Idea', icon: 'lightbulb' },
  { value: 'decision', label: 'Decision', icon: 'gavel' },
  { value: 'feature', label: 'Feature', icon: 'auto_awesome' },
];

const RECENT_FILE_EXT_KEY = 'unifiedQuickOpen.recentFileMasks';
const RECENT_TRACKER_TYPE_KEY = 'unifiedQuickOpen.recentTrackerTypes';
const SELECTED_FILE_EXT_KEY = 'unifiedQuickOpen.selectedFileMask';
const SELECTED_TRACKER_TYPE_KEY = 'unifiedQuickOpen.selectedTrackerType';
const SELECTED_FILE_SOURCE_KEY = 'unifiedQuickOpen.selectedFileSource';

type SemanticSearchScope = 'all' | 'docs' | 'trackers' | 'sessions';

interface SemanticSearchScopeSpec {
  id: SemanticSearchScope;
  label: string;
  sourceClasses?: string[];
}

const SEMANTIC_SEARCH_SCOPES: SemanticSearchScopeSpec[] = [
  { id: 'all', label: 'All' },
  {
    id: 'docs',
    label: 'Docs',
    sourceClasses: ['design', 'docs', 'plans', 'claude', 'facts'],
  },
  { id: 'trackers', label: 'Trackers', sourceClasses: ['trackers'] },
  { id: 'sessions', label: 'Sessions', sourceClasses: ['sessions'] },
];

// Files-tab source scope. Only rendered for team workspaces that actually have
// shared documents — a solo workspace never sees this row.
type FileSourceScope = 'all' | 'local' | 'shared';

const FILE_SOURCE_SCOPES: ReadonlyArray<ScopeBubbleSpec<FileSourceScope>> = [
  { id: 'all', label: 'All' },
  { id: 'local', label: 'Local' },
  { id: 'shared', label: 'Shared' },
];

function toFileSourceScope(stored: string | null): FileSourceScope {
  return stored === 'local' || stored === 'shared' ? stored : 'all';
}

// Tracker status badge colors. Kept here so the Trackers pane and any future
// status filter stay consistent with the tracker mode UI.
const TRACKER_STATUS_COLOR: Record<string, string> = {
  open: 'var(--nim-text-faint)',
  'in-progress': 'var(--nim-primary)',
  'in-review': 'var(--nim-warning)',
  completed: 'var(--nim-success)',
  blocked: 'var(--nim-error)',
  rejected: 'var(--nim-text-faint)',
};

export interface UnifiedQuickOpenProps {
  isOpen: boolean;
  onClose: () => void;
  workspacePath: string;
  currentFilePath?: string | null;
  initialTab?: UnifiedQuickOpenTab;
  onFileSelect: (filePath: string) => void;
  onFolderSelect?: (folderPath: string) => void;
  onSessionSelect: (sessionId: string) => void;
  onPromptSelect: (sessionId: string, messageTimestamp?: number) => void;
  /**
   * Optional override for tracker open. Defaults to switching to tracker mode
   * and selecting the item via Jotai atoms. Pass to short-circuit for tests.
   */
  onTrackerSelect?: (trackerId: string) => void;
}

function usePersistedFilterValue(storageKey: string): [string | null, (value: string | null) => void] {
  const [value, setValue] = useState<string | null>(null);
  const loadedRef = useRef(false);
  const changedBeforeLoadRef = useRef(false);
  const latestValueRef = useRef<string | null>(null);

  const persistValue = useCallback(
    (next: string | null) => {
      const api = (window as any).electronAPI;
      if (!api?.invoke) return;
      api.invoke('app-settings:set', storageKey, next).catch(() => {
        /* ignore */
      });
    },
    [storageKey],
  );

  useEffect(() => {
    let cancelled = false;
    const api = (window as any).electronAPI;
    if (!api?.invoke) {
      loadedRef.current = true;
      return;
    }

    api
      .invoke('app-settings:get', storageKey)
      .then((stored: unknown) => {
        if (cancelled) return;
        loadedRef.current = true;
        if (changedBeforeLoadRef.current) {
          persistValue(latestValueRef.current);
          return;
        }
        const next = typeof stored === 'string' && stored.trim() ? stored : null;
        latestValueRef.current = next;
        setValue(next);
      })
      .catch(() => {
        if (cancelled) return;
        loadedRef.current = true;
        if (changedBeforeLoadRef.current) {
          persistValue(latestValueRef.current);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [storageKey, persistValue]);

  useEffect(() => {
    if (!loadedRef.current) return;
    persistValue(value);
  }, [value, persistValue]);

  const setPersistedValue = useCallback((next: string | null) => {
    changedBeforeLoadRef.current = !loadedRef.current;
    latestValueRef.current = next;
    setValue(next);
  }, []);

  return [value, setPersistedValue];
}

// -----------------------------------------------------------------------------
// Scope bubbles — the pill row shared by Memory ("Search in") and Files
// ("Show"). Clicking the active pill falls back to `defaultScope`.
// -----------------------------------------------------------------------------

interface ScopeBubbleSpec<T extends string> {
  id: T;
  label: string;
}

interface ScopeBubblesProps<T extends string> {
  rootClassName: string;
  itemClassName: string;
  label: string;
  scopes: ReadonlyArray<ScopeBubbleSpec<T>>;
  scope: T;
  defaultScope: T;
  onChange: (scope: T) => void;
}

function ScopeBubbles<T extends string>({
  rootClassName,
  itemClassName,
  label,
  scopes,
  scope,
  defaultScope,
  onChange,
}: ScopeBubblesProps<T>) {
  return (
    <div
      className={`${rootClassName} shrink-0 flex items-center gap-1.5 px-3 py-2 border-b border-nim bg-nim-secondary`}
      role="group"
      aria-label={label}
    >
      <span className="mr-1 text-xs text-nim-faint">{label}</span>
      {scopes.map((candidate) => {
        const active = candidate.id === scope;
        return (
          <button
            key={candidate.id}
            type="button"
            aria-pressed={active}
            className={`${itemClassName} px-2.5 py-1 text-xs font-medium rounded-full border cursor-pointer transition-colors duration-100 ${
              active
                ? 'bg-nim-primary border-[var(--nim-primary)] text-white'
                : 'bg-nim border-nim text-nim-muted hover:bg-nim-hover hover:text-nim'
            }`}
            onClick={() => onChange(active ? defaultScope : candidate.id)}
            tabIndex={-1}
          >
            {candidate.label}
          </button>
        );
      })}
    </div>
  );
}

// -----------------------------------------------------------------------------
// Main shell
// -----------------------------------------------------------------------------

export const UnifiedQuickOpen: React.FC<UnifiedQuickOpenProps> = ({
  isOpen,
  onClose,
  workspacePath,
  currentFilePath,
  initialTab = 'files',
  onFileSelect,
  onFolderSelect,
  onSessionSelect,
  onPromptSelect,
  onTrackerSelect,
}) => {
  const [activeTab, setActiveTab] = useState<UnifiedQuickOpenTab>(initialTab);
  const [query, setQuery] = useState('');
  // Per-tab Sessions sub-filter: when the user picks a file via @typeahead, we
  // store the chip here and the Sessions pane filters its list by it.
  const [sessionFileFilter, setSessionFileFilter] = useState<string | null>(null);
  // Bumped to ask the Sessions pane to run a message-content search (Shift+Tab).
  const [sessionContentNonce, setSessionContentNonce] = useState(0);
  // Bumped to ask the Sessions pane to drop back to title-filter mode.
  const [sessionContentClearNonce, setSessionContentClearNonce] = useState(0);
  // Sessions pane reports its content-search status so the in-input button can reflect it.
  const [sessionContentStatus, setSessionContentStatus] = useState<
    'idle' | 'searching' | 'results'
  >('idle');
  // Memory search merges indexed docs, trackers, and sessions behind one tab.
  // The standalone Trackers tab remains available only when Memory is off.
  const [memoryScope, setMemoryScope] = useState<SemanticSearchScope>('all');
  const [promptActorScope, setPromptActorScope] = useState<PromptActorScope>('all');
  // Per-tab filter chip values, hoisted so they survive tab switches.
  const [fileExtFilter, setFileExtFilter] = usePersistedFilterValue(SELECTED_FILE_EXT_KEY);
  const [trackerTypeFilter, setTrackerTypeFilter] = usePersistedFilterValue(SELECTED_TRACKER_TYPE_KEY);
  const [storedFileSource, setStoredFileSource] = usePersistedFilterValue(SELECTED_FILE_SOURCE_KEY);
  const fileSourceScope = toFileSourceScope(storedFileSource);
  // The Commands entry whose values are being chosen, and the query to go back to.
  const [commandPicker, setCommandPicker] = useState<
    { entryId: string; title: string; returnQuery: string } | null
  >(null);
  // Where a leading `>` was typed, so that deleting it goes back there.
  const [narrowedFrom, setNarrowedFrom] = useState<{ tab: UnifiedQuickOpenTab; query: string } | null>(null);
  const [focusSnapshot, setFocusSnapshot] = useState<FocusSnapshot | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const trackerTypeFilterRef = useRef<FilterChipHandle>(null);
  // Whether the nimbalyst-memory engine is running for this workspace. `null`
  // until the async check resolves (so we don't bounce off the Memory tab while
  // it's still being determined). When false, the Memory tab is hidden entirely.
  const [searchAvailable, setSearchAvailable] = useState<boolean | null>(null);
  const hasTeam = useAtomValue(workspaceHasTeamAtom);
  // The Files source row only earns its space once the workspace is on a team
  // AND that team has shared documents to filter to.
  const hasSharedDocuments = useAtomValue(sharedDocumentsAtom).length > 0;
  const showFileSourceScopes = hasTeam && hasSharedDocuments;
  const visibleTabs = useMemo(
    () => [
      ...TAB_SPECS.filter(
        (tab) => searchAvailable !== true || tab.id !== 'trackers',
      ),
      ...(hasTeam ? [TEAM_TAB_SPEC] : []),
      ...(searchAvailable === true ? [MEMORY_TAB_SPEC] : []),
    ],
    [searchAvailable, hasTeam],
  );

  // Recent-history dropdowns (persisted to app-settings).
  const fileExtHistory = useRecentHistory(RECENT_FILE_EXT_KEY);
  const trackerTypeHistory = useRecentHistory(RECENT_TRACKER_TYPE_KEY);

  // Default tracker-select handler: switch the main window into tracker mode
  // and ask it to open the chosen item via the existing layout atom.
  const setWindowMode = useSetAtom(setWindowModeAtom);
  const setTrackerLayout = useSetAtom(setTrackerModeLayoutAtom);
  const handleTrackerSelectDefault = useCallback(
    (trackerId: string) => {
      if (onTrackerSelect) {
        onTrackerSelect(trackerId);
        return;
      }
      setWindowMode('tracker');
      setTrackerLayout({ selectedType: 'all', selectedItemId: trackerId });
    },
    [onTrackerSelect, setWindowMode, setTrackerLayout],
  );

  // Before the search field takes focus, note where it was.
  useLayoutEffect(() => {
    if (isOpen) setFocusSnapshot(captureFocus());
  }, [isOpen]);

  // Reset on open. We intentionally do NOT reset the filter chips — the user
  // wants those to feel sticky across opens within a session.
  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      setMemoryScope(initialTab === 'trackers' ? 'trackers' : 'all');
      setPromptActorScope('all');
      setQuery('');
      setCommandPicker(null);
      setNarrowedFrom(null);
      setSessionFileFilter(null);
      // Focus shortly after mount so React has time to render the input.
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [isOpen, initialTab]);

  // Probe memory-engine availability each time the dialog opens so the Memory
  // tab appears/disappears with the extension's enabled state.
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    window.electronAPI.semanticSearch
      ?.isAvailable(workspacePath)
      .then((ok) => {
        if (!cancelled) setSearchAvailable(!!ok);
      })
      .catch(() => {
        if (!cancelled) setSearchAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, workspacePath]);

  // If Memory turns off while its merged Tracker scope is active, preserve
  // access by falling back to the standalone Trackers tab. Other Memory scopes
  // fall back to Files.
  useEffect(() => {
    if (activeTab === 'search' && searchAvailable === false) {
      setActiveTab(memoryScope === 'trackers' ? 'trackers' : 'files');
    }
  }, [activeTab, memoryScope, searchAvailable]);

  // Once Memory availability resolves, fold a requested standalone Tracker
  // open into the merged Memory tab without losing the requested destination.
  useEffect(() => {
    if (activeTab === 'trackers' && searchAvailable === true) {
      setMemoryScope('trackers');
      setActiveTab('search');
    }
  }, [activeTab, searchAvailable]);

  // Team availability can disappear after sign-out or a project switch. Do
  // not leave the shell pointing at a pane whose tab is no longer visible.
  useEffect(() => {
    if (activeTab === 'team' && !hasTeam) {
      setActiveTab('files');
    }
  }, [activeTab, hasTeam]);

  // Switch tabs without losing focus on the input.
  const switchTab = useCallback((tab: UnifiedQuickOpenTab) => {
    if (activeTab === 'commands' && tab !== 'commands') {
      // Carry the search over, without the prefix that only Commands reads.
      setQuery((current) => (commandPicker?.returnQuery ?? current).replace(/^>\s*/, ''));
      setCommandPicker(null);
    }
    setNarrowedFrom(null);
    setActiveTab(tab);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [activeTab, commandPicker]);

  const handleQueryChange = (next: string) => {
    if (next.startsWith('>') && !query.startsWith('>') && activeTab !== 'commands' && !TEXT_SEARCH_TABS.has(activeTab)) {
      setNarrowedFrom({ tab: activeTab, query });
      setActiveTab('commands');
    } else if (narrowedFrom && next === '' && !commandPicker) {
      setActiveTab(narrowedFrom.tab);
      setQuery(narrowedFrom.query);
      setNarrowedFrom(null);
      return;
    }
    setQuery(next);
  };

  const openCommandPicker = useCallback((entryId: string, title: string) => {
    setCommandPicker({ entryId, title, returnQuery: query });
    setQuery('');
    inputRef.current?.focus();
  }, [query]);

  const closeCommandPicker = useCallback(() => {
    if (!commandPicker) return;
    setQuery(commandPicker.returnQuery);
    setCommandPicker(null);
    inputRef.current?.focus();
  }, [commandPicker]);

  /** Close and give focus back. Resolves once the dialog is gone. */
  const dismissToPreviousFocus = useCallback(async () => {
    onClose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    focusSnapshot?.restore();
  }, [onClose, focusSnapshot]);

  const runCommand = useCallback(async (title: string, run: () => void | Promise<void>) => {
    await dismissToPreviousFocus();
    try {
      await run();
      return true;
    } catch (error) {
      errorNotificationService.showError(title, error instanceof Error ? error.message : String(error));
      return false;
    }
  }, [dismissToPreviousFocus]);

  const openTrackerTypeFilter = useCallback(() => {
    if (searchAvailable === true) {
      setMemoryScope('trackers');
      setActiveTab('search');
    } else {
      setActiveTab('trackers');
    }
    setTimeout(() => trackerTypeFilterRef.current?.open(), 0);
  }, [searchAvailable]);

  // Tab / Shift+Tab cycles tabs. We use capture to win over any per-pane
  // handler that might also listen to Tab.
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      // Cycle tabs with Tab / Shift+Tab
      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        // On the Sessions tab, Shift+Tab runs a message-content search instead
        // of cycling back a tab (mirrors Session History's content-search key).
        if (
          e.shiftKey &&
          activeTab === 'sessions' &&
          query.trim() &&
          !query.startsWith('@')
        ) {
          setSessionContentNonce((n) => n + 1);
          return;
        }
        const idx = visibleTabs.findIndex((t) => t.id === activeTab);
        const nextIdx = e.shiftKey
          ? (idx - 1 + visibleTabs.length) % visibleTabs.length
          : (idx + 1) % visibleTabs.length;
        switchTab(visibleTabs[nextIdx].id);
        return;
      }

      if (
        e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === 'T' || e.key === 't')
      ) {
        e.preventDefault();
        e.stopPropagation();
        openTrackerTypeFilter();
        return;
      }

      // Global shortcuts also jump tabs while the dialog is open.
      const tab = quickOpenTabForKey(e, isMac, getDisabledShortcuts());
      if (!tab) return;
      // Team without a team in this workspace was never claimed.
      if (tab === 'team' && !hasTeam) return;
      e.preventDefault();
      e.stopPropagation();
      if (tab === 'search') {
        // Memory, only when memory search is available.
        if (searchAvailable === true) {
          setMemoryScope('all');
          switchTab('search');
        }
        return;
      }
      switchTab(tab);
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, activeTab, switchTab, query, openTrackerTypeFilter, visibleTabs, searchAvailable, hasTeam]);

  if (!isOpen) return null;

  // The in-input "Search contents" affordance only applies to the Sessions tab
  // when there's a real query (not the @file-edited typeahead).
  const showSessionContentHint =
    activeTab === 'sessions' && !!query.trim() && !query.startsWith('@');

  const placeholder =
    activeTab === 'commands'
      ? commandPicker ? 'Choose a value...' : 'Search commands, settings, sessions and files...'
      : activeTab === 'search'
      ? memoryScope === 'trackers'
        ? 'Search trackers by title, key, or meaning...'
        : memoryScope === 'docs'
          ? 'Search indexed docs by meaning...'
          : memoryScope === 'sessions'
            ? 'Search indexed sessions by meaning...'
            : 'Search project memory — docs, trackers, sessions...'
      : activeTab === 'team'
        ? 'Search shared team documents...'
      : activeTab === 'projects'
        ? 'Search projects...'
        : activeTab === 'in-files'
          ? 'Search in file contents...'
          : activeTab === 'sessions'
            ? 'Search sessions... (@ to filter by file edited)'
            : activeTab === 'prompts'
              ? 'Search prompts...'
              : 'Search files...';

  return (
    <>
      <div
        className="unified-quick-open-backdrop fixed inset-0 z-[99998] nim-animate-fade-in bg-black/50"
        onClick={activeTab === 'commands' ? () => void dismissToPreviousFocus() : onClose}
      />
      <div
        className="unified-quick-open-modal fixed top-[15%] left-1/2 -translate-x-1/2 w-[92%] max-w-[900px] max-h-[70vh] flex flex-col overflow-hidden rounded-lg z-[99999] bg-nim border border-nim shadow-[0_20px_60px_rgba(0,0,0,0.3)]"
        data-testid="unified-quick-open"
      >
        {/* Tab strip. Tabs share the spare width, and shed their shortcut hints
            when up to eight of them would not fit; the tooltips keep them. */}
        <div
          className="unified-quick-open-tabs [container-type:inline-size] flex items-stretch border-b border-nim bg-nim-secondary"
          role="tablist"
        >
          {visibleTabs.map((tab) => {
            const active = tab.id === activeTab;
            return (
              <button
                key={tab.id}
                role="tab"
                aria-selected={active}
                aria-label={tab.label}
                data-tab={tab.id}
                title={
                  tab.shortcut
                    ? `${tab.label} (${getShortcutDisplay(tab.shortcut)})`
                    : tab.label
                }
                className={`unified-quick-open-tab flex-auto min-w-0 flex items-center justify-center gap-1.5 px-2 py-1.5 text-[13px] font-medium whitespace-nowrap border-b-2 cursor-pointer transition-colors duration-100 ${
                  active
                    ? 'text-nim border-[var(--nim-primary)] bg-nim'
                    : 'text-nim-muted border-transparent hover:text-nim hover:bg-nim-hover'
                }`}
                onClick={() => switchTab(tab.id)}
                tabIndex={-1}
              >
                <span>{tab.label}</span>
                {tab.shortcut && (
                  <kbd
                    className={`unified-quick-open-tab-shortcut inline-flex [@container(max-width:860px)]:hidden shrink-0 items-center justify-center rounded border text-center leading-none ${
                      active
                        ? 'bg-transparent'
                        : 'text-nim-faint border-nim bg-nim-secondary'
                    }`}
                    style={{
                      minWidth: 26,
                      padding: '2px 4px',
                      columnGap: 1,
                      ...(active
                        ? {
                            color: 'var(--nim-primary)',
                            borderColor: 'var(--nim-primary)',
                          }
                        : {}),
                    }}
                  >
                    {getShortcutParts(tab.shortcut).map((part, index) =>
                      part.type === 'modifier' ? (
                        <MaterialSymbol
                          key={`${part.icon}-${index}`}
                          icon={part.icon}
                          size={11}
                        />
                      ) : (
                        <span
                          key={`${part.label}-${index}`}
                          className="unified-quick-open-shortcut-key font-mono"
                          data-shortcut-key
                          style={{ fontSize: 10 }}
                        >
                          {part.label}
                        </span>
                      ),
                    )}
                  </kbd>
                )}
              </button>
            );
          })}
          {FUTURE_TABS.map((tab) => (
            <div
              key={tab.id}
              className="unified-quick-open-tab future flex-1 min-w-0 flex items-center justify-center gap-1.5 px-2 py-1.5 text-[13px] font-medium whitespace-nowrap border-b-2 border-transparent text-nim-faint italic cursor-not-allowed opacity-60"
              title="Coming soon"
            >
              <span>{tab.label}</span>
              <span className="text-[9px] uppercase tracking-wide text-nim-faint not-italic">
                soon
              </span>
            </div>
          ))}
        </div>

        {/* Shared search input + per-tab filter chips on the right edge so
            they're always reachable without leaving the keyboard row. */}
        <div className="unified-quick-open-search-bar px-2 py-1.5 border-b border-nim bg-nim">
          <div className="flex items-center gap-2">
            {commandPicker && (
              <span className="unified-quick-open-picker-crumb shrink-0 max-w-[50%] truncate text-sm text-nim-muted">
                {commandPicker.title} ›
              </span>
            )}
            <div className="flex-1 min-w-0 relative">
              <input
                ref={inputRef}
                type="text"
                className={`unified-quick-open-search nim-input w-full text-sm py-1 px-2 ${
                  showSessionContentHint ? 'pr-[156px]' : ''
                }`}
                placeholder={placeholder}
                value={query}
                onChange={(e) => handleQueryChange(e.target.value)}
                data-testid="unified-quick-open-search"
              />
              {showSessionContentHint &&
                (sessionContentStatus === 'searching' ? (
                  <span className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1 text-xs text-nim-faint pointer-events-none">
                    <MaterialSymbol icon="progress_activity" size={13} className="animate-spin" />
                    Searching messages...
                  </span>
                ) : sessionContentStatus === 'results' ? (
                  <button
                    type="button"
                    className="unified-quick-open-content-search-active absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1 text-xs text-[var(--nim-primary)] bg-transparent border-none cursor-pointer px-2 py-1 rounded transition-colors duration-150 hover:bg-nim-hover"
                    onClick={() => setSessionContentClearNonce((n) => n + 1)}
                    title="Back to title search"
                  >
                    <MaterialSymbol icon="manage_search" size={13} />
                    Message matches
                    <MaterialSymbol icon="close" size={12} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="unified-quick-open-content-search-hint absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1 text-xs text-nim-muted bg-transparent border-none cursor-pointer px-2 py-1 rounded transition-colors duration-150 hover:bg-nim-hover hover:text-[var(--nim-primary)]"
                    onClick={() => setSessionContentNonce((n) => n + 1)}
                    title="Press Shift+Tab to search message contents"
                  >
                    ⇧⇥ Search contents
                  </button>
                ))}
            </div>
            {(activeTab === 'files' || activeTab === 'in-files') && (
              <FilterChip
                label="Mask"
                value={fileExtFilter}
                onChange={setFileExtFilter}
                options={FILE_EXT_OPTIONS}
                history={fileExtHistory.history}
                onAddToHistory={fileExtHistory.remember}
                onRemoveFromHistory={fileExtHistory.forget}
                freeText
                placeholder="*.ts,*.tsx"
              />
            )}
            {(activeTab === 'trackers' ||
              (activeTab === 'search' && memoryScope === 'trackers')) && (
              <FilterChip
                ref={trackerTypeFilterRef}
                label="Type"
                value={trackerTypeFilter}
                onChange={setTrackerTypeFilter}
                options={DEFAULT_TRACKER_TYPE_OPTIONS}
                history={trackerTypeHistory.history}
                onAddToHistory={trackerTypeHistory.remember}
                onRemoveFromHistory={trackerTypeHistory.forget}
                freeText
                placeholder="custom-type"
              />
            )}
          </div>
        </div>

        {/* Active pane — others are mounted but hidden so their data stays
            loaded and re-activating a tab is instant. */}
        <div className="unified-quick-open-results flex-1 overflow-hidden flex flex-col min-h-[260px]">
          {/* Not kept mounted: it follows the menu, themes and settings while it is. */}
          {activeTab === 'commands' && (
            <CommandsPane
              query={query}
              setQuery={setQuery}
              pickerEntryId={commandPicker?.entryId ?? null}
              onOpenPicker={openCommandPicker}
              onClosePicker={closeCommandPicker}
              inputRef={inputRef}
              focus={focusSnapshot}
              workspacePath={workspacePath}
              onShowAll={switchTab}
              onFileSelect={onFileSelect}
              onSessionSelect={onSessionSelect}
              onTrackerSelect={(trackerId) => {
                handleTrackerSelectDefault(trackerId);
                onClose();
              }}
              onRun={runCommand}
              onDismiss={() => void dismissToPreviousFocus()}
            />
          )}
          {searchAvailable === true && (
            <div className={activeTab === 'search' ? 'contents' : 'hidden'}>
              <div className="memory-search-pane flex-1 min-h-0 flex flex-col">
                <MemoryScopeBubbles scope={memoryScope} onChange={setMemoryScope} />
                {memoryScope === 'trackers' ? (
                  <TrackersPane
                    isOpen={isOpen}
                    isActive={activeTab === 'search'}
                    query={activeTab === 'search' ? query : ''}
                    typeFilter={trackerTypeFilter}
                    workspacePath={workspacePath}
                    includeSemantic
                    onTrackerSelect={handleTrackerSelectDefault}
                    onClose={onClose}
                  />
                ) : (
                  <SearchPane
                    isOpen={isOpen}
                    isActive={activeTab === 'search'}
                    query={activeTab === 'search' ? query : ''}
                    scope={memoryScope}
                    workspacePath={workspacePath}
                    onTrackerSelect={handleTrackerSelectDefault}
                    onFileSelect={onFileSelect}
                    onSessionSelect={onSessionSelect}
                    onClose={onClose}
                  />
                )}
              </div>
            </div>
          )}
          <div className={activeTab === 'files' ? 'contents' : 'hidden'}>
            <div className="files-pane-container flex-1 min-h-0 flex flex-col">
              {showFileSourceScopes && (
                <ScopeBubbles
                  rootClassName="files-source-scopes"
                  itemClassName="files-source-scope"
                  label="Show"
                  scopes={FILE_SOURCE_SCOPES}
                  scope={fileSourceScope}
                  defaultScope="all"
                  onChange={(next) => setStoredFileSource(next === 'all' ? null : next)}
                />
              )}
              <FilesPane
                isOpen={isOpen}
                isActive={activeTab === 'files'}
                query={activeTab === 'files' ? query : ''}
                extFilter={fileExtFilter}
                sourceScope={showFileSourceScopes ? fileSourceScope : 'all'}
                workspacePath={workspacePath}
                currentFilePath={currentFilePath}
                onFileSelect={onFileSelect}
                onFolderSelect={onFolderSelect}
                onClose={onClose}
                onShowFileSessions={(filePath) => {
                  setSessionFileFilter(filePath);
                  switchTab('sessions');
                }}
              />
            </div>
          </div>
          <div className={activeTab === 'in-files' ? 'contents' : 'hidden'}>
            <InFilesPane
              isOpen={isOpen}
              isActive={activeTab === 'in-files'}
              query={activeTab === 'in-files' ? query : ''}
              extFilter={fileExtFilter}
              workspacePath={workspacePath}
              onFileSelect={onFileSelect}
              onClose={onClose}
            />
          </div>
          {searchAvailable !== true && (
            <div className={activeTab === 'trackers' ? 'contents' : 'hidden'}>
              <TrackersPane
                isOpen={isOpen}
                isActive={activeTab === 'trackers'}
                query={activeTab === 'trackers' ? query : ''}
                typeFilter={trackerTypeFilter}
                workspacePath={workspacePath}
                onTrackerSelect={handleTrackerSelectDefault}
                onClose={onClose}
              />
            </div>
          )}
          {hasTeam && (
            <div className={activeTab === 'team' ? 'contents' : 'hidden'}>
              <SharedDocsPane
                isOpen={isOpen}
                isActive={activeTab === 'team'}
                query={activeTab === 'team' ? query : ''}
                onClose={onClose}
              />
            </div>
          )}
          <div className={activeTab === 'sessions' ? 'contents' : 'hidden'}>
            <SessionsPane
              isOpen={isOpen}
              isActive={activeTab === 'sessions'}
              query={activeTab === 'sessions' ? query : ''}
              setQuery={setQuery}
              workspacePath={workspacePath}
              fileFilter={sessionFileFilter}
              setFileFilter={setSessionFileFilter}
              contentSearchNonce={sessionContentNonce}
              contentClearNonce={sessionContentClearNonce}
              onContentStatusChange={setSessionContentStatus}
              onSessionSelect={onSessionSelect}
              onClose={onClose}
            />
          </div>
          <div className={activeTab === 'prompts' ? 'contents' : 'hidden'}>
            <PromptsPane
              isOpen={isOpen}
              isActive={activeTab === 'prompts'}
              query={activeTab === 'prompts' ? query : ''}
              actorScope={promptActorScope}
              onActorScopeChange={setPromptActorScope}
              workspacePath={workspacePath}
              onPromptSelect={onPromptSelect}
              onClose={onClose}
            />
          </div>
          <div className={activeTab === 'projects' ? 'contents' : 'hidden'}>
            <ProjectsPane
              isOpen={isOpen}
              isActive={activeTab === 'projects'}
              query={activeTab === 'projects' ? query : ''}
              currentWorkspacePath={workspacePath}
              onClose={onClose}
            />
          </div>
        </div>

        {/* Footer. The Commands tab shows what its selected row does instead. */}
        {activeTab !== 'commands' && <div className="unified-quick-open-footer flex justify-between gap-3 px-4 py-2 border-t border-nim bg-nim-secondary">
          <div className="flex gap-4 flex-wrap">
            <FooterHint kbd="↑↓" label="Navigate" />
            <FooterHint
              kbd="Enter"
              label={activeTab === 'prompts' ? 'Open at this prompt' : 'Open'}
            />
            <FooterHint kbd="Tab" label="Next tab" />
            {(activeTab === 'trackers' ||
              (activeTab === 'search' && memoryScope === 'trackers')) && (
              <FooterHint kbd="Ctrl+T" label="Type" />
            )}
            <FooterHint kbd="Esc" label="Close" />
          </div>
        </div>}
      </div>
    </>
  );
};

const FooterHint: React.FC<{ kbd: string; label: string }> = ({ kbd, label }) => (
  <span className="unified-quick-open-hint text-[11px] flex items-center gap-1 text-nim-faint">
    <kbd className="px-1.5 py-0.5 rounded font-mono text-[10px] bg-nim border border-nim text-nim">
      {kbd}
    </kbd>
    {label}
  </span>
);

// =============================================================================
// SharedDocsPane — live shared-document index for the active team workspace
// =============================================================================

interface SharedDocsPaneProps {
  isOpen: boolean;
  isActive: boolean;
  query: string;
  onClose: () => void;
}

const SharedDocsPane: React.FC<SharedDocsPaneProps> = memo(({
  isOpen,
  isActive,
  query,
  onClose,
}) => {
  const documents = useAtomValue(sharedDocumentsAtom);
  const folders = useAtomValue(sharedFoldersAtom);
  const favorites = useAtomValue(collabFavoritesAtom);
  const changedDocIds = useAtomValue(changedDocIdsAtom);
  const recentDocuments = useAtomValue(recentSharedDocsAtom);
  const activeCollabScope = useAtomValue(activeCollabScopeAtom);
  const setPendingCollabDocument = useSetAtom(pendingCollabDocumentAtom);
  const setWindowMode = useSetAtom(setWindowModeAtom);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mouseHasMoved, setMouseHasMoved] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);

  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);
  const displayDocuments = useMemo(() => {
    const openable = documents.filter((doc) => !doc.decryptFailed);
    const normalizedQuery = query.trim().toLowerCase();

    if (normalizedQuery) {
      return searchSharedDocuments(documents, folders, query).map(({ document }) => document);
    }

    const favoriteRank = new Map(favorites.map((id, index) => [id, index]));
    const recentRank = new Map(
      recentDocuments.map((doc, index) => [doc.documentId, index]),
    );
    const category = (doc: SharedDocument): number => {
      if (changedDocIds.has(doc.documentId)) return 0;
      if (favoriteRank.has(doc.documentId)) return 1;
      if (recentRank.has(doc.documentId)) return 2;
      return 3;
    };

    return [...openable].sort((a, b) => {
      const categoryDiff = category(a) - category(b);
      if (categoryDiff !== 0) return categoryDiff;
      if (category(a) === 1) {
        return (favoriteRank.get(a.documentId) ?? 0) - (favoriteRank.get(b.documentId) ?? 0);
      }
      if (category(a) === 2) {
        return (recentRank.get(a.documentId) ?? 0) - (recentRank.get(b.documentId) ?? 0);
      }
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    });
  }, [documents, folders, query, favorites, changedDocIds, recentDocuments]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    if (selectedIndex >= displayDocuments.length) setSelectedIndex(0);
  }, [displayDocuments.length, selectedIndex]);

  useEffect(() => {
    if (!isOpen) return;
    const onMove = () => setMouseHasMoved(true);
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [isOpen]);

  useEffect(() => {
    if (!listRef.current) return;
    const items = listRef.current.querySelectorAll('.unified-quick-open-item');
    const item = items[selectedIndex] as HTMLElement | undefined;
    item?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedIndex]);

  const handleSelect = useCallback(
    (doc: SharedDocument) => {
      if (!activeCollabScope) return;
      setPendingCollabDocument({
        documentId: doc.documentId,
        scopeKey: activeCollabScope.scopeKey,
        orgId: activeCollabScope.orgId,
        documentType: doc.documentType,
        analyticsSource: 'quick_open',
      });
      setWindowMode('collab');
      onClose();
    },
    [activeCollabScope, setPendingCollabDocument, setWindowMode, onClose],
  );

  useEffect(() => {
    if (!isOpen || !isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIndex((index) =>
            index < displayDocuments.length - 1 ? index + 1 : index,
          );
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIndex((index) => (index > 0 ? index - 1 : index));
          break;
        case 'Enter':
          e.preventDefault();
          if (displayDocuments[selectedIndex]) {
            handleSelect(displayDocuments[selectedIndex]);
          }
          break;
        case 'Escape':
          e.preventDefault();
          onClose();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isActive, displayDocuments, selectedIndex, handleSelect, onClose]);

  return (
    <div
      className="shared-docs-quick-open-pane flex-1 overflow-y-auto"
      data-component="SharedDocsPane"
    >
      {displayDocuments.length === 0 ? (
        <div className="p-10 text-center text-nim-faint">
          {query ? 'No matching team documents' : 'No shared team documents yet'}
        </div>
      ) : (
        <ul
          ref={listRef}
          className={`list-none m-0 p-0 ${mouseHasMoved ? '' : 'pointer-events-none'}`}
        >
          {displayDocuments.map((doc, index) => {
            const isChanged = changedDocIds.has(doc.documentId);
            const isFavorite = favoriteSet.has(doc.documentId);
            return (
              <li
                key={doc.documentId}
                className={`unified-quick-open-item flex items-center gap-3 py-2.5 px-4 cursor-pointer border-l-[3px] transition-all duration-100 ${
                  index === selectedIndex
                    ? 'selected bg-nim-selected border-l-nim-primary'
                    : 'border-transparent hover:bg-nim-hover'
                }`}
                data-testid={`shared-doc-quick-open-${doc.documentId}`}
                title={doc.title}
                onClick={() => handleSelect(doc)}
                onMouseEnter={() => {
                  if (mouseHasMoved) setSelectedIndex(index);
                }}
              >
                <span className="shrink-0 text-[var(--nim-primary)]">
                  <MaterialSymbol icon="groups" size={17} />
                </span>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-nim truncate">
                    {getSharedDocumentDisplayName(doc.title, doc.documentId)}
                  </div>
                  <div className="text-xs text-nim-faint mt-0.5">
                    {getRelativeTimeString(doc.updatedAt ?? doc.createdAt ?? Date.now())}
                  </div>
                </div>
                {isChanged && (
                  <span
                    className="shared-docs-quick-open-unread w-2 h-2 rounded-full bg-[var(--nim-primary)] shrink-0"
                    aria-label="New or changed"
                    title="New or changed"
                  />
                )}
                {isFavorite && (
                  <span
                    className="shared-docs-quick-open-favorite shrink-0 text-[var(--nim-warning)]"
                    aria-label="Favorite"
                    title="Favorite"
                  >
                    <MaterialSymbol icon="star" size={16} fill />
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});

// =============================================================================
// FilesPane — name search + recent files
// =============================================================================

interface FileItem {
  source: 'local' | 'shared';
  path: string;
  name: string;
  type?: 'file' | 'directory';
  isRecent?: boolean;
  matches?: Array<{ line: number; text: string; start: number; end: number }>;
  isFileNameMatch?: boolean;
  isContentMatch?: boolean;
  sharedDocument?: SharedDocument;
}

interface FilesPaneProps {
  isOpen: boolean;
  isActive: boolean;
  query: string;
  /** File-extension filter (e.g. ".ts"). Null means no filter. */
  extFilter: string | null;
  /** Local / shared source scope. 'all' merges both. */
  sourceScope: FileSourceScope;
  workspacePath: string;
  currentFilePath?: string | null;
  onFileSelect: (filePath: string) => void;
  onFolderSelect?: (folderPath: string) => void;
  onShowFileSessions?: (filePath: string) => void;
  onClose: () => void;
}

const FilesPane: React.FC<FilesPaneProps> = memo(({
  isOpen,
  isActive,
  query,
  extFilter,
  sourceScope,
  workspacePath,
  currentFilePath,
  onFileSelect,
  onFolderSelect,
  onShowFileSessions,
  onClose,
}) => {
  const revealFolder = useSetAtom(revealFolderAtom);
  const sharedDocuments = useAtomValue(sharedDocumentsAtom);
  const sharedFolders = useAtomValue(sharedFoldersAtom);
  const activeCollabScope = useAtomValue(activeCollabScopeAtom);
  const setPendingCollabDocument = useSetAtom(pendingCollabDocumentAtom);
  const setWindowMode = useSetAtom(setWindowModeAtom);
  const [results, setResults] = useState<FileItem[]>([]);
  const [recentFiles, setRecentFiles] = useState<string[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mouseHasMoved, setMouseHasMoved] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const searchTimeoutRef = useRef<NodeJS.Timeout | undefined>(undefined);
  const listRef = useRef<HTMLUListElement>(null);

  // Load recent files when dialog opens. We pass the explicit workspacePath
  // so the main process scopes the list to THIS workspace (see #301).
  useEffect(() => {
    if (!isOpen) return;
    window.electronAPI?.getRecentWorkspaceFiles?.(workspacePath)
      ?.then((files) => setRecentFiles(files || []))
      ?.catch(() => setRecentFiles([]));

    // Warm the file name cache
    const api = (window as any).electronAPI;
    if (api?.buildQuickOpenCache && workspacePath) {
      api.buildQuickOpenCache(workspacePath).catch(() => {});
    }
  }, [isOpen, workspacePath]);

  // Reset selected index when the result set is re-scoped
  useEffect(() => {
    setSelectedIndex(0);
  }, [query, sourceScope]);

  // Debounced file name search
  useEffect(() => {
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    if (!query.trim() || sourceScope === 'shared') {
      setResults([]);
      return;
    }
    searchTimeoutRef.current = setTimeout(async () => {
      setIsSearching(true);
      try {
        const api = (window as any).electronAPI;
        if (!api?.searchWorkspaceFileNames) {
          setResults([]);
          return;
        }
        const fileNameResults = await api.searchWorkspaceFileNames(
          workspacePath,
          query,
          extFilter ? { fileMask: extFilter } : undefined,
        );
        if (Array.isArray(fileNameResults)) {
          const processed: FileItem[] = fileNameResults.map((r: any) => ({
            source: 'local',
            path: r.path,
            name: getFileName(r.path),
            type: r.type,
            isRecent: recentFiles.includes(r.path),
            matches: r.matches || [],
            isFileNameMatch: r.isFileNameMatch || false,
            isContentMatch: false,
          }));
          setResults(processed);

          // Analytics
          try {
            const queryLength = query.length;
            const queryLengthCategory =
              queryLength > 20 ? 'long' : queryLength > 10 ? 'medium' : 'short';
            const c = processed.length;
            const resultCountBucket =
              c === 0
                ? '0'
                : c <= 10
                  ? '1-10'
                  : c <= 50
                    ? '11-50'
                    : c <= 100
                      ? '51-100'
                      : '100+';
            track('workspace_search_used', {
              resultCount: resultCountBucket,
              queryLength: queryLengthCategory,
              searchType: 'file_name',
            });
          } catch {
            /* ignore */
          }
        } else {
          setResults([]);
        }
      } finally {
        setIsSearching(false);
      }
    }, 150);
    return () => {
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    };
  }, [query, extFilter, sourceScope, workspacePath, recentFiles]);

  const recentItems: FileItem[] = useMemo(
    () =>
      recentFiles
        .filter((p) => p !== currentFilePath)
        .map((p) => ({ source: 'local' as const, path: p, name: getFileName(p), isRecent: true })),
    [recentFiles, currentFilePath],
  );

  // Apply the file-mask filter client-side. Same comma-separated glob syntax
  // as the git extension (e.g. "*.ts,*.tsx", "src/**/*.test.ts").
  const maskPatterns = useMemo(
    () => (extFilter ? parseFileMask(extFilter) : []),
    [extFilter],
  );
  const displayFiles = useMemo(() => {
    const localFiles = sourceScope === 'shared' ? [] : query ? results : recentItems;
    const filteredLocalFiles = maskPatterns.length === 0 ? localFiles : localFiles.filter((f) => {
      if (f.type === 'directory') return false;
      return matchesFileMask(f.path, maskPatterns);
    });

    if (sourceScope === 'local') return filteredLocalFiles;
    // With no query the local side shows recents; the shared side has no
    // equivalent, so it only lists the team index when scoped to it explicitly.
    if (!query.trim() && sourceScope !== 'shared') return filteredLocalFiles;

    const sharedFiles = searchSharedDocuments(sharedDocuments, sharedFolders, query)
      .filter(({ displayPath }) => (
        maskPatterns.length === 0 || matchesFileMask(displayPath, maskPatterns)
      ))
      .map<FileItem>(({ document, displayName, displayPath }) => ({
        source: 'shared',
        path: displayPath,
        name: displayName,
        type: 'file',
        sharedDocument: document,
      }));

    return [...sharedFiles, ...filteredLocalFiles];
  }, [query, results, recentItems, maskPatterns, sharedDocuments, sharedFolders, sourceScope]);

  // Track mouse movement
  useEffect(() => {
    if (!isOpen) return;
    const onMove = () => setMouseHasMoved(true);
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [isOpen]);

  // Scroll selected into view
  useEffect(() => {
    if (!listRef.current) return;
    const items = listRef.current.querySelectorAll('.unified-quick-open-item');
    const item = items[selectedIndex] as HTMLElement | undefined;
    item?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedIndex]);

  const handleSelect = useCallback(
    (file: FileItem) => {
      if (file.source === 'shared' && file.sharedDocument) {
        if (!activeCollabScope) return;
        setPendingCollabDocument({
          documentId: file.sharedDocument.documentId,
          scopeKey: activeCollabScope.scopeKey,
          orgId: activeCollabScope.orgId,
          documentType: file.sharedDocument.documentType,
          analyticsSource: 'quick_open',
        });
        setWindowMode('collab');
        onClose();
        return;
      }
      if (file.type === 'directory') {
        onFolderSelect?.(file.path);
        revealFolder(file.path);
        onClose();
        return;
      }
      onFileSelect(file.path);
      onClose();
    },
    [activeCollabScope, onFileSelect, onFolderSelect, onClose, revealFolder, setPendingCollabDocument, setWindowMode],
  );

  // Keyboard navigation — only when this pane is active
  useEffect(() => {
    if (!isOpen || !isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIndex((i) => (i < displayFiles.length - 1 ? i + 1 : i));
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIndex((i) => (i > 0 ? i - 1 : i));
          break;
        case 'Enter':
          e.preventDefault();
          if (displayFiles[selectedIndex]) handleSelect(displayFiles[selectedIndex]);
          break;
        case 'Escape':
          e.preventDefault();
          onClose();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isActive, displayFiles, selectedIndex, handleSelect, onClose]);

  return (
    <div className="files-pane flex-1 overflow-y-auto">
      {displayFiles.length === 0 ? (
        <div className="p-10 text-center text-nim-faint">
          {isSearching
            ? 'Searching...'
            : sourceScope === 'shared'
              ? query ? 'No shared documents found' : 'No shared documents'
              : query ? 'No files found' : 'No recent files'}
        </div>
      ) : (
        <ul
          ref={listRef}
          className={`list-none m-0 p-0 ${mouseHasMoved ? '' : 'pointer-events-none'}`}
        >
          {displayFiles.map((file, index) => (
            <li
              key={`${file.path}-${index}`}
              data-testid={file.source === 'shared'
                ? `shared-file-quick-open-${file.sharedDocument?.documentId}`
                : undefined}
              className={`unified-quick-open-item relative group px-4 py-2.5 cursor-pointer border-l-[3px] transition-all duration-100 ${
                index === selectedIndex
                  ? 'selected bg-nim-selected border-l-nim-primary'
                  : 'border-transparent hover:bg-nim-hover'
              }`}
              onClick={() => handleSelect(file)}
              onMouseEnter={() => {
                if (mouseHasMoved) setSelectedIndex(index);
              }}
            >
              {onShowFileSessions && file.source === 'local' && file.type !== 'directory' && (
                <button
                  className={`absolute right-3 top-2.5 p-1 rounded border-none cursor-pointer bg-transparent text-nim-faint hover:text-[var(--nim-primary)] hover:bg-[var(--nim-accent-subtle)] ${
                    index === selectedIndex ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                  }`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const relativePath = file.path.startsWith(workspacePath)
                      ? file.path.slice(workspacePath.length + 1)
                      : file.path;
                    onShowFileSessions(relativePath);
                  }}
                  title="Show sessions that edited this file"
                >
                  <MaterialSymbol icon="history" size={16} />
                </button>
              )}
              <div className="text-sm font-medium flex items-center gap-2 text-nim">
                {file.source === 'shared' ? (
                  <MaterialSymbol
                    icon="groups"
                    size={16}
                    className="text-[var(--nim-primary)] shrink-0"
                  />
                ) : file.type === 'directory' && (
                  <MaterialSymbol icon="folder" size={16} className="text-nim-faint shrink-0" />
                )}
                {file.type === 'directory' ? file.name + '/' : file.name}
                {file.source === 'shared' && (
                  <span className="nim-badge-primary text-[10px]">Shared</span>
                )}
                {file.isRecent && !query && (
                  <span className="nim-badge-primary text-[10px]">Recent</span>
                )}
              </div>
              <div className="text-xs mt-0.5 overflow-hidden text-ellipsis whitespace-nowrap text-nim-faint">
                {file.source === 'shared'
                  ? getCollabParentPath(file.path) || 'Team'
                  : getRelativeDir(file.path, workspacePath)}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

// =============================================================================
// InFilesPane — content search (lazy, only runs when this tab is active)
// =============================================================================

interface InFilesPaneProps {
  isOpen: boolean;
  isActive: boolean;
  query: string;
  /** File-extension filter (e.g. ".ts"). Null means no filter. */
  extFilter: string | null;
  workspacePath: string;
  onFileSelect: (filePath: string) => void;
  onClose: () => void;
}

const InFilesPane: React.FC<InFilesPaneProps> = memo(({
  isOpen,
  isActive,
  query,
  extFilter,
  workspacePath,
  onFileSelect,
  onClose,
}) => {
  const [results, setResults] = useState<FileItem[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mouseHasMoved, setMouseHasMoved] = useState(false);
  const searchTimeoutRef = useRef<NodeJS.Timeout | undefined>(undefined);
  const listRef = useRef<HTMLUListElement>(null);
  const lastQueryRef = useRef<string>('');

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  // Run content search only when this pane is active AND the query changed
  // since the last run. This is the lazy bit: switching to In Files with a
  // stale query reruns at most once.
  useEffect(() => {
    if (!isOpen || !isActive) return;
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    if (!query.trim()) {
      setResults([]);
      lastQueryRef.current = '';
      return;
    }
    if (lastQueryRef.current === query) return;

    searchTimeoutRef.current = setTimeout(async () => {
      setIsSearching(true);
      lastQueryRef.current = query;
      try {
        const api = (window as any).electronAPI;
        if (!api?.searchWorkspaceFileContent) {
          setResults([]);
          return;
        }
        const contentResults = await api.searchWorkspaceFileContent(workspacePath, query);
        if (Array.isArray(contentResults)) {
          const processed: FileItem[] = contentResults.map((r: any) => ({
            source: 'local',
            path: r.path,
            name: getFileName(r.path),
            matches: r.matches || [],
            isContentMatch: true,
            isFileNameMatch: false,
          }));
          processed.sort((a, b) => (b.matches?.length || 0) - (a.matches?.length || 0));
          setResults(processed);

          try {
            const queryLength = query.length;
            const queryLengthCategory =
              queryLength > 20 ? 'long' : queryLength > 10 ? 'medium' : 'short';
            const c = processed.length;
            const resultCountBucket =
              c === 0
                ? '0'
                : c <= 10
                  ? '1-10'
                  : c <= 50
                    ? '11-50'
                    : c <= 100
                      ? '51-100'
                      : '100+';
            track('workspace_search_used', {
              resultCount: resultCountBucket,
              queryLength: queryLengthCategory,
              searchType: 'content',
            });
          } catch {
            /* ignore */
          }
        }
      } finally {
        setIsSearching(false);
      }
    }, 200);
    return () => {
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    };
  }, [isOpen, isActive, query, workspacePath]);

  // Reset cached lastQuery when modal closes
  useEffect(() => {
    if (!isOpen) {
      lastQueryRef.current = '';
      setResults([]);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onMove = () => setMouseHasMoved(true);
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [isOpen]);

  useEffect(() => {
    if (!listRef.current) return;
    const items = listRef.current.querySelectorAll('.unified-quick-open-item');
    const item = items[selectedIndex] as HTMLElement | undefined;
    item?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedIndex]);

  const handleSelect = useCallback(
    (file: FileItem) => {
      // Land on the match the user picked this result for, not the top of the
      // file. Armed before the open so the registry replays it once the tab's
      // editor mounts.
      const matchLine = file.matches?.[0]?.line;
      if (matchLine !== undefined) {
        revealEditorPosition(file.path, { line: matchLine });
      }
      onFileSelect(file.path);
      onClose();
    },
    [onFileSelect, onClose],
  );

  // Narrow to the active mask client-side. Cheaper than another ripgrep.
  // Same comma-separated glob syntax as the git extension.
  const maskPatterns = useMemo(
    () => (extFilter ? parseFileMask(extFilter) : []),
    [extFilter],
  );
  const displayResults = useMemo(() => {
    if (maskPatterns.length === 0) return results;
    return results.filter((f) => matchesFileMask(f.path, maskPatterns));
  }, [results, maskPatterns]);

  useEffect(() => {
    if (!isOpen || !isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIndex((i) => (i < displayResults.length - 1 ? i + 1 : i));
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIndex((i) => (i > 0 ? i - 1 : i));
          break;
        case 'Enter':
          e.preventDefault();
          if (displayResults[selectedIndex]) handleSelect(displayResults[selectedIndex]);
          break;
        case 'Escape':
          e.preventDefault();
          onClose();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isActive, displayResults, selectedIndex, handleSelect, onClose]);

  return (
    <div className="in-files-pane flex-1 overflow-y-auto">
      {displayResults.length === 0 ? (
        <div className="p-10 text-center text-nim-faint">
          {isSearching
            ? 'Searching file contents...'
            : query
              ? extFilter
                ? `No matches with ${extFilter}`
                : 'No matches'
              : 'Type to search file contents'}
        </div>
      ) : (
        <ul
          ref={listRef}
          className={`list-none m-0 p-0 ${mouseHasMoved ? '' : 'pointer-events-none'}`}
        >
          {displayResults.map((file, index) => (
            <li
              key={`${file.path}-${index}`}
              className={`unified-quick-open-item px-4 py-2.5 cursor-pointer border-l-[3px] transition-all duration-100 ${
                index === selectedIndex
                  ? 'selected bg-nim-selected border-l-nim-primary'
                  : 'border-transparent hover:bg-nim-hover'
              }`}
              onClick={() => handleSelect(file)}
              onMouseEnter={() => {
                if (mouseHasMoved) setSelectedIndex(index);
              }}
            >
              <div className="text-sm font-medium flex items-center gap-2 text-nim">
                {file.name}
                {file.matches && file.matches.length > 0 && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded text-white font-semibold uppercase bg-[var(--nim-accent-purple)]">
                    {file.matches.length} match{file.matches.length > 1 ? 'es' : ''}
                  </span>
                )}
              </div>
              <div className="text-xs mt-0.5 overflow-hidden text-ellipsis whitespace-nowrap text-nim-faint">
                {getRelativeDir(file.path, workspacePath)}
              </div>
              {file.matches && file.matches.length > 0 && (
                <div className="mt-2 pl-2 border-l-2 border-nim">
                  {file.matches.slice(0, 2).map((m, i) => (
                    <div
                      key={i}
                      className="text-xs leading-snug mb-1 block overflow-hidden text-ellipsis whitespace-nowrap text-nim-muted"
                    >
                      <span className="mr-2 font-medium text-nim-faint">Line {m.line}:</span>
                      <span>
                        {m.text.substring(0, m.start)}
                        <mark className="px-0.5 rounded font-semibold bg-[var(--nim-highlight-bg)] text-[var(--nim-highlight-text)]">
                          {m.text.substring(m.start, m.end)}
                        </mark>
                        {m.text.substring(m.end)}
                      </span>
                    </div>
                  ))}
                  {file.matches.length > 2 && (
                    <div className="text-[11px] italic mt-1 text-nim-faint">
                      ...and {file.matches.length - 2} more
                    </div>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

// =============================================================================
// SessionsPane
// =============================================================================

const SessionStatusIndicator = memo<{ sessionId: string }>(({ sessionId }) => {
  const isProcessing = useAtomValue(sessionOrChildProcessingAtom(sessionId));
  const hasPendingPrompt = useAtomValue(sessionPendingPromptAtom(sessionId));
  const hasUnread = useAtomValue(sessionUnreadAtom(sessionId));

  if (isProcessing) {
    return (
      <div className="flex items-center justify-center w-5 h-5 text-[var(--nim-primary)] opacity-80" title="Processing...">
        <MaterialSymbol icon="progress_activity" size={14} className="animate-spin" />
      </div>
    );
  }
  if (hasPendingPrompt) {
    return (
      <div className="flex items-center justify-center w-5 h-5 text-[var(--nim-warning)] animate-pulse" title="Waiting for your response">
        <MaterialSymbol icon="help" size={14} />
      </div>
    );
  }
  if (hasUnread) {
    return (
      <div className="flex items-center justify-center w-5 h-5 text-[var(--nim-primary)]" title="Unread response">
        <MaterialSymbol icon="circle" size={8} fill />
      </div>
    );
  }
  return null;
});

interface SessionsPaneProps {
  isOpen: boolean;
  isActive: boolean;
  query: string;
  setQuery: (q: string) => void;
  workspacePath: string;
  fileFilter: string | null;
  setFileFilter: (path: string | null) => void;
  contentSearchNonce: number;
  contentClearNonce: number;
  onContentStatusChange: (status: 'idle' | 'searching' | 'results') => void;
  onSessionSelect: (sessionId: string) => void;
  onClose: () => void;
}

const SessionsPane: React.FC<SessionsPaneProps> = memo(({
  isOpen,
  isActive,
  query,
  setQuery,
  workspacePath,
  fileFilter,
  setFileFilter,
  contentSearchNonce,
  contentClearNonce,
  onContentStatusChange,
  onSessionSelect,
  onClose,
}) => {
  const [allSessions, setAllSessions] = useState<SessionItem[]>([]);
  const [fileFilteredIds, setFileFilteredIds] = useState<string[] | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [typeaheadIndex, setTypeaheadIndex] = useState(0);
  const [mouseHasMoved, setMouseHasMoved] = useState(false);
  // Message-content search (Shift+Tab / button): null = title-filter mode,
  // an array = showing sessions whose message text matched the query.
  const [contentResults, setContentResults] = useState<SessionItem[] | null>(null);
  const [contentSearchedQuery, setContentSearchedQuery] = useState<string | null>(null);
  const [contentSearching, setContentSearching] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const searchDebounceRef = useRef<NodeJS.Timeout | undefined>(undefined);
  const visibleQuery = isActive ? query : '';

  // @ typeahead — only active when query starts with @ and no file is selected yet
  const isFileSearchMode = visibleQuery.startsWith('@') && !fileFilter;
  const fileSearchQuery = isFileSearchMode ? visibleQuery.slice(1) : '';
  const fileOptions = useAtomValue(fileMentionOptionsAtom(workspacePath));
  const searchFileMention = useSetAtom(searchFileMentionAtom);

  useEffect(() => {
    setSelectedIndex(0);
  }, [visibleQuery, fileFilter]);

  // Run a full-text search over message contents for the current query.
  const triggerContentSearch = useCallback(async () => {
    const q = visibleQuery.trim();
    if (!q || isFileSearchMode || fileFilter) return;
    setContentSearching(true);
    try {
      const result = await window.electronAPI.invoke('sessions:search', workspacePath, q, {
        includeArchived: false,
      });
      const sessions: SessionItem[] =
        result?.success && Array.isArray(result.sessions) ? result.sessions : [];
      setContentResults(sessions);
      setContentSearchedQuery(q);
      setSelectedIndex(0);
    } catch {
      setContentResults([]);
      setContentSearchedQuery(q);
    } finally {
      setContentSearching(false);
    }
  }, [visibleQuery, isFileSearchMode, fileFilter, workspacePath]);

  // Parent bumps contentSearchNonce on Shift+Tab; run the search via a ref so we
  // don't re-fire every time the query (and thus the callback identity) changes.
  const triggerRef = useRef(triggerContentSearch);
  triggerRef.current = triggerContentSearch;
  useEffect(() => {
    if (contentSearchNonce > 0) triggerRef.current();
  }, [contentSearchNonce]);

  // Parent bumps contentClearNonce to drop back to title-filter mode.
  useEffect(() => {
    if (contentClearNonce > 0) {
      setContentResults(null);
      setContentSearchedQuery(null);
      setSelectedIndex(0);
    }
  }, [contentClearNonce]);

  // Report content-search status up so the parent's in-input button can reflect it.
  useEffect(() => {
    onContentStatusChange(
      contentSearching ? 'searching' : contentResults !== null ? 'results' : 'idle',
    );
  }, [contentSearching, contentResults, onContentStatusChange]);

  // Drop back to title-filter mode when the query no longer matches what we
  // content-searched, or when @file filtering takes over.
  useEffect(() => {
    if (contentResults === null) return;
    const stale =
      visibleQuery.trim() !== contentSearchedQuery ||
      isFileSearchMode ||
      !!fileFilter ||
      !isActive;
    if (stale) {
      setContentResults(null);
      setContentSearchedQuery(null);
    }
  }, [visibleQuery, contentSearchedQuery, contentResults, isFileSearchMode, fileFilter, isActive]);

  // Load all sessions when opened
  useEffect(() => {
    if (!isOpen || !workspacePath) return;
    window.electronAPI
      .invoke('sessions:list', workspacePath, { includeArchived: false })
      .then((result: { success: boolean; sessions: SessionItem[] }) => {
        if (result.success && Array.isArray(result.sessions)) {
          setAllSessions(result.sessions);
        } else {
          setAllSessions([]);
        }
      })
      .catch(() => setAllSessions([]));
  }, [isOpen, workspacePath]);

  // File mention typeahead search (debounced) — only when in typeahead mode AND active
  useEffect(() => {
    if (!isOpen || !isActive || !isFileSearchMode) return;
    const controller = new AbortController();
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    searchDebounceRef.current = setTimeout(() => {
      searchFileMention({ workspacePath, query: fileSearchQuery, signal: controller.signal });
    }, 150);
    return () => {
      controller.abort();
      if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    };
  }, [isOpen, isActive, isFileSearchMode, fileSearchQuery, workspacePath, searchFileMention]);

  // When a file is selected, fetch session IDs that edited it
  useEffect(() => {
    if (!isOpen || !fileFilter) {
      setFileFilteredIds(null);
      return;
    }
    const absolutePath = fileFilter.startsWith('/')
      ? fileFilter
      : `${workspacePath}/${fileFilter}`;
    window.electronAPI
      .invoke('session-files:get-sessions-by-file', workspacePath, absolutePath, 'edited')
      .then((result: { success: boolean; sessionIds: string[] }) => {
        setFileFilteredIds(result.success ? result.sessionIds : []);
      })
      .catch(() => setFileFilteredIds([]));
  }, [isOpen, fileFilter, workspacePath]);

  const displaySessions = useMemo(() => {
    // File-filtered mode
    if (fileFilter && fileFilteredIds !== null) {
      return allSessions.filter((s) => fileFilteredIds.includes(s.id));
    }
    // Typeahead mode: don't filter sessions; they're hidden behind typeahead anyway
    if (isFileSearchMode) return allSessions;
    // Content-search mode: show sessions whose message text matched
    if (contentResults !== null) return contentResults;
    // Normal title search
    if (!visibleQuery.trim()) return allSessions;
    const q = visibleQuery.toLowerCase();
    return allSessions.filter((s) =>
      (s.title || 'New conversation').toLowerCase().includes(q),
    );
  }, [allSessions, visibleQuery, fileFilter, fileFilteredIds, isFileSearchMode, contentResults]);

  const handleFileTypeaheadSelect = useCallback(
    (option: TypeaheadOption) => {
      const filePath = (option.data as any)?.path || option.label;
      setFileFilter(filePath);
      setQuery('');
      setSelectedIndex(0);
    },
    [setFileFilter, setQuery],
  );

  useEffect(() => {
    if (!isOpen) return;
    const onMove = () => setMouseHasMoved(true);
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [isOpen]);

  useEffect(() => {
    if (!listRef.current) return;
    const items = listRef.current.querySelectorAll('.unified-quick-open-item');
    const item = items[selectedIndex] as HTMLElement | undefined;
    item?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedIndex]);

  const handleSelect = useCallback(
    (id: string) => {
      onSessionSelect(id);
      onClose();
    },
    [onSessionSelect, onClose],
  );

  // Keyboard: typeahead overrides arrows/enter when shown
  const showTypeahead = isFileSearchMode && fileOptions.length > 0;
  useEffect(() => {
    if (!isOpen || !isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (showTypeahead) {
        switch (e.key) {
          case 'ArrowDown':
            e.preventDefault();
            setTypeaheadIndex((i) => (i < fileOptions.length - 1 ? i + 1 : i));
            return;
          case 'ArrowUp':
            e.preventDefault();
            setTypeaheadIndex((i) => (i > 0 ? i - 1 : i));
            return;
          case 'Enter':
            e.preventDefault();
            if (fileOptions[typeaheadIndex]) {
              handleFileTypeaheadSelect(fileOptions[typeaheadIndex]);
            }
            return;
          case 'Escape':
            e.preventDefault();
            setQuery('');
            setFileFilter(null);
            return;
        }
      }
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIndex((i) => (i < displaySessions.length - 1 ? i + 1 : i));
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIndex((i) => (i > 0 ? i - 1 : i));
          break;
        case 'Enter':
          e.preventDefault();
          if (displaySessions[selectedIndex]) handleSelect(displaySessions[selectedIndex].id);
          break;
        case 'Escape':
          e.preventDefault();
          if (fileFilter) {
            setFileFilter(null);
            setQuery('');
          } else {
            onClose();
          }
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    isOpen,
    isActive,
    showTypeahead,
    fileOptions,
    typeaheadIndex,
    handleFileTypeaheadSelect,
    displaySessions,
    selectedIndex,
    handleSelect,
    onClose,
    fileFilter,
    setFileFilter,
    setQuery,
  ]);

  return (
    <div className="sessions-pane flex-1 flex flex-col overflow-hidden">
      {fileFilter && (
        <div className="flex items-center gap-2 px-4 py-1.5 text-xs text-nim-muted border-b border-nim bg-[var(--nim-accent-subtle)]">
          <span className="text-nim-faint">Filtered to sessions that edited:</span>
          <span
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[rgba(0,122,255,0.15)] text-[var(--nim-primary)] text-xs max-w-[60%]"
            title={fileFilter}
          >
            <MaterialSymbol icon="description" size={14} className="shrink-0" />
            <span className="overflow-hidden text-ellipsis whitespace-nowrap">{fileFilter}</span>
            <button
              className="shrink-0 flex items-center justify-center w-4 h-4 rounded-full border-none bg-transparent text-nim-faint hover:text-nim hover:bg-nim-tertiary cursor-pointer p-0"
              onClick={() => {
                setFileFilter(null);
                setQuery('');
              }}
              title="Clear file filter"
            >
              <MaterialSymbol icon="close" size={12} />
            </button>
          </span>
        </div>
      )}
      <div className="flex-1 overflow-y-auto">
        {showTypeahead ? (
          <ul className={`list-none m-0 p-0 ${mouseHasMoved ? '' : 'pointer-events-none'}`}>
            {fileOptions.length === 0 ? (
              <li className="py-6 px-4 text-center text-nim-faint text-sm">
                {fileSearchQuery ? 'No files found' : 'Type to search files...'}
              </li>
            ) : (
              fileOptions.slice(0, 20).map((option, index) => (
                <li
                  key={option.id}
                  className={`flex items-center gap-3 py-2 px-4 cursor-pointer transition-all duration-100 hover:bg-nim-hover ${
                    index === typeaheadIndex ? 'bg-[rgba(0,122,255,0.1)]' : ''
                  }`}
                  onClick={() => handleFileTypeaheadSelect(option)}
                  onMouseEnter={() => {
                    if (mouseHasMoved) setTypeaheadIndex(index);
                  }}
                >
                  <span className="shrink-0 flex items-center justify-center w-5 h-5 text-nim-muted">
                    {typeof option.icon === 'string' ? (
                      <MaterialSymbol icon={option.icon} size={16} />
                    ) : (
                      option.icon
                    )}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="text-sm text-nim block overflow-hidden text-ellipsis whitespace-nowrap">
                      {option.label}
                    </span>
                    {option.description && (
                      <span className="text-xs text-nim-faint block overflow-hidden text-ellipsis whitespace-nowrap">
                        {option.description}
                      </span>
                    )}
                  </span>
                </li>
              ))
            )}
          </ul>
        ) : displaySessions.length === 0 ? (
          <div className="p-10 text-center text-nim-faint">
            {fileFilter
              ? `No sessions edited ${fileFilter}`
              : query
                ? 'No sessions found'
                : 'No recent sessions'}
          </div>
        ) : (
          <ul
            ref={listRef}
            className={`list-none m-0 p-0 ${mouseHasMoved ? '' : 'pointer-events-none'}`}
          >
            {displaySessions.map((session, index) => (
              <li
                key={session.id}
                className={`unified-quick-open-item flex items-start gap-3 py-2.5 px-4 cursor-pointer border-l-[3px] transition-all duration-100 ${
                  index === selectedIndex
                    ? 'selected bg-nim-selected border-l-nim-primary'
                    : 'border-transparent hover:bg-nim-hover'
                }`}
                onClick={() => handleSelect(session.id)}
                onMouseEnter={() => {
                  if (mouseHasMoved) setSelectedIndex(index);
                }}
              >
                <div className="shrink-0 flex items-center justify-center pt-0.5 text-nim-muted">
                  <ProviderIcon provider={session.provider || 'claude'} size={16} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-nim flex items-center gap-2 overflow-hidden text-ellipsis whitespace-nowrap">
                    {session.title || 'New conversation'}
                    {session.parentSessionId && (
                      <span className="shrink-0 text-[10px] py-0.5 px-1.5 rounded font-semibold bg-[var(--nim-primary)] text-white">
                        In Workstream
                      </span>
                    )}
                    {session.worktreeId && (
                      <span className="shrink-0 text-[10px] py-0.5 px-1.5 rounded font-semibold bg-[var(--nim-success)] text-white">
                        Worktree
                      </span>
                    )}
                    {session.messageCount > 0 && (
                      <span className="shrink-0 text-[10px] py-0.5 px-1.5 rounded font-semibold bg-nim-faint text-white">
                        {session.messageCount} msg{session.messageCount !== 1 ? 's' : ''}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-nim-faint mt-0.5">
                    {getRelativeTimeString(session.updatedAt)}
                  </div>
                </div>
                <div className="shrink-0 flex items-center gap-1.5 ml-auto">
                  {session.uncommittedCount !== undefined && session.uncommittedCount > 0 && (
                    <span
                      className="shrink-0 text-[10px] py-0.5 px-1.5 rounded font-semibold bg-[rgba(245,158,11,0.15)] text-[var(--nim-warning)]"
                      title={`${session.uncommittedCount} uncommitted change${session.uncommittedCount !== 1 ? 's' : ''}`}
                    >
                      {session.uncommittedCount}
                    </span>
                  )}
                  <SessionStatusIndicator sessionId={session.id} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
});

// =============================================================================
// PromptsPane
// =============================================================================

interface PromptItem {
  id: string;
  sessionId: string;
  content: string;
  createdAt: number;
  sessionTitle: string;
  provider: string;
  parentSessionId?: string | null;
  promptActor?: 'human' | 'agent';
}

type PromptActorScope = 'all' | 'human' | 'agent';

const PROMPT_ACTOR_SCOPES: Array<{ id: PromptActorScope; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'human', label: 'Me' },
  { id: 'agent', label: 'Agents' },
];

interface PromptActorBubblesProps {
  scope: PromptActorScope;
  onChange: (scope: PromptActorScope) => void;
}

const PromptActorBubbles: React.FC<PromptActorBubblesProps> = memo(({
  scope,
  onChange,
}) => (
  <div
    className="prompt-actor-scopes shrink-0 flex items-center gap-1.5 px-3 py-2 border-b border-nim bg-nim-secondary"
    role="group"
    aria-label="Prompts from"
  >
    <span className="mr-1 text-xs text-nim-faint">Prompts from</span>
    {PROMPT_ACTOR_SCOPES.map((candidate) => {
      const active = candidate.id === scope;
      return (
        <button
          key={candidate.id}
          type="button"
          aria-pressed={active}
          className={`prompt-actor-scope px-2.5 py-1 text-xs font-medium rounded-full border cursor-pointer transition-colors duration-100 ${
            active
              ? 'bg-nim-primary border-[var(--nim-primary)] text-white'
              : 'bg-nim border-nim text-nim-muted hover:bg-nim-hover hover:text-nim'
          }`}
          onClick={() => onChange(active ? 'all' : candidate.id)}
          tabIndex={-1}
        >
          {candidate.label}
        </button>
      );
    })}
  </div>
));

const extractPromptText = (content: string): string => {
  try {
    const parsed = JSON.parse(content);
    if (parsed.prompt) return parsed.prompt;
  } catch {
    /* not JSON */
  }
  return content;
};

const truncatePrompt = (text: string, maxLength = 120): string => {
  const extracted = extractPromptText(text);
  return extracted.length <= maxLength ? extracted : extracted.substring(0, maxLength) + '...';
};

interface PromptsPaneProps {
  isOpen: boolean;
  isActive: boolean;
  query: string;
  actorScope: PromptActorScope;
  onActorScopeChange: (scope: PromptActorScope) => void;
  workspacePath: string;
  onPromptSelect: (sessionId: string, messageTimestamp?: number) => void;
  onClose: () => void;
}

const PromptsPane: React.FC<PromptsPaneProps> = memo(({
  isOpen,
  isActive,
  query,
  actorScope,
  onActorScopeChange,
  workspacePath,
  onPromptSelect,
  onClose,
}) => {
  const [allPrompts, setAllPrompts] = useState<PromptItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mouseHasMoved, setMouseHasMoved] = useState(false);
  const [copiedPromptId, setCopiedPromptId] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const copiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const visibleQuery = isActive ? query : '';

  useEffect(() => {
    setSelectedIndex(0);
  }, [visibleQuery, actorScope]);

  // Reset list synchronously before paint so the empty state doesn't flash
  // "No recent prompts" while the IPC call is in flight.
  useLayoutEffect(() => {
    if (isOpen && workspacePath) {
      setAllPrompts([]);
      setIsLoading(true);
    }
  }, [isOpen, workspacePath]);

  useEffect(() => {
    if (!isOpen || !workspacePath) return;
    window.electronAPI.ai
      .listUserPrompts(workspacePath)
      .then((result: { success: boolean; prompts: PromptItem[] }) => {
        if (result.success) setAllPrompts(result.prompts);
      })
      .catch(() => {
        /* leave empty */
      })
      .finally(() => setIsLoading(false));
  }, [isOpen, workspacePath]);

  const displayPrompts = useMemo(() => {
    const q = visibleQuery.trim().toLowerCase();
    return allPrompts.filter((prompt) => {
      if (actorScope !== 'all' && prompt.promptActor !== actorScope) return false;
      return !q || extractPromptText(prompt.content).toLowerCase().includes(q);
    });
  }, [visibleQuery, actorScope, allPrompts]);

  useEffect(() => {
    if (!isOpen) return;
    const onMove = () => setMouseHasMoved(true);
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [isOpen]);

  useEffect(() => {
    if (!listRef.current) return;
    const items = listRef.current.querySelectorAll('.unified-quick-open-item');
    const item = items[selectedIndex] as HTMLElement | undefined;
    item?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedIndex]);

  const handleSelect = useCallback(
    (p: PromptItem) => {
      onPromptSelect(p.sessionId, p.createdAt);
      onClose();
    },
    [onPromptSelect, onClose],
  );

  const handleCopy = useCallback((p: PromptItem) => {
    const text = extractPromptText(p.content);
    void navigator.clipboard.writeText(text);
    setCopiedPromptId(p.id);
    if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
    copiedTimeoutRef.current = setTimeout(() => {
      setCopiedPromptId(null);
      copiedTimeoutRef.current = null;
    }, 1200);
  }, []);

  useEffect(() => {
    if (!isOpen && copiedTimeoutRef.current) {
      clearTimeout(copiedTimeoutRef.current);
      copiedTimeoutRef.current = null;
      setCopiedPromptId(null);
    }
    return () => {
      if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        const p = displayPrompts[selectedIndex];
        if (p) handleCopy(p);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIndex((i) => (i < displayPrompts.length - 1 ? i + 1 : i));
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIndex((i) => (i > 0 ? i - 1 : i));
          break;
        case 'Enter':
          e.preventDefault();
          if (displayPrompts[selectedIndex]) handleSelect(displayPrompts[selectedIndex]);
          break;
        case 'Escape':
          e.preventDefault();
          onClose();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isActive, displayPrompts, selectedIndex, handleSelect, handleCopy, onClose]);

  return (
    <div className="prompts-pane flex-1 min-h-0 flex flex-col">
      <PromptActorBubbles scope={actorScope} onChange={onActorScopeChange} />
      <div className="relative flex-1 overflow-y-auto">
        {copiedPromptId && (
          <div
            className="absolute top-2 left-1/2 -translate-x-1/2 z-10 py-1 px-3 rounded-full text-[11px] font-medium bg-[var(--nim-success)] text-white shadow"
            data-testid="prompt-quick-open-copied-toast"
          >
            Copied to clipboard
          </div>
        )}
        {displayPrompts.length === 0 ? (
          <div className="p-10 text-center text-nim-faint">
            {isLoading
              ? 'Loading...'
              : query || actorScope !== 'all'
                ? 'No prompts found'
                : 'No recent prompts'}
          </div>
        ) : (
          <ul
            ref={listRef}
            className={`list-none m-0 p-0 ${mouseHasMoved ? '' : 'pointer-events-none'}`}
          >
            {displayPrompts.map((prompt, index) => (
            <li
              key={prompt.id}
              className={`unified-quick-open-item py-3 px-4 cursor-pointer border-l-[3px] flex items-start gap-3 transition-all duration-100 ${
                index === selectedIndex
                  ? 'selected bg-nim-selected border-l-nim-primary'
                  : 'border-transparent hover:bg-nim-hover'
              }`}
              onClick={() => handleSelect(prompt)}
              onMouseEnter={() => {
                if (mouseHasMoved) setSelectedIndex(index);
              }}
            >
              <div className="flex-1 min-w-0">
                <div className="text-sm text-nim leading-snug mb-1 overflow-hidden text-ellipsis line-clamp-2">
                  {truncatePrompt(prompt.content)}
                </div>
                <div className="text-xs text-nim-faint flex items-center gap-2">
                  <span className="flex items-center gap-1.5 overflow-hidden text-ellipsis whitespace-nowrap">
                    <span className="shrink-0 inline-flex items-center justify-center text-nim-muted">
                      <ProviderIcon provider={prompt.provider || 'claude'} size={12} />
                    </span>
                    {prompt.sessionTitle}
                    {prompt.parentSessionId && (
                      <span className="shrink-0 text-[10px] py-0.5 px-1.5 bg-[var(--nim-primary)] text-white rounded font-semibold">
                        In Workstream
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 ml-auto">{getRelativeTimeString(prompt.createdAt)}</span>
                </div>
              </div>
            </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
});

// =============================================================================
// ProjectsPane
// =============================================================================

interface ProjectItem {
  path: string;
  name: string;
  lastOpened?: number;
  isOpen: boolean;
  isCurrent: boolean;
}

/**
 * A Projects-pane row. The attach action shares the list so one arrow-key model
 * covers both, rather than a separate focus trap for a single button.
 */
type ProjectsPaneRow =
  | { kind: 'attach' }
  | { kind: 'open-folder' }
  | { kind: 'project'; project: ProjectItem };

/** Query words that surface the attach action. */
const ATTACH_FOLDER_KEYWORDS = ['attach', 'folder', 'workspace', 'add'];

/** Query words that surface the open-folder action. */
const OPEN_FOLDER_KEYWORDS = ['open', 'folder', 'project', 'directory', 'browse'];

interface RecentWorkspaceItem {
  path: string;
  name?: string;
  timestamp?: number;
  lastOpened?: number;
}

interface ProjectsPaneProps {
  isOpen: boolean;
  isActive: boolean;
  query: string;
  currentWorkspacePath: string | null;
  onClose: () => void;
}

const ProjectsPane: React.FC<ProjectsPaneProps> = memo(({
  isOpen,
  isActive,
  query,
  currentWorkspacePath,
  onClose,
}) => {
  const jotaiStore = useStore();
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mouseHasMoved, setMouseHasMoved] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const visibleQuery = isActive ? query : '';

  useEffect(() => {
    setSelectedIndex(0);
  }, [visibleQuery]);

  useEffect(() => {
    if (!isOpen) return;
    (async () => {
      const [recentWorkspaces, openPaths] = await Promise.all([
        window.electronAPI.invoke('get-recent-workspaces') as Promise<RecentWorkspaceItem[]>,
        window.electronAPI.workspaceManager.getOpenWorkspaces(),
      ]);
      const openSet = new Set(openPaths);
      const items: ProjectItem[] = recentWorkspaces.map((ws) => ({
        path: ws.path,
        name: ws.name || ws.path.split('/').pop() || ws.path,
        lastOpened: ws.lastOpened || ws.timestamp,
        isOpen: openSet.has(ws.path),
        isCurrent: ws.path === currentWorkspacePath,
      }));
      items.sort((a, b) => {
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
        if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
        return (b.lastOpened || 0) - (a.lastOpened || 0);
      });
      setProjects(items);
    })();
  }, [isOpen, currentWorkspacePath]);

  const displayProjects = useMemo(() => {
    if (!visibleQuery.trim()) return projects;
    const q = visibleQuery.toLowerCase();
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q),
    );
  }, [visibleQuery, projects]);

  /**
   * Rows the pane navigates. "Attach Folder to Workspace..." leads, because it
   * acts on the project you already have open rather than switching away from
   * it -- the same reason it sits under File rather than under Open Recent.
   * "Open Folder as Project..." follows, for a project not in the recents.
   */
  const rows = useMemo<ProjectsPaneRow[]>(() => {
    const projectRows = displayProjects.map<ProjectsPaneRow>((project) => ({
      kind: 'project',
      project,
    }));
    const q = visibleQuery.trim().toLowerCase();
    const matches = (keywords: string[]) => !q || keywords.some((word) => word.includes(q));
    const actions: ProjectsPaneRow[] = [];
    if (currentWorkspacePath && matches(ATTACH_FOLDER_KEYWORDS)) actions.push({ kind: 'attach' });
    if (matches(OPEN_FOLDER_KEYWORDS)) actions.push({ kind: 'open-folder' });
    return [...actions, ...projectRows];
  }, [displayProjects, currentWorkspacePath, visibleQuery]);

  useEffect(() => {
    if (!isOpen) return;
    const onMove = () => setMouseHasMoved(true);
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [isOpen]);

  useEffect(() => {
    if (!listRef.current) return;
    const items = listRef.current.querySelectorAll('.unified-quick-open-item');
    const item = items[selectedIndex] as HTMLElement | undefined;
    item?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedIndex]);

  const handleSelect = useCallback(
    async (row: ProjectsPaneRow) => {
      onClose();
      if (row.kind === 'attach') {
        if (!currentWorkspacePath) return;
        const outcome = await attachWorkspaceFolderWithPicker(currentWorkspacePath);
        if (!outcome.success && outcome.error) {
          console.error('[ProjectsPane] Attach folder failed:', outcome.error);
        }
        return;
      }
      const result = row.kind === 'open-folder'
        ? await openFolderAsProject(jotaiStore)
        : await switchToProject(jotaiStore, row.project.path, row.project.isOpen);
      if (result === 'at-cap') {
        errorNotificationService.showWarning(PROJECT_LIMIT_WARNING.title, PROJECT_LIMIT_WARNING.message);
      }
    },
    [onClose, currentWorkspacePath, jotaiStore],
  );

  useEffect(() => {
    if (!isOpen || !isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIndex((i) => (i < rows.length - 1 ? i + 1 : i));
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIndex((i) => (i > 0 ? i - 1 : i));
          break;
        case 'Enter':
          e.preventDefault();
          if (rows[selectedIndex]) handleSelect(rows[selectedIndex]);
          break;
        case 'Escape':
          e.preventDefault();
          onClose();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isActive, rows, selectedIndex, handleSelect, onClose]);

  return (
    <div className="projects-pane flex-1 overflow-y-auto">
      {rows.length === 0 ? (
        <div className="p-10 text-center text-nim-faint">
          {query ? 'No projects found' : 'No recent projects'}
        </div>
      ) : (
        <ul
          ref={listRef}
          className={`list-none m-0 p-0 ${mouseHasMoved ? '' : 'pointer-events-none'}`}
        >
          {rows.map((row, index) => row.kind !== 'project' ? (
            <ProjectsActionRow
              key={row.kind}
              {...PROJECTS_PANE_ACTIONS[row.kind]}
              isSelected={index === selectedIndex}
              onSelect={() => handleSelect(row)}
              onHover={() => {
                if (mouseHasMoved) setSelectedIndex(index);
              }}
            />
          ) : (
            <ProjectRow
              key={row.project.path}
              project={row.project}
              isSelected={index === selectedIndex}
              onSelect={() => handleSelect(row)}
              onHover={() => {
                if (mouseHasMoved) setSelectedIndex(index);
              }}
            />
          ))}
        </ul>
      )}
    </div>
  );
});

const PROJECTS_PANE_ACTIONS = {
  attach: {
    className: 'projects-pane-attach',
    icon: 'create_new_folder',
    title: 'Attach Folder to Workspace...',
    subtitle: 'Browse it here and let agents read it, without leaving this project',
  },
  'open-folder': {
    className: 'projects-pane-open-folder',
    icon: 'folder_open',
    title: 'Open Folder as Project...',
    subtitle: 'Choose a folder to open as its own project',
  },
} as const;

/** An action row (attach, open folder) leading the Projects pane. */
const ProjectsActionRow: React.FC<{
  className: string;
  icon: string;
  title: string;
  subtitle: string;
  isSelected: boolean;
  onSelect: () => void;
  onHover: () => void;
}> = memo(({ className, icon, title, subtitle, isSelected, onSelect, onHover }) => (
  <li
    className={`unified-quick-open-item ${className} flex items-center gap-3 py-2.5 px-4 cursor-pointer border-l-[3px] transition-all duration-100 ${
      isSelected
        ? 'selected bg-nim-selected border-l-nim-primary'
        : 'border-transparent hover:bg-nim-hover'
    }`}
    onClick={onSelect}
    onMouseEnter={onHover}
  >
    <div className="shrink-0 flex items-center justify-center w-5 h-5 text-nim-muted">
      <MaterialSymbol icon={icon} size={16} />
    </div>
    <div className="flex-1 min-w-0">
      <div className="text-sm font-medium text-nim overflow-hidden text-ellipsis whitespace-nowrap">
        {title}
      </div>
      <div className="text-xs text-nim-faint mt-0.5 overflow-hidden text-ellipsis whitespace-nowrap">
        {subtitle}
      </div>
    </div>
  </li>
));

/** One recent-project row in the Projects pane. */
const ProjectRow: React.FC<{
  project: ProjectItem;
  isSelected: boolean;
  onSelect: () => void;
  onHover: () => void;
}> = memo(({ project, isSelected, onSelect, onHover }) => {
  return (
    <li
      className={`unified-quick-open-item flex items-center gap-3 py-2.5 px-4 cursor-pointer border-l-[3px] transition-all duration-100 ${
        isSelected
          ? 'selected bg-nim-selected border-l-nim-primary'
          : 'border-transparent hover:bg-nim-hover'
      }`}
      onClick={onSelect}
      onMouseEnter={onHover}
    >
      <div className="shrink-0 flex items-center justify-center w-5 h-5 text-nim-muted">
        <MaterialSymbol icon="folder" size={16} fill={project.isOpen} />
      </div>
      <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-nim flex items-center gap-2 overflow-hidden text-ellipsis whitespace-nowrap">
                  {project.name}
                  {project.isCurrent && (
                    <span className="shrink-0 text-[10px] py-0.5 px-1.5 rounded font-semibold bg-[var(--nim-primary)] text-white">
                      Current
                    </span>
                  )}
                  {project.isOpen && !project.isCurrent && (
                    <span className="shrink-0 text-[10px] py-0.5 px-1.5 rounded font-semibold bg-[var(--nim-success)] text-white">
                      Open
                    </span>
                  )}
                </div>
        <div className="text-xs text-nim-faint mt-0.5 overflow-hidden text-ellipsis whitespace-nowrap direction-rtl text-left">
          {project.path}
        </div>
      </div>
    </li>
  );
});

// =============================================================================
// Memory search — global semantic search plus merged rich Tracker results
// =============================================================================

const MemoryScopeBubbles: React.FC<{
  scope: SemanticSearchScope;
  onChange: (scope: SemanticSearchScope) => void;
}> = memo(({ scope, onChange }) => (
  <ScopeBubbles
    rootClassName="memory-search-scopes"
    itemClassName="memory-search-scope"
    label="Search in"
    scopes={SEMANTIC_SEARCH_SCOPES}
    scope={scope}
    defaultScope="all"
    onChange={onChange}
  />
));

interface SearchPaneProps {
  isOpen: boolean;
  isActive: boolean;
  query: string;
  scope: SemanticSearchScope;
  workspacePath: string;
  onTrackerSelect: (trackerId: string) => void;
  onFileSelect: (filePath: string) => void;
  onSessionSelect: (sessionId: string) => void;
  onClose: () => void;
}

function refTypeLabel(result: SemanticSearchResult): string {
  switch (result.refType) {
    case 'tracker':
      return 'Tracker';
    case 'session':
      return 'Session';
    case 'doc-file':
      return 'Document';
    default:
      return result.sourceClass || result.refType;
  }
}

function refTypeIcon(result: QuickOpenSearchResult): string {
  switch (result.refType) {
    case 'tracker':
      // Semantic hits carry no type, so they keep the generic tracker glyph.
      return result.trackerType ? getTypeIcon(result.trackerType) : 'label';
    case 'session':
      return 'forum';
    case 'doc-file':
      return 'description';
    default:
      return 'search';
  }
}

const SearchPane: React.FC<SearchPaneProps> = memo(({
  isOpen,
  isActive,
  query,
  scope,
  workspacePath,
  onTrackerSelect,
  onFileSelect,
  onSessionSelect,
  onClose,
}) => {
  const [semanticResults, setSemanticResults] = useState<SemanticSearchResult[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mouseHasMoved, setMouseHasMoved] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  // Guards against out-of-order responses clobbering a newer query's results.
  const latestReq = useRef(0);
  const visibleQuery = isActive ? query : '';
  // Tracker list backing exact issue-key lookup. Loaded lazily the first time
  // the user types something key-shaped — the list is large and most Memory
  // queries never need it.
  const [keyLookupItems, setKeyLookupItems] = useState<TrackerItem[] | null>(null);
  const keyLookupRequested = useRef(false);
  // Only the merged "all" scope reaches trackers here; the dedicated Trackers
  // scope renders TrackersPane, which already matches on issue key.
  const issueKeyQuery =
    scope === 'all' && parseIssueKeyQuery(visibleQuery) ? visibleQuery : '';
  const scopeSpec =
    SEMANTIC_SEARCH_SCOPES.find((candidate) => candidate.id === scope) ??
    SEMANTIC_SEARCH_SCOPES[0];

  useEffect(() => {
    setSelectedIndex(0);
  }, [visibleQuery, scope]);

  useEffect(() => {
    setSemanticResults([]);
  }, [scope]);

  // Debounced query → engine. Embedding the query is per-submit, not per
  // keystroke, so a short debounce keeps the dialog responsive.
  useEffect(() => {
    if (!isOpen || !isActive) return;
    const q = visibleQuery.trim();
    if (!q) {
      setSemanticResults([]);
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    const reqId = ++latestReq.current;
    const timer = setTimeout(() => {
      window.electronAPI.semanticSearch
        .query(workspacePath, q, 25, scopeSpec.sourceClasses)
        .then((res) => {
          if (reqId === latestReq.current) {
            setSemanticResults(Array.isArray(res) ? res : []);
          }
        })
        .catch(() => {
          if (reqId === latestReq.current) setSemanticResults([]);
        })
        .finally(() => {
          if (reqId === latestReq.current) setIsLoading(false);
        });
    }, 200);
    return () => clearTimeout(timer);
  }, [isOpen, isActive, visibleQuery, workspacePath, scopeSpec]);

  // Fetch the tracker list once, on the first key-shaped query.
  useEffect(() => {
    if (!issueKeyQuery || keyLookupRequested.current) return;
    keyLookupRequested.current = true;
    window.electronAPI
      .invoke('document-service:tracker-items-list', workspacePath)
      .then((result: TrackerItem[] | null) => {
        setKeyLookupItems(Array.isArray(result) ? result : []);
      })
      .catch(() => setKeyLookupItems([]));
  }, [issueKeyQuery, workspacePath]);

  // Exact issue-key hits are pinned above the semantic ranking.
  const results = useMemo(
    () =>
      mergeIssueKeyMatches(
        issueKeyQuery && keyLookupItems
          ? findTrackersByIssueKey(issueKeyQuery, keyLookupItems)
          : [],
        semanticResults,
      ),
    [issueKeyQuery, keyLookupItems, semanticResults],
  );

  useEffect(() => {
    if (!isOpen) return;
    const onMove = () => setMouseHasMoved(true);
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [isOpen]);

  useEffect(() => {
    if (!listRef.current) return;
    const els = listRef.current.querySelectorAll('.unified-quick-open-item');
    const el = els[selectedIndex] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedIndex]);

  const handleSelect = useCallback(
    (result: SemanticSearchResult) => {
      if (result.refType === 'tracker') {
        onTrackerSelect(result.refId);
      } else if (result.refType === 'session') {
        onSessionSelect(result.refId);
      } else {
        // doc-file: refId is the engine's workspace-relative POSIX path, but the
        // file opener needs an absolute path — resolve it against workspacePath.
        const rel = result.refId;
        const isAbsolute = rel.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rel);
        const abs = isAbsolute
          ? rel
          : `${workspacePath.replace(/[\\/]+$/, '')}/${rel.replace(/^[\\/]+/, '')}`;
        onFileSelect(abs);
      }
      onClose();
    },
    [onTrackerSelect, onSessionSelect, onFileSelect, onClose, workspacePath],
  );

  useEffect(() => {
    if (!isOpen || !isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIndex((i) => (i < results.length - 1 ? i + 1 : i));
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIndex((i) => (i > 0 ? i - 1 : i));
          break;
        case 'Enter':
          e.preventDefault();
          if (results[selectedIndex]) handleSelect(results[selectedIndex]);
          break;
        case 'Escape':
          e.preventDefault();
          onClose();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isActive, results, selectedIndex, handleSelect, onClose]);

  const hasQuery = !!visibleQuery.trim();
  const emptySearchLabel =
    scope === 'all'
      ? 'trackers, documents, and sessions'
      : scope === 'docs'
        ? 'indexed documents'
        : scope;

  return (
    <div className="search-pane flex-1 overflow-y-auto">
      {results.length === 0 ? (
        <div className="p-10 text-center text-nim-faint">
          {!hasQuery
            ? `Search ${emptySearchLabel} by meaning`
            : isLoading
              ? 'Searching...'
              : `No semantic matches in ${emptySearchLabel}`}
        </div>
      ) : (
        <ul
          ref={listRef}
          className={`list-none m-0 p-0 ${mouseHasMoved ? '' : 'pointer-events-none'}`}
        >
          {results.map((result, index) => (
            <li
              key={`${result.refType}:${result.refId}`}
              className={`unified-quick-open-item flex items-start gap-3 py-2.5 px-4 cursor-pointer border-l-[3px] transition-all duration-100 ${
                index === selectedIndex
                  ? 'selected bg-nim-selected border-l-nim-primary'
                  : 'border-transparent hover:bg-nim-hover'
              }`}
              onClick={() => handleSelect(result)}
              onMouseEnter={() => {
                if (mouseHasMoved) setSelectedIndex(index);
              }}
            >
              <div className="shrink-0 mt-0.5 text-nim-muted">
                <MaterialSymbol icon={refTypeIcon(result)} size={16} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-nim flex items-center gap-2 overflow-hidden text-ellipsis whitespace-nowrap">
                  <span className="shrink-0 text-[10px] uppercase tracking-wide py-0.5 px-1.5 rounded bg-nim-secondary text-nim-faint">
                    {refTypeLabel(result)}
                  </span>
                  <span className="truncate">
                    {result.title || result.sourcePath || result.refId}
                  </span>
                </div>
                {result.snippet && (
                  <div className="text-xs text-nim-faint mt-0.5 truncate">{result.snippet}</div>
                )}
              </div>
              {result.signals?.dense && (
                <div
                  className="shrink-0 mt-0.5 text-nim-faint"
                  title="Semantic match"
                >
                  <MaterialSymbol icon="auto_awesome" size={13} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

// =============================================================================
// TrackersPane — list / search tracker items, filter by type
// =============================================================================

interface TrackersPaneProps {
  isOpen: boolean;
  isActive: boolean;
  query: string;
  /** Tracker type filter (e.g. "bug"). Null means show all types. */
  typeFilter: string | null;
  workspacePath: string;
  /** Merge ranked semantic tracker hits after exact title/key matches. */
  includeSemantic?: boolean;
  onTrackerSelect: (trackerId: string) => void;
  onClose: () => void;
}

const TrackersPane: React.FC<TrackersPaneProps> = memo(({
  isOpen,
  isActive,
  query,
  typeFilter,
  workspacePath,
  includeSemantic = false,
  onTrackerSelect,
  onClose,
}) => {
  const [items, setItems] = useState<TrackerItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [semanticResultIds, setSemanticResultIds] = useState<string[]>([]);
  const [isSemanticSearching, setIsSemanticSearching] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mouseHasMoved, setMouseHasMoved] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const latestSemanticReq = useRef(0);
  const visibleQuery = isActive ? query : '';

  useEffect(() => {
    setSelectedIndex(0);
  }, [visibleQuery, typeFilter]);

  // Load all trackers when the dialog opens. The list-items IPC is fast
  // enough that we can do it eagerly; switching between types is in-memory.
  useEffect(() => {
    if (!isOpen) return;
    setIsLoading(true);
    window.electronAPI
      .invoke('document-service:tracker-items-list', workspacePath)
      .then((result: TrackerItem[] | null) => {
        setItems(Array.isArray(result) ? result : []);
      })
      .catch(() => setItems([]))
      .finally(() => setIsLoading(false));
  }, [isOpen, workspacePath]);

  // The merged Memory Tracker scope keeps exact issue-key/title lookup first,
  // then appends semantic tracker hits in engine rank order.
  useEffect(() => {
    const reqId = ++latestSemanticReq.current;
    const q = visibleQuery.trim();
    if (!isOpen || !isActive || !includeSemantic || !q) {
      setSemanticResultIds([]);
      setIsSemanticSearching(false);
      return;
    }

    setIsSemanticSearching(true);
    const timer = setTimeout(() => {
      window.electronAPI.semanticSearch
        .query(workspacePath, q, 25, ['trackers'])
        .then((results) => {
          if (reqId !== latestSemanticReq.current) return;
          setSemanticResultIds(
            results
              .filter((result) => result.refType === 'tracker')
              .map((result) => result.refId),
          );
        })
        .catch(() => {
          if (reqId === latestSemanticReq.current) setSemanticResultIds([]);
        })
        .finally(() => {
          if (reqId === latestSemanticReq.current) setIsSemanticSearching(false);
        });
    }, 200);

    return () => clearTimeout(timer);
  }, [includeSemantic, isActive, isOpen, visibleQuery, workspacePath]);

  // Hide archived items; apply type and exact-text filters in-memory, then
  // append any additional semantic matches without duplicating exact hits.
  const displayItems = useMemo(() => {
    let pool = items.filter((it) => !it.archived);
    if (typeFilter) {
      pool = pool.filter(
        (it) => it.type === typeFilter || (it.typeTags ?? []).includes(typeFilter),
      );
    }
    const byRecency = (a: TrackerItem, b: TrackerItem) => {
      const ta = a.updated ? Date.parse(a.updated) : 0;
      const tb = b.updated ? Date.parse(b.updated) : 0;
      return tb - ta;
    };
    if (!visibleQuery.trim()) return pool.sort(byRecency).slice(0, 200);

    const q = visibleQuery.toLowerCase();
    const exactItems = pool
      .filter((it) => matchesTrackerText(it, q))
      .sort(byRecency);
    if (!includeSemantic) return exactItems.slice(0, 200);

    const exactIds = new Set(exactItems.map((item) => item.id));
    const semanticRank = new Map(
      semanticResultIds.map((id, index) => [id, index]),
    );
    const semanticItems = pool
      .filter((item) => semanticRank.has(item.id) && !exactIds.has(item.id))
      .sort(
        (a, b) =>
          (semanticRank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (semanticRank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      );
    return [...exactItems, ...semanticItems].slice(0, 200);
  }, [includeSemantic, items, semanticResultIds, visibleQuery, typeFilter]);

  useEffect(() => {
    if (!isOpen) return;
    const onMove = () => setMouseHasMoved(true);
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [isOpen]);

  useEffect(() => {
    if (!listRef.current) return;
    const els = listRef.current.querySelectorAll('.unified-quick-open-item');
    const el = els[selectedIndex] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedIndex]);

  const handleSelect = useCallback(
    (it: TrackerItem) => {
      onTrackerSelect(it.id);
      onClose();
    },
    [onTrackerSelect, onClose],
  );

  useEffect(() => {
    if (!isOpen || !isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIndex((i) => (i < displayItems.length - 1 ? i + 1 : i));
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIndex((i) => (i > 0 ? i - 1 : i));
          break;
        case 'Enter':
          e.preventDefault();
          if (displayItems[selectedIndex]) handleSelect(displayItems[selectedIndex]);
          break;
        case 'Escape':
          e.preventDefault();
          onClose();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, isActive, displayItems, selectedIndex, handleSelect, onClose]);

  return (
    <div className="trackers-pane flex-1 overflow-y-auto">
      {displayItems.length === 0 ? (
        <div className="p-10 text-center text-nim-faint">
          {isLoading
            ? 'Loading trackers...'
            : isSemanticSearching
              ? 'Searching trackers...'
            : query || typeFilter
              ? 'No matching trackers'
              : 'No trackers yet'}
        </div>
      ) : (
        <ul
          ref={listRef}
          className={`list-none m-0 p-0 ${mouseHasMoved ? '' : 'pointer-events-none'}`}
        >
          {displayItems.map((it, index) => (
            <li
              key={it.id}
              className={`unified-quick-open-item flex items-start gap-3 py-2.5 px-4 cursor-pointer border-l-[3px] transition-all duration-100 ${
                index === selectedIndex
                  ? 'selected bg-nim-selected border-l-nim-primary'
                  : 'border-transparent hover:bg-nim-hover'
              }`}
              onClick={() => handleSelect(it)}
              onMouseEnter={() => {
                if (mouseHasMoved) setSelectedIndex(index);
              }}
            >
              <div className="shrink-0 mt-0.5 text-nim-muted">
                <MaterialSymbol icon={getTypeIcon(it.type)} size={16} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-nim flex items-center gap-2 overflow-hidden text-ellipsis whitespace-nowrap">
                  {it.issueKey && (
                    <span className="shrink-0 text-[10px] font-mono py-0.5 px-1.5 rounded bg-nim-secondary text-nim-faint">
                      {it.issueKey}
                    </span>
                  )}
                  <span className="truncate">{it.title || it.id}</span>
                </div>
                <div className="text-xs text-nim-faint mt-0.5 flex items-center gap-2">
                  <span
                    className="inline-flex items-center gap-1"
                    style={{ color: TRACKER_STATUS_COLOR[it.status] ?? 'var(--nim-text-faint)' }}
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-current" />
                    {it.status}
                  </span>
                  <span className="text-nim-faint">·</span>
                  <span className="capitalize">{it.type}</span>
                  {it.priority && (
                    <>
                      <span className="text-nim-faint">·</span>
                      <span>{it.priority}</span>
                    </>
                  )}
                  {it.updated && (
                    <>
                      <span className="text-nim-faint">·</span>
                      <span>{getRelativeTimeString(Date.parse(it.updated))}</span>
                    </>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
