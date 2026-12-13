/**
 * Tip: Extension Marketplace
 *
 * Points at the editors that do not ship installed. The action only opens the
 * marketplace: installing pulls a remote bundle, and that gets its own review
 * step rather than one click on a tip card.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { store } from '@nimbalyst/runtime/store';
import { openSettingsCommandAtom } from '../../store/atoms/settingsNavigation';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const StoreIcon = <MaterialSymbol icon="storefront" size={16} />;

export const marketplaceTip: TipDefinition = {
  id: 'tip-marketplace',
  name: 'Extension Marketplace',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS, 5),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: StoreIcon,
    title: 'Add more editors from the marketplace',
    body: 'The marketplace has editors the agent can drive that are not installed yet: **mind maps**, **slide decks**, **Jupyter notebooks** and more.',
    action: {
      label: 'Browse the marketplace',
      onClick: () => {
        store.set(openSettingsCommandAtom, { category: 'marketplace', timestamp: Date.now() });
      },
      variant: 'primary',
    },
  },
};
