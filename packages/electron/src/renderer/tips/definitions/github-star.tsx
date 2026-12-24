/**
 * Tip: GitHub star
 *
 * A request, not a feature, so it is limited to users with sustained use, can
 * be declined, and is not reachable by browsing tips.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const StarIcon = <MaterialSymbol icon="star" size={16} />;

export const githubStarTip: TipDefinition = {
  id: 'tip-github-star',
  name: 'GitHub Star Request',
  version: 1,
  excludeFromBrowsing: true,
  trigger: {
    screen: '*',
    condition: (context) => context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, 200),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: StarIcon,
    title: 'Enjoying Nimbalyst? Star it on GitHub',
    body: 'Nimbalyst is open source. If it has been useful to you, a **star on GitHub** helps other people find it.',
    action: {
      label: 'Star on GitHub',
      onClick: () => {
        void window.electronAPI.openExternal('https://github.com/nimbalyst/nimbalyst');
      },
      variant: 'primary',
    },
    secondaryAction: {
      label: 'No thanks',
      completesTip: true,
      variant: 'link',
    },
  },
};
