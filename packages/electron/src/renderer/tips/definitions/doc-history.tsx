/**
 * Tip: Document History
 *
 * Most users don't realize every save is a snapshot they can diff and
 * restore -- this surfaces the safety net.
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { KeyboardShortcuts, getShortcutDisplay } from '../../../shared/KeyboardShortcuts';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const HistoryIcon = <MaterialSymbol icon="history" size={16} />;
const shortcut = getShortcutDisplay(KeyboardShortcuts.edit.viewHistory);

export const docHistoryTip: TipDefinition = {
  id: 'tip-doc-history',
  name: 'Document History',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.APP_LAUNCH, 10),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: HistoryIcon,
    title: 'Every save is a version you can restore',
    body: `Each save snapshots the file. **${shortcut}** opens its history, with a diff against any earlier version and a way to restore it.`,
  },
};
