/**
 * Tip: Project Tour
 *
 * The first thing a brand-new user sees in an empty session. It needs no setup
 * and no usage history, and the prompt it inserts gets a useful answer from any
 * project that has files in it.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const TourIcon = <MaterialSymbol icon="explore" size={16} />;

/** Prompts after which the user no longer needs to be told what to ask. */
const TOUR_PROMPT_LIMIT = 5;

export const projectTourTip: TipDefinition = {
  id: 'tip-project-tour',
  name: 'Project Tour',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      !context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, TOUR_PROMPT_LIMIT),
    delay: 1500,
    priority: TIP_BAND.firstSessions,
  },
  content: {
    icon: TourIcon,
    title: 'Start with a tour of this project',
    body: 'A good first prompt: have the agent read this project and explain **what it is**, **how it is organized** and **where to start**.',
    action: {
      label: 'Ask for a tour',
      insertPrompt:
        'Give me a tour of this project: what it is, how it is organized, and where I should start. Do not change any files.',
      variant: 'primary',
    },
  },
};
