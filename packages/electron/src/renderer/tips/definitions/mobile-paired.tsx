/**
 * Tip: Mobile Pairing
 *
 * Surfaces iOS pairing to heavy desktop users who have not turned mobile
 * sync on.
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { store } from '@nimbalyst/runtime/store';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { openSettingsCommandAtom } from '../../store/atoms/settingsNavigation';
import { syncConfigAtom } from '../../store/atoms/appSettings';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const PhoneIcon = <MaterialSymbol icon="phone_iphone" size={16} />;

export const mobilePairedTip: TipDefinition = {
  id: 'tip-mobile-paired',
  name: 'Mobile Pairing',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      // Main's `enabled` (it already counts All projects mode as on).
      !store.get(syncConfigAtom).enabled &&
      context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, 60),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: PhoneIcon,
    title: 'Drive sessions from your phone',
    body: 'Pair the iOS app and prompt your desktop agents from anywhere. The desktop runs the heavy work; you steer it from the couch or the road.',
    action: {
      label: 'Open Mobile App Settings',
      onClick: () => {
        store.set(openSettingsCommandAtom, { category: 'mobile-app', scope: 'application', timestamp: Date.now() });
      },
      variant: 'primary',
    },
  },
};
