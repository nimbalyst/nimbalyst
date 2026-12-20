import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getAppSetting } from '../utils/store';

function getProcessPathValue(): string {
  return process.env.PATH || process.env.Path || '';
}

function splitWindowsPathList(value: string | undefined | null): string[] {
  if (!value) return [];
  return value
    .split(';')
    .map(entry => entry.trim())
    .filter(Boolean);
}

function expandWindowsEnvVars(value: string): string {
  return value.replace(/%([^%]+)%/g, (_match, name: string) => {
    const envValue = process.env[name];
    return envValue ?? `%${name}%`;
  });
}

function normalizeWindowsPath(entry: string): string {
  const expanded = expandWindowsEnvVars(entry).replace(/^"(.*)"$/, '$1').trim();
  if (!expanded) return '';
  return path.win32.normalize(expanded).replace(/[\\\/]+$/, '').toLowerCase();
}

function dedupeWindowsPathEntries(entries: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const entry of entries) {
    const normalized = normalizeWindowsPath(entry);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(expandWindowsEnvVars(entry).replace(/^"(.*)"$/, '$1').trim());
  }

  return result;
}

const registryPathTtl = 5 * 60_000;
const minimumRefreshInterval = 10_000;
let userPath: string[] = [];
let machinePath: string[] = [];
let nextRefresh = 0;
let nextEarlyRefresh = 0;
let coldRetry: { user: boolean; machine: boolean } | undefined;
let refreshing: Promise<void> | undefined;

async function readRegistryPath(key: string, previous: string[]): Promise<string[] | undefined> {
  const reg = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const query = (...args: string[]) => new Promise<string>((resolve, reject) => {
    execFile(reg, ['query', key, ...args], { encoding: 'utf8', timeout: 5000, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
  const pathRow = /^[ \t]*Path[ \t]+REG_(?:EXPAND_)?SZ[ \t]+(.*)$/im;
  try {
    const output = await query('/v', 'Path');
    return splitWindowsPathList(output.match(pathRow)?.[1]);
  } catch (error) {
    // reg.exe returns 1 for both missing values and access errors. Only drop
    // a cached Path if the key itself is readable and no longer contains it.
    // Never cache or log the other values from this check.
    if (previous.length && (error as { code?: unknown }).code === 1) {
      try {
        if (!pathRow.test(await query())) return [];
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

// Startup can await the first read. Synchronous callers share it and keep
// using the last snapshot during later refreshes, without blocking Electron.
export function refreshWindowsRegistryPath(reason?: 'cli-check'): Promise<void> {
  if (refreshing) return refreshing;
  const now = Date.now();
  if (process.platform !== 'win32' || now < nextEarlyRefresh) return Promise.resolve();
  const retry = now < nextRefresh && reason !== 'cli-check';
  if (retry && !coldRetry) return Promise.resolve();
  refreshing = Promise.all([
    retry && !coldRetry?.user ? userPath : readRegistryPath('HKCU\\Environment', userPath),
    retry && !coldRetry?.machine ? machinePath
      : readRegistryPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', machinePath),
  ]).then(([user, machine]) => {
    // Allow one early, demand-driven retry for each failed startup read.
    // A successful empty Path is a valid snapshot. Keep the normal deadline.
    const finished = Date.now();
    coldRetry = !nextRefresh && (!user || !machine)
      ? { user: !user, machine: !machine }
      : undefined;
    userPath = user ?? userPath;
    machinePath = machine ?? machinePath;
    nextEarlyRefresh = finished + minimumRefreshInterval;
    if (!retry) nextRefresh = finished + registryPathTtl;
    refreshing = undefined;
  });
  return refreshing;
}

function getWellKnownWindowsPathEntries(): string[] {
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const userProfile = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';

  return [
    path.join(systemRoot, 'System32'),
    path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
    path.join(programFiles, 'PowerShell', '7'),
    path.join(programFilesX86, 'PowerShell', '7'),
    path.join(programFiles, 'Git', 'bin'),
    path.join(programFiles, 'Git', 'cmd'),
    path.join(programFiles, 'Git', 'usr', 'bin'),
    path.join(programFilesX86, 'Git', 'bin'),
    path.join(programFilesX86, 'Git', 'cmd'),
    path.join(programFilesX86, 'Git', 'usr', 'bin'),
    path.join(programFiles, 'nodejs'),
    path.join(programFilesX86, 'nodejs'),
    path.join(appData, 'npm'),
    path.join(localAppData, 'Yarn', 'bin'),
    path.join(userProfile, 'AppData', 'Roaming', 'npm'),
    path.join(userProfile, 'scoop', 'shims'),
    path.join(userProfile, '.local', 'bin'),
    path.join(userProfile, '.bun', 'bin'),
    path.join(userProfile, '.deno', 'bin'),
    path.join(userProfile, '.volta', 'bin'),
    process.env.NVM_HOME || '',
    process.env.NVM_SYMLINK || '',
    process.env.FNM_DIR || '',
    'C:\\ProgramData\\chocolatey\\bin',
    'C:\\tools\\nodejs',
  ];
}

function getCustomWindowsPathEntries(): string[] {
  const customPathDirs = getAppSetting('customPathDirs');
  if (!customPathDirs || typeof customPathDirs !== 'string') {
    return [];
  }
  return splitWindowsPathList(customPathDirs);
}

export function getEnhancedWindowsPathEntries(): string[] {
  if (process.platform !== 'win32') {
    return [];
  }

  void refreshWindowsRegistryPath();
  return dedupeWindowsPathEntries([
    ...getCustomWindowsPathEntries(),
    ...splitWindowsPathList(getProcessPathValue()),
    ...userPath,
    ...machinePath,
    ...getWellKnownWindowsPathEntries(),
  ]);
}

export function getEnhancedWindowsPath(): string {
  return getEnhancedWindowsPathEntries().join(';');
}

export function findExecutableInWindowsPath(
  executableNames: string | string[],
  pathValue: string = getEnhancedWindowsPath()
): string | null {
  if (process.platform !== 'win32') {
    return null;
  }

  const executables = Array.isArray(executableNames) ? executableNames : [executableNames];
  const entries = splitWindowsPathList(pathValue);

  for (const entry of entries) {
    const cleanEntry = expandWindowsEnvVars(entry).replace(/^"(.*)"$/, '$1').trim();
    if (!cleanEntry) {
      continue;
    }

    for (const executable of executables) {
      const candidate = path.join(cleanEntry, executable);
      if (candidate && fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}
