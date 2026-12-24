/**
 * Tip: Point the agent at context
 *
 * A first-sessions tip: @-mentions and pasted screenshots are how a prompt
 * stops being a description of the problem and becomes the problem itself.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { FIRST_SESSIONS_PROMPT_LIMIT, TIP_BAND } from './bands';

const MentionIcon = <MaterialSymbol icon="alternate_email" size={16} />;

export const contextMentionsTip: TipDefinition = {
  id: 'tip-context-mentions',
  name: 'Context Mentions',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      !context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, FIRST_SESSIONS_PROMPT_LIMIT),
    delay: 1500,
    priority: TIP_BAND.firstSessions,
  },
  content: {
    icon: MentionIcon,
    title: 'Show the agent, do not describe it',
    body: 'Type **@** in the composer to point the agent at a file. Paste or drop in a **screenshot** and it reads that too.',
  },
};
