/**
 * Tip: CLAUDE.md Standing Instructions
 *
 * Surfaces project-level rules once a user has sent a handful of prompts.
 * Each new session re-learns the project without one. Only Claude sessions
 * load CLAUDE.md, so the copy says so.
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const RulesIcon = <MaterialSymbol icon="rule" size={16} />;

export const claudeMdTip: TipDefinition = {
  id: 'tip-claude-md',
  name: 'CLAUDE.md Workspace Rules',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, 10),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: RulesIcon,
    title: 'Set standing instructions in CLAUDE.md',
    body: 'Put a **CLAUDE.md** at the project root with your conventions, preferred tools and tone. Every Claude session in this project loads it, so you only write it once.',
  },
};
