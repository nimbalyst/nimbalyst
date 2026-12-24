/**
 * Prove the packed agent host works when installed, away from this checkout.
 *
 *   node packages/node/scripts/verify-package.mjs [--tarball <file>] [--no-pnpm] [--keep] [--stop-timeout-ms <n>]
 *
 * Packs `package-dist/` (or takes a tarball already packed), installs it with
 * npm and with pnpm into empty folders, and runs the installed command under a
 * temporary HOME. Uses only Node's own modules, so this one file and a tarball
 * can be copied to another machine and run there.
 *
 * It starts no model turn. Codex is asked for its account status; signed out is
 * a pass, because the temporary HOME has no sign-in in it.
 *
 * `--no-pnpm` skips the pnpm install and says so. Without it a missing pnpm
 * is a failure, not a skip.
 *
 * Every process it starts is its own to end, after a failed check, a command
 * that hangs, or Ctrl-C, and every wait has a limit. The temporary folder goes
 * once each of them is known to have ended. If one is not, the run fails, and
 * the folder stays and is named, because something may still be using it.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const PACKAGE = '@nimbalyst/agent-host';
const START_TIMEOUT_MS = 30_000;
const REPLY_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 600_000;
/** After SIGKILL, how long until an end that has not been seen is not waited for. */
const KILL_CONFIRM_MS = 5_000;
/** After the exit, how long the output pipes get to close. Something that left the group can hold them. */
const DRAIN_MS = 1_000;
const scriptFile = fileURLToPath(import.meta.url);

// Set by `main`.
let work;
let processes;
let failures = 0;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const LATE = Symbol('late');

/** The promise's value, or LATE once `ms` have passed. Leaves no timer to hold the script open. */
async function within(ms, promise) {
  let timer;
  // Through setImmediate: when this script itself was busy past the deadline, what already happened is heard first.
  const late = new Promise((resolve) => { timer = setTimeout(() => setImmediate(resolve, LATE), ms); });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs one command: `node -e <this> <grace ms> <command> <args...>`, spawned
 * detached so that it leads a process group, with the command inside it.
 *
 * It signals only its own group. A live process keeps its id and its group's
 * from being reused, so that group cannot be anyone else's; nobody can say that
 * once it has been reaped, which is why this script sends nothing after a
 * process's `exit`. SIGTERM, or fd 3 closing (this script is gone), makes it
 * send the group SIGTERM and, after the grace, SIGKILL. When the command ends by
 * itself, what it left running in the group is killed with the supervisor.
 *
 * On fd 3, which the command does not inherit, it waits for a first byte before
 * starting anything and reports `starting`, then `error`, `exit` or `killed`.
 * This is the rule of the runtime's supervisedProcess.ts, for macOS and Linux.
 */
export const SUPERVISOR_SOURCE = `'use strict';
const { spawn } = process.getBuiltinModule('child_process');
const fs = process.getBuiltinModule('fs');
const net = process.getBuiltinModule('net');
const [grace, command, ...args] = process.argv.slice(1);
let started = false, stopping = false, finished = false, killTimer;
const report = (event) => { try { fs.writeSync(3, JSON.stringify(event) + '\\n'); } catch {} };
const signalGroup = (signal) => { try { process.kill(-process.pid, signal); } catch {} };
function finish(event) {
  if (finished) return;
  finished = true;
  clearTimeout(killTimer);
  report(event);
  signalGroup('SIGKILL');
}
function stop() {
  if (stopping || finished) return;
  stopping = true;
  if (!started) process.exit(0);
  signalGroup('SIGTERM');
  killTimer = setTimeout(() => finish({ killed: true }), Number(grace));
}
function fail(error) {
  finished = true;
  report({ error: error.message });
  process.exit(0);
}
function begin() {
  if (started || stopping) return;
  started = true;
  report({ starting: true });
  const none = fs.openSync('/dev/null', 'r');
  try {
    const target = spawn(command, args, { stdio: ['inherit', 'inherit', 'inherit', none] });
    target.on('error', (error) => { if (target.pid === undefined) fail(error); });
    target.on('exit', (code, signal) => finish({ exit: code ?? signal }));
  } catch (error) {
    fail(error);
  }
  fs.closeSync(none);
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, stop);
const lifeline = new net.Socket({ fd: 3, readable: true, writable: false });
const ended = () => { if (finished) process.exit(1); else stop(); };
lifeline.on('data', begin);
for (const event of ['end', 'error', 'close']) lifeline.on(event, ended);
`;

/**
 * The processes this script is responsible for, and the folder they use.
 * `spawn`, `kill` and `remove` are parameters for the tests.
 */
export function createProcesses({
  work, stopTimeoutMs, keep = false, spawn = nodeSpawn,
  kill = (pid, signal) => process.kill(pid, signal),
  remove = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }),
}) {
  const running = new Set();
  /** Processes that may still be there, as text. Never emptied: nothing later can prove they ended. */
  const unconfirmed = [];
  let closing = false;
  let cleaned;

  /**
   * Start a command under its own supervisor. A command that cannot start is an
   * outcome like any other: `result.error`, never an unhandled event.
   */
  function start(command, args, { env = process.env, stdin = 'ignore' } = {}) {
    assert(!closing, 'interrupted');
    const child = spawn(process.execPath, ['-e', SUPERVISOR_SOURCE, String(stopTimeoutMs), command, ...args], {
      cwd: work, env, stdio: [stdin, 'pipe', 'pipe', 'pipe'], detached: true,
    });
    const owned = { child, name: `${path.basename(command)} ${args[0] ?? ''}`.trim(), stdout: '', stderr: '', reports: '', exited: null, escalated: false, groupKilled: false, result: null };
    running.add(owned);
    const lifeline = child.stdio[3];
    for (const [stream, key] of [[child.stdout, 'stdout'], [child.stderr, 'stderr'], [lifeline, 'reports']]) {
      stream?.setEncoding('utf8').on('data', (chunk) => { owned[key] += chunk; });
    }
    child.stdin?.on('error', () => {});
    lifeline?.on('error', () => {});
    owned.ended = new Promise((resolve) => {
      owned.settle = (result) => {
        if (owned.result) return;
        owned.result = result;
        running.delete(owned);
        if (result.unconfirmed) unconfirmed.push(result.error.message);
        // Nothing the process left open may hold this script open.
        for (const stream of [child.stdin, child.stdout, child.stderr, lifeline]) stream?.destroy();
        resolve(result);
      };
    });
    // Without a pid it never ran. With one, `error` is only a signal that could not be sent.
    child.on('error', (error) => { if (child.pid === undefined) owned.settle({ code: null, error }); });
    child.once('exit', (code, signal) => {
      owned.exited = signal ?? code;
      // `close` follows once everything is read.
      child.once('close', () => owned.settle(outcome(owned)));
      void within(DRAIN_MS, owned.ended).then((result) => { if (result === LATE) owned.settle(outcome(owned)); });
    });
    if (child.pid !== undefined) lifeline?.write('go\n');
    return owned;
  }

  /**
   * How it ended, once the supervisor has gone. How the command ended and
   * whether something had to be killed are separate facts: `killed` says in
   * words what was, and is a failure whatever `code` is. A supervisor ending
   * its own group after the command has exited is the normal end, not a kill.
   * `unconfirmed` is a failure of its own and comes without `killed`.
   */
  function outcome(owned) {
    const said = Object.assign({}, ...owned.reports.split('\n').slice(0, -1).map((line) => JSON.parse(line)));
    const result = commandEnd(owned, said);
    if (result.unconfirmed || !(said.killed || owned.escalated)) return result;
    const commandEnded = said.error !== undefined || said.exit !== undefined;
    return { ...result, killed: commandEnded ? 'ended, but its supervisor did not and had to be killed' : `did not stop within ${stopTimeoutMs} ms of SIGTERM and was killed` };
  }

  function commandEnd({ name, exited, groupKilled }, said) {
    if (said.error) return { code: null, error: new Error(said.error) };
    if (said.exit !== undefined) return { code: said.exit };
    if (said.killed || groupKilled) return { code: 'SIGKILL' };
    if (!said.starting) return { code: null, error: new Error(`${name} was not started: its supervisor ended first (${exited})`) };
    // Killed from outside. The group is no longer ours to signal, and may not be empty.
    return { code: null, unconfirmed: true, error: new Error(`${name} may still be running: its supervisor ended first (${exited})`) };
  }

  /** Whether the supervisor's id is still certain to be the supervisor's. */
  function owns({ child, exited }) {
    return child.pid > 0 && exited === null && child.exitCode === null && child.signalCode === null;
  }

  /**
   * Ask a process to end. Its supervisor kills it if it does not; this script
   * kills the supervisor's group only if that did not happen either. Resolves
   * with the result, which is `unconfirmed` when no end was seen.
   */
  function stop(owned) {
    owned.stopped ??= (async () => {
      // Node reaps every child that has ended before it runs the first `exit` callback. By the
      // next turn all of those have run, so what `owns` says is true of this process too.
      await new Promise(setImmediate);
      if (owns(owned)) owned.child.kill('SIGTERM');
      const ended = await within(stopTimeoutMs + KILL_CONFIRM_MS, owned.ended);
      if (ended !== LATE) return ended;
      let why = '';
      if (owns(owned)) {
        // It missed its deadline, whatever comes of the signal.
        owned.escalated = true;
        owned.groupKilled = true;
        try {
          kill(-owned.child.pid, 'SIGKILL');
        } catch (error) {
          owned.groupKilled = false;
          why = `: ${error.message}`;
        }
      }
      if (await within(KILL_CONFIRM_MS, owned.ended) === LATE) {
        owned.child.unref();
        owned.settle({ code: null, unconfirmed: true, error: new Error(`${owned.name} may still be running in process group ${owned.child.pid}: it was not seen to end after SIGKILL${why}`) });
      }
      return owned.result;
    })();
    return owned.stopped;
  }

  /** Run to the end, or to the timeout. Resolves with what happened; never rejects on a failure. */
  async function run(command, args, { env, timeout = INSTALL_TIMEOUT_MS } = {}) {
    const owned = start(command, args, { env });
    const ended = await within(timeout, owned.ended);
    const { stdout, stderr } = owned;
    if (ended !== LATE) return { code: ended.error || ended.killed ? null : ended.code, why: ended.error?.message ?? ended.killed ?? ended.code, stdout, stderr };
    const { error } = await stop(owned);
    return { code: null, why: `no end within ${timeout} ms${error ? `; ${error.message}` : ''}`, stdout: owned.stdout, stderr: owned.stderr };
  }

  /**
   * End everything still running, then remove the folder if all of it is known
   * to have ended. Prints what went wrong and resolves with how many things did.
   */
  function cleanUp() {
    closing = true;
    cleaned ??= (async () => {
      const problems = [];
      await Promise.all([...running].map(async (owned) => {
        const { killed } = await stop(owned);
        if (killed) problems.push(`${owned.name} ${killed}`);
      }));
      if (unconfirmed.length > 0) problems.push(`kept ${work}\n        ${unconfirmed.join('\n        ')}`);
      else if (keep) console.log(`kept ${work}`);
      else {
        try {
          remove(work);
        } catch (error) {
          problems.push(`could not remove ${work}: ${error.message}`);
        }
      }
      for (const problem of problems) console.log(`  FAIL  ${problem}`);
      return problems.length;
    })();
    return cleaned;
  }

  return { start, stop, run, cleanUp };
}

async function mustRun(command, args, options) {
  const result = await processes.run(command, args, options);
  assert(result.code === 0, `${command} ${args.join(' ')} did not succeed: ${result.why}\n${result.stdout}${result.stderr}`);
  return result;
}

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

const mb = (bytes) => `${(bytes / 1e6).toFixed(bytes < 1e7 ? 2 : 0)} MB`;
const diskSize = (dir) => filesUnder(dir).reduce((sum, file) => sum + lstatSync(file).blocks * 512, 0);

/** Poll until `probe` has a value. It must be synchronous: only the time between calls is limited. */
async function waitFor(what, timeoutMs, probe) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    assert(Date.now() < deadline, `timed out waiting for ${typeof what === 'function' ? what() : what}`);
    await delay(50);
  }
}

/** What the tarball holds. */
async function checkTarball(tarball) {
  const dir = path.join(work, 'unpacked');
  mkdirSync(dir);
  await mustRun('tar', ['-xzf', tarball, '-C', dir]);
  const root = path.join(dir, 'package');
  const files = filesUnder(root);
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  console.log(`tarball: ${manifest.name}@${manifest.version}, ${files.length} files, ${mb(statSync(tarball).size)} packed, ${mb(files.reduce((sum, file) => sum + statSync(file).size, 0))} unpacked`);

  assert(manifest.name === PACKAGE, `the package is named ${manifest.name}`);
  const declared = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'].flatMap((key) => Object.keys(manifest[key] ?? {}));
  const ours = declared.filter((name) => name.startsWith('@nimbalyst/'));
  assert(ours.length === 0, `package.json depends on ${ours.join(', ')}`);
  const importsOurs = /(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\(|\bresolve\s*\()\s*["'`]@nimbalyst\//;
  const importing = files.filter((file) => /\.[cm]?js$/.test(file) && importsOurs.test(readFileSync(file, 'utf8')));
  assert(importing.length === 0, `these files import a @nimbalyst package: ${importing.join(', ')}`);
  console.log('  ok    f. nothing imports or depends on a @nimbalyst package');
  return manifest;
}

/** How a process ended and what it printed, for a failure message. */
function describe({ result, stdout, stderr }) {
  return `${result?.error?.message ?? result?.code ?? 'still running'}\n${stdout}${stderr}`;
}

/** Talk to the host the way ssh does: through `bridge` on stdin and stdout. */
function openBridge(command, env) {
  const nonce = randomBytes(16).toString('hex');
  const bridge = processes.start(command, ['bridge', '--nonce', nonce], { env, stdin: 'pipe' });
  const line = (what, match) => waitFor(what, REPLY_TIMEOUT_MS, () => {
    const found = bridge.stdout.split('\n').slice(0, -1).find(match);
    assert(found || !bridge.result, `the bridge ended: ${describe(bridge)}`);
    return found;
  });
  let nextId = 0;
  return {
    preamble: async () => {
      await line('the bridge line', (text) => text === `nimbalyst-bridge nonce=${nonce} bridge=1`);
      await line('the host marker', (text) => text === 'nimbalyst-host framing=1');
    },
    request: async (frame) => {
      const reqId = `verify-${++nextId}`;
      bridge.child.stdin.write(`${JSON.stringify({ ...frame, reqId })}\n`);
      return JSON.parse(await line(`the reply to ${frame.type}`, (text) => text.startsWith('{') && JSON.parse(text).reqId === reqId));
    },
    close: () => processes.stop(bridge),
  };
}

/** Checks a to e against one installed copy. Returns its report, so two installs can be checked at once. */
async function checkInstall({ label, command, packageRoot, home, version, pathDirs = [] }) {
  const report = [];
  // Only what the command needs, so nothing on this machine (keys, sign-ins, NODE_PATH) can stand in for the install.
  const env = {
    PATH: [...pathDirs, path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter),
    HOME: home,
    TMPDIR: work,
    LANG: 'C.UTF-8',
  };
  const stateDir = path.join(home, '.nimbalyst-node');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const configFile = path.join(stateDir, 'config.json');
  writeFileSync(configFile, '{ "databasePath": "./nimbalyst.sqlite", "trust": { "mode": "bypass-all" } }\n');
  const packageRequire = createRequire(path.join(realpathSync(packageRoot), 'dist/chunks/verify.js'));

  let host;
  const check = async (name, body) => {
    try {
      const note = await body();
      report.push(`  ok    ${name}${note ? ` (${note})` : ''}`);
    } catch (error) {
      failures += 1;
      report.push(`  FAIL  ${name}\n        ${error.message.trim().replaceAll('\n', '\n        ')}`);
    }
  };

  let help = '';
  await check('a. --help exits 0', async () => {
    const { stdout } = await mustRun(command, ['--help'], { env });
    assert(stdout.includes('nimbalyst-node host --config'), `unexpected help text: ${stdout}`);
    help = stdout;
  });

  await check('b. host starts with no schemaDir and listens on its socket', async () => {
    host = processes.start(command, ['host', '--config', configFile], { env });
    const socket = path.join(stateDir, 'host.sock');
    await waitFor(() => `${socket}\n${describe(host)}`, START_TIMEOUT_MS, () => {
      assert(!host.result, `the host ended: ${describe(host)}`);
      return existsSync(socket) && lstatSync(socket).isSocket();
    });
  });

  let bridge;
  await check('c. a hello through bridge is answered', async () => {
    bridge = openBridge(command, env);
    await bridge.preamble();
    const reply = await bridge.request({
      type: 'hello', protocol: { min: 1, max: 1 }, client: { name: 'verify-package', version: '0', instanceId: randomBytes(8).toString('hex') },
    });
    const result = reply.result ?? reply;
    assert(result.protocol === 1, `expected protocol 1: ${JSON.stringify(reply)}`);
    assert(result.host?.version === version, `expected version ${version}: ${JSON.stringify(reply)}`);
    return `protocol ${result.protocol}, version ${result.host.version}, ${result.host.platform}`;
  });

  await check('d. the host finds Claude and Codex answers account/read', async () => {
    const reply = await bridge.request({ type: 'listProviders' });
    const providers = Object.fromEntries((reply.result ?? reply).providers?.map((status) => [status.provider, status]) ?? []);
    const claude = providers['claude-code'];
    const codex = providers['openai-codex'];
    assert(claude?.installed === true, `Claude: ${JSON.stringify(claude ?? reply)}`);
    assert(codex?.installed === true && ['signedIn', 'notSignedIn'].includes(codex.signIn), `Codex: ${JSON.stringify(codex ?? reply)}`);
    return `Claude found; Codex ${codex.signIn}`;
  });
  const closed = await bridge?.close();
  if (closed?.killed || closed?.unconfirmed) {
    failures += 1;
    report.push(`  FAIL  the bridge did not stop when asked: ${closed.killed ? `it ${closed.killed}` : closed.error.message}`);
  }

  // The relay's commands are a chunk of their own that nothing above loads. A version from before them says so here.
  if (help.includes('nimbalyst-node relay status')) {
    await check('g. relay status from this install answers for a host nobody linked', async () => {
      const { code, why, stdout, stderr } = await processes.run(command, ['relay', 'status'], { env, timeout: REPLY_TIMEOUT_MS });
      assert(code === 0 && stdout.includes('Nobody has linked this host'), `${why}: ${stdout}${stderr}`);
      const made = readdirSync(stateDir).filter((name) => name.startsWith('relay'));
      assert(made.length === 0, `asking made ${made.join(', ')} in ${stateDir}`);
      return 'relay off, no relay file made';
    });
  } else {
    report.push('  --    g. relay status: NOT RUN (this version has no relay command)');
  }

  await check('b. the host stops cleanly, every packaged migration applied', async () => {
    assert(!host.result, `the host is not running: ${describe(host)}`);
    const { code, killed } = await processes.stop(host);
    assert(!killed, `the host ${killed}`);
    assert(code === 0, `the host ended: ${describe(host)}`);
    const expected = readdirSync(path.join(packageRoot, 'schemas')).filter((name) => name.endsWith('.sql')).length;
    const Database = packageRequire('better-sqlite3');
    const db = new Database(path.join(stateDir, 'nimbalyst.sqlite'), { readonly: true });
    const { applied } = db.prepare('SELECT count(*) AS applied FROM _migrations').get();
    db.close();
    assert(expected > 0 && applied === expected, `${applied} of ${expected} migrations applied`);
    return `${applied} migrations`;
  });

  await check('e. bridge reports a missing host without the database driver', async () => {
    const driver = path.dirname(packageRequire.resolve('better-sqlite3/package.json'));
    assert(driver.startsWith(work + path.sep), `better-sqlite3 resolved outside the install: ${driver}`);
    rmSync(driver, { recursive: true });
    const { code, why, stdout } = await processes.run(command, ['bridge'], { env, timeout: REPLY_TIMEOUT_MS });
    assert(code === 3 && /^nimbalyst-bridge error=\{.*"hostNotRunning"/m.test(stdout), `${why}: ${stdout}`);
    // The same copy must fail as a host, or the deletion proved nothing.
    const without = await processes.run(command, ['host', '--config', configFile], { env, timeout: REPLY_TIMEOUT_MS });
    assert(without.code !== null && without.code !== 0 && /better-sqlite3/.test(without.stderr), `the host started without its database driver: ${without.why}`);
    return 'exit 3';
  });

  return `${label}\n${report.join('\n')}`;
}

async function verifyNpm(tarball, version) {
  const prefix = path.join(work, 'npm');
  mkdirSync(prefix);
  const { stdout, stderr } = await mustRun('npm', ['install', '-g', '--prefix', prefix, '--no-fund', '--no-audit', tarball]);
  const packageRoot = path.join(prefix, 'lib/node_modules', PACKAGE);
  const size = mb(diskSize(prefix));
  const warnings = `${stdout}${stderr}`.split('\n').filter((line) => /^npm (warn|error)/i.test(line)).map((line) => `\n  ${line}`).join('');
  return checkInstall({
    label: `npm ${(await mustRun('npm', ['--version'])).stdout.trim()} global install: ${size} on disk${warnings}`,
    command: path.join(prefix, 'bin/nimbalyst-node'), packageRoot, home: path.join(work, 'h1'), version,
  });
}

async function verifyPnpm(tarball, version) {
  const pnpmVersion = (await mustRun('pnpm', ['--version'])).stdout.trim();
  // The machine's own store, so an install the machine already has is not downloaded again; everything else is temporary.
  const store = (await mustRun('pnpm', ['store', 'path'])).stdout.trim();
  const pnpmHome = path.join(work, 'pnpm');
  const binDir = path.join(pnpmHome, 'bin');
  mkdirSync(binDir, { recursive: true });
  const env = { ...process.env, PNPM_HOME: pnpmHome, PATH: [binDir, pnpmHome, process.env.PATH].join(path.delimiter) };
  await mustRun('pnpm', ['add', '-g', '--store-dir', store, `--config.global-dir=${path.join(pnpmHome, 'global')}`, `--config.global-bin-dir=${binDir}`, tarball], { env });
  const packageRoot = installedPackageRoot(path.join(pnpmHome, 'global'));
  assert(packageRoot, `pnpm installed no ${PACKAGE} under ${pnpmHome}`);
  return checkInstall({
    label: `pnpm ${pnpmVersion} global install: ${mb(diskSize(path.join(pnpmHome, 'global')))} on disk`,
    command: path.join(binDir, 'nimbalyst-node'), packageRoot, home: path.join(work, 'h2'), version,
  });
}

/** The installed package's folder under pnpm's global folder, whose layout differs between pnpm versions. */
function installedPackageRoot(dir) {
  const found = filesUnder(dir).find((file) => file.endsWith(`${path.sep}node_modules${path.sep}${PACKAGE}${path.sep}package.json`));
  return found && path.dirname(found);
}

/** The whole verification. Returns the exit code. `overrides` are for the tests; see `createProcesses`. */
export async function main(argv, overrides) {
  const { values: flags } = parseArgs({
    args: argv,
    options: { tarball: { type: 'string' }, 'no-pnpm': { type: 'boolean' }, keep: { type: 'boolean' }, 'stop-timeout-ms': { type: 'string', default: '10000' } },
  });
  // Under /tmp, not os.tmpdir(): a Unix socket path is limited to about 104 bytes and macOS's per-user temp folder uses half of it.
  work = realpathSync(mkdtempSync('/tmp/agent-host-'));
  console.log(`working in ${work}`);
  failures = 0;
  processes = createProcesses({ work, stopTimeoutMs: Number(flags['stop-timeout-ms']), keep: flags.keep, ...overrides });

  // The processes are not in the terminal's own group, so Ctrl-C reaches only this script.
  const handlers = [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]].map(([signal, code]) => [signal, async () => {
    console.log(`interrupted by ${signal}`);
    await processes.cleanUp();
    process.exit(code);
  }]);
  for (const [signal, handler] of handlers) process.once(signal, handler);

  try {
    let tarball = flags.tarball && path.resolve(flags.tarball);
    if (!tarball) {
      const staged = path.resolve(path.dirname(scriptFile), '../package-dist');
      assert(existsSync(path.join(staged, 'package.json')), `nothing is staged in ${staged}; run build-package.mjs first`);
      // npm runs from the temporary folder: this repository's devEngines names pnpm.
      await mustRun('npm', ['pack', staged, '--pack-destination', work]);
      tarball = path.join(work, readdirSync(work).find((name) => name.endsWith('.tgz')));
    }
    console.log(`${process.platform} ${process.arch}, Node ${process.version}`);
    const { version } = await checkTarball(tarball);

    const installs = [verifyNpm(tarball, version)];
    if (!flags['no-pnpm']) installs.push(verifyPnpm(tarball, version));
    for (const result of await Promise.allSettled(installs)) {
      if (result.status === 'rejected') failures += 1;
      console.log(result.status === 'fulfilled' ? result.value : `  FAIL  ${result.reason.message}`);
    }
    if (flags['no-pnpm']) console.log('pnpm global install: NOT RUN (--no-pnpm)');
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${error.message}`);
  } finally {
    failures += await processes.cleanUp();
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
  console.log(failures ? `${failures} failed` : 'all checks passed');
  return failures ? 1 : 0;
}

// Both sides resolved: run through a symlink (macOS's /tmp is one), the two paths differ.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(scriptFile)) process.exitCode = await main(process.argv.slice(2));
