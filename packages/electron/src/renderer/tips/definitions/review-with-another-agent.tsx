/**
 * Tip: Review with Another Agent
 *
 * Points at the built-in "Review with <agent>" entries in the composer's
 * Actions menu. Those exist only for someone with a second usable agent, so
 * the tip has the same requirement; everyone else would be told about a menu
 * entry they do not have.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { store } from '@nimbalyst/runtime/store';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { agentReadinessSnapshotAtom } from '../../store/atoms/agentReadiness';
import { buildBuiltinActions } from '../../store/atoms/builtinActionPrompts';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const ReviewIcon = <MaterialSymbol icon="rate_review" size={16} />;

/** True when at least two agents could each review the other's session. */
function hasTwoUsableAgents(): boolean {
  // Null until some surface has subscribed to readiness; the composer does.
  const readiness = store.get(agentReadinessSnapshotAtom);
  return buildBuiltinActions({
    readiness,
    sessionProvider: null,
    sessionHasMessages: true,
    userActions: [],
    show: true,
  }).length >= 2;
}

export const reviewWithAnotherAgentTip: TipDefinition = {
  id: 'tip-review-with-another-agent',
  name: 'Review with Another Agent',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, 15) && hasTwoUsableAgents(),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: ReviewIcon,
    title: 'Get a second opinion from another agent',
    body: 'In a session with work in it, open **Actions** in the composer and pick **Review with…**. A different agent reads that session and reviews it in a new session beside it, while you keep working.',
  },
};
