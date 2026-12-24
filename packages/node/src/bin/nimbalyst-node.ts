#!/usr/bin/env node
/**
 * Two modes, one binary.
 *
 * One turn (the original, unchanged):
 *
 *   nimbalyst-node --config ./nimbalyst-node.config.json \
 *                  --workspace /path/to/repo \
 *                  --prompt "list the files in this directory"
 *
 * Long-running headless device:
 *
 *   nimbalyst-node serve --config ./nimbalyst-node.config.json
 *
 * `--config` is required in both and has no default. Everything the node needs
 * -- including any credentials -- comes from that file, never from the
 * environment: see `config.ts`.
 *
 * SSH bridge to a running host (what `ssh <alias> nimbalyst-node bridge` runs):
 *
 *   nimbalyst-node bridge [--nonce <hex>] [--state-dir <dir>]
 *
 * Reaching a running host without ssh, from its own terminal:
 *
 *   nimbalyst-node link [--name <name>]
 *   nimbalyst-node relay status|reset
 *
 * Each mode loads only what it uses. The bridge in particular never loads the
 * agent runtime or the database driver: it starts on every connect, and a
 * broken native module must not stop it reporting that the host is down.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { loadConfig } from '../config.js';

interface Args {
  config?: string;
  workspace?: string;
  prompt?: string;
  session?: string;
  stateDir?: string;
  nonce?: string;
  json?: boolean;
  help?: boolean;
}

const USAGE = `nimbalyst-node --config <file> --workspace <dir> --prompt <text>
nimbalyst-node serve --config <file>
nimbalyst-node host --config <file> [--state-dir <dir>]
nimbalyst-node bridge [--nonce <hex>] [--state-dir <dir>]
nimbalyst-node link [--state-dir <dir>] [--relay <url>] [--name <name>] [--yes] [--timeout <seconds>]
nimbalyst-node relay status|reset [--state-dir <dir>]

Run one turn:
  --config    <file>  Required. JSON config: databasePath and explicit trust.mode;
                      optional schemaDir, claudeCodePath, providerApiKeys, mcpServers.
  --workspace <dir>   Required. Workspace the agent runs in (the SDK's cwd).
  --prompt    <text>  Required. The user turn to run.
  --session   <id>    Optional. Continue an existing session instead of a new one.
  --json              Emit the result as JSON instead of streaming text.

Serve (long-running headless device):
  --config    <file>  Required. Must additionally set "sync" and "workspacesPath".

  Joins the user's personal sync as a headless device, claims create-session
  requests targeted at sync.deviceId, checks out the mapped repo branch, runs
  turns and streams transcripts. SIGTERM exits 0; a revoked credential exits 3.

Host (local socket, no sync account):
  --config    <file>  Required. databasePath and explicit trust.mode; "sync" is not needed.
  --state-dir <dir>   Optional. Defaults to ~/.nimbalyst-node. Must exist, be owned by
                      this user and not be group- or world-writable.

  Serves host session operations on <state-dir>/host.sock to clients running as
  the same OS user. Registered project directories are used in place.
  SIGTERM exits 0.

Bridge (what Nimbalyst runs over ssh):
  --state-dir <dir>   Optional. The running host's state directory; defaults to
                      ~/.nimbalyst-node.

  Joins stdin and stdout to the running host's <state-dir>/host.sock. Starts
  nothing and stores nothing. Exits 0 when either side closes, and 3 with a
  "nimbalyst-bridge error=" line on stdout when no host can be reached.

Link (let one of your computers reach the running host without SSH):
  --relay     <url>   Optional. An https address; defaults to Nimbalyst's own.
  --name      <name>  Optional. What this host is called on your other computers.
  --timeout   <s>     Optional. How long the code works: at most, and by default, 300.
  --yes               Let in whoever uses the code, without asking here. Anyone who
                      sees the code first gets full access to this host.

  Prints a code to paste in Nimbalyst, then asks before letting that computer in.
  Exits 0 when it is linked, 1 when it is not, and 2 when no host is running.

Relay:
  status              Whether it is on, this host's fingerprint, and who may use it.
  reset               Turn it off, remove every device and make new keys.
`;

/**
 * `bridge` is the only mode that takes `--nonce`; every other mode refuses it
 * as an unknown argument, as it did before the bridge existed.
 */
function parseArgs(argv: string[], mode: 'bridge' | 'other' = 'other'): Args {
  const args: Args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    switch (flag) {
      case '--config': args.config = argv[++i]; break;
      case '--workspace': args.workspace = argv[++i]; break;
      case '--prompt': args.prompt = argv[++i]; break;
      case '--session': args.session = argv[++i]; break;
      case '--state-dir': args.stateDir = argv[++i]; break;
      case '--nonce':
        if (mode !== 'bridge') throw new Error(`unknown argument: ${flag}`);
        args.nonce = argv[++i];
        break;
      case '--json': args.json = true; break;
      case '-h':
      case '--help': args.help = true; break;
      default:
        throw new Error(`unknown argument: ${flag}`);
    }
  }
  return args;
}

/**
 * SIGTERM is how a container asks for a shutdown, and it is the ONLY expected
 * end to `serve`. It must exit 0 -- a supervisor reading a non-zero code
 * restarts the process it just deliberately stopped.
 */
async function runServe(configPath: string): Promise<number> {
  // The handlers go in only after the mode's modules have loaded, the order
  // the static import gave. A signal during load ends the process by the
  // default disposition, with nothing started.
  const { serve } = await import('../serve/startServe.js');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  try {
    const { exitCode } = await serve({ config: loadConfig(configPath), signal: controller.signal });
    return exitCode;
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

async function runHost(configPath: string, stateDir?: string): Promise<number> {
  // Same order as `serve`: modules first, then the handlers.
  const { startLocalHost } = await import('../serve/startLocalHost.js');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    const { exitCode } = await startLocalHost({ config: loadConfig(configPath), ...(stateDir ? { stateDir: path.resolve(stateDir) } : {}), signal: controller.signal });
    return exitCode;
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

async function runBridgeCommand(stateDir?: string, nonce?: string): Promise<number> {
  const { runBridge } = await import('../serve/sshBridge.js');
  return runBridge({
    nonce,
    stateDir: stateDir ? path.resolve(stateDir) : path.join(os.homedir(), '.nimbalyst-node'),
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  });
}

async function runRelay(command: 'link' | 'relay', argv: string[]): Promise<number> {
  const { runRelayCommand } = await import('../cli/relay.js');
  const controller = new AbortController();
  // Once: a second Ctrl-C ends this at once, and the host clears up when the connection goes.
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    return await runRelayCommand(command, argv, { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, signal: controller.signal });
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);

  if (argv[0] === 'link' || argv[0] === 'relay') {
    if (argv.includes('--help') || argv.includes('-h')) {
      process.stdout.write(USAGE);
      return 0;
    }
    return runRelay(argv[0], argv.slice(1));
  }

  if (argv[0] === 'bridge') {
    const args = parseArgs(argv.slice(1), 'bridge');
    if (args.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (args.config || args.workspace || args.prompt || args.session || args.json) {
      process.stderr.write(`bridge takes only --nonce and --state-dir\n\n${USAGE}`);
      return 2;
    }
    return runBridgeCommand(args.stateDir, args.nonce);
  }

  if (argv[0] === 'host') {
    const args = parseArgs(argv.slice(1));
    if (args.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (!args.config) {
      process.stderr.write(`missing required argument: --config\n\n${USAGE}`);
      return 2;
    }
    return runHost(args.config, args.stateDir);
  }

  if (argv[0] === 'serve') {
    const args = parseArgs(argv.slice(1));
    if (args.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (!args.config) {
      process.stderr.write(`missing required argument: --config\n\n${USAGE}`);
      return 2;
    }
    return runServe(args.config);
  }

  const args = parseArgs(argv);

  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const missing = (['config', 'workspace', 'prompt'] as const).filter((key) => !args[key]);
  if (missing.length > 0) {
    process.stderr.write(`missing required argument(s): ${missing.map((m) => `--${m}`).join(', ')}\n\n${USAGE}`);
    return 2;
  }

  const config = loadConfig(args.config!);
  const workspacePath = path.resolve(args.workspace!);

  const { NimbalystNode } = await import('../NimbalystNode.js');
  const node = await NimbalystNode.open(config);
  try {
    const result = await node.runTurn({
      workspacePath,
      prompt: args.prompt!,
      sessionId: args.session,
      onChunk: args.json
        ? undefined
        : (chunk) => {
            if (chunk.type === 'text' && chunk.content) process.stdout.write(chunk.content);
            if (chunk.type === 'tool_call' && chunk.toolCall) {
              process.stdout.write(`\n[tool] ${chunk.toolCall.name}\n`);
            }
          },
    });

    if (args.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `\n\n--- session ${result.sessionId}: `
        + `${result.persistedMessageCount} message(s) persisted, `
        + `${result.toolCalls.length} tool call(s) ---\n`,
      );
    }

    if (result.error) {
      process.stderr.write(`turn ended with an error: ${result.error}\n`);
      return 1;
    }
    return 0;
  } finally {
    node.close();
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
