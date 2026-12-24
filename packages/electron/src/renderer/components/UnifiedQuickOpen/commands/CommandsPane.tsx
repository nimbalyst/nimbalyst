/**
 * The Commands tab of Quick Open: every action and setting in one list, which
 * typing narrows. Files, sessions and trackers have tabs of their own and are
 * not listed here. Mounted only while its tab is active.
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
import { groupPaletteEntries, type PaletteGroup } from './rankPaletteEntries';
import type { PaletteEntry } from './types';
import { useCommandEntries } from './useCommandEntries';
import { useRecentCommands } from './useRecentCommands';

const isMac = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');
const OPEN_SETTINGS_KEY = isMac ? '⌥⏎' : 'Alt+Enter';

/** Below this, every match is a guess, so asking an agent is offered as well. */
const CONFIDENT_SCORE = 40;

export interface CommandsPaneProps {
  /** A leading `>` is how other tabs jump here; it is not part of the search. */
  query: string;
  /** Id of the entry whose values are being chosen, or null for results. */
  pickerEntryId: string | null;
  onOpenPicker: (entryId: string, title: string) => void;
  onClosePicker: () => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
  focus: FocusSnapshot | null;
  workspacePath: string;
  /** Close, put focus back where it was, then run. Resolves false if it failed. */
  onRun: (title: string, run: () => void | Promise<void>) => Promise<boolean>;
  onDismiss: () => void;
}

export function CommandsPane({
  query,
  pickerEntryId,
  onOpenPicker,
  onClosePicker,
  inputRef,
  focus,
  workspacePath,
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

  const search = query.replace(/^>/, '').trim();

  const groups = useMemo<PaletteGroup[]>(() => {
    const listed = groupPaletteEntries(commands, search, recentIds);
    if (!search || listed.bestScore >= CONFIDENT_SCORE) return listed.groups;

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
    return [...listed.groups, { key: 'ask', label: 'Agent', entries: [askAgent] }];
  }, [commands, recentIds, search, store, workspacePath]);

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
              <div className="commands-pane-picker-subtitle px-4 py-1.5 text-xs text-nim-muted">{pickerEntry.subtitle}</div>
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
            <div className="commands-pane-group-label px-4 pt-1.5 pb-0.5 text-[11px] font-semibold text-nim-faint">
              {group.label}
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
        <span>{picker ? 'Esc returns to results' : ''}</span>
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
      className={`unified-quick-open-item flex items-center gap-2.5 px-4 py-1 border-l-[3px] ${
        isSelected ? 'selected bg-nim-selected border-l-nim-primary' : 'border-transparent'
      } ${disabled ? 'opacity-60 cursor-default' : 'cursor-pointer'}`}
      onClick={onSelect}
      // Not mouseenter: rows scrolling under a still pointer must not move the highlight.
      onMouseMove={isSelected ? undefined : onHover}
    >
      <span className="w-4 shrink-0 flex justify-center text-nim-muted">
        {icon && <MaterialSymbol icon={icon} size={14} />}
      </span>
      {/* One line: the title is kept whole and the subtitle gives way. */}
      <span className="flex-1 min-w-0 flex items-baseline gap-2 leading-5">
        <span className="shrink-0 max-w-full text-[13px] text-nim truncate">{title}</span>
        {subtitle && <span className="min-w-0 text-xs text-nim-faint truncate">{subtitle}</span>}
      </span>
      {badge && (
        <span className="commands-pane-badge shrink-0 rounded-full border border-nim px-1.5 text-[11px] leading-4 text-nim-muted">{badge}</span>
      )}
      {shortcut && <kbd className="shrink-0 font-mono text-[11px] text-nim-faint">{shortcut}</kbd>}
    </div>
  );
}
