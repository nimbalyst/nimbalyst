/**
 * Tip: Session Launch Shortcut
 *
 * Surfaces the session launcher once a user has started a second session.
 * It is the entry point to running sessions in parallel.
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { KeyboardShortcuts, getShortcutDisplay } from '../../../shared/KeyboardShortcuts';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const SessionLaunchIcon = <MaterialSymbol icon="add_comment" size={16} />;
const shortcut = getShortcutDisplay(KeyboardShortcuts.file.sessionLaunchPopup);

export const sessionLaunchShortcutTip: TipDefinition = {
  id: 'tip-session-launch-shortcut',
  name: 'Session Launch Shortcut',
  version: 1,
  trigger: {
    screen: 'agent',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_CREATED, 2),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: SessionLaunchIcon,
    title: 'Start sessions without losing your place',
    body: `Press **${shortcut}** to open the session launcher. Submit a prompt and the session starts in the background while you stay where you are, so several can run at once.`,
  },
};
