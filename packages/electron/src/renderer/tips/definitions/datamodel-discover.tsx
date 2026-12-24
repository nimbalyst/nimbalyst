/**
 * Tip: DataModelLM Discovery
 *
 * Surfaces the visual schema editor. It is registered for `.prisma` files;
 * version 2 corrects copy that named a `.datamodel` extension no editor opens.
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const SchemaIcon = <MaterialSymbol icon="schema" size={16} />;

export const datamodelDiscoverTip: TipDefinition = {
  id: 'tip-datamodel-discover',
  name: 'DataModelLM Discovery',
  version: 2,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS, 10),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: SchemaIcon,
    title: 'See your schema as a diagram',
    body: 'A **.prisma** schema opens as a live entity diagram. The agent edits it like any source file and the diagram follows.',
    action: {
      label: 'Ask for a data model',
      insertPrompt: 'Create a data model for ',
    },
  },
};
