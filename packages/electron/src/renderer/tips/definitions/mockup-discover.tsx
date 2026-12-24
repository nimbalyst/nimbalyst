/**
 * Tip: MockupLM Discovery
 *
 * A first-sessions tip. Mockups are the most-opened visual editor and the
 * format is invisible until someone names a file with the right extension, so
 * a new user is shown it early, with a prompt that produces one.
 */

import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import type { TipDefinition } from '../types';
import { FIRST_SESSIONS_PROMPT_LIMIT, TIP_BAND } from './bands';

const MockupIcon = <MaterialSymbol icon="design_services" size={16} />;

export const mockupDiscoverTip: TipDefinition = {
  id: 'tip-mockup-discover',
  name: 'MockupLM Discovery',
  version: 2,
  trigger: {
    screen: '*',
    condition: (context) =>
      !context.hasReachedCount(FEATURE_USAGE_KEYS.AI_PROMPT_SUBMITTED, FIRST_SESSIONS_PROMPT_LIMIT),
    delay: 1500,
    priority: TIP_BAND.firstSessions,
  },
  content: {
    icon: MockupIcon,
    title: 'See a screen before it is built',
    body: 'Ask for a **mockup** and the agent draws the screen as a live page in a **.mockup.html** file. Annotate it and ask for changes before any real code is written.',
    action: {
      label: 'Ask for a mockup',
      insertPrompt: 'Create a mockup for ',
      variant: 'primary',
    },
  },
};
