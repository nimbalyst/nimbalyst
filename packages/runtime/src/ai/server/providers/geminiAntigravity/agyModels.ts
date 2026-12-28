import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { scrubProviderApiKeys } from '../../providerApiKeyScrub';
import type { AIModel } from '../../types';
import { EFFORT_LEVELS, type EffortLevel } from '../../effortLevels';
import { AGY_EFFORT_SUFFIX } from '../../agentCapabilities';

export { agyInlineEffortLevel } from '../../agentCapabilities';

const execFileAsync = promisify(execFile);

export type AgyExecFile = (
  command: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>;

const inFlightAgyModelListings = new Set<{
  command: string;
  env: NodeJS.ProcessEnv;
  exec: AgyExecFile;
  promise: Promise<AIModel[]>;
}>();

/**
 * The Antigravity editor's macOS shell command also installs an `agy`, a link
 * to the launcher inside the app bundle. Running it opens the editor.
 */
function isAntigravityEditorLauncher(candidate: string, realPath: (candidate: string) => string): boolean {
  try {
    return /\/Antigravity[^/]*\.app\/Contents\/Resources\/app\/bin\//.test(realPath(candidate));
  } catch {
    return false;
  }
}

export function resolveAgyBinaryPath(options?: {
  enhancedPath?: string | null;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  fileExists?: (candidate: string) => boolean;
  realPath?: (candidate: string) => string;
}): string | null {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? os.homedir();
  const check = options?.fileExists ?? existsSync;
  const realPath = options?.realPath ?? realpathSync;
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
      if (check(candidate) && !isAntigravityEditorLauncher(candidate, realPath)) return candidate;
    } catch {
      // Unreadable path -- keep searching.
    }
  }

  return null;
}

/**
 * `agy models` lists one id per model and effort (`gemini-4-carbon-low`,
 * `-medium`, `-high`). A family of two or more effort-suffixed ids becomes one
 * row, `gemini-4-carbon`, with the levels it offers; the effort is chosen in
 * the separate effort selector and applied as the session's `thought_level`,
 * whose model values are these family ids. Ids without an effort suffix
 * (`gemini-pro-orchestrator-argon`) and a lone suffixed id stay as listed.
 */
export function parseAgyModels(output: string): AIModel[] {
  const rows: Array<{ key: string; label?: string }> = [];
  const seen = new Set<string>();
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const match = /^(gemini-[\w.-]+)(?:\s+(.+))?$/.exec(line.trim());
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    rows.push({ key: match[1], label: match[2] });
  }

  const families = new Map<string, Array<{ level: EffortLevel; label?: string }>>();
  for (const row of rows) {
    const suffix = AGY_EFFORT_SUFFIX.exec(row.key);
    if (!suffix) continue;
    const members = families.get(suffix[1]) ?? [];
    members.push({ level: suffix[2] as EffortLevel, label: row.label });
    families.set(suffix[1], members);
  }

  const models = new Map<string, AIModel>();
  for (const row of rows) {
    const suffix = AGY_EFFORT_SUFFIX.exec(row.key);
    const family = suffix ? families.get(suffix[1]) : undefined;
    if (suffix && family && family.length >= 2) {
      if (models.has(suffix[1])) continue;
      const label = family.map(member => member.label?.replace(/\s*\((?:low|medium|high|xhigh)\)\s*$/i, '')).find(Boolean);
      models.set(suffix[1], {
        id: `antigravity-gemini-agent:agy/${suffix[1]}`,
        name: `${label ?? suffix[1]} (Antigravity CLI)`,
        provider: 'antigravity-gemini-agent',
        effortLevels: EFFORT_LEVELS.map(entry => entry.key).filter(key => family.some(member => member.level === key)),
      });
      continue;
    }
    const existing = models.get(row.key);
    models.set(row.key, {
      id: `antigravity-gemini-agent:agy/${row.key}`,
      name: `${row.label ?? row.key} (Antigravity CLI)`,
      provider: 'antigravity-gemini-agent',
      ...(existing?.effortLevels ? { effortLevels: existing.effortLevels } : {}),
    });
  }
  return [...models.values()];
}

export function listAgyModels(
  command: string,
  env: NodeJS.ProcessEnv,
  exec: AgyExecFile = execFileAsync,
): Promise<AIModel[]> {
  // The same binary can serve different profiles. Only share an equivalent
  // invocation, and never serialize the child environment into a cache key.
  const childEnv = scrubProviderApiKeys({ ...process.env, ...env });
  for (const pending of inFlightAgyModelListings) {
    if (pending.command === command && pending.exec === exec && isDeepStrictEqual(pending.env, childEnv)) {
      return pending.promise;
    }
  }

  const defaultModel: AIModel = {
    id: 'antigravity-gemini-agent:agy/default',
    name: 'Antigravity CLI (default model)',
    provider: 'antigravity-gemini-agent',
  };
  const promise = (async () => {
    try {
      const { stdout } = await exec(command, ['models'], {
        timeout: 10000,
        windowsHide: true,
        env: childEnv,
      });
      return [defaultModel, ...parseAgyModels(stdout)];
    } catch {
      // A fresh installation may require login before listing account models.
    }
    return [defaultModel];
  })().finally(() => {
    inFlightAgyModelListings.delete(listing);
  });

  const listing = { command, env: childEnv, exec, promise };
  inFlightAgyModelListings.add(listing);
  return promise;
}
