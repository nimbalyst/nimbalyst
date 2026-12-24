/**
 * Tip: Commit Proposal
 *
 * Asking the agent to commit produces a proposal widget in the transcript
 * (files plus message) that the user reviews before anything is committed.
 * Shown in git projects once the user has had a few sessions that changed
 * files. Not shown with "Auto-approve Commits" on: the body says the user
 * reviews the proposal, and with that setting the commit goes through without
 * a review.
 */
import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { store } from '@nimbalyst/runtime/store';
import { FEATURE_USAGE_KEYS } from '../../../shared/featureUsage';
import { autoCommitEnabledAtom } from '../../store/atoms/autoCommitAtoms';
import type { TipDefinition } from '../types';
import { TIP_BAND } from './bands';

const CommitIcon = <MaterialSymbol icon="commit" size={16} />;

export const commitProposalTip: TipDefinition = {
  id: 'tip-commit-proposal',
  name: 'Commit Proposal',
  version: 1,
  trigger: {
    screen: '*',
    condition: (context) =>
      context.isGitRepo &&
      !store.get(autoCommitEnabledAtom) &&
      context.hasReachedCount(FEATURE_USAGE_KEYS.SESSION_COMPLETED_WITH_TOOLS, 3),
    delay: 2000,
    priority: TIP_BAND.rotation,
  },
  content: {
    icon: CommitIcon,
    title: 'Let the agent propose the commit',
    body: 'Ask the agent to commit and it puts a **proposal** in the transcript: the files and a message. You review both before it commits.',
    action: {
      label: 'Propose a commit',
      insertPrompt: 'Look at my uncommitted changes and propose a commit.',
      variant: 'primary',
    },
  },
};
