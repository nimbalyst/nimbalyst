/**
 * Tip: Switch Agent or Model
 *
 * Names only the two agents that ship without an alpha badge.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { store } from '@nimbalyst/runtime/store';
import { openSettingsCommandAtom } from '../../store/atoms/settingsNavigation';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const ModelIcon = <MaterialSymbol icon="swap_horiz" size={16} />;

export const switchAgentTip: TipDefinition = {
  id: 'tip-switch-agent',
  name: 'Switch Agent or Model',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) => context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, 10),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: ModelIcon,
    title: 'Pick the agent and model per session',
    body: 'The picker in the composer sets the **agent**, **model** and **effort** for a session. **Claude** and **Codex** both run here, and each signs in separately.',
    action: {
      label: 'Set up Codex',
      onClick: () => {
        store.set(openSettingsCommandAtom, { category: 'openai-codex', timestamp: Date.now() });
      },
      variant: 'primary',
    },
  },
};
