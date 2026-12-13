import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { store } from '@nimbalyst/runtime/store';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { setWindowModeAtom } from '../../store/atoms/windowMode';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const TrackerIcon = <MaterialSymbol icon="assignment" size={16} />;

export const trackerModeTip: TipDefinition = {
  id: 'tip-tracker-mode',
  name: 'Tracker Mode Suggestion',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.currentMode !== 'tracker' &&
      context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, 20) &&
      !context.hasBeenUsed(FEATURE_USAGE_KEYS.TRACKER_USED),
    delay: 2500,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: TrackerIcon,
    title: 'Track work alongside your sessions',
    body: '**Tracker** keeps this project\'s bugs, tasks and decisions in one place. Agents can file and update items as they work, and each item links to the sessions that touched it.',
    action: {
      label: 'Open Tracker',
      onClick: () => {
        store.set(setWindowModeAtom, 'tracker');
      },
      variant: 'primary',
    },
  },
};
