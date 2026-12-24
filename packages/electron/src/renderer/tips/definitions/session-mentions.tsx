/**
 * Tip: Session Mentions
 *
 * `@@` in the composer, or a session dragged in from the session list, inserts
 * a reference the agent can follow to read that session. It is what makes
 * "review that other session" or "continue from that one" a one-line prompt.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const MentionIcon = <MaterialSymbol icon="forum" size={16} />;

export const sessionMentionsTip: TipDefinition = {
  id: 'tip-session-mentions',
  name: 'Session Mentions',
  version: 1,
  trigger: {
    screen: '*',
    // Needs other sessions to point at.
    condition: (context) => context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_CREATED, 3),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: MentionIcon,
    title: 'Point one session at another',
    body: 'Type **@@** in the composer to mention another session, or drag one in from the session list. The agent can read that session, so you can ask it to **review**, **continue** or **compare** the work there.',
  },
};
