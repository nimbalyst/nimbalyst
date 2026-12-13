/**
 * Tip: Project Wiki
 *
 * Deliberately late in the rotation and limited to users with real session
 * history. It pitches the local wiki only, which needs no account. The skill
 * belongs to the bundled Wiki extension, whose plugin is named `wiki`.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const WikiIcon = <MaterialSymbol icon="menu_book" size={16} />;

export const wikiSetupTip: TipDefinition = {
  id: 'tip-wiki-setup',
  name: 'Project Wiki',
  version: 1,
  trigger: {
    // 'agent' so the insertPrompt action has a composer to drop into.
    screen: 'agent',
    condition: (context) => context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_CREATED, 15),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: WikiIcon,
    title: 'Give this project a wiki',
    body: 'Ask the agent to set up a **project wiki**: pages that record how this project works and what you have decided. Later sessions can read it instead of rediscovering the project.',
    action: {
      label: 'Set up a wiki',
      insertPrompt: '/wiki:setup ',
      variant: 'primary',
    },
  },
};
