import * as path from 'path';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { createHash } from 'crypto';
import * as workspaceEventBus from '../../file/WorkspaceEventBus';
import { getGitRemoteIdentities } from '../../utils/gitUtils';
import { getDefaultAIModel } from '../../utils/store';
import { getAgentWorkflowService } from '../AgentWorkflowService';
import { parseActionPromptsFile } from '../ActionPromptParser';
import { MARKER_FILE, loadTypeDefs } from '@nimbalyst/local-wiki';
import { LOCAL_WIKI_CONFIG_FILE, localWikiFolderWithin, resolveLocalWikiLocation } from '../localWiki/localWikiLocation';
import type { SyncedWikiType } from '@nimbalyst/runtime/sync/types';
import { resolveClaudeConfigDir } from '@nimbalyst/runtime/ai/server/providers/claudeCode/claudeConfigDir';
import type { ProjectConfigSyncDependencies } from './projectConfigSync';
import type { FileWatchHealth } from '../../../shared/fileWatchHealth';

interface SourceWatch {
  active: boolean;
  subscriberId: string;
  roots: Set<string>;
  files: Map<string, string>;
  refresh(): Promise<void>;
}
const watches = new Map<string, SourceWatch>();
let nextWatchId = 0;

/**
 * How long a config root must stay `watching` after an outage before the
 * project republishes. Each republish rebuilds the workflow snapshot on main
 * and sends the phone the whole project config (about 66 KB encrypted), and a
 * storm (`pnpm install`, a build, a checkout) overflows the event queue again
 * as soon as it refills. Waiting as long as doc sync does
 * (PROJECT_SYNC_RESYNC_SETTLE_MS) makes one republish per storm, not one per
 * episode. The desktop's workflow cache is still cleared when each episode
 * ends; that only drops the snapshot, which the next lookup rebuilds.
 */
export const PROJECT_CONFIG_REPUBLISH_SETTLE_MS = 5_000;

function watchCommandFiles(files: Array<string | undefined>, watch: SourceWatch | undefined): void {
  if (!watch?.active) return;
  for (const file of files) {
    if (!file || watch.files.has(file) || !watch.active) continue;
    const root = [...watch.roots].find(root => file.startsWith(`${root}${path.sep}`));
    if (!root) continue;
    watch.files.set(file, root);
    workspaceEventBus.addGitignoreBypass(root, file, watch.subscriberId);
  }
}

/** Wiki types only (those declaring `storage:`), without the desktop-local source path. */
async function wikiTypes(typesDir: string): Promise<SyncedWikiType[]> {
  const { types } = await loadTypeDefs(typesDir);
  return [...types.values()].filter(type => type.wikiType).map(({ typeId, displayName, displayNamePlural, storage, titleField, fields }) => ({
    typeId, displayName, displayNamePlural, storage, titleField, fields,
  }));
}

/** Main-process discovery and watcher ownership, with no renderer input. */
export const projectConfigSources: Pick<ProjectConfigSyncDependencies, 'discoverCommands' | 'discoverActions' | 'discoverLocalWiki' | 'getGitRemoteHash' | 'subscribeChanges' | 'refreshWatchers'> = {
  refreshWatchers: workspacePath => watches.get(workspacePath)?.refresh() ?? Promise.resolve(),
  discoverCommands: async workspacePath => {
    const watch = watches.get(workspacePath);
    const service = getAgentWorkflowService(workspacePath);
    const commands = await service.listEntries({ provider: getDefaultAIModel()?.split(':')[0] || 'claude-code' });
    // Only register gitignore bypasses here; bounded watcher setup is independent
    // of the publish path and never scales with the number of command files.
    watchCommandFiles(commands.map(command => command.filePath), watch);
    return commands;
  },
  discoverActions: async workspacePath => {
    try {
      return parseActionPromptsFile(await readFile(path.join(workspacePath, 'nimbalyst-local/ai-actions.md'), 'utf8')).actions;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      // Let the sync owner log the project and retry; unreadable is not empty.
      throw error;
    }
  },
  discoverLocalWiki: async workspacePath => {
    // A wiki outside this checkout (a worktree's lives in the main checkout) is
    // not in the files this project syncs, so the phone could not read it.
    const folder = localWikiFolderWithin(workspacePath);
    if (!folder) return undefined;
    const marker = path.join(workspacePath, ...folder.split('/'), MARKER_FILE);
    // The marker usually sits in a gitignored folder; watch it so a later edit or removal republishes.
    watchCommandFiles([marker], watches.get(workspacePath));
    if (!existsSync(marker)) return undefined;
    const types = await wikiTypes(resolveLocalWikiLocation(workspacePath).typesDir);
    return types.length > 0 ? { folder, types } : { folder };
  },
  getGitRemoteHash: async workspacePath => {
    const remote = await getGitRemoteIdentities(workspacePath);
    return remote ? createHash('sha256').update(remote.canonical).digest('hex') : undefined;
  },
  subscribeChanges: async (workspacePath, changed) => {
    const subscriberId = `mobile-project-config:${workspacePath}:${++nextWatchId}`;
    const actionFile = path.join(workspacePath, 'nimbalyst-local/ai-actions.md');
    const wikiConfigFile = path.join(workspacePath, LOCAL_WIKI_CONFIG_FILE);
    const typesDir = path.join(workspacePath, '.nimbalyst', 'trackers');
    const claudeRoot = resolveClaudeConfigDir();
    // The workspace bus is already shared with the file tree and covers both
    // .claude and ai-actions.md. Global roots are shared across enabled projects.
    const candidates = new Set([workspacePath, ...['commands', 'skills', 'plugins'].map(dir => path.join(claudeRoot, dir))]);
    const roots = new Set<string>();
    const watch: SourceWatch = { active: true, subscriberId, roots, files: new Map([[actionFile, workspacePath], [wikiConfigFile, workspacePath]]), refresh: refreshRoots };
    watches.set(workspacePath, watch);
    /** Per root: the republish waiting for the root to settle after an outage. */
    const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const dispose = () => {
      watch.active = false;
      for (const timer of settleTimers.values()) clearTimeout(timer);
      settleTimers.clear();
      if (watches.get(workspacePath) === watch) watches.delete(workspacePath);
      for (const [file, root] of watch.files) workspaceEventBus.removeGitignoreBypass(root, file, subscriberId);
      for (const root of watch.roots) workspaceEventBus.unsubscribe(root, subscriberId);
    };
    async function refreshRoots(): Promise<void> {
      if (!watch.active) return;
      const additions = [...candidates].filter(root => !roots.has(root) && (root === workspacePath || existsSync(root)));
      await Promise.all(additions.map(async root => {
        // Mark before awaiting so overlapping refreshes never duplicate a subscription.
        roots.add(root);
        const handle = (filePath: string) => {
          if (!watch.active) return;
          const relative = path.relative(root === workspacePath ? workspacePath : claudeRoot, filePath).split(path.sep).join('/');
          const commandPath = root === workspacePath ? relative.replace(/^\.claude\//, '') : relative;
          const isCommand = (root !== workspacePath || relative.startsWith('.claude/')) && /(?:^|\/)(commands|skills)\/.+\.md$/i.test(commandPath);
          if (isCommand) {
            // AgentWorkflowService has one cache per workspace, no per-source invalidation API.
            getAgentWorkflowService(workspacePath).clearCache();
            changed();
          } else if (root === workspacePath && (filePath === actionFile || filePath === wikiConfigFile || path.basename(filePath) === MARKER_FILE
            || (path.dirname(filePath) === typesDir && filePath.endsWith('.yaml')))) changed();
        };
        // Each root keeps its own outage: `recovering` marks it, and the `watching`
        // that ends it reloads, since any watched file may have changed unseen.
        // The republish waits for the root to settle; a new outage restarts the wait.
        let recovering = false;
        const healthChanged = (health: FileWatchHealth) => {
          if (!watch.active) return;
          if (health.state === 'recovering') {
            recovering = true;
            clearTimeout(settleTimers.get(root));
            settleTimers.delete(root);
          } else if (health.state === 'watching' && recovering) {
            recovering = false;
            getAgentWorkflowService(workspacePath).clearCache();
            settleTimers.set(root, setTimeout(() => {
              settleTimers.delete(root);
              changed();
            }, PROJECT_CONFIG_REPUBLISH_SETTLE_MS));
          }
        };
        try {
          await workspaceEventBus.subscribe(root, subscriberId, {
            onHealthChanged: healthChanged, onChange: handle, onAdd: handle, onUnlink: handle, receiveGitignoredStructureEvents: true,
          });
        } catch (error) {
          roots.delete(root);
          workspaceEventBus.unsubscribe(root, subscriberId);
          throw error;
        }
        if (!watch.active) { workspaceEventBus.unsubscribe(root, subscriberId); return; }
        // Includes action edits (gitignored) and any command discovered while setup ran.
        for (const [file, fileRoot] of watch.files) {
          if (fileRoot === root) workspaceEventBus.addGitignoreBypass(root, file, subscriberId);
        }
      }));
    }
    try { await refreshRoots(); }
    catch (error) { dispose(); throw error; }
    return dispose;
  },
};
