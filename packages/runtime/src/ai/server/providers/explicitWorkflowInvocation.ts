/**
 * Explicit `/name args` workflow invocation for providers that cannot load
 * Nimbalyst's workspace and extension workflows themselves (Gemini).
 *
 * The host resolves the workflow and hands the provider the expanded prompt
 * through `DocumentContext.workflowInvocation`. The provider sends that prompt
 * to the model and records what the user typed in the transcript, so the
 * conversation shows `/review src`, not the workflow body.
 *
 * Only explicit, leading invocations are handled. Implicit skill discovery
 * (the model choosing a skill on its own) is a provider feature and is not
 * emulated here.
 */

export interface ExplicitWorkflowInvocation {
  /** Workflow name as typed after the slash. */
  name: string;
  /** The text the model receives in place of the typed command. */
  prompt: string;
}

export interface LeadingSlashInvocation {
  name: string;
  args: string;
}

const LEADING_INVOCATION = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/;

/** `/name rest` at the start of the message, or null. */
export function parseLeadingSlashInvocation(message: string): LeadingSlashInvocation | null {
  const match = LEADING_INVOCATION.exec(message.trim());
  if (!match) return null;
  return { name: match[1], args: (match[2] ?? '').trim() };
}

/**
 * Build the model-facing prompt for a workflow body.
 *
 * `$ARGUMENTS` is substituted with the typed arguments. When the body does not
 * reference `$ARGUMENTS` and arguments were given, they are appended as an
 * `ARGUMENTS:` line so they are never dropped. Positional `$1`-style
 * placeholders are left alone: bodies often contain shell snippets where `$1`
 * is literal. Both commands and skills name their source file and directory so
 * a reference to a file shipped alongside them can be found. The note does not
 * re-root ordinary project paths, and the shell working directory is stated as
 * unchanged.
 */
export function expandWorkflowInvocation(input: {
  name: string;
  kind?: 'command' | 'skill';
  body: string;
  args: string;
  filePath?: string;
}): string {
  const { name, kind, body, args, filePath } = input;
  const referencesArguments = body.includes('$ARGUMENTS');
  const substituted = body.split('$ARGUMENTS').join(args);
  const lines = [
    `The user invoked the /${name} ${kind === 'skill' ? 'skill' : 'command'}. Follow its instructions below.`,
  ];
  if (filePath) {
    const directory = filePath.replace(/[\\/][^\\/]*$/, '');
    lines.push(
      `Source file: ${filePath}`,
      `Base directory for this ${kind === 'skill' ? 'skill' : 'command'}: ${directory}`,
      'Supporting files this workflow ships with (for example a ./checklist.md next to it) are in that directory. Project paths such as docs/... still refer to the workspace, and shell commands still run from the current working directory.',
    );
  }
  lines.push('', substituted.trim());
  if (!referencesArguments && args) {
    lines.push('', `ARGUMENTS: ${args}`);
  }
  return lines.join('\n');
}

/**
 * The text to send to the model for a turn: the expanded workflow when the
 * host attached one for this exact leading command, otherwise the message.
 */
export function workflowPromptForMessage(
  message: string,
  invocation: ExplicitWorkflowInvocation | undefined,
): string | undefined {
  if (!invocation?.prompt) return undefined;
  const typed = parseLeadingSlashInvocation(message);
  return typed?.name === invocation.name ? invocation.prompt : undefined;
}
