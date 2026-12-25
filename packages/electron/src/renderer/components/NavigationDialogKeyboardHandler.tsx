/**
 * NavigationDialogKeyboardHandler
 *
 * Wires the global quick-open shortcuts to the unified dialog. Each
 * shortcut opens the dialog landing on its own tab. While the dialog is
 * already open, the UnifiedQuickOpen component handles re-firing the same
 * shortcut to jump tabs (so we don't need to intercept here).
 */

import React, { useEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { useNavigationDialogs } from '../dialogs';
import { openNavigationDialogRequestAtom } from '../store/atoms/appCommands';
import { workspaceHasTeamAtom } from '../store/atoms/collabDocuments';
import type { UnifiedQuickOpenData } from '../dialogs/navigation';
import type { UnifiedQuickOpenTab } from './UnifiedQuickOpen';

import { isShortcut } from '../keyboard/isShortcut';

interface NavigationDialogKeyboardHandlerProps {
  workspaceMode: boolean;
  workspacePath: string | null;
  currentFilePath: string | null;
  onFileSelect: (filePath: string) => void;
  onFolderSelect?: (folderPath: string) => void;
  onSessionSelect: (sessionId: string) => void;
  onPromptSelect: (sessionId: string, messageTimestamp?: number) => void;
  /** Document context for AgentCommandPalette */
  documentContext: { content?: string; filePath?: string };
}

export function NavigationDialogKeyboardHandler({
  workspaceMode,
  workspacePath,
  currentFilePath,
  onFileSelect,
  onFolderSelect,
  onSessionSelect,
  onPromptSelect,
  documentContext: _documentContext,
}: NavigationDialogKeyboardHandlerProps) {
  const { openUnifiedQuickOpen } = useNavigationDialogs();
  const hasTeam = useAtomValue(workspaceHasTeamAtom);

  const propsRef = useRef({
    workspaceMode,
    workspacePath,
    currentFilePath,
    onFileSelect,
    onFolderSelect,
    onSessionSelect,
    onPromptSelect,
    hasTeam,
  });
  useEffect(() => {
    propsRef.current = {
      workspaceMode,
      workspacePath,
      currentFilePath,
      onFileSelect,
      onFolderSelect,
      onSessionSelect,
      onPromptSelect,
      hasTeam,
    };
  });

  const openRef = useRef(openUnifiedQuickOpen);
  useEffect(() => {
    openRef.current = openUnifiedQuickOpen;
  });

  // Build the data payload from the latest props.
  const buildData = (initialTab: UnifiedQuickOpenTab): UnifiedQuickOpenData | null => {
    const p = propsRef.current;
    if (!p.workspaceMode || !p.workspacePath) return null;
    return {
      workspacePath: p.workspacePath,
      currentFilePath: p.currentFilePath,
      initialTab,
      onFileSelect: p.onFileSelect,
      onFolderSelect: p.onFolderSelect,
      onSessionSelect: p.onSessionSelect,
      onPromptSelect: p.onPromptSelect,
    };
  };

  // Global shortcut handler. We intentionally do NOT preventDefault when the
  // dialog is already open — UnifiedQuickOpen has its own capture handler
  // that intercepts these to jump tabs.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // If the unified dialog is already mounted, let it handle the shortcut.
      if (document.querySelector('[data-testid="unified-quick-open"]')) return;

      // Chords from shared/shortcutRegistry.ts; a turned-off id is skipped.
      let initialTab: UnifiedQuickOpenTab | null = null;
      if (isShortcut(e, 'window.commandPalette')) initialTab = 'commands';
      else if (isShortcut(e, 'window.projectQuickOpen')) initialTab = 'projects';
      else if (isShortcut(e, 'window.contentSearch')) initialTab = 'in-files';
      else if (isShortcut(e, 'window.promptQuickOpen')) initialTab = 'prompts';
      else if (isShortcut(e, 'window.globalSearch')) initialTab = 'search';
      else if (isShortcut(e, 'window.teamQuickOpen') && propsRef.current.hasTeam) initialTab = 'team';
      else if (isShortcut(e, 'file.open')) initialTab = 'files';
      else if (isShortcut(e, 'window.sessionQuickOpen')) initialTab = 'sessions';

      if (!initialTab) return;

      const data = buildData(initialTab);
      if (!data) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      openRef.current(data);
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, []);

  // Menu-triggered opens (from main process)
  const openNavigationDialogRequest = useAtomValue(openNavigationDialogRequestAtom);
  useEffect(() => {
    if (!openNavigationDialogRequest) return;
    const dialogId = openNavigationDialogRequest.dialogId;

    let initialTab: UnifiedQuickOpenTab;
    switch (dialogId) {
      case 'command-palette':
        initialTab = 'commands';
        break;
      case 'project-quick-open':
        initialTab = 'projects';
        break;
      case 'session-quick-open':
        initialTab = 'sessions';
        break;
      case 'prompt-quick-open':
        initialTab = 'prompts';
        break;
      case 'content-search':
        initialTab = 'in-files';
        break;
      case 'global-search':
        initialTab = 'search';
        break;
      case 'team-quick-open':
        if (!propsRef.current.hasTeam) return;
        initialTab = 'team';
        break;
      case 'quick-open':
      default:
        initialTab = 'files';
        break;
    }

    const data = buildData(initialTab);
    if (data) openRef.current(data);
  }, [openNavigationDialogRequest]);

  return null;
}
