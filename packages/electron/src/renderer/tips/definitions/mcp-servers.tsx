/**
 * Tip: MCP Servers
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { store } from '@nimbalyst/runtime/store';
import { openSettingsCommandAtom } from '../../store/atoms/settingsNavigation';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const ServerIcon = <MaterialSymbol icon="dns" size={16} />;

export const mcpServersTip: TipDefinition = {
  id: 'tip-mcp-servers',
  name: 'MCP Servers',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) => context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, 20),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: ServerIcon,
    title: 'Connect your own tools',
    body: 'Agents here can call any **MCP server**: an issue tracker, a database, your docs, an internal API. Add one in settings and new sessions can use it.',
    action: {
      label: 'Open MCP Servers',
      onClick: () => {
        store.set(openSettingsCommandAtom, { category: 'mcp-servers', timestamp: Date.now() });
      },
      variant: 'primary',
    },
  },
};
