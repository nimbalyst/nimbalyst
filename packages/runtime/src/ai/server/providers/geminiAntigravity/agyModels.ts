import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { scrubProviderApiKeys } from '../../providerApiKeyScrub';
import type { AIModel } from '../../types';

const execFileAsync = promisify(execFile);

export function resolveAgyBinaryPath(options?: {
  enhancedPath?: string | null;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  fileExists?: (candidate: string) => boolean;
}): string | null {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? os.homedir();
  const check = options?.fileExists ?? existsSync;
  const exeName = platform === 'win32' ? 'agy.exe' : 'agy';

  const candidates: string[] = [];

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    candidates.push(
      path.join(localAppData, 'agy', 'bin', exeName),
      path.join(home, '.agy', 'bin', exeName),
      path.join(home, '.local', 'bin', exeName),
    );
  } else {
    candidates.push(
      path.join(home, '.agy', 'bin', exeName),
      path.join(home, '.local', 'bin', exeName),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    );
  }

  const searchPath = options?.enhancedPath || env.PATH || '';
  const delimiter = platform === 'win32' ? ';' : ':';
  for (const entry of searchPath.split(delimiter)) {
    const trimmed = entry.trim().replace(/^"(.*)"$/, '$1');
    if (trimmed) {
      candidates.push(path.join(trimmed, exeName));
    }
  }

  for (const candidate of candidates) {
    try {
      if (check(candidate)) return candidate;
    } catch {
      // Unreadable path -- keep searching.
    }
  }

  return null;
}

export function parseAgyModels(output: string): AIModel[] {
  const models = new Map<string, AIModel>();
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const match = /^(gemini-[\w.-]+)(?:\s+(.+))?$/.exec(line.trim());
    if (!match) continue;
    const [, key, label] = match;
    models.set(key, {
      id: `antigravity-gemini-agent:agy/${key}`,
      name: `${label ?? key} (Antigravity CLI)`,
      provider: 'antigravity-gemini-agent',
    });
  }
  return [...models.values()];
}

export async function listAgyModels(command: string, env: NodeJS.ProcessEnv): Promise<AIModel[]> {
  const defaultModel: AIModel = { id: 'antigravity-gemini-agent:agy/default', name: 'Antigravity CLI (default model)', provider: 'antigravity-gemini-agent' };
  try {
    const { stdout } = await execFileAsync(command, ['models'], {
      timeout: 10000, windowsHide: true, env: scrubProviderApiKeys({ ...process.env, ...env }),
    });
    return [defaultModel, ...parseAgyModels(stdout)];
  } catch {
    // A fresh installation may require login before listing account models.
  }
  return [defaultModel];
}
