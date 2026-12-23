/**
 * The Commands tab of Quick Open: actions, settings and a few workspace
 * matches in one list. Mounted only while its tab is active.
 *
 * A setting with a fixed set of values opens a picker in place of the results.
 * The shell owns the picker's identity because its search field shows it.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { sessionLaunchPopupRequestAtom } from '../../../store/atoms/appCommands';
import { sessionLaunchDraftAtom } from '../../../store/atoms/sessionLaunchPopup';
import { errorNotificationService } from '../../../services/ErrorNotificationService';
import type { FocusSnapshot } from './focusSnapshot';
import { rankPaletteEntries } from './rankPaletteEntries';
import type { PaletteEntry, PaletteSource } from './types';
import { useCommandEntries } from './useCommandEntries';
import { useRecentCommands } from './useRecentCommands';
import { useWorkspaceMatches } from './useWorkspaceMatches';

const isMac = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');
const OPEN_SETTINGS_KEY = isMac ? '⌥⏎' : 'Alt+Enter';

const LIMIT: Record<PaletteSource, number> = { settings: 6, actions: 8, trackers: 3, sessions: 4, files: 4 };
/** With a leading `>` the list holds nothing else, so it can be longer. */
const NARROWED_LIMIT = 100;
/** Below this, every match is a guess, so asking an agent is offered as well. */
const CONFIDENT_SCORE = 40;

const SUGGESTED = ['action:new-worktree', 'action:change-theme', 'menu:File > Launch New Session...'];
const SUGGESTED_FOR_SELECTION = ['menu:Edit > Copy', 'menu:Edit > Copy as Markdown'];

interface Group {
  key: string;
  label: string;
  entries: PaletteEntry[];
  showAll?: { label: string; onClick: () => void };
}

export interface CommandsPaneProps {
  query: string;
  setQuery: (query: string) => void;
  /** Id of the entry whose values are being chosen, or null for results. */
  pickerEntryId: string | null;
  onOpenPicker: (entryId: string, title: string) => void;
  onClosePicker: () => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
  focus: FocusSnapshot | null;
  workspacePath: string;
  onShowAll: (tab: 'files' | 'sessions') => void;
  onFileSelect: (filePath: string) => void;
  onSessionSelect: (sessionId: string) => void;
  onTrackerSelect: (trackerId: string) => void;
  /** Close, put focus back where it was, then run. Resolves false if it failed. */
  onRun: (title: string, run: () => void | Promise<void>) => Promise<boolean>;
  onDismiss: () => void;
}

export function CommandsPane({
  query,
  setQuery,
  pickerEntryId,
  onOpenPicker,
  onClosePicker,
  inputRef,
  focus,
  workspacePath,
  onShowAll,
  onFileSelect,
  onSessionSelect,
  onTrackerSelect,
  onRun,
  onDismiss,
}: CommandsPaneProps) {
  const store = useStore();
  const commands = useCommandEntries(workspacePath, focus?.selection === 'none');
  const { recentIds, remember } = useRecentCommands();
  const listRef = useRef<HTMLDivElement>(null);
  // Keyed by the query it was made for: typing starts again at the best match,
  // and results that arrive late never move the highlight.
  const [selected, setSelected] = useState<{ query: string; id: string } | null>(null);
  const [selectedOption, setSelectedOption] = useState<string | null>(null);

  const narrowed = query.startsWith('>');
  const search = (narrowed ? query.slice(1) : query).trim();
  const matches = useWorkspaceMatches({
    query: narrowed || pickerEntryId ? '' : search,
    workspacePath,
    onFileSelect,
    onSessionSelect,
    onTrackerSelect,
  });

  const groups = useMemo<Group[]>(() => {
    if (!search) {
      const byId = new Map(commands.map((entry) => [entry.id, entry]));
      const pick = (ids: readonly string[]) => ids.flatMap((id) => byId.get(id) ?? []);
      const recent = pick(recentIds);
      const suggested = pick([
        ...(focus?.selection === 'some' ? SUGGESTED_FOR_SELECTION : []),
        ...SUGGESTED,
      ]).filter((entry) => !recentIds.includes(entry.id));
      const listed: Group[] = [
        { key: 'recent', label: 'Recent', entries: recent },
        { key: 'suggested', label: 'Suggested', entries: suggested },
      ];
      if (narrowed) {
        const shown = new Set([...recent, ...suggested].map((entry) => entry.id));
        listed.push({ key: 'all', label: 'All', entries: commands.filter((entry) => !shown.has(entry.id)) });
      }
      return listed.filter((group) => group.entries.length > 0);
    }

    const ranked = rankPaletteEntries(commands, search, recentIds);
    const commandGroup = (source: 'settings' | 'actions', label: string) => {
      const found = ranked.filter(({ entry }) => entry.source === source);
      const limit = narrowed ? NARROWED_LIMIT : LIMIT[source];
      return {
        score: found[0]?.score ?? 0,
        group: {
          key: source,
          label,
          entries: found.slice(0, limit).map(({ entry }) => entry),
          showAll: found.length > limit && !narrowed
            ? { label: 'Show all', onClick: () => setQuery(`>${search}`) }
            : undefined,
        } satisfies Group,
      };
    };
    const commandGroups = [commandGroup('settings', 'Settings'), commandGroup('actions', 'Actions')]
      .sort((a, b) => b.score - a.score);

    const workspaceGroup = (source: 'sessions' | 'files', label: string): Group => ({
      key: source,
      label,
      entries: matches[source].slice(0, LIMIT[source]),
      showAll: matches[source].length > LIMIT[source]
        ? { label: `Show all in ${label}`, onClick: () => onShowAll(source) }
        : undefined,
    });
    const files = workspaceGroup('files', 'Files');
    const namesOneFile = search.includes('/') && files.entries[0]?.id.endsWith(`/${search}`);

    const askAgent: PaletteEntry = {
      id: 'action:ask-agent',
      source: 'actions',
      title: `Ask agent “${search}”…`,
      subtitle: 'Opens a new session with this as the draft. Nothing is sent.',
      icon: 'smart_toy',
      primaryLabel: 'Open draft',
      run: () => {
        store.set(sessionLaunchDraftAtom(workspacePath), (draft) => ({
          ...draft,
          // An unsent draft may already be there; keep it.
          value: draft.value.trim() ? `${draft.value}\n\n${search}` : search,
        }));
        store.set(sessionLaunchPopupRequestAtom, (version) => version + 1);
      },
    };

    return [
      // An exact issue key or file path names one thing, so it beats any command.
      { key: 'trackers', label: 'Trackers', entries: matches.trackers.slice(0, LIMIT.trackers) },
      ...(namesOneFile ? [files] : []),
      ...commandGroups.map(({ group }) => group),
      workspaceGroup('sessions', 'Sessions'),
      ...(namesOneFile ? [] : [files]),
      ...((ranked[0]?.score ?? 0) < CONFIDENT_SCORE
        ? [{ key: 'ask', label: 'Agent', entries: [askAgent] }]
        : []),
    ].filter((group) => group.entries.length > 0);
  }, [commands, focus, matches, narrowed, onShowAll, recentIds, search, setQuery, store, workspacePath]);

  const entries = useMemo(() => groups.flatMap((group) => group.entries), [groups]);
  const selectedIndex = Math.max(
    0,
    selected?.query === query ? entries.findIndex((entry) => entry.id === selected.id) : 0,
  );
  const current = entries[selectedIndex];

  const pickerEntry = pickerEntryId ? commands.find((entry) => entry.id === pickerEntryId) : undefined;
  const picker = pickerEntry?.picker;
  const options = useMemo(
    () => (picker?.options ?? []).filter((option) => option.label.toLowerCase().includes(query.trim().toLowerCase())),
    [picker, query],
  );
  const optionIndex = Math.max(0, options.findIndex((option) => option.value === (selectedOption ?? picker?.value)));
  const currentOption = options[optionIndex];

  // The entry can go away while its values are shown, e.g. its extension unloads.
  const pickerGone = pickerEntryId !== null && !picker;
  useEffect(() => {
    if (pickerGone) onClosePicker();
  }, [pickerGone, onClosePicker]);

  useEffect(() => { setSelectedOption(null); }, [pickerEntryId]);

  const openPicker = (entry: PaletteEntry) => {
    // Keeps the highlight on this row for the way back.
    if (current) setSelected({ query, id: current.id });
    onOpenPicker(entry.id, entry.title);
  };

  const choose = (entry: PaletteEntry | undefined) => {
    if (!entry || entry.disabledReason) return;
    const target = entry.leadsTo ? commands.find((candidate) => candidate.id === entry.leadsTo) : entry;
    if (target?.picker) {
      openPicker(target);
      return;
    }
    const { run } = entry;
    if (!run) return;
    if (entry.source !== 'settings' && entry.source !== 'actions') {
      void run();
      return;
    }
    void onRun(entry.title, run).then((succeeded) => {
      if (succeeded && entry.id !== 'action:ask-agent') remember(entry.id);
    });
  };

  const applyOption = (value: string | undefined) => {
    if (value === undefined || !picker || !pickerEntry) return;
    if (value !== picker.value) {
      const { title } = pickerEntry;
      const { apply } = picker;
      void (async () => apply(value))().catch((error: unknown) => {
        errorNotificationService.showError(title, error instanceof Error ? error.message : String(error));
      });
    }
    remember(pickerEntry.id);
    onClosePicker();
  };

  const openInSettings = (pickerEntry ?? current)?.openInSettings;
  const runOpenInSettings = () => {
    if (openInSettings) void onRun('Settings', openInSettings);
  };

  const move = (delta: number) => {
    if (picker) {
      const next = options[Math.min(options.length - 1, Math.max(0, optionIndex + delta))];
      if (next) setSelectedOption(next.value);
      return;
    }
    const next = entries[Math.min(entries.length - 1, Math.max(0, selectedIndex + delta))];
    if (next) setSelected({ query, id: next.id });
  };

  const handleKeyRef = useRef<(event: KeyboardEvent) => void>(() => {});
  handleKeyRef.current = (event) => {
    // Enter and the arrows belong to the input method while it is composing.
    if (event.isComposing || event.metaKey || event.ctrlKey) return;
    const actions: Record<string, () => void> = event.altKey
      ? { Enter: runOpenInSettings }
      : {
        ArrowDown: () => move(1),
        ArrowUp: () => move(-1),
        Enter: () => (picker ? applyOption(currentOption?.value) : choose(current)),
        Escape: () => (picker ? onClosePicker() : onDismiss()),
      };
    const action = actions[event.key]
      ?? (event.key === 'Backspace' && picker && query === '' ? onClosePicker : undefined);
    if (!action) return;
    event.preventDefault();
    action();
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handleKeyRef.current(event);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const activeIndex = picker ? optionIndex : selectedIndex;
  const rowCount = picker ? options.length : entries.length;
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-controls', 'commands-pane-list');
    if (rowCount > 0) input.setAttribute('aria-activedescendant', `commands-pane-row-${activeIndex}`);
    listRef.current?.querySelector(`#commands-pane-row-${activeIndex}`)?.scrollIntoView({ block: 'nearest' });
    return () => {
      for (const name of ['role', 'aria-expanded', 'aria-controls', 'aria-activedescendant']) input.removeAttribute(name);
    };
  }, [activeIndex, rowCount, inputRef, picker]);

  let rowIndex = -1;
  return (
    <div className="commands-pane flex-1 min-h-0 flex flex-col" data-component="CommandsPane">
      <div
        ref={listRef}
        id="commands-pane-list"
        role="listbox"
        aria-label={pickerEntry ? pickerEntry.title : 'Commands'}
        className="commands-pane-list flex-1 min-h-0 overflow-y-auto py-1"
      >
        {picker ? (
          <>
            {pickerEntry?.subtitle && (
              <div className="commands-pane-picker-subtitle px-4 py-2 text-xs text-nim-muted">{pickerEntry.subtitle}</div>
            )}
            {options.map((option, index) => (
              <PaletteRow
                key={option.value}
                index={index}
                isSelected={index === optionIndex}
                icon={option.value === picker.value ? 'check' : ''}
                title={option.label}
                subtitle={option.value === picker.value ? 'Current value' : option.detail}
                onSelect={() => applyOption(option.value)}
                onHover={() => setSelectedOption(option.value)}
              />
            ))}
          </>
        ) : groups.map((group) => (
          <div key={group.key} role="group" aria-label={group.label} className="commands-pane-group" data-group={group.key}>
            <div className="commands-pane-group-label flex items-center justify-between px-4 pt-2 pb-1 text-[11px] font-semibold text-nim-faint">
              {group.label}
              {group.showAll && (
                <button
                  type="button"
                  tabIndex={-1}
                  className="commands-pane-show-all bg-transparent border-none p-0 text-[11px] text-nim-link cursor-pointer hover:underline"
                  onClick={group.showAll.onClick}
                >
                  {group.showAll.label}
                </button>
              )}
            </div>
            {group.entries.map((entry) => {
              rowIndex += 1;
              return (
                <PaletteRow
                  key={entry.id}
                  entryId={entry.id}
                  index={rowIndex}
                  isSelected={rowIndex === selectedIndex}
                  icon={entry.icon}
                  title={entry.title}
                  subtitle={entry.disabledReason ?? entry.subtitle}
                  badge={entry.badge}
                  shortcut={entry.shortcut}
                  disabled={entry.disabledReason !== undefined}
                  onSelect={() => choose(entry)}
                  onHover={() => setSelected({ query, id: entry.id })}
                />
              );
            })}
          </div>
        ))}
        {rowCount === 0 && (
          <div className="commands-pane-empty p-10 text-center text-nim-faint">
            {picker ? 'No matching values' : 'No matching commands or settings'}
          </div>
        )}
      </div>

      <div className="commands-pane-footer flex items-center justify-between gap-3 px-4 py-1.5 border-t border-nim bg-nim-secondary text-[11px] text-nim-faint">
        <span>{picker ? 'Esc returns to results' : 'Type > for commands and settings only'}</span>
        <span className="flex items-center gap-2">
          {openInSettings && (
            <button
              type="button"
              tabIndex={-1}
              className="commands-pane-open-settings nim-btn-secondary text-[11px] px-2 py-0.5"
              onClick={runOpenInSettings}
            >
              Open in Settings {OPEN_SETTINGS_KEY}
            </button>
          )}
          {rowCount > 0 && (
            <button
              type="button"
              tabIndex={-1}
              disabled={!picker && current?.disabledReason !== undefined}
              className="commands-pane-primary nim-btn-primary text-[11px] px-2 py-0.5"
              onClick={() => (picker ? applyOption(currentOption?.value) : choose(current))}
            >
              {picker ? `Apply ${currentOption?.label ?? ''}` : current?.primaryLabel} ⏎
            </button>
          )}
        </span>
      </div>
    </div>
  );
}

interface PaletteRowProps {
  index: number;
  entryId?: string;
  isSelected: boolean;
  icon: string;
  title: string;
  subtitle?: string;
  badge?: string;
  shortcut?: string;
  disabled?: boolean;
  onSelect: () => void;
  onHover: () => void;
}

function PaletteRow({
  index, entryId, isSelected, icon, title, subtitle, badge, shortcut, disabled = false, onSelect, onHover,
}: PaletteRowProps) {
  return (
    <div
      id={`commands-pane-row-${index}`}
      role="option"
      aria-selected={isSelected}
      aria-disabled={disabled || undefined}
      data-entry-id={entryId}
      className={`unified-quick-open-item flex items-center gap-3 px-4 py-2 border-l-[3px] ${
        isSelected ? 'selected bg-nim-selected border-l-nim-primary' : 'border-transparent'
      } ${disabled ? 'opacity-60 cursor-default' : 'cursor-pointer'}`}
      onClick={onSelect}
      // Not mouseenter: rows scrolling under a still pointer must not move the highlight.
      onMouseMove={isSelected ? undefined : onHover}
    >
      <span className="w-5 shrink-0 flex justify-center text-nim-muted">
        {icon && <MaterialSymbol icon={icon} size={16} />}
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-sm font-medium text-nim truncate">{title}</span>
        {subtitle && <span className="block text-xs text-nim-faint truncate">{subtitle}</span>}
      </span>
      {badge && (
        <span className="commands-pane-badge shrink-0 rounded-full border border-nim px-2 text-[11px] leading-5 text-nim-muted">{badge}</span>
      )}
      {shortcut && <kbd className="shrink-0 font-mono text-[11px] text-nim-faint">{shortcut}</kbd>}
    </div>
  );
}
