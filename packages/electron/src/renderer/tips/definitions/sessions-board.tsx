/**
 * Tip: Sessions Board
 *
 * Surfaces the kanban view of sessions to users running enough of them that a
 * list no longer shows what is in flight.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { store } from '@nimbalyst/runtime/store';
import { KeyboardShortcuts, getShortcutDisplay } from '../../../shared/KeyboardShortcuts';
import { setViewModeAtom } from '../../store/atoms/agentMode';
import { setWindowModeAtom } from '../../store/atoms/windowMode';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const BoardIcon = <MaterialSymbol icon="view_kanban" size={16} />;
const shortcut = getShortcutDisplay(KeyboardShortcuts.window.kanbanView);

export const sessionsBoardTip: TipDefinition = {
  id: 'tip-sessions-board',
  name: 'Sessions Board',
  version: 1,
  trigger: {
    screen: 'agent',
    condition: (context) => context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_CREATED, 8),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: BoardIcon,
    title: 'See every session on one board',
    body: `**${shortcut}** lays your sessions out as cards grouped by phase: planning, implementing, validating, complete.`,
    action: {
      label: 'Open the board',
      onClick: () => {
        store.set(setWindowModeAtom, 'agent');
        store.set(setViewModeAtom, 'kanban');
      },
      variant: 'primary',
    },
  },
};
