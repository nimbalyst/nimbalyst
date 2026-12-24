/**
 * Tip: Year in Review
 *
 * Points users with real session history at the Year in Review report, which
 * is otherwise only reachable from Window > Year in Review.
 *
 * Seasonal: eligible only in December and January, so it expires by itself in
 * February. Hidden from anyone who has opened the report before, from the menu
 * or from this tip (YEAR_IN_REVIEW_OPENED is recorded when the window opens).
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const YearIcon = <MaterialSymbol icon="calendar_month" size={16} />;

/** December or January, in local time. */
export function isYearInReviewSeason(date: Date): boolean {
  const month = date.getMonth();
  return month === 11 || month === 0;
}

export const yearInReviewTip: TipDefinition = {
  id: 'tip-year-in-review',
  name: 'Year in Review',
  version: 1,
  trigger: {
    screen: 'agent',
    condition: (context) =>
      isYearInReviewSeason(new Date()) &&
      context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_CREATED, 20) &&
      !context.hasBeenUsed(FEATURE_USAGE_KEYS.YEAR_IN_REVIEW_OPENED),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: YearIcon,
    title: 'See your year with your agents',
    body: 'Your **Year in Review** turns the last 12 months of sessions into a report: your activity, which agents and models you used, tool calls, and achievements. It is generated on this computer.',
    action: {
      label: 'Open Year in Review',
      onClick: () => {
        void window.electronAPI.invoke('year-in-review:open-window');
      },
      variant: 'primary',
    },
  },
};
