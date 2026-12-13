/**
 * Tip: Session Search
 *
 * Once a user has a handful of sessions, finding an earlier one by scrolling
 * the list stops working.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { KeyboardShortcuts, getShortcutDisplay } from '../../../shared/KeyboardShortcuts';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const SearchIcon = <MaterialSymbol icon="manage_search" size={16} />;
const shortcut = getShortcutDisplay(KeyboardShortcuts.window.sessionQuickOpen);

export const sessionSearchTip: TipDefinition = {
  id: 'tip-session-search',
  name: 'Session Search',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) => context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_CREATED, 5),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: SearchIcon,
    title: 'Find an earlier session',
    body: `**${shortcut}** opens session search. Type a few words, open the session and pick up where it left off.`,
  },
};
