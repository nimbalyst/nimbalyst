/**
 * Antigravity CLI install and sign-in actions, shared by the Gemini settings
 * panel and the transcript's install / sign-in widgets.
 *
 * Install never runs Google's script itself: main opens a terminal in the
 * project with the command typed in, and the user presses Enter. With no
 * project open the command goes to the clipboard instead.
 */
import { revealTerminal } from '../store/listeners/terminalRevealListeners';

export const AGY_TOOL_ID = 'antigravity-gemini-agent';

export type AgyInstallOutcome =
  | { kind: 'terminal'; terminalId: string }
  | { kind: 'clipboard'; command: string }
  | { kind: 'error'; error: string };

export async function getAgyInstallCommand(): Promise<string | null> {
  const strategy = (await window.electronAPI.invoke('cli:getInstallStrategy', AGY_TOOL_ID)) as
    | { kind: string; command?: string }
    | null;
  return strategy?.kind === 'script' && strategy.command ? strategy.command : null;
}

export async function openAgyInstallTerminal(workspacePath: string | null | undefined): Promise<AgyInstallOutcome> {
  try {
    const command = await getAgyInstallCommand();
    if (!command) return { kind: 'error', error: 'No install command is known for this platform.' };
    const result = (await window.electronAPI.invoke('terminal:create-with-pending-command', {
      workspacePath: workspacePath ?? null,
      command,
      title: 'Install Antigravity CLI',
    })) as { success: boolean; terminalId?: string; copiedToClipboard?: boolean; error?: string };
    if (!result?.success) return { kind: 'error', error: result?.error ?? 'Could not open a terminal.' };
    if (result.copiedToClipboard || !result.terminalId || !workspacePath) return { kind: 'clipboard', command };
    await revealTerminal({ workspacePath, terminalId: result.terminalId });
    return { kind: 'terminal', terminalId: result.terminalId };
  } catch (error) {
    return { kind: 'error', error: error instanceof Error ? error.message : String(error) };
  }
}

/** Short status line for an install outcome. */
export function describeAgyInstallOutcome(outcome: AgyInstallOutcome): string {
  switch (outcome.kind) {
    case 'terminal':
      return 'The install command is typed into a new terminal. Press Enter there to run it.';
    case 'clipboard':
      return 'No project is open, so the install command was copied to the clipboard. Paste it into a terminal to run it.';
    case 'error':
      return outcome.error;
  }
}

export interface AgyLoginStatus {
  installed: boolean;
  signedIn: boolean;
  email?: string;
}

export async function readAgyLoginStatus(): Promise<AgyLoginStatus> {
  try {
    return ((await window.electronAPI.invoke('gemini-agy:login-status')) as AgyLoginStatus) ?? { installed: false, signedIn: false };
  } catch {
    return { installed: false, signedIn: false };
  }
}

/** Runs `agy login` (opens the browser) and resolves when it exits. */
export async function runAgyLogin(): Promise<{ success: boolean; error?: string }> {
  try {
    return ((await window.electronAPI.invoke('gemini-agy:login')) as { success: boolean; error?: string }) ?? { success: false };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}
