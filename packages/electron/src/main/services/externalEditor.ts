import { spawn } from 'child_process';
import { once } from 'events';
import { shellQuote } from '../shellCommand/ShellCommandInstaller';
import { openLinuxTerminal } from './linuxTerminal';

/** Opens a path in an editor. Throws when the editor, or the terminal it needs, cannot be started. */
export async function openExternalEditor(command: string, filePath: string, needsTerminal: boolean): Promise<void> {
  if (needsTerminal && process.platform === 'linux') {
    // On failure, keep the window open so the error (e.g. "command not found") can be read.
    const script = `${shellQuote(command)} ${shellQuote(filePath)} || read -rp 'Press Enter to close.'`;
    if (!await openLinuxTerminal(script, { env: process.env })) {
      throw new Error(`No terminal emulator found to run ${command}.`);
    }
    return;
  }

  let program = command;
  let args = [filePath];
  if (needsTerminal && process.platform === 'darwin') {
    program = 'osascript';
    args = ['-e', `tell application "Terminal"
      activate
      do script "${command} ${shellQuote(filePath)}"
    end tell`];
  }

  const child = spawn(program, args, { detached: true, stdio: 'ignore' });
  try {
    // A missing program is reported by an 'error' event, not by spawn() throwing.
    await once(child, 'spawn');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error(`Could not find "${program}". Check that it is installed and on your PATH.`);
  }
  child.unref();
}
