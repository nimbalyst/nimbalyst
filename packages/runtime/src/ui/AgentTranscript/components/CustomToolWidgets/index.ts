/**
 * Custom Tool Widget Registry
 *
 * This module provides a framework for registering custom widgets that replace
 * the default tool call rendering in the AI transcript view.
 *
 * ## How to add a new custom tool widget:
 *
 * 1. Create a new widget component in this folder (e.g., MyToolWidget.tsx)
 *    - The component should accept CustomToolWidgetProps
 *    - Export the component
 *
 * 2. Register the widget in this file:
 *    - Import the component
 *    - Add an entry to CUSTOM_TOOL_WIDGETS mapping tool name to component
 *
 * ## Example:
 *
 * ```typescript
 * // In MyToolWidget.tsx
 * import React from 'react';
 * import type { CustomToolWidgetProps } from './index';
 *
 * export const MyToolWidget: React.FC<CustomToolWidgetProps> = ({ message, isExpanded, onToggle }) => {
 *   const tool = message.toolCall!;
 *   // Render your custom UI
 *   return <div>...</div>;
 * };
 *
 * // In index.ts
 * import { MyToolWidget } from './MyToolWidget';
 *
 * export const CUSTOM_TOOL_WIDGETS: CustomToolWidgetRegistry = {
 *   'my_tool_name': MyToolWidget,
 *   // MCP tools are often prefixed - register both variants
 *   'mcp__nimbalyst__my_tool_name': MyToolWidget,
 * };
 * ```
 */

import type { ToolCallDiffLoadResult, TranscriptViewMessage } from '../../../../ai/server/transcript/TranscriptProjector';

// Re-export widgets
export { EditorScreenshotWidget, MockupScreenshotWidget } from './EditorScreenshotWidget';
export { AskUserQuestionWidget } from './AskUserQuestionWidget';
export { RequestUserInputWidget } from './RequestUserInputWidget';
export { FeedbackRequestComposeWidget } from './feedback/FeedbackRequestComposeWidget';
export { VisualDisplayWidget } from './VisualDisplayWidget';
export { CodexImageGenerationWidget } from './CodexImageGenerationWidget';
export { BashWidget } from './BashWidget';
export { GitCommitConfirmationWidget } from './GitCommitConfirmationWidget';
export { ExitPlanModeWidget } from './ExitPlanModeWidget';
export { ToolPermissionWidget } from './ToolPermissionWidget';
export { FileChangeWidget } from './FileChangeWidget';
export { SuperProgressSnapshotWidget } from './SuperProgressSnapshotWidget';
export { SuperLoopProgressWidget } from './SuperLoopProgressWidget';
export { UpdateSessionMetaWidget } from './UpdateSessionMetaWidget';
export { TrackerToolWidget } from './TrackerToolWidget';
export { PageUpdateWidget } from './PageUpdateWidget';
export { CrossSessionToolWidget } from './CrossSessionToolWidget';
export { MemoryToolWidget } from './MemoryToolWidget';
export { ToolWidgetErrorBoundary } from './ToolWidgetErrorBoundary';

// Re-export host types (for use in SessionTranscript to set the host)
export type { InteractiveWidgetHost, PermissionScope, ToolPermissionResponse } from './InteractiveWidgetHost';
export { noopInteractiveWidgetHost } from './InteractiveWidgetHost';

export type { ToolCallDiffResult } from '../../../../ai/server/transcript/TranscriptProjector';

/**
 * Props passed to custom tool widgets
 */
export interface CustomToolWidgetProps {
  /** The message containing the tool call */
  message: TranscriptViewMessage;
  /** Whether the widget is expanded (for collapsible widgets) */
  isExpanded: boolean;
  /** Toggle expand/collapse state */
  onToggle: () => void;
  /** Workspace path for resolving relative paths */
  workspacePath?: string;
  /** Session ID this widget belongs to - required for session-scoped state */
  sessionId: string;
  /** Optional: Read a file from the filesystem (for loading persisted output files) */
  readFile?: (filePath: string) => Promise<{ success: boolean; content?: string; error?: string }>;
  /** Resolve history-derived file changes after explicit user disclosure. */
  loadToolCallDiffs?: () => Promise<ToolCallDiffLoadResult>;
  /**
   * Question tools only: the user sent a new message instead of answering, so
   * the question is closed even if no terminal result was written for it.
   */
  superseded?: boolean;
  /** A newer event carries the same provider call id. */
  supersededToolCall?: boolean;
  /** Open a file from this transcript when a session host is unavailable. */
  onOpenFile?: (path: string) => void;
  /** The ordinary card to show if an extension widget throws. */
  fallback?: React.ReactNode;
  // Note: Interactive widgets read their host from interactiveWidgetHostAtom(sessionId)
  // No host prop needed - avoids prop drilling through the component tree
}

/**
 * A React component that renders a custom tool widget
 */
export type CustomToolWidgetComponent = React.FC<CustomToolWidgetProps>;

/**
 * Registry mapping tool names to custom widget components
 */
export type CustomToolWidgetRegistry = Record<string, CustomToolWidgetComponent>;

const SHELL_WRAPPER_NAME_REGEX = /^(?:\/(?:bin|usr\/bin)\/)?(?:bash|zsh|sh)\s+-l?c\s+[\s\S]+$/;
const WINDOWS_SHELL_NAME_REGEX = /^(?:"?[A-Za-z]:\\[^"]*\\)?(?:powershell|pwsh|cmd)(?:\.exe)?"?\s+(?:-Command|\/[cC])\s+[\s\S]+$/i;

// Import custom widgets
import { EditorScreenshotWidget } from './EditorScreenshotWidget';
import { AskUserQuestionWidget } from './AskUserQuestionWidget';
import { RequestUserInputWidget } from './RequestUserInputWidget';
import { FeedbackRequestComposeWidget } from './feedback/FeedbackRequestComposeWidget';
import { VisualDisplayWidget } from './VisualDisplayWidget';
import { CodexImageGenerationWidget } from './CodexImageGenerationWidget';
import { BashWidget } from './BashWidget';
import { GitCommitConfirmationWidget } from './GitCommitConfirmationWidget';
import { ExitPlanModeWidget } from './ExitPlanModeWidget';
import { ToolPermissionWidget } from './ToolPermissionWidget';
import { SuperProgressSnapshotWidget } from './SuperProgressSnapshotWidget';
import { SuperLoopProgressWidget } from './SuperLoopProgressWidget';
import { UpdateSessionMetaWidget } from './UpdateSessionMetaWidget';
import { TrackerToolWidget } from './TrackerToolWidget';
import { PageUpdateWidget } from './PageUpdateWidget';
import { MemoryToolWidget } from './MemoryToolWidget';
import { CrossSessionToolWidget } from './CrossSessionToolWidget';
import { RunToolWidget } from './RunToolWidget';

import {
  getTranscriptToolWidget,
  setTranscriptToolWidgets,
} from '../../contributions/TranscriptToolWidgetContributions';

/**
 * Built-in custom tool widget registrations.
 *
 * These widgets render the host-shipped tool calls (Bash, AskUserQuestion,
 * commit proposal, etc.). They are registered to the shared transcript
 * widget registry at module load so extension-contributed widgets and
 * built-ins live in the same lookup path; see
 * `../../contributions/TranscriptToolWidgetContributions`.
 *
 * Keys are tool names (as they appear in message.toolCall.toolName).
 * MCP tools may have prefixed names (e.g.,
 * `mcp__nimbalyst-mcp__capture_editor_screenshot`); register both the bare
 * name and the prefixed variants when the legacy session log might contain
 * either.
 */
// Keys are bare tool names. `getCustomToolWidget` strips any `mcp__<server>__`
// prefix before lookup, so a single bare entry renders the tool no matter which
// server (or historical legacy prefix) it was recorded under — no per-prefix
// duplicates needed.
const BUILT_IN_TOOL_WIDGETS: CustomToolWidgetRegistry = {
  // Editor screenshot capture tool (works for mockups and all other editor types)
  'capture_editor_screenshot': EditorScreenshotWidget,

  // AskUserQuestion tool - displays questions from Claude for user input
  'AskUserQuestion': AskUserQuestionWidget,

  // PromptForUserInput tool - generic structured-input prompt with typed fields
  // (multiSelect, singleSelect, reorder, editText, confirm).
  // The wire-name is `PromptForUserInput` rather than `RequestUserInput` to
  // avoid colliding with Codex CLI's built-in `request_user_input` tool which
  // is gated to Plan mode (snake_case match).
  'PromptForUserInput': RequestUserInputWidget,
  // Back-compat: any historical sessions that recorded the old name still render.
  'RequestUserInput': RequestUserInputWidget,

  // RequestFeedback tool - the cross-user ask. Draws the compose surface: the
  // agent drafts a request to other people and the author reviews it here
  // before anything leaves the machine. Deliberately a separate tool from
  // AskUserQuestion so the local, blocking, no-server path cannot acquire a
  // network dependency through an `audience` argument.
  'RequestFeedback': FeedbackRequestComposeWidget,

  // ExitPlanMode tool - interactive confirmation widget for exiting planning mode
  'ExitPlanMode': ExitPlanModeWidget,

  // Display to user tool - renders charts and image galleries inline in the transcript
  'display_to_user': VisualDisplayWidget,

  // Codex built-in image generation - shows the saved PNG, not the base64 result
  'imageGeneration': CodexImageGenerationWidget,

  // Bash tool - terminal-style display for shell commands
  'Bash': BashWidget,
  'command_execution': BashWidget,

  // Git commit proposal tool - interactive commit confirmation widget
  'git_commit_proposal': GitCommitConfirmationWidget,
  'developer_git_commit_proposal': GitCommitConfirmationWidget,
  'developer.git_commit_proposal': GitCommitConfirmationWidget,

  // Tool permission - interactive permission widget for tools requiring approval
  'ToolPermission': ToolPermissionWidget,

  // Note: Codex `file_change` is intentionally NOT registered here. RichTranscriptView
  // routes it to EditToolResultCard via extractCodexFileChanges so it renders as an
  // inline red/green diff instead of the older snapshot-only widget.

  // Super Loop progress snapshot - shows progress.json at iteration start/end
  'SuperProgressSnapshot': SuperProgressSnapshotWidget,

  // Super Loop progress update tool - shows progress summary or blocked feedback UI
  'super_loop_progress_update': SuperLoopProgressWidget,

  // Session metadata update tool - shows tag/phase/name transitions
  'update_session_meta': UpdateSessionMetaWidget,
  // Legacy tool names (pre-merge) - fallback rendering for old sessions
  'name_session': UpdateSessionMetaWidget,
  'update_tags': UpdateSessionMetaWidget,

  // Tracker tools - list, get, create, update, link
  'tracker_list': TrackerToolWidget,
  'tracker_get': TrackerToolWidget,
  'tracker_create': TrackerToolWidget,
  'tracker_update': TrackerToolWidget,
  'tracker_link_session': TrackerToolWidget,
  'tracker_link_file': TrackerToolWidget,

  // An agent edit to a page: one "Updated <page>" line that opens the page.
  'applyCollabDocEdit': PageUpdateWidget,

  // nimbalyst-memory MCP tools - recall/search show the query + returned
  // source documents (title + snippet) instead of a raw JSON blob. Both the
  // bare engine tool names and the `memory_`-prefixed variants used by the
  // packaged extension are registered since either may appear in a session.
  'recall': MemoryToolWidget,
  'memory_recall': MemoryToolWidget,
  'search_project_knowledge': MemoryToolWidget,
  'memory_search_project_knowledge': MemoryToolWidget,

  // Meta-agent (child-session orchestration) tools - render a clickable session
  // chip for the target/child session(s) instead of the raw UUID.
  'send_prompt': CrossSessionToolWidget,
  'respond_to_prompt': CrossSessionToolWidget,
  'spawn_session': CrossSessionToolWidget,
  'create_session': CrossSessionToolWidget,
  'get_session_status': CrossSessionToolWidget,
  'get_session_result': CrossSessionToolWidget,
  'list_queued_prompts': CrossSessionToolWidget,
  'list_spawned_sessions': CrossSessionToolWidget,

  // Run Manager (built-in extension) - one line with the target, its status
  // transition and a link to its log tab.
  'run_start': RunToolWidget,
  'run_stop': RunToolWidget,
  'run_restart': RunToolWidget,
};

// Identifier used when the host registers built-in widgets to the runtime
// registry. Kept stable so this module can replace or clear its own slot
// during dev reload without disturbing extension-contributed widgets.
const BUILT_IN_TRANSCRIPT_WIDGET_SOURCE = 'nimbalyst:transcript-core';

// Register built-ins once per module load. Extensions live alongside on the
// same registry and resolve through `getCustomToolWidget` below.
setTranscriptToolWidgets(BUILT_IN_TRANSCRIPT_WIDGET_SOURCE, BUILT_IN_TOOL_WIDGETS);

/**
 * Back-compat alias for the historical built-in widget map. Read-only.
 * New code should prefer `getCustomToolWidget` / `getTranscriptToolWidget`,
 * which see extension-contributed widgets as well.
 */
export const CUSTOM_TOOL_WIDGETS: CustomToolWidgetRegistry = BUILT_IN_TOOL_WIDGETS;

/**
 * Get a custom widget component for a tool name, if one is registered.
 *
 * Resolution order:
 *  1. Anything contributed via `setTranscriptToolWidgets` (including
 *     built-ins and extension contributions) using exact match.
 *  2. Same lookup with the `mcp__nimbalyst__` prefix stripped.
 *  3. Same lookup with any `mcp__<server>__` prefix stripped.
 *  4. Shell-wrapper fallback: if the tool name looks like a raw `bash -c`
 *     / `powershell -Command` invocation persisted from a historical
 *     session, render it with the bash widget.
 *
 * Steps 1-3 are delegated to the transcript widget registry. Extension widgets
 * only match a full name; step 4 stays local because it is bash-only
 * back-compat tied to the regex constants in this file.
 *
 * @param toolName The name of the tool from the message
 * @returns The custom widget component, or undefined if none registered
 */
export function getCustomToolWidget(toolName: string): CustomToolWidgetComponent | undefined {
  const fromRegistry = getTranscriptToolWidget(toolName);
  if (fromRegistry) return fromRegistry;

  // Backward compatibility for shell commands that were persisted with the
  // raw wrapper command as the tool name instead of the normalized
  // command_execution type. Anchored to bash/zsh/sh/powershell/cmd
  // invocations; everything else falls through to the generic tool card.
  if (SHELL_WRAPPER_NAME_REGEX.test(toolName) || WINDOWS_SHELL_NAME_REGEX.test(toolName)) {
    return BashWidget;
  }

  return undefined;
}

/**
 * Check if a tool has a custom widget registered
 *
 * @param toolName The name of the tool from the message
 * @returns true if a custom widget is registered for this tool
 */
export function hasCustomToolWidget(toolName: string): boolean {
  return getCustomToolWidget(toolName) !== undefined;
}
