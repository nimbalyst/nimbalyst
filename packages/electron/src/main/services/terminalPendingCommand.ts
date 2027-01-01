/**
 * Type a command into a freshly created terminal for the user to run.
 *
 * Used by the "Install Antigravity CLI" actions: Nimbalyst never pipes a
 * remote install script to a shell itself, so it opens a terminal, waits for
 * the shell's first prompt, and types the command WITHOUT a newline. The user
 * reads it and presses Enter.
 *
 * The prompt is the OSC 998 cmd-end mark the shell bootstrap emits. Shells
 * without that mark never emit it, so the wait is bounded and the command is
 * typed anyway when the bound passes.
 *
 * The command must be a single line with no control characters: an interior
 * newline would submit everything before it, so it is refused outright rather
 * than typed.
 */

export const PENDING_COMMAND_PROMPT_TIMEOUT_MS = 5000;

export type PendingCommandFailure = { ok: false; error: string };

/** Trim trailing line endings; refuse anything else that is a control character. */
export function validatePendingCommand(command: unknown): { ok: true; text: string } | PendingCommandFailure {
  if (typeof command !== 'string') return { ok: false, error: 'No command to type.' };
  const text = command.replace(/[\r\n]+$/, '');
  if (!text) return { ok: false, error: 'No command to type.' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    return { ok: false, error: 'The command must be a single line with no control characters.' };
  }
  return { ok: true, text };
}

export interface PendingCommandTerminal {
  /** Calls `cb` once on the terminal's first prompt (immediately if already seen). Returns an unsubscribe. */
  onFirstPrompt(terminalId: string, cb: () => void): () => void;
  /** Calls `cb` once when the terminal's process exits (immediately if it is already gone). Returns an unsubscribe. */
  onExit(terminalId: string, cb: () => void): () => void;
  /** Returns false when there is no live terminal to write to. */
  write(terminalId: string, data: string): boolean;
}

/**
 * Wait for the prompt (bounded), then type `text`. Settles exactly once and
 * never rejects. `text` must already have passed `validatePendingCommand`.
 */
export function typePendingCommand(
  terminal: PendingCommandTerminal,
  terminalId: string,
  text: string,
  timeoutMs: number = PENDING_COMMAND_PROMPT_TIMEOUT_MS,
): Promise<{ ok: true; promptSeen: boolean } | PendingCommandFailure> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribers: Array<() => void> = [];

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      for (const off of unsubscribers.splice(0)) {
        try {
          off();
        } catch {
          /* best effort */
        }
      }
    };
    const fail = (error: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: false, error });
    };
    const typeIt = (promptSeen: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        if (!terminal.write(terminalId, text)) {
          resolve({ ok: false, error: 'The terminal closed before the command could be typed.' });
          return;
        }
      } catch (error) {
        resolve({ ok: false, error: `Could not type the command: ${error instanceof Error ? error.message : String(error)}` });
        return;
      }
      resolve({ ok: true, promptSeen });
    };

    try {
      timer = setTimeout(() => typeIt(false), timeoutMs);
      unsubscribers.push(terminal.onExit(terminalId, () => fail('The terminal exited before its first prompt.')));
      if (settled) return cleanup();
      unsubscribers.push(terminal.onFirstPrompt(terminalId, () => typeIt(true)));
      if (settled) cleanup();
    } catch (error) {
      fail(`Could not watch the terminal: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

export interface OpenPendingCommandDeps {
  createTerminal(workspacePath: string, title?: string): Promise<{ success: boolean; terminalId?: string; instance?: unknown; error?: string }>;
  /** Show the terminal to the user. */
  revealTerminal(workspacePath: string, terminalId: string): void;
  /** Kill the process if it is still alive and drop the tab. */
  destroyTerminal(workspacePath: string, terminalId: string): Promise<void>;
  copyToClipboard(text: string): void;
  terminal: PendingCommandTerminal;
  timeoutMs?: number;
}

export type OpenPendingCommandResult =
  | { success: true; terminalId: string; instance?: unknown }
  | { success: true; copiedToClipboard: true }
  | { success: false; error: string };

/**
 * The `terminal:create-with-pending-command` IPC body. Validates before
 * creating anything; with no workspace the command goes to the clipboard; a
 * terminal that cannot be typed into is removed and the failure returned.
 */
export async function openTerminalWithPendingCommand(
  deps: OpenPendingCommandDeps,
  payload: { workspacePath?: string | null; command: unknown; title?: string },
): Promise<OpenPendingCommandResult> {
  const valid = validatePendingCommand(payload?.command);
  if (!valid.ok) return { success: false, error: valid.error };
  if (!payload.workspacePath) {
    deps.copyToClipboard(valid.text);
    return { success: true, copiedToClipboard: true };
  }
  const workspacePath = payload.workspacePath;
  const created = await deps.createTerminal(workspacePath, payload.title);
  if (!created.success || !created.terminalId) {
    return { success: false, error: created.error ?? 'Could not open a terminal.' };
  }
  // Shown before the shell is ready, so the user sees at once that something happens.
  deps.revealTerminal(workspacePath, created.terminalId);
  const typed = await typePendingCommand(deps.terminal, created.terminalId, valid.text, deps.timeoutMs);
  if (!typed.ok) {
    try {
      await deps.destroyTerminal(workspacePath, created.terminalId);
    } catch {
      /* the failure below is what the user needs */
    }
    return { success: false, error: typed.error };
  }
  return { success: true, terminalId: created.terminalId, instance: created.instance };
}
