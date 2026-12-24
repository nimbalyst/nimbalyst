import { track } from '../../analytics/track';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FloatingPortal, useFloatingMenu } from '../../hooks/useFloatingMenu';
import { useMenuTypeahead } from '../../hooks/useMenuTypeahead';
import {
  actionPromptsAtomFamily,
  type ActionPrompt,
  type ActionPickerSettings,
} from '../../store/atoms/actionPrompts';
import { agentReadinessSnapshotAtom } from '../../store/atoms/agentReadiness';
import { buildBuiltinActions, isBuiltinAction } from '../../store/atoms/builtinActionPrompts';
import { settingAtom } from '../../store/atoms/settingAtomFamily';

interface ActionPromptsDropdownProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  workspacePath: string;
  /**
   * Called with the action body when the user picks an action whose config is
   * `launch: same-session` (or has no config at all). The composer should
   * replace its draft with this string and push an undo snapshot.
   */
  onInsert: (body: string, picker?: ActionPickerSettings) => void;
  /**
   * Called when the user picks an action whose config is `launch: new-session`.
   * If omitted, the dropdown falls back to the same-session insert path so
   * the action still does something useful.
   */
  onLaunchNewSession?: (action: ActionPrompt) => void | Promise<void>;
  /** The provider the session runs on. Its agent is not offered as a reviewer. */
  sessionProvider?: string | null;
  /**
   * Whether the session has anything to review. Built-in review actions are
   * listed only when it does, and only where a launcher is supplied.
   */
  sessionHasMessages?: boolean;
}

function firstLinePreview(body: string, maxLen = 80): string {
  const firstLine = body.split('\n').find((line) => line.trim().length > 0) ?? '';
  const trimmed = firstLine.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return trimmed.slice(0, maxLen - 1) + '…';
}

export function ActionPromptsDropdown({ open, onOpenChange, workspacePath, onInsert, onLaunchNewSession, sessionProvider, sessionHasMessages = false }: ActionPromptsDropdownProps) {
  const state = useAtomValue(actionPromptsAtomFamily(workspacePath));
  const setState = useSetAtom(actionPromptsAtomFamily(workspacePath));

  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const menu = useFloatingMenu({
    open,
    onOpenChange,
    placement: 'top-end',
    offsetPx: 6,
    constrainHeight: false,
  });
  const { getTypeaheadMatch, resetTypeahead } = useMenuTypeahead(menu.isOpen);

  // Reopening is a recovery boundary for missed native events (#1524).
  // Keep the initial fetch too, so the button count is populated before opening.
  useEffect(() => {
    if (!workspacePath) return;
    let cancelled = false;
    (async () => {
      try {
        const result = await window.electronAPI?.invoke?.('action-prompts:list', { workspacePath });
        if (cancelled || !result) return;
        setState({
          actions: result.actions ?? [],
          diagnostics: result.diagnostics ?? [],
          filePath: result.filePath ?? null,
          fileExists: result.fileExists ?? false,
          loaded: true,
        });
      } catch (err) {
        console.error('[ActionPromptsDropdown] Failed to load action prompts:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspacePath, setState, menu.isOpen]);

  const userActions = state.actions;
  const readiness = useAtomValue(agentReadinessSnapshotAtom);
  const [showBuiltins, setShowBuiltins] = useAtom(settingAtom('ai.showBuiltinActions'));
  // What would be offered with built-ins shown. The footer toggle appears only
  // when this is non-empty, so someone with one agent never sees a toggle for
  // a group they cannot have.
  const availableBuiltins = useMemo(
    () =>
      buildBuiltinActions({
        readiness,
        sessionProvider,
        sessionHasMessages: sessionHasMessages && !!onLaunchNewSession,
        userActions,
        show: true,
      }),
    [readiness, sessionProvider, sessionHasMessages, onLaunchNewSession, userActions],
  );
  const builtinActions = showBuiltins ? availableBuiltins : [];
  // One list for the keyboard: the user's actions, then the built-ins.
  const actions = useMemo(() => [...userActions, ...builtinActions], [userActions, builtinActions]);
  const hasActions = actions.length > 0;
  const showSeedCta = state.loaded && !state.fileExists;

  // Reset highlight when opening or when the list changes.
  useEffect(() => {
    if (menu.isOpen) {
      setHighlightedIndex(0);
    }
  }, [menu.isOpen, actions.length]);

  const handleSelect = useCallback(
    (action: ActionPrompt) => {
      const isLauncher = action.config?.launch === 'new-session';
      if (isLauncher && onLaunchNewSession) {
        void onLaunchNewSession(action);
        menu.setIsOpen(false);
        try {
          track('action_prompt_launched_new_session', {
            actionCount: userActions.length,
            bodyLength: action.body.length,
            model: action.config?.model ?? null,
            foreground: action.config?.foreground ?? true,
            autoSubmit: action.config?.autoSubmit ?? true,
            worktree: action.config?.worktree ?? false,
            source: isBuiltinAction(action) ? 'builtin' : 'file',
          });
        } catch {
          // analytics is best-effort
        }
        return;
      }

      onInsert(action.body, { model: action.config?.model, effort: action.config?.effort });
      menu.setIsOpen(false);
      try {
        track('action_prompt_inserted', {
          actionCount: userActions.length,
          bodyLength: action.body.length,
        });
      } catch {
        // analytics is best-effort
      }
    },
    [onInsert, onLaunchNewSession, menu, userActions.length]
  );

  const handleSeed = useCallback(async () => {
    try {
      await window.electronAPI?.invoke?.('action-prompts:open-file', { workspacePath });
      // Refresh list — the file watcher will also broadcast, but we kick a
      // refresh now so the dropdown reflects the seeded content immediately.
      const result = await window.electronAPI?.invoke?.('action-prompts:list', { workspacePath });
      if (result) {
        setState({
          actions: result.actions ?? [],
          diagnostics: result.diagnostics ?? [],
          filePath: result.filePath ?? null,
          fileExists: result.fileExists ?? false,
          loaded: true,
        });
      }
    } catch (err) {
      console.error('[ActionPromptsDropdown] Failed to seed ai-actions.md:', err);
    } finally {
      menu.setIsOpen(false);
    }
  }, [workspacePath, setState, menu]);

  const handleEditFile = useCallback(async () => {
    try {
      await window.electronAPI?.invoke?.('action-prompts:open-file', { workspacePath });
    } catch (err) {
      console.error('[ActionPromptsDropdown] Failed to open ai-actions.md:', err);
    } finally {
      menu.setIsOpen(false);
    }
  }, [workspacePath, menu]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!hasActions) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        resetTypeahead();
        setHighlightedIndex((i) => (i + 1) % actions.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        resetTypeahead();
        setHighlightedIndex((i) => (i - 1 + actions.length) % actions.length);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const action = actions[highlightedIndex];
        if (action) handleSelect(action);
      } else {
        const match = getTypeaheadMatch(e, actions);
        if (match >= 0) setHighlightedIndex(match);
      }
    },
    [hasActions, actions, highlightedIndex, handleSelect, getTypeaheadMatch, resetTypeahead]
  );

  // Scroll the highlighted item into view as the user navigates with arrows or typeahead.
  useEffect(() => {
    if (!menu.isOpen) return;
    const el = itemRefs.current[highlightedIndex];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [highlightedIndex, menu.isOpen]);

  const setMenuRef = useCallback((node: HTMLDivElement | null) => {
    menu.refs.setFloating(node);
    node?.focus();
  }, [menu.refs.setFloating]);

  const buttonLabel = useMemo(() => 'Actions', []);

  return (
    <>
      <button
        ref={menu.refs.setReference as React.RefCallback<HTMLButtonElement>}
        {...menu.getReferenceProps()}
        type="button"
        data-testid="action-prompts-dropdown"
        className="action-prompts-dropdown-button flex items-center gap-1 px-2 py-[3px] rounded-xl text-[11px] font-medium cursor-pointer transition-all duration-200 outline-none whitespace-nowrap bg-[var(--nim-bg-secondary)] text-[var(--nim-text-muted)] border border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)]"
        onClick={() => menu.setIsOpen(!menu.isOpen)}
        aria-label={`${buttonLabel} (${actions.length})`}
      >
        <MaterialSymbol icon="bolt" size={12} />
        <span>{buttonLabel}</span>
        <MaterialSymbol
          icon="expand_more"
          size={14}
          className={`transition-transform duration-200 shrink-0 ${menu.isOpen ? 'rotate-180' : ''}`}
        />
      </button>

      {menu.isOpen && (
        <FloatingPortal>
          <div
            ref={setMenuRef}
            style={menu.floatingStyles}
            {...menu.getFloatingProps()}
            onKeyDown={handleKeyDown}
            tabIndex={-1}
            data-testid="action-prompts-dropdown-panel"
            className="action-prompts-dropdown-panel z-[1000] min-w-[260px] max-w-[360px] rounded-lg p-1 bg-[var(--nim-bg)] border border-[var(--nim-border)] shadow-[0_8px_24px_rgba(0,0,0,0.25)]"
          >
            <div className="action-prompts-dropdown-header px-2 py-1.5 text-[10px] uppercase tracking-wider text-[var(--nim-text-faint)] flex items-center justify-between">
              <span>{state.fileExists ? 'From ai-actions.md' : 'Action prompts'}</span>
              {state.fileExists && (
                <span className="text-[10px] text-[var(--nim-text-disabled)]">
                  {userActions.length}
                </span>
              )}
            </div>

            {showSeedCta && (
              <div className="px-2 py-2 flex flex-col gap-2">
                <p className="text-xs text-[var(--nim-text-muted)] leading-snug">
                  No <code>ai-actions.md</code> in this workspace yet. Seed it with a few example
                  prompts you can edit.
                </p>
                <button
                  type="button"
                  className="text-[11px] font-medium text-left px-2 py-1.5 rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] text-[var(--nim-text)] cursor-pointer"
                  onClick={handleSeed}
                  data-testid="action-prompts-seed-button"
                >
                  Create ai-actions.md with examples
                </button>
              </div>
            )}

            {state.fileExists && userActions.length === 0 && (
              <div className="px-2 py-3 text-xs text-[var(--nim-text-muted)] leading-snug">
                <code>ai-actions.md</code> has no <code>## Heading</code> sections yet. Open the file
                and add one to get started.
              </div>
            )}

            {hasActions && (
              <div className="action-prompts-dropdown-list max-h-[320px] overflow-y-auto py-1">
                {actions.map((action, idx) => {
                  const isLauncher = action.config?.launch === 'new-session';
                  const launcherSubtitle = isLauncher
                    ? `Opens new session${action.config?.model ? ` · ${action.config.model}` : ''}`
                    : null;
                  return (
                    <React.Fragment key={action.id}>
                    {idx === userActions.length && (
                      <div
                        className="action-prompts-dropdown-builtin-header px-2 pt-2 pb-1 text-[10px] uppercase tracking-wider text-[var(--nim-text-faint)]"
                        data-testid="action-prompts-builtin-header"
                      >
                        Built in
                      </div>
                    )}
                    <button
                      type="button"
                      ref={(el) => {
                        itemRefs.current[idx] = el;
                      }}
                      onClick={() => handleSelect(action)}
                      onMouseEnter={() => setHighlightedIndex(idx)}
                      data-testid={`action-prompt-item-${action.id}`}
                      data-action-launch={isLauncher ? 'new-session' : 'same-session'}
                      className={`action-prompts-dropdown-item flex items-start gap-2 w-full text-left px-2 py-1.5 rounded border-none cursor-pointer text-[var(--nim-text)] ${
                        idx === highlightedIndex ? 'bg-[var(--nim-bg-hover)]' : 'bg-transparent'
                      }`}
                    >
                      <span className="flex flex-col items-start gap-0.5 min-w-0 flex-1">
                        <span className="text-[12px] font-medium leading-tight">{action.label}</span>
                        <span className="text-[11px] text-[var(--nim-text-muted)] leading-tight truncate w-full">
                          {launcherSubtitle ?? firstLinePreview(action.body)}
                        </span>
                      </span>
                      {isLauncher && (
                        <MaterialSymbol
                          icon="open_in_new"
                          size={14}
                          className="shrink-0 mt-0.5 text-[var(--nim-text-faint)]"
                        />
                      )}
                    </button>
                    </React.Fragment>
                  );
                })}
              </div>
            )}

            <div className="action-prompts-dropdown-footer mt-1 border-t border-[var(--nim-border)] pt-1">
              <button
                type="button"
                className="w-full text-left px-2 py-1.5 text-[11px] text-[var(--nim-text-muted)] hover:text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] rounded cursor-pointer flex items-center gap-1.5 border-none bg-transparent"
                onClick={handleEditFile}
                data-testid="action-prompts-edit-link"
              >
                <MaterialSymbol icon="edit" size={12} />
                <span>{state.fileExists ? 'Edit actions…' : 'Open ai-actions.md…'}</span>
              </button>
              {availableBuiltins.length > 0 && (
                <button
                  type="button"
                  className="w-full text-left px-2 py-1.5 text-[11px] text-[var(--nim-text-muted)] hover:text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] rounded cursor-pointer flex items-center gap-1.5 bg-transparent border-none"
                  onClick={() => setShowBuiltins(!showBuiltins)}
                  data-testid="action-prompts-builtin-toggle"
                >
                  <MaterialSymbol icon={showBuiltins ? 'visibility_off' : 'visibility'} size={12} />
                  <span>{showBuiltins ? 'Hide built-in actions' : 'Show built-in actions'}</span>
                </button>
              )}
            </div>
          </div>
        </FloatingPortal>
      )}
    </>
  );
}
