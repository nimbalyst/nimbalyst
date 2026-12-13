/**
 * Agent Mode Welcome Introduction Walkthrough
 *
 * Welcomes new users when they first enter agent mode with no sessions.
 * Shows when session history is empty.
 */

import type { WalkthroughDefinition } from '../types';
import { getHelpContent } from '../../help';
import { isTargetValid } from '../WalkthroughService';

const agentWelcomeHelp = getHelpContent('agent-welcome')!;

export const agentWelcomeIntro: WalkthroughDefinition = {
  id: 'agent-welcome-intro',
  name: 'Agent Mode Welcome',
  version: 1,
  trigger: {
    // Show when in agent mode
    screen: 'agent',
    // Only show when there are no sessions (blank state)
    // The first Agent-mode screen is a composer, so the tip points at it.
    condition: () => {
      const emptyState = document.querySelector('.session-history-empty');
      const composer = document.querySelector('[data-testid="agent-empty-composer-input"]');
      return emptyState !== null && composer !== null && isTargetValid(composer as HTMLElement);
    },
    // Show quickly for first-time users
    delay: 1000,
    // Highest priority when applicable
    priority: 50,
  },
  steps: [
    {
      id: 'welcome',
      target: {
        testId: 'agent-empty-composer-input',
      },
      title: agentWelcomeHelp.title,
      body: agentWelcomeHelp.body,
      placement: 'bottom',
    },
  ],
};
