/**
 * Every individual setting the command palette can find, without mounting a
 * settings page.
 *
 * An id is `<settings route>.<name>` and is stable: recents are stored by it.
 * The page marks the matching control with `settingAnchor(id)` (or a
 * `settingId` prop), and takes its label from here where it can. The coverage
 * test renders every page and names each control that is missing on either side.
 *
 * Titles only. Never put a value here, least of all for keys and tokens.
 */
import { getAlphaFeatureDefinition } from '../../../shared/alphaFeatures';
import type { RegisteredSettingsCategory } from './settingsRoutes';

export interface SettingsControl {
  /** The label on the page, or text that is part of it. */
  title: string;
  /** Other words people search for. */
  aliases?: readonly string[];
  /** The control that has to be turned on before the page shows this one. */
  requires?: string;
  /** What else the page waits for, when no single control turns it on. */
  needs?: string;
  /** Where the control exists at all. */
  only?: 'darwin' | 'win32' | 'dev';
}

const MODELS = { title: 'Available models', aliases: ['hide models', 'model picker', 'default effort'] } as const;
const API_CONFIGURATION = { title: 'API Configuration', aliases: ['api key', 'token'] } as const;

const CONTROLS = {
  'mobile-app.projects': { title: 'Projects on your phone', aliases: ['mobile sync', 'sync projects'], needs: 'a paired phone' },
  'mobile-app.keep-awake': { title: 'Keep this computer awake', aliases: ['prevent sleep', 'caffeinate'], needs: 'mobile sync' },
  'mobile-app.push-delay': { title: 'Push notification delay', aliases: ['idle timeout', 'phone notifications'] },
  'mobile-app.devices': { title: 'Devices', aliases: ['paired devices', 'unpair'], needs: 'a signed-in account' },

  'notifications.completion-sounds': {
    title: 'Completion Sounds',
    aliases: ['sound', 'sounds', 'ding', 'mute', 'mute agent', 'silence', 'chime', 'audio', 'noise', 'beep'],
  },
  'notifications.sound-type': {
    title: 'Sound Type',
    aliases: ['completion sound type', 'chime', 'bell', 'pop', 'custom sound'],
    requires: 'notifications.completion-sounds',
  },
  'notifications.volume': {
    title: 'Volume',
    aliases: ['completion sound volume', 'loudness'],
    requires: 'notifications.completion-sounds',
  },
  'notifications.os': {
    title: 'OS Notifications',
    aliases: ['notifications', 'system notifications', 'desktop notifications', 'banner', 'alerts'],
  },
  'notifications.when-focused': {
    title: 'Notify Even When Focused',
    aliases: ['focused notifications', 'foreground notifications'],
    requires: 'notifications.os',
  },
  'notifications.session-blocked': {
    title: 'Notify When Session Needs Attention',
    aliases: ['blocked notifications', 'permission notifications', 'waiting for input'],
  },

  'fonts.interface': { title: 'Interface font', aliases: ['ui font', 'font family', 'typeface'] },
  'fonts.zoom': { title: 'Interface zoom (%)', aliases: ['ui scale', 'text size', 'font size'] },
  'fonts.code': { title: 'Code font', aliases: ['monospace font', 'editor font', 'terminal font'] },
  'fonts.editor-size': { title: 'Code editor size (px)', aliases: ['editor font size'] },
  'fonts.terminal-size': { title: 'Terminal size (px)', aliases: ['terminal font size'] },

  'dictation.enabled': { title: 'Dictation', aliases: ['speech to text', 'microphone', 'dictate'] },
  'dictation.engine': { title: 'Speech engine', aliases: ['dictation engine', 'on-device'], requires: 'dictation.enabled' },
  'dictation.language': { title: 'Language', aliases: ['dictation language'], requires: 'dictation.enabled' },

  'voice-mode.api-key': { title: 'OpenAI API Key', aliases: ['voice mode key'] },
  'voice-mode.button': { title: 'Show Voice Mode Button', aliases: ['enable voice mode', 'microphone button'] },
  'voice-mode.model': { title: 'Voice model', aliases: ['realtime model'], requires: 'voice-mode.button' },
  'voice-mode.effort': { title: 'Reasoning Effort', aliases: ['voice reasoning effort'], requires: 'voice-mode.button', needs: 'a voice model with reasoning' },
  'voice-mode.voice': { title: 'Voice', aliases: ['assistant voice'], requires: 'voice-mode.button' },
  'voice-mode.input-mode': { title: 'Input Mode', aliases: ['push to talk', 'turn detection'], requires: 'voice-mode.button' },
  'voice-mode.sensitivity': { title: 'Voice Detection Sensitivity', aliases: ['vad threshold'], requires: 'voice-mode.button', needs: 'voice detection as the input mode' },
  'voice-mode.pause': { title: 'Pause Before Processing', aliases: ['silence duration'], requires: 'voice-mode.button', needs: 'voice detection as the input mode' },
  'voice-mode.interruptions': { title: 'Allow Interruptions', aliases: ['interrupt voice'], requires: 'voice-mode.button' },
  'voice-mode.listen-window': { title: 'Listen Window Duration', aliases: ['mic sleep'], requires: 'voice-mode.button' },
  'voice-mode.submit-delay': { title: 'Review Delay Before Submitting', aliases: ['voice submit delay'], requires: 'voice-mode.button' },
  'voice-mode.project-summary': { title: 'Project Summary', aliases: ['voice project summary'], requires: 'voice-mode.button' },
  'voice-mode.prompts': { title: 'System Prompt Customization', aliases: ['voice system prompt'], requires: 'voice-mode.button' },

  'agent-features.auto-commit': { title: 'Auto-approve Commits', aliases: ['auto commit', 'git commit approval'] },
  'agent-features.usage-limit-resume': { title: 'Resume after usage limits reset', aliases: ['auto resume', 'rate limit'] },
  'agent-features.follow-external': { title: 'Follow external agent sessions', aliases: ['terminal sessions', 'cli sessions'] },
  'agent-features.mcp-status': { title: 'Show MCP Server Status', aliases: ['mcp chip'] },
  'agent-features.prompt-suggestions': { title: 'Suggest next prompt', aliases: ['prompt suggestions', 'autocomplete'] },
  'agent-features.claude-in-chrome': { title: 'Claude in Chrome', aliases: ['browser control'] },
  'agent-features.busy-send': { title: 'Sending while the agent is working', aliases: ['queue messages', 'interrupt', 'steer'] },
  'agent-features.preferred-language': { title: 'Preferred Agent Language', aliases: ['session name language'] },
  'agent-features.max-concurrent-children': { title: 'Max concurrent child sessions', aliases: ['spawn limit', 'subagents'] },
  'agent-features.max-lifetime-children': { title: 'Max child sessions per agent', aliases: ['spawn limit', 'subagents'] },
  'agent-features.child-reporting': { title: 'Child Session Reporting', aliases: ['wake parent'] },
  'agent-features.attachment-staging': { title: 'Attachment staging directory', aliases: ['attachments folder'] },
  'agent-features.api-upstream': { title: 'Custom Claude API upstream', aliases: ['proxy', 'gateway', 'base url'] },
  'agent-features.workflows-claude-compat': { title: 'Workspace Claude compatibility', aliases: ['skills', 'slash commands'] },
  'agent-features.workflows-project': {
    title: 'Project .claude sources', aliases: ['project skills', 'project commands'],
    requires: 'agent-features.workflows-claude-compat',
  },
  'agent-features.workflows-user': {
    title: 'User .claude sources', aliases: ['user skills', 'user commands'],
    requires: 'agent-features.workflows-claude-compat',
  },
  'agent-features.workflows-extensions': { title: 'Extension workflows', aliases: ['extension skills'] },
  'agent-features.export-codex': { title: 'Codex generated skills', aliases: ['export skills'] },
  'agent-features.export-claude': { title: 'Claude generated extension workflows', aliases: ['plugin shims'] },
  'agent-features.super-loops': { title: getAlphaFeatureDefinition('super-loops')!.name },
  'agent-features.blitz': { title: getAlphaFeatureDefinition('blitz')!.name },
  'agent-features.meta-agent': { title: getAlphaFeatureDefinition('meta-agent')!.name, aliases: ['orchestrator'] },
  'agent-features.chat-tool-calls': { title: 'Show Tool Calls in Chat', aliases: ['hide tool calls'] },
  'agent-features.message-times': { title: 'Show Time on Every Message', aliases: ['timestamps'] },
  'agent-features.all-tool-calls': { title: 'Show All Tool Calls', only: 'dev' },
  'agent-features.debug-logging': { title: 'AI Debug Logging', only: 'dev' },

  'advanced.mode': { title: 'Application Mode', aliases: ['developer mode', 'standard mode'] },
  'advanced.update-channel': { title: 'Update Channel', aliases: ['alpha', 'stable', 'release channel', 'beta'] },
  'advanced.multi-project': { title: 'Multi-project Mode', aliases: ['project rail'] },
  'advanced.unlimited-projects': { title: 'Allow unlimited projects', aliases: ['project limit'], requires: 'advanced.multi-project' },
  'advanced.restore-projects': { title: "Restore last session's projects on launch", aliases: ['reopen projects', 'startup'] },
  'advanced.usage-data': { title: 'Send Anonymous Usage Data', aliases: ['analytics', 'telemetry', 'privacy', 'tracking'] },
  'advanced.spellcheck': { title: 'Spellcheck', aliases: ['spelling', 'spell checker'] },
  'advanced.send-key': { title: 'Send AI Messages With', aliases: ['enter to send', 'send key', 'new line'] },
  'advanced.chat-providers': { title: 'Show Chat Providers', aliases: ['claude chat', 'openai', 'lm studio'] },
  'advanced.feature-guides': { title: 'Show Feature Guides', aliases: ['walkthroughs', 'tips', 'tutorial'] },
  'advanced.link-commits': { title: 'Link Commits to Tracker Items', aliases: ['tracker automation'] },
  'advanced.close-items': {
    title: 'Close Items on Fixes/Closes/Resolves', aliases: ['auto close', 'tracker automation'],
    requires: 'advanced.link-commits',
  },
  'advanced.shell-command': { title: 'Shell Command', aliases: ['terminal command', 'command line', 'cli'], only: 'darwin' },
  'advanced.external-editor': { title: 'External Editor', aliases: ['open in', 'vs code', 'cursor', 'vim'] },
  'advanced.extension-dev-tools': { title: 'Extension Dev Tools', aliases: ['build extensions'] },
  'advanced.max-heap': { title: 'Max Heap Size', aliases: ['memory limit', 'out of memory'] },
  'advanced.terminal-shell': { title: 'Preferred Terminal Shell', aliases: ['powershell', 'wsl', 'bash'], only: 'win32' },
  'advanced.history-retention': { title: 'History Retention', aliases: ['file history', 'snapshots'] },
  'advanced.max-snapshots': { title: 'Max Snapshots Per File', aliases: ['file history'] },
  'advanced.custom-path': { title: 'Custom PATH Directories', aliases: ['environment path'] },

  'storage.cleanup': { title: 'Free up space', aliases: ['disk space', 'delete old data'] },
  'storage.keep-tool-output': { title: 'Keep tool output', aliases: ['automatic cleanup', 'retention'] },
  'storage.keep-prompt-images': { title: 'Keep prompt images', aliases: ['automatic cleanup', 'retention'] },
  'storage.backups': { title: 'Backup copies kept', aliases: ['database backups'] },
  'storage.compact': { title: 'Compact database', aliases: ['vacuum', 'shrink'] },

  'database.dry-run': { title: 'Test the SQLite migration (dry run)', needs: 'the PGLite database' },
  'database.migrate': { title: 'Migrate to SQLite', needs: 'the PGLite database' },
  'database.restore': { title: 'Restore previous PGLite database', aliases: ['rollback'], needs: 'an earlier migration' },

  'cloudflare-sandboxes.prerequisites': { title: 'Prerequisites', aliases: ['wrangler', 'docker'] },
  'cloudflare-sandboxes.sign-in': { title: 'Cloudflare sign-in', aliases: ['wrangler profile'] },
  'cloudflare-sandboxes.account': { title: 'Cloudflare account' },
  'cloudflare-sandboxes.deploy': { title: 'Review and deploy', aliases: ['deploy sandbox'] },
  'remote-hosts.add': { title: 'Add a host', aliases: ['ssh', 'remote machine'] },
  'remote-hosts.hosts': { title: 'Hosts', aliases: ['remote machines'] },

  'claude-code.enabled': { title: 'Enable Claude Agent' },
  'claude-code.usage-indicator': { title: 'Show Usage Indicator', aliases: ['claude usage limits'] },
  'claude-code.custom-path': { title: 'Custom Claude Installation', aliases: ['claude executable path'] },
  'claude-code.plan-tracking': { title: 'Plan Tracking', aliases: ['save plans'] },
  'claude-code.agent-teams': { title: 'Agent Teams (Experimental)' },
  'claude-code.auth': { title: 'Authentication Method', aliases: ['claude login', 'subscription', 'anthropic api key'], requires: 'claude-code.enabled' },
  'claude-code.models': { ...MODELS, requires: 'claude-code.enabled' },
  'claude-code.env': { title: 'Environment Variables', aliases: ['env vars'], requires: 'claude-code.enabled' },
  'claude-code.cli': { title: 'Enable Claude Code CLI', aliases: ['terminal claude'] },
  'claude-code.cli-models': { ...MODELS, aliases: ['claude code cli models'], requires: 'claude-code.cli' },

  'openai-codex.enabled': { title: 'Enable OpenAI Codex' },
  'openai-codex.usage-indicator': { title: 'Show Usage Indicator', aliases: ['codex usage limits'] },
  'openai-codex.sandbox': { title: 'Windows sandbox', only: 'win32', requires: 'openai-codex.enabled' },
  'openai-codex.models': { ...MODELS, requires: 'openai-codex.enabled' },
  'openai-codex.sign-in': { title: 'Sign In', aliases: ['codex login', 'chatgpt', 'openai api key'], requires: 'openai-codex.enabled' },

  'opencode.enabled': { title: 'Enable OpenCode' },
  'opencode.models': { title: 'Models', aliases: ['opencode models'], requires: 'opencode.enabled' },
  'opencode.lm-studio': { title: 'LM Studio integration', aliases: ['local models'], requires: 'opencode.enabled' },
  'opencode.auto-update': { title: 'Disable OpenCode auto-update', requires: 'opencode.enabled' },
  'opencode.api': { ...API_CONFIGURATION, requires: 'opencode.enabled' },
  'copilot-cli.enabled': { title: 'Enable GitHub Copilot' },
  'grok-build.enabled': { title: 'Enable Grok Build' },
  'cursor-agent.enabled': { title: 'Enable Cursor Agent' },
  'antigravity-gemini-agent.enabled': { title: 'Enable Gemini' },
  'antigravity-gemini-agent.models': { ...MODELS, requires: 'antigravity-gemini-agent.enabled' },

  'claude.enabled': { title: 'Enable Claude' },
  'claude.api': { ...API_CONFIGURATION, requires: 'claude.enabled' },
  'claude.models': { ...MODELS, title: 'Available Models', requires: 'claude.enabled' },
  'openai.enabled': { title: 'Enable OpenAI' },
  'openai.api': { ...API_CONFIGURATION, requires: 'openai.enabled' },
  'openai.models': { ...MODELS, title: 'Available Models', requires: 'openai.enabled' },
  'lmstudio.enabled': { title: 'Enable LM Studio' },
  'lmstudio.server': { title: 'Server Configuration', aliases: ['lm studio url'], requires: 'lmstudio.enabled' },
  'lmstudio.models': { ...MODELS, title: 'Available Models', requires: 'lmstudio.enabled' },
  'openai-compatible.enabled': { title: 'Enable OpenAI-compatible endpoints' },
  'openai-compatible.endpoints': { title: 'Endpoints', aliases: ['base url', 'custom endpoint'], requires: 'openai-compatible.enabled' },

  'marketplace.github': { title: 'Install from GitHub', aliases: ['install extension from url'], needs: 'the security warning to be accepted' },

  'account.delete': { title: 'Delete Account', needs: 'a signed-in account' },

  'project-appearance.initials': { title: 'Initials', aliases: ['project initials'] },
  'project-appearance.color': { title: 'Color', aliases: ['project color'] },
  'project-appearance.image': { title: 'Image', aliases: ['project icon', 'project image'] },
  'project-agent-permissions.trust': { title: 'Workspace Trust', aliases: ['trust project', 'revoke trust'] },
  'project-agent-permissions.mode': { title: 'Permission Mode', aliases: ['allow all', 'ask', 'bypass'], needs: 'a trusted workspace' },
  'project-agent-permissions.directories': { title: 'Additional Directories', needs: 'a trusted workspace' },
  'project-agent-permissions.urls': { title: 'Allowed URL Patterns', aliases: ['allowed domains'], needs: 'a trusted workspace' },
  'project-agent-permissions.orchestration': { title: 'Project Orchestration', aliases: ['delegate tasks', 'delegation', 'target projects'] },
  'project-trackers.agent-access': { title: 'AI Agent Access', aliases: ['tracker tools'] },
  'project-trackers.local-prefix': { title: 'Local Number Prefix', aliases: ['issue key'] },
  'project-trackers.team-prefix': { title: 'Team Issue Key Prefix', aliases: ['issue key'] },
  'project-ai-providers.tracker-automation': { title: 'Tracker Automation', aliases: ['link commits'] },
  'project-worktrees.default-base': { title: 'Default base branch', aliases: ['base branch'] },
  'project-github.account': { title: 'Account for this project', aliases: ['github account', 'gh'], needs: 'a GitHub CLI account' },
} satisfies Record<`${RegisteredSettingsCategory}.${string}`, SettingsControl>;

export type SettingId = keyof typeof CONTROLS;

export const SETTINGS_CONTROLS: Readonly<Record<SettingId, SettingsControl>> = CONTROLS;
export const SETTING_IDS = Object.keys(CONTROLS) as SettingId[];

export const settingRoute = (id: SettingId) => id.slice(0, id.indexOf('.')) as RegisteredSettingsCategory;

export const requiredSetting = (id: SettingId) => SETTINGS_CONTROLS[id].requires as SettingId | undefined;

/** Whether the page can show the control on this computer and build. */
export function settingExistsHere(id: SettingId): boolean {
  const { only } = SETTINGS_CONTROLS[id];
  if (!only) return true;
  return only === 'dev' ? import.meta.env.DEV : process.platform === only;
}

/** Spread onto the smallest element that holds the control and its label. */
export const settingAnchor = (id: SettingId | undefined) => ({ 'data-setting-id': id });
