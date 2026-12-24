/**
 * Tip: Session Cleanup
 *
 * Surfaces the /planning:session-cleanup workflow to users running many sessions:
 * once the Sessions board accumulates cards, the agent can re-phase finished
 * work, mark it complete, and flag old sessions to archive.
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const CleanupIcon = <MaterialSymbol icon="cleaning_services" size={16} />;

export const sessionCleanupTip: TipDefinition = {
  id: 'tip-session-cleanup',
  name: 'Session Cleanup',
  version: 2,
  trigger: {
    screen: 'agent',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_CREATED, 20),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: CleanupIcon,
    title: 'Let your agent tidy the Sessions board',
    body: 'Your Sessions board is filling up. Your agent can **clean it up**: fixing each session\'s phase, marking finished work **complete**, and flagging old sessions to archive.',
    action: {
      label: 'Clean up my sessions',
      // Extension commands only resolve under their plugin namespace. Version
      // 2 corrects the bare `/session-cleanup`, which did nothing for users.
      insertPrompt: '/planning:session-cleanup ',
      variant: 'primary',
    },
  },
};
