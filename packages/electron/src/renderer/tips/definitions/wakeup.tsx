/**
 * Tip: Scheduled Wakeups
 *
 * Surfaces the schedule_wakeup MCP tool to heavy AI users who could be
 * letting the agent self-page instead of remembering to check back.
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const ScheduleIcon = <MaterialSymbol icon="schedule" size={16} />;

export const wakeupTip: TipDefinition = {
  id: 'tip-wakeup',
  name: 'Scheduled Wakeups',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, 30),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: ScheduleIcon,
    title: 'Let the agent page itself later',
    body: 'Ask the agent to **schedule a wakeup** ("check the build in 10 minutes") and it resumes itself then, so you do not have to watch a long-running task. A session holds one wakeup at a time.',
  },
};
