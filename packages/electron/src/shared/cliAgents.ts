import type { CliAgentId } from '@nimbalyst/runtime/ai/server/customCliPath';

/** How a CLI gets onto the computer. Nimbalyst installs npm packages itself, but never runs a vendor's script. */
type CliInstall =
  | { kind: 'npm'; package: string }
  | { kind: 'script'; command: string; windowsCommand?: string };

interface CliAgent {
  title: string;
  description: string;
  alpha?: true;
  /** Nimbalyst comes with its own version, so the CLI is optional. */
  builtIn?: true;
  /** On by default when its CLI is ready to use. */
  enablesItself?: true;
  /** The setting that holds the custom CLI path. */
  pathSetting: `ai.custom${string}Path`;
  cli: {
    name: string;
    /** The executable, without a file extension. */
    command: string;
    /** Where installers put it, relative to the home directory. An app started from the desktop often lacks these on its PATH. */
    locations: readonly string[];
    install: CliInstall;
    docsUrl: string;
    /** Signs in from a terminal. */
    loginCommand?: string;
  };
}

/**
 * Every agent that runs a command-line program. The shared settings page, the CLI lookup and the
 * settings search all work from this description, whatever protocol the agent speaks.
 */
export const CLI_AGENTS = {
  'claude-code': {
    title: 'Claude Agent',
    description: 'Agent mode uses the Claude Code SDK with a few extensions for added functionality in Nimbalyst. Has full MCP support with file system access, multi-file operations, and session persistence.',
    builtIn: true,
    pathSetting: 'ai.customClaudeCodePath',
    cli: {
      name: 'Claude Code CLI',
      command: 'claude',
      locations: ['.claude/local/claude', '.local/bin/claude'],
      install: { kind: 'npm', package: '@anthropic-ai/claude-code' },
      docsUrl: 'https://code.claude.com/docs/en/setup',
    },
  },
  'openai-codex': {
    title: 'OpenAI Codex',
    description: 'Advanced code generation and completion powered by OpenAI Codex models. Provides intelligent code suggestions and automated programming assistance.',
    builtIn: true,
    pathSetting: 'ai.customCodexPath',
    cli: {
      name: 'Codex CLI',
      command: 'codex',
      locations: ['.openai/codex/bin/codex', '.local/bin/codex'],
      install: { kind: 'npm', package: '@openai/codex' },
      docsUrl: 'https://developers.openai.com/codex/cli',
    },
  },
  opencode: {
    title: 'OpenCode',
    description: 'Open source coding agent with multi-model support. Works with Claude, OpenAI, Gemini, and local models through a unified interface.',
    alpha: true,
    pathSetting: 'ai.customOpenCodePath',
    cli: {
      name: 'OpenCode CLI',
      command: 'opencode',
      locations: ['.opencode/bin/opencode'],
      install: { kind: 'npm', package: 'opencode-ai' },
      docsUrl: 'https://github.com/sst/opencode',
    },
  },
  'copilot-cli': {
    title: 'GitHub Copilot',
    description: 'GitHub Copilot coding agent via the ACP (Agent Communication Protocol) server mode. Uses your existing Copilot CLI login for authentication.',
    alpha: true,
    pathSetting: 'ai.customCopilotPath',
    cli: {
      name: 'Copilot CLI',
      command: 'copilot',
      locations: ['.local/bin/copilot', '.npm-global/bin/copilot'],
      install: { kind: 'npm', package: '@github/copilot' },
      docsUrl: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference',
    },
  },
  'grok-build': {
    title: 'Grok Build',
    description: "xAI's Grok Build coding agent, run headlessly against your project. Uses your existing Grok CLI login.",
    alpha: true,
    enablesItself: true,
    pathSetting: 'ai.customGrokPath',
    cli: {
      name: 'Grok CLI',
      command: 'grok',
      locations: ['.grok/bin/grok', '.local/bin/grok'],
      install: { kind: 'script', command: 'curl -fsSL https://x.ai/cli/install.sh | bash' },
      docsUrl: 'https://docs.x.ai/build/cli/headless-scripting',
      loginCommand: 'grok login',
    },
  },
  'cursor-agent': {
    title: 'Cursor Agent',
    description: 'The Cursor coding agent, run headlessly against your project. Uses your existing Cursor CLI login.',
    alpha: true,
    enablesItself: true,
    pathSetting: 'ai.customCursorPath',
    cli: {
      name: 'Cursor CLI',
      command: 'cursor-agent', // Not `agent`: Grok and Cursor both install a link with that name.
      locations: ['.local/bin/cursor-agent'],
      install: { kind: 'script', command: 'curl -fsSL https://cursor.com/install | bash' },
      docsUrl: 'https://cursor.com/docs/cli/using',
      loginCommand: 'cursor-agent login',
    },
  },
  'antigravity-gemini-agent': {
    title: 'Gemini',
    description: "Gemini sessions run on Google's Antigravity CLI (agy).",
    alpha: true,
    enablesItself: true,
    pathSetting: 'ai.customAntigravityPath',
    cli: {
      name: 'Antigravity CLI',
      command: 'agy',
      locations: ['.local/bin/agy', '.agy/bin/agy', 'AppData/Local/agy/bin/agy.exe'],
      install: {
        kind: 'script',
        command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
        windowsCommand: 'irm https://antigravity.google/cli/install.ps1 | iex',
      },
      docsUrl: 'https://antigravity.google/docs/getting-started?tab=cli',
      loginCommand: 'agy login',
    },
  },
} as const satisfies Record<CliAgentId, CliAgent>;

export const CLI_AGENT_IDS = Object.keys(CLI_AGENTS) as CliAgentId[];

/** An agent's description, with the fields that only some agents have. */
export const cliAgent = (id: CliAgentId): CliAgent => CLI_AGENTS[id];

/** The command that installs an agent's CLI on this platform. */
export function cliInstallCommand(id: CliAgentId, platform: NodeJS.Platform = process.platform): string {
  const { install } = cliAgent(id).cli;
  if (install.kind === 'npm') return `npm install -g ${install.package}`;
  return (platform === 'win32' && install.windowsCommand) || install.command;
}
