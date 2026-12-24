/**
 * Tip: Content Search
 *
 * Surfaces cross-file regex search to returning users.
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { KeyboardShortcuts, getShortcutDisplay } from '../../../shared/KeyboardShortcuts';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const SearchIcon = <MaterialSymbol icon="manage_search" size={16} />;
const shortcut = getShortcutDisplay(KeyboardShortcuts.window.contentSearch);

export const contentSearchTip: TipDefinition = {
  id: 'tip-content-search',
  name: 'Content Search Shortcut',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.APP_LAUNCH, 7),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: SearchIcon,
    title: 'Search inside every file',
    body: `**${shortcut}** runs a regex search across the project. Results group by file, and opening one lands on its first match.`,
  },
};
