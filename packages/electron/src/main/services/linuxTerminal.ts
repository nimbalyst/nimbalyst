import { spawn } from 'child_process';
import { once } from 'events';

/** Launchers in order of preference, each with the arguments that precede the command to run. */
const LAUNCHERS: [string, string[]][] = [
  // The XDG launcher: opens the user's default terminal (xdg-terminals.list).
  ['xdg-terminal-exec', []],
  ['gnome-terminal', ['--']],
  ['konsole', ['-e']],
  ['xterm', ['-e']],
  ['x-terminal-emulator', ['-e']],
];

/** Runs a bash script in a new terminal window. Returns false when no terminal could be started. */
export async function openLinuxTerminal(script: string, options: { env: NodeJS.ProcessEnv; cwd?: string }): Promise<boolean> {
  for (const [launcher, args] of LAUNCHERS) {
    try {
      const child = spawn(launcher, [...args, 'bash', '-c', script], { ...options, detached: true, stdio: 'ignore' });
      // A missing program is reported by an 'error' event, not by spawn() throwing.
      await once(child, 'spawn');
      child.unref();
      return true;
    } catch {
      // Not installed: try the next one.
    }
  }
  return false;
}
