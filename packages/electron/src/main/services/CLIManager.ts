import { exec, execSync, spawn } from 'child_process';
import { BrowserWindow } from 'electron';
import { openExternalInBackground } from '../utils/systemShell';
import { safeHandle } from '../utils/ipcRegistry';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createGit } from './gitClient';
import {AnalyticsService} from "./analytics/AnalyticsService.ts";
import { getAppSetting } from '../utils/store';
import { findExecutableInWindowsPath, refreshWindowsRegistryPath } from './WindowsPathResolver';
import { getEnhancedPath } from './shellEnvironment';
import type { CliAgentId } from '@nimbalyst/runtime/ai/server/customCliPath';
import { cliAgent, cliInstallCommand } from '../../shared/cliAgents';

function findExecutableInPathEntries(
  executableNames: string[],
  pathValue: string
): string | undefined {
  const entries = pathValue
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const entry of entries) {
    for (const executableName of executableNames) {
      const candidate = path.join(entry, executableName);
      if (fsSync.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return undefined;
}

interface InstallationStatus {
  installed: boolean;
  version?: string;
  path?: string;
}

interface NodeInstallProgress {
  percent: number;
  status: string;
  log?: string;
}

type CLITool = CliAgentId;

export class CLIManager {
  private installingTools = new Set<CLITool>();
  private npmAvailable: boolean | null = null;

  constructor() {
    this.setupIPCHandlers();
  }

  private setupIPCHandlers() {
    safeHandle('cli:checkInstallation', async (_event, tool: CLITool, customPath?: string) => {
      return this.checkInstallation(tool, customPath);
    });

    safeHandle('cli:install', async (_event, tool: CLITool) => {
      return this.install(tool);
    });

    safeHandle('cli:checkNpmAvailable', async () => {
      return this.checkNpmAvailable();
    });

    safeHandle('cli:installNodeJs', async () => {
      return this.installNodeJs();
    });
  }

  async checkNpmAvailable(): Promise<{ available: boolean; version?: string; error?: string }> {
    // Don't use cache - always check fresh to detect new installations
    console.log('[CLIManager] Checking npm availability...');
    console.log('[CLIManager] Current PATH:', process.env.PATH);
    console.log('[CLIManager] Enhanced PATH:', this.getEnhancedPath());

    try {

      // Try multiple approaches to find npm
      const enhancedPath = this.getEnhancedPath();

      // First try with enhanced PATH
      try {
        const version = execSync('npm --version', {
          encoding: 'utf8',
          env: { ...process.env, PATH: enhancedPath },
          timeout: 5000,
          stdio: ['pipe', 'pipe', 'pipe']
        }).trim();
        console.log('[CLIManager] ✓ npm found via enhanced PATH, version:', version);
        this.npmAvailable = true;
        return { available: true, version };
      } catch (e1: any) {
        console.log('[CLIManager] npm not found with enhanced PATH:', e1.message);
      }

      // Try with system PATH
      try {
        const version = execSync('npm --version', {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['pipe', 'pipe', 'pipe']
        }).trim();
        console.log('[CLIManager] ✓ npm found in system PATH, version:', version);
        this.npmAvailable = true;
        return { available: true, version };
      } catch (e2: any) {
        console.log('[CLIManager] npm not found in system PATH:', e2.message);
      }

      // Try finding npm with where/which
      try {
        const findCommand = process.platform === 'win32' ? 'where' : 'which';
        const npmPath = execSync(`${findCommand} npm`, {
          encoding: 'utf8',
          env: { ...process.env, PATH: enhancedPath },
          timeout: 5000,
          stdio: ['pipe', 'pipe', 'pipe']
        }).trim().split('\n')[0]; // Get first result

        console.log('[CLIManager] Found npm at:', npmPath);

        const version = execSync(`"${npmPath}" --version`, {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['pipe', 'pipe', 'pipe']
        }).trim();
        console.log('[CLIManager] ✓ npm version:', version);
        this.npmAvailable = true;
        return { available: true, version };
      } catch (e3: any) {
        console.log('[CLIManager] which/where npm failed:', e3.message);
      }

      // Try common npm paths directly
      const commonPaths = process.platform === 'win32' ? [
        'C:\\Program Files\\nodejs\\npm.cmd',
        'C:\\Program Files (x86)\\nodejs\\npm.cmd',
        path.join(process.env.APPDATA || '', 'npm', 'npm.cmd'),
        path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming', 'npm', 'npm.cmd')
      ] : [
        '/usr/local/bin/npm',
        '/usr/bin/npm',
        '/opt/homebrew/bin/npm',
        path.join(os.homedir(), '.npm-global', 'bin', 'npm'),
        '/snap/bin/npm'
      ];

      console.log('[CLIManager] Checking common paths:', commonPaths);

      for (const npmPath of commonPaths) {
        try {
          // Check if file exists
          await fs.access(npmPath, fs.constants.F_OK);
          console.log('[CLIManager] Found npm file at:', npmPath);

          const version = execSync(`"${npmPath}" --version`, {
            encoding: 'utf8',
            timeout: 5000,
            stdio: ['pipe', 'pipe', 'pipe']
          }).trim();
          console.log('[CLIManager] ✓ npm at', npmPath, 'version:', version);
          this.npmAvailable = true;
          return { available: true, version };
        } catch (e) {
          // Continue checking
        }
      }

      // Not found anywhere
      this.npmAvailable = false;
      console.error('[CLIManager] ✗ npm not available after checking all paths');
      return {
        available: false,
        error: 'npm is not installed. Please install Node.js from nodejs.org to use this feature.'
      };
    } catch (error: any) {
      this.npmAvailable = false;
      console.error('[CLIManager] Error checking npm availability:', error.message);
      console.error('[CLIManager] Stack:', error.stack);
      return {
        available: false,
        error: 'npm is not installed. Please install Node.js from nodejs.org to use this feature.'
      };
    }
  }

  async checkGitInstallation(): Promise<{ gitInstalled: boolean; gitVersion?: string }> {
    try {
      const gitVersion = await createGit().version();
      if (!gitVersion.installed) {
        return { gitInstalled: false };
      }
      return { gitInstalled: true, gitVersion: String(gitVersion) };
    } catch (e) {
      return { gitInstalled: false };
    }
  }

  /** The enhanced PATH first, then the known install locations. */
  private findExecutables(tool: CLITool, enhancedPath: string): string[] {
    const { command, locations } = cliAgent(tool).cli;
    const isWindows = process.platform === 'win32';
    const fromPath = isWindows
      ? findExecutableInWindowsPath([`${command}.cmd`, `${command}.exe`], enhancedPath)
      : findExecutableInPathEntries([command], enhancedPath);
    const known = locations
      .map((relative) => path.join(os.homedir(), ...relative.split('/')))
      .flatMap((file) => (isWindows && !path.extname(file) ? [`${file}.exe`, `${file}.cmd`] : [file]))
      .filter((file) => fsSync.existsSync(file));
    return [...new Set([...(fromPath ? [fromPath] : []), ...known])];
  }

  /** The version a CLI reports, or undefined when it does not run. */
  private readVersion(executablePath: string, enhancedPath: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      // Windows runs a `.cmd` file only through a shell.
      const shell = /\.(cmd|bat)$/i.test(executablePath);
      const child = spawn(shell ? `"${executablePath}"` : executablePath, ['--version'], {
        shell,
        env: { ...process.env, PATH: enhancedPath },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      const collect = (data: Buffer | string) => { output += data.toString(); };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      const timer = setTimeout(() => {
        child.kill();
        resolve(undefined);
      }, 5000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0 && output.trim() ? output.match(/\d+\.\d+\.\d+/)?.[0] ?? 'unknown' : undefined);
      });
      child.on('error', () => {
        clearTimeout(timer);
        resolve(undefined);
      });
    });
  }

  /** Finds a CLI that runs: the one at `customPath` if given, else the first one installed. */
  async checkInstallation(tool: CLITool, customPath?: string): Promise<InstallationStatus> {
    // An external installer may just have changed PATH. Wait for the shared,
    // rate-limited registry read before probing executable locations.
    if (process.platform === 'win32') await refreshWindowsRegistryPath('cli-check');

    const enhancedPath = this.getEnhancedPath();
    for (const executablePath of customPath ? [customPath] : this.findExecutables(tool, enhancedPath)) {
      const version = await this.readVersion(executablePath, enhancedPath).catch(() => undefined);
      if (version) return { installed: true, version, path: executablePath };
    }
    return { installed: false };
  }

  async install(tool: CLITool): Promise<InstallationStatus> {
    const { command, install } = cliAgent(tool).cli;
    if (install.kind !== 'npm') {
      throw new Error(`${tool} is not an npm package. Install it with: ${cliInstallCommand(tool)}`);
    }
    const npmCheck = await this.checkNpmAvailable();
    if (!npmCheck.available) throw new Error(npmCheck.error);
    if (this.installingTools.has(tool)) throw new Error(`${tool} is already being installed`);

    this.installingTools.add(tool);
    try {
      // Homebrew's global directory is not reliably writable, so its npm installs into the home directory.
      if ((await this.npm('config get prefix')).includes('/opt/homebrew')) {
        const userPrefix = path.join(os.homedir(), '.npm-global');
        await fs.mkdir(path.join(userPrefix, 'bin'), { recursive: true });
        await this.npm(`config set prefix "${userPrefix}"`);
      }
      await this.npm(`install -g ${install.package}`);
    } finally {
      this.installingTools.delete(tool);
    }
    const status = await this.checkInstallation(tool);
    if (!status.installed) {
      throw new Error(`npm finished, but Nimbalyst cannot find "${command}" on this computer. If you know where it is, choose "Another executable".`);
    }
    return status;
  }

  /** Runs npm in the home directory. The variables npm sets itself are left out, so it does not act on a workspace. */
  private npm(args: string): Promise<string> {
    const inherited = Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name));
    const home = os.homedir();
    const env = { ...Object.fromEntries(inherited), PATH: this.getEnhancedPath(), HOME: home, USERPROFILE: home };
    return new Promise((resolve, reject) => {
      exec(`npm ${args}`, { cwd: home, env }, (error, stdout) => (error ? reject(error) : resolve(stdout.trim())));
    });
  }

  private sendProgressToRenderer(tool: CLITool, progress: any) {
    // Send to all windows
    BrowserWindow.getAllWindows().forEach(window => {
      window.webContents.send(`cli-install-progress-${tool}`, progress);
    });
  }

  async installNodeJs(): Promise<void> {
    const platform = process.platform;

    return new Promise((resolve, reject) => {
      try {
  
        this.sendProgressToRenderer('nodejs' as CLITool, {
          percent: 10,
          status: 'Starting Node.js installation...',
          log: 'Detecting platform and package manager...'
        });

        if (platform === 'darwin') {
          // macOS - DO NOT use Homebrew for Node.js! It creates permission issues.
          // Direct users to download the official installer for user-local installation.

          this.sendProgressToRenderer('nodejs' as CLITool, {
            percent: 30,
            status: 'Opening Node.js download page...',
            log: 'Please download the macOS installer from nodejs.org'
          });

          // Check if user has Homebrew Node.js and warn them
          try {
            const whichNode = execSync('which node', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
            if (whichNode.includes('/opt/homebrew') || whichNode.includes('/usr/local/Cellar')) {
              this.sendProgressToRenderer('nodejs' as CLITool, {
                percent: 0,
                status: 'Warning: Homebrew Node.js detected',
                log: '⚠️ You have Node.js installed via Homebrew which causes permission issues.\nPlease uninstall it with: brew uninstall node\nThen install from nodejs.org'
              });
            }
          } catch (e) {
            // Node not found, which is fine
          }

          openExternalInBackground('https://nodejs.org/en/download/');

          reject(new Error('Please download and install Node.js from the opened webpage (NOT via Homebrew), then restart Nimbalyst.'));
        } else if (platform === 'win32') {
          // Windows - download the installer
          this.sendProgressToRenderer('nodejs' as CLITool, {
            percent: 30,
            status: 'Opening Node.js download page...',
            log: 'Please download and run the Windows installer'
          });

          openExternalInBackground('https://nodejs.org/en/download/');

          reject(new Error('Please download and install Node.js from the opened webpage, then restart Nimbalyst.'));
        } else if (platform === 'linux') {
          // Linux - try package managers
          this.sendProgressToRenderer('nodejs' as CLITool, {
            percent: 30,
            status: 'Installing Node.js via package manager...',
            log: 'Attempting installation...'
          });

          // Try different package managers
          const packageManagers = [
            { cmd: 'apt-get', install: 'sudo apt-get update && sudo apt-get install -y nodejs npm' },
            { cmd: 'yum', install: 'sudo yum install -y nodejs npm' },
            { cmd: 'dnf', install: 'sudo dnf install -y nodejs npm' },
            { cmd: 'pacman', install: 'sudo pacman -S --noconfirm nodejs npm' },
            { cmd: 'snap', install: 'sudo snap install node --classic' }
          ];

          let installed = false;
          for (const pm of packageManagers) {
            try {
              execSync(`which ${pm.cmd}`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });

              this.sendProgressToRenderer('nodejs' as CLITool, {
                percent: 50,
                status: `Found ${pm.cmd}, installing Node.js...`,
                log: pm.install
              });

              execSync(pm.install, {
                encoding: 'utf8',
                stdio: ['pipe', 'pipe', 'pipe']
              });

              installed = true;
              break;
            } catch (e) {
              // Try next package manager
            }
          }

          if (!installed) {
              openExternalInBackground('https://nodejs.org/en/download/');
            reject(new Error('Could not install Node.js automatically. Please install from the opened webpage.'));
            return;
          }

          this.sendProgressToRenderer('nodejs' as CLITool, {
            percent: 100,
            status: 'Node.js installed successfully!',
            log: 'Installation complete'
          });

          // Clear the cached npm availability
          this.npmAvailable = null;
          resolve();
        } else {
          reject(new Error(`Unsupported platform: ${platform}`));
        }
      } catch (error: any) {
        console.error('[CLIManager] Node.js install error:', error);
        this.sendProgressToRenderer('nodejs' as CLITool, {
          percent: 0,
          status: 'Installation failed',
          log: error.message || 'Unknown error occurred'
        });
        reject(error);
      }
    });
  }

  private getEnhancedPath(): string {
    return getEnhancedPath();
  }
}

// Export singleton
export const cliManager = new CLIManager();
