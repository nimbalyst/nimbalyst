/**
 * Tip definitions registry
 *
 * All tip definitions are exported here as a single array.
 * Add new tip imports and include them in the array below.
 */

import type { TipDefinition } from '../types';
import { actionPromptsTip } from './action-prompts';
import { agentDiagramTip } from './agent-diagram';
import { animationDiscoverTip } from './animation-discover';
import { canvasDiscoverTip } from './canvas-discover';
import { claudeMdTip } from './claude-md';
import { commitProposalTip } from './commit-proposal';
import { contentSearchTip } from './content-search';
import { contextMentionsTip } from './context-mentions';
import { datamodelDiscoverTip } from './datamodel-discover';
import { dictationTip } from './dictation';
import { docHistoryTip } from './doc-history';
import { filesAgentContextTip } from './files-agent-context';
import { filesVisualEditorsTip } from './files-visual-editors';
import { githubStarTip } from './github-star';
import { keyboardShortcutsTip } from './keyboard-shortcuts';
import { marketplaceTip } from './marketplace';
import { mcpServersTip } from './mcp-servers';
import { mobileKeepAwakeTip } from './mobile-keep-awake';
import { mobilePairedTip } from './mobile-paired';
import { mockupDiscoverTip } from './mockup-discover';
import { nimbalystCoachTip } from './nimbalyst-coach';
import { projectTourTip } from './project-tour';
import { quickOpenTip } from './quick-open';
import { reviewWithAnotherAgentTip } from './review-with-another-agent';
import { sessionCleanupTip } from './session-cleanup';
import { sessionLaunchShortcutTip } from './session-launch-shortcut';
import { sessionMentionsTip } from './session-mentions';
import { sessionSearchTip } from './session-search';
import { sessionsBoardTip } from './sessions-board';
import { spreadsheetDiscoverTip } from './spreadsheet-discover';
import { switchAgentTip } from './switch-agent';
import { themeExploreTip } from './theme-explore';
import { trackerModeTip } from './tracker-mode';
import { wakeupTip } from './wakeup';
import { wikiSetupTip } from './wiki-setup';
import { worktreeSessionTip } from './worktree-session';
import { yearInReviewTip } from './year-in-review';

/**
 * Order matters. Within a priority band a tip that has never been shown goes
 * before one that has, in this order, so this is the sequence a user meets the
 * tips in as their usage unlocks each one. See ./bands.ts.
 */
export const tips: TipDefinition[] = [
  // Files-mode empty state (its own surface, ordered by priority)
  filesVisualEditorsTip,
  filesAgentContextTip,

  // First sessions: eligible with no usage history, expire on their own
  projectTourTip,
  mockupDiscoverTip,
  contextMentionsTip,

  // Rotation. A condition that needs fixing now comes first.
  mobileKeepAwakeTip,

  // Seasonal (December and January only)
  yearInReviewTip,

  // Getting fluent
  sessionLaunchShortcutTip,
  agentDiagramTip,
  commitProposalTip,
  claudeMdTip,
  sessionSearchTip,
  sessionMentionsTip,
  reviewWithAnotherAgentTip,
  switchAgentTip,
  worktreeSessionTip,
  spreadsheetDiscoverTip,
  trackerModeTip,
  dictationTip,
  sessionsBoardTip,

  // Integrations
  mcpServersTip,
  marketplaceTip,

  // Established users
  sessionCleanupTip,
  nimbalystCoachTip,
  wakeupTip,
  actionPromptsTip,
  canvasDiscoverTip,
  animationDiscoverTip,
  datamodelDiscoverTip,
  wikiSetupTip,
  mobilePairedTip,

  // Reference
  docHistoryTip,
  keyboardShortcutsTip,
  quickOpenTip,
  contentSearchTip,
  themeExploreTip,

  // Requests
  githubStarTip,
];
