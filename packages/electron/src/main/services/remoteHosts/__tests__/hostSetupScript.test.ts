// @vitest-environment node
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, lstatSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { describe, expect, it, onTestFinished, type TestContext } from 'vitest';
import { HOST_SETUP_HELPER_FUNCTIONS } from '../hostSetupHelper';
import { HOST_NODE_RANGE, HOST_PACKAGE_NAME, HOST_PACKAGE_VERSION, HOST_SETUP_SCRIPT, type HostSetupRemoteAction } from '../hostSetupScript';

/**
 * The setup script itself, run by this machine's `sh` as sshd would run it: on
 * stdin, in a temporary home, with a PATH of its own. `node` there is this
 * node; `npm` is a stub that lays down a tiny host, which takes an exclusive
 * SQLite lock on `host.lock` and listens on `host.sock` as the real one does.
 * No network, no real npm.
 *
 * Every stub connects to the test over a socket and lives exactly as long as
 * that connection: it reports what it does there, does what it is told, and
 * ends when the test does, however the test ends. Nothing here waits a fixed
 * time for something to have happened.
 */

const require_ = createRequire(import.meta.url);
interface Db { exec(sql: string): void; prepare(sql: string): { get(): unknown }; close(): void }
const Database = (require_('node:sqlite') as { DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => Db }).DatabaseSync;
const REPO = join(__dirname, '../../../../../../..');
/** dash where there is one, which has none of bash's extras (as busybox ash has not). */
const STRICT_SH = existsSync('/bin/dash') ? '/bin/dash' : '/bin/sh';

const LEASH = (control: string, who: string) => `
require('fs').appendFileSync(${JSON.stringify(`${control}-${who}`)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const leash = require('net').connect(${JSON.stringify(control)});
leash.on('error', () => process.exit(9));
leash.on('close', () => process.exit(9));
const tell = (event, more) => leash.write(JSON.stringify({ event, ...more }) + '\\n');
tell('up', { who: ${JSON.stringify(who)}, pid: process.pid, ppid: process.ppid, bridge: process.env.NIMBALYST_BRIDGE });
// Ends once what was told is out.
const leave = (code) => { leash.removeAllListeners('close'); leash.end(() => process.exit(code)); };
const told = (does) => leash.on('data', (chunk) => { for (const line of String(chunk).split('\\n')) if (line) does[line](); });
`;

const STUB_HOST = (control: string) => `
if (process.argv[2] === '--help') { require('fs').appendFileSync(${JSON.stringify(`${control}-tried`)}, '[]\\n'); process.exit(0); }
const fs = require('fs'), path = require('path');
const dir = process.argv[process.argv.indexOf('--state-dir') + 1];
if (fs.existsSync(path.join(dir, 'broken'))) { console.error('[nimbalyst-node] cannot open the database: disk I/O error'); process.exit(1); }
const lock = new (require('node:sqlite').DatabaseSync)(path.join(dir, 'host.lock'));
// Kept reachable, as the real host keeps its own: a connection that is garbage collected closes and lets the lock go.
globalThis.hostLock = lock;
try { lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;'); } catch (e) { console.error('[nimbalyst-node] another host owns the state directory'); process.exit(1); }
${LEASH(control, 'host')}
const server = require('net').createServer((s) => { s.on('error', () => {}); s.end(); });
const listen = () => server.listen(path.join(dir, 'host.sock'), () => tell('serving'));
// What a person does at that moment.
const meanwhile = (when) => { const file = path.join(dir, when + '.js'); if (fs.existsSync(file)) require(file); };
told({ crash: () => process.exit(7), listen, deafen: () => server.close(() => tell('deaf')) });
fs.rmSync(path.join(dir, 'host.sock'), { force: true });
meanwhile('on-start');
const once = (name) => { const there = fs.existsSync(path.join(dir, name)); fs.rmSync(path.join(dir, name), { force: true }); return there; };
if (once('fails-once')) leave(1);
else if (!once('deaf-once') && !fs.existsSync(path.join(dir, 'deaf'))) listen();
process.on('SIGTERM', () => {
  tell('SIGTERM');
  meanwhile('on-stop');
  if (!fs.existsSync(path.join(dir, 'stubborn'))) leave(0);
});
`;

/**
 * For `machine`'s `replace`: the helper with another `fs`. `code` changes `fs` and may use `real`, `state`, `install`, `action`,
 * `config(databasePath)` and `once(key)`, true the first time on this machine. No single quote in it: the script quotes the helper with those.
 */
const withFs = (code: string) => (root: string): [string, string] => ['var fs = require("fs"), path', `var fs = Object.assign({}, require("fs"));
{ let real = require("fs"), state = "${root}/home/.nimbalyst-node", install = state + "/install", action = process.argv[1];
  let config = (databasePath) => real.writeFileSync(state + "/config.json", JSON.stringify({ databasePath }));
  let once = (key) => { try { real.writeFileSync("${root}/once-" + key, "", { flag: "wx" }); return true; } catch (e) { return false; } };
  let after = (does) => { fs.renameSync = (from, to) => { real.renameSync(from, to); does(from, to); }; }, before = (does) => { fs.renameSync = (from, to) => { does(from, to); real.renameSync(from, to); }; };
  ${code} }
var path`];
/** The last thing an uninstall sets aside: all of the program is out of its place then. */
const SET_ASIDE = 'action === "uninstall" && from === install + "/nimbalyst-setup.json"';
/** What Nimbalyst left in the state directory beside the install folder. */
const leftovers = (state: string) => readdirSync(state).filter((name) => name.startsWith('.nimbalyst'));

const SPOILS_SWAP = "require('fs').rmSync(__dirname + '/install/next/node_modules', { recursive: true });";
/** A person moves the database to `at` in the state directory and says so in the config, spelled as JSON also allows. */
const MOVES_DATA = (at: string) => `const fs = require('fs'), path = require('path'), to = path.join(__dirname, ${JSON.stringify(at)}); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, 'sessions'); fs.writeFileSync(path.join(__dirname, 'config.json'), '{ "databas\\\\u0065Path": ' + JSON.stringify('./' + ${JSON.stringify(at)}) + ' }');`;

const AGENT = `@openai/codex-${process.platform}-${process.arch}`;
/** As in the real package: under a folder named for the target it was built for. */
const CODEX_PROGRAM = 'vendor/some-target/bin/codex';
const CLAUDE = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;

/**
 * Lays the host and an agent's package down at once, unless `npm-holds` exists:
 * then it leaves the agent half written, says so, and goes on when it is told.
 * As the real one was seen to, it takes a package folder that is already there
 * for whole, and ends with code 0 when it has to leave out an optional package
 * (`npm-omits-codex`, `npm-omits-claude`).
 */
const STUB_NPM = (control: string, root: string) => `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('11.0.0'); process.exit(0); }
const fs = require('fs'), path = require('path');
const mode = (name) => fs.existsSync(path.join(${JSON.stringify(root)}, name));
${LEASH(control, 'npm')}
// Neither stream of npm's is the script's voice.
console.log('nimbalyst-setup action=setup run=r1 outcome=ok');
if (mode('npm-stubborn')) process.on('SIGTERM', () => tell('SIGTERM'));
const modules = path.join(process.argv[process.argv.indexOf('--prefix') + 1], 'node_modules');
const packages = [
  ['@nimbalyst/agent-host', { version: '0.1.0', dependencies: { '@openai/codex': '1' }, optionalDependencies: { ${JSON.stringify(CLAUDE)}: '1' } }, 'dist/bin/nimbalyst-node.js', ${JSON.stringify(STUB_HOST(control))}],
  ['@openai/codex', { version: '1', optionalDependencies: { ${JSON.stringify(AGENT)}: '1', '@openai/codex-other-cpu': '1' } }, 'index.js', ''],
  ...(mode('npm-omits-claude') ? [] : [[${JSON.stringify(CLAUDE)}, { version: '1' }, 'claude', 'claude']]),
  ...(mode('npm-omits-codex') ? [] : [[${JSON.stringify(AGENT)}, { version: '1' }, ${JSON.stringify(CODEX_PROGRAM)}, 'the whole agent']]),
].filter(([name]) => !fs.existsSync(path.join(modules, name)));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const install = () => {
  if (mode('npm-fails')) { console.error('npm error code ENOSPC'); return leave(228); }
  for (const [name, manifest, file, text] of packages) {
    write(path.join(modules, name, file), text);
    write(path.join(modules, name, 'package.json'), JSON.stringify({ name, ...manifest }));
  }
  leave(0);
};
told({ install });
if (mode('npm-holds')) {
  for (const [name, manifest, file, text] of packages) {
    write(path.join(modules, name, file), name === ${JSON.stringify(AGENT)} ? 'the wh' : text);
    if (name !== ${JSON.stringify(AGENT)}) write(path.join(modules, name, 'package.json'), JSON.stringify({ name, ...manifest }));
  }
  tell('half');
} else install();
`;

interface Stub { who: string; pid: number; ppid: number; bridge?: string; tell(line: string): void; heard(event: string): Promise<void>; ended: Promise<void>; alive(): boolean }

function machine({ onTestFinished: finished, signal }: Pick<TestContext, 'onTestFinished' | 'signal'>, options: { shell?: string; edit?: Record<string, number>; replace?: (root: string) => [string, string] } = {}) {
  // Short: a unix socket's path has a limit.
  const root = realpathSync(mkdtempSync('/tmp/e16s-'));
  const [home, bin, control] = [join(root, 'home'), join(root, 'bin'), join(root, 'ctl')];
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(bin);
  const state = join(home, '.nimbalyst-node');
  const executable = (file: string, text: string) => { writeFileSync(file, text); chmodSync(file, 0o755); };
  const stubNode = (file: string, version?: string) => executable(file, `#!/bin/sh\n${version ? `if [ "$1" = -p ]; then echo "${version} 9 ${file}"; exit 0; fi\n` : ''}exec '${process.execPath}' "$@"\n`);
  const stubNpm = (file: string) => executable(file, STUB_NPM(control, root));
  stubNode(join(bin, 'node'));
  stubNpm(join(bin, 'npm'));
  let script = HOST_SETUP_SCRIPT;
  for (const [bound, ms] of Object.entries(options.edit ?? {})) {
    const shorter = script.replace(new RegExp(`\\b${bound} = \\d+`), `${bound} = ${ms}`);
    if (shorter === script) throw new Error(`the script has no ${bound}`);
    script = shorter;
  }

  if (options.replace) {
    const [from, to] = options.replace(root);
    if (script.split(from).length !== 2) throw new Error(`the script does not hold this once: ${from}`);
    script = script.replace(from, () => to);
  }

  /** The arguments of every stub of a kind started so far; written before anything else it does. */
  const calls = (who: string) => (existsSync(`${control}-${who}`) ? readFileSync(`${control}-${who}`, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : []);
  const all: Stub[] = [];
  const sockets = new Set<Socket>();
  const waiting: Array<() => void> = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    const events: string[] = [];
    const changed: Array<() => void> = [];
    let open = true;
    let text = '';
    let end!: () => void;
    const ended = new Promise<void>((resolve) => { end = resolve; });
    socket.on('error', () => {});
    socket.on('close', () => { open = false; sockets.delete(socket); end(); });
    socket.on('data', (chunk) => {
      const parts = (text + chunk).split('\n');
      text = parts.pop()!;
      for (const { event, ...more } of parts.map((part) => JSON.parse(part))) {
        events.push(event);
        if (event === 'up') {
          all.push({
            ...more, ended, alive: () => open,
            tell: (line) => { socket.write(`${line}\n`); },
            heard: (wanted) => (events.includes(wanted) ? Promise.resolve() : new Promise((resolve) => changed.push(() => { if (events.includes(wanted)) resolve(); }))),
          });
          for (const wake of waiting.splice(0)) wake();
        }
        for (const wake of changed) wake();
      }
    });
  });
  const listening = new Promise<void>((resolve) => server.listen(control, resolve));
  const seen = (who: string) => all.filter((stub) => stub.who === who);
  /** The nth stub of a kind to have started, once it has. */
  const stub = async (who: string, n = 0): Promise<Stub> => {
    while (seen(who).length <= n) await new Promise<void>((resolve) => waiting.push(resolve));
    return seen(who)[n];
  };

  const children = new Map<ChildProcess, Promise<unknown>>();
  let over = false;
  const own = (child: ChildProcess) => {
    child.stdin?.on('error', () => {});
    const closed = new Promise((resolve) => { child.once('close', resolve); child.once('error', resolve); });
    children.set(child, closed);
    void closed.then(() => children.delete(child));
    return closed;
  };
  interface RunOptions { stateDir?: string; node?: string; path?: string; authority?: string; cut?: boolean }
  /** Stdin stays open until the script ends, as the desktop keeps it, or until `drop`. */
  const begin = (action: HostSetupRemoteAction, { stateDir = '', node = '', path, authority = 'person', cut }: RunOptions = {}) => {
    if (over) throw new Error('the test is over');
    const child = spawn(options.shell ?? STRICT_SH, ['-s', '--', action, 'r1', stateDir, node, '@nimbalyst/agent-host@0.1.0', authority], { cwd: home, env: { HOME: home, PATH: path ?? `${bin}:/usr/bin:/bin`, NIMBALYST_BRIDGE: '1' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const closed = own(child);
    child.stdin.write(cut ? script.slice(0, script.lastIndexOf('main "$@"')) : script);
    if (cut) child.stdin.end();
    const said = () => stdout.split('\n').map((line) => /^nimbalyst-setup action=(\w+) run=r1 (\w+)=(.*)$/.exec(line)).filter((m) => m !== null).filter((m) => m[1] === action);
    const result = closed.then(() => {
      if (over) throw new Error('the test is over');
      const lines = said();
      return { facts: Object.fromEntries(lines.map((m) => [m[2], m[3]])) as Record<string, string>, stages: lines.filter((m) => m[2] === 'stage').map((m) => m[3]), stdout, stderr };
    });
    result.catch(() => {});
    return { child, result, drop: () => { child.stdin.end(); child.stdout.destroy(); child.stderr.destroy(); } };
  };
  const run = async (action: HostSetupRemoteAction, runOptions?: RunOptions) => { await listening; return begin(action, runOptions).result; };
  /** A host a person started themselves. */
  const byHand = async (stateDir = state) => {
    await listening;
    const file = join(root, 'own-host.js');
    writeFileSync(file, STUB_HOST(control));
    const n = calls('host').length;
    own(spawn(process.execPath, [file, 'host', '--config', 'c', '--state-dir', stateDir], { stdio: 'ignore' }));
    const host = await stub('host', n);
    await host.heard('serving');
    return host;
  };
  /** Until no process holds this lock file. */
  const free = async (file: string) => {
    const taken = () => {
      if (!existsSync(file)) return false;
      const db = new Database(file, { readOnly: true });
      // Held only when SQLite says busy, as the helper's own lockHeld() tells it. A holder that was killed
      // leaves a journal this read-only connection cannot roll back, and that error means nobody holds it.
      try { db.prepare('SELECT count(*) FROM sqlite_master').get(); return false; } catch (error) { return (((error as { errcode?: number }).errcode ?? 0) & 255) === 5; } finally { db.close(); }
    };
    for (const until = Date.now() + 15_000; taken();) {
      if (Date.now() > until) throw new Error(`${file} is still held`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  let cleaning: Promise<void> | undefined;
  /** Once, and whoever asks waits for it. */
  const cleanup = () => (cleaning ??= clean());
  const clean = async () => {
    over = true;
    // Ends every host and npm; keepers and supervisors end with them.
    server.close();
    for (const socket of sockets) socket.destroy();
    for (const child of children.keys()) { child.stdin?.end(); child.kill('SIGTERM'); }
    await Promise.all(children.values());
    for (const file of [join(state, 'keeper.lock'), join(home, 'keeper.lock')]) await free(file);
    rmSync(root, { recursive: true, force: true });
  };
  signal.addEventListener('abort', () => { void cleanup(); }, { once: true });
  finished(cleanup);
  /** The agent's program where the host looks for it, or null when its package is not there. */
  const agent = () => { const at = join(state, 'install/node_modules', AGENT); return existsSync(join(at, 'package.json')) ? readFileSync(join(at, CODEX_PROGRAM), 'utf8') : null; };
  const mode = (name: string, on = true) => { if (on) writeFileSync(join(root, name), ''); else rmSync(join(root, name)); };
  return { root, home, bin, state, install: join(state, 'install'), launcher: join(state, 'install/nimbalyst-node'), run, calls, begin: async (...args: Parameters<typeof begin>) => { await listening; return begin(...args); }, stub, lastHost: () => stub('host', calls('host').length - 1), byHand, free, mode, agent, stubNode, stubNpm };
}

/** Every entry under a folder with its type and contents, links not followed. */
function snapshot(dir: string): string[] {
  return readdirSync(dir).sort().flatMap((name) => {
    const file = join(dir, name);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) return [`${file} -> ${readlinkSync(file)}`];
    return stat.isDirectory() ? [`${file}/`, ...snapshot(file)] : [`${file} ${stat.isFile() ? readFileSync(file, 'hex') : 'special'}`];
  });
}

// The limit is for a loaded machine: each test starts real processes, and at a load average of 25 the slowest took over 30 s.
describe.concurrent('the setup script', { timeout: 120_000 }, () => {
  it('goes from nothing to a serving host and back, and a second setup adopts what the first made', async (context) => {
    const m = machine(context, { shell: '/bin/sh' });
    const first = await m.run('look');
    expect(first.facts).toMatchObject({ outcome: 'ok', node: join(m.bin, 'node'), nodeFrom: 'path', nodeSupported: 'yes', npm: join(m.bin, 'npm'), npmVersion: '11.0.0', host: 'notServing', home: m.home, stateDir: m.state });
    expect(first.facts.diskFreeKb).toMatch(/^\d+$/);
    expect(readdirSync(m.home)).toEqual([]);

    const made = await m.run('setup');
    expect(made.facts, made.stderr).toMatchObject({ outcome: 'ok', installedVersion: '0.1.0', launcher: m.launcher, config: 'written', started: 'yes', hostFrom: 'setup' });
    expect(made.stages).toEqual(['install', 'configure', 'start']);
    // npm's own output is not the script's voice, whatever it says.
    expect(made.stderr).toContain('nimbalyst-setup action=setup');
    expect(made.stdout.match(/outcome=/g)).toHaveLength(1);
    expect(made.stderr).not.toContain('Warning');
    const [npm] = m.calls('npm');
    expect(npm).toEqual(expect.arrayContaining(['--prefix', join(m.install, 'next'), '--global=false', '--ignore-scripts']));
    expect(npm.slice(-2)).toEqual(['--', '@nimbalyst/agent-host@0.1.0']);
    expect(statSync(m.state).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(m.state, 'config.json'), 'utf8'))).toEqual({ databasePath: './nimbalyst.sqlite', trust: { mode: 'bypass-all' } });

    // The host outlived the shell and the helper that started it; its keeper leads a session with no terminal.
    const host = await m.stub('host');
    expect(host.alive()).toBe(true);
    expect(host.bridge).toBeUndefined();
    const keeper = spawnSync('ps', ['-o', 'pgid=,tty=', '-p', String(host.ppid)], { encoding: 'utf8' }).stdout.trim().split(/\s+/);
    expect(keeper).toEqual([String(host.ppid), expect.stringMatching(/^\?+$/)]);

    const adopted = await m.run('setup');
    expect(adopted.facts).toMatchObject({ outcome: 'ok', installedVersion: '0.1.0', launcher: m.launcher, config: 'kept', started: 'already', hostFrom: 'setup' });
    expect(m.calls('npm')).toHaveLength(1);
    expect((await m.run('look')).facts).toMatchObject({ host: 'serving', hostFrom: 'setup', installedVersion: '0.1.0', launcher: m.launcher, config: 'present', nodeFrom: 'install', working: 'no', claudeProgram: join(m.install, 'node_modules', CLAUDE, 'claude'), codexProgram: join(m.install, 'node_modules', AGENT, CODEX_PROGRAM) });

    const updated = await m.run('update');
    expect(updated.facts).toMatchObject({ outcome: 'ok', stopped: 'yes', started: 'yes' });
    expect(updated.stages).toEqual(['install', 'stop', 'start']);
    await host.heard('SIGTERM');
    expect(m.calls('npm')).toHaveLength(2);

    // Uninstalling stops the host and leaves everything that is not the program.
    writeFileSync(join(m.state, 'nimbalyst.sqlite'), 'sessions');
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'ok', stopped: 'yes', uninstalled: 'yes' });
    expect(readdirSync(m.state).filter((name) => !/\.lock(-journal)?$|^host\.sock$/.test(name)).sort()).toEqual(['config.json', 'host.log', 'nimbalyst.sqlite']);
    expect((await m.lastHost()).alive()).toBe(false);
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'ok', uninstalled: 'nothing' });
    for (const action of ['start', 'update'] as const) expect((await m.run(action)).facts).toMatchObject({ outcome: 'failed', reason: 'notInstalled' });
  });

  it.for<[string, (at: string) => void]>([
    ['a folder', (at: string) => { mkdirSync(at); writeFileSync(join(at, 'package.json'), '{ "name": "my-project" }'); }],
    ['an empty folder', (at: string) => { mkdirSync(at); }],
    ['a file', (at: string) => { writeFileSync(at, 'mine'); }],
    ['a link', (at: string) => { mkdirSync(`${at}-real`); writeFileSync(join(`${at}-real`, 'package.json'), '{}'); symlinkSync(`${at}-real`, at); }],
    ['a folder whose manifest is a folder', (at: string) => { mkdirSync(join(at, 'nimbalyst-setup.json'), { recursive: true }); }],
    ['a folder with another manifest', (at: string) => { mkdirSync(at); writeFileSync(join(at, 'nimbalyst-setup.json'), '{ "name": "mine" }'); }],
  ])('refuses before npm when install is %s of the person\'s, and changes nothing (R4-01)', async ([, make], context) => {
    const m = machine(context);
    make(join(m.home, 'install'));
    const before = snapshot(m.home);
    for (const action of ['setup', 'uninstall'] as const) {
      expect((await m.run(action, { stateDir: m.home })).facts, action).toMatchObject({ outcome: 'failed', reason: 'notOurDirectory' });
      expect(snapshot(m.home).filter((line) => !line.includes('/setup.lock'))).toEqual(before);
    }
    expect(m.calls('npm')).toEqual([]);
  });

  it('never touches a person\'s own app and bin, and uninstall deletes only what it lists (R4-01)', async (context) => {
    const m = machine(context);
    mkdirSync(join(m.home, 'app'));
    writeFileSync(join(m.home, 'app/package.json'), '{ "name": "my-project" }');
    symlinkSync(join(m.home, 'app'), join(m.home, 'bin'));
    const mine = snapshot(m.home);
    const at = { stateDir: m.home };
    expect((await m.run('setup', at)).facts.outcome).toBe('ok');
    // A database and a note a person put beside the program.
    const install = join(m.home, 'install');
    writeFileSync(join(install, 'nimbalyst.sqlite'), 'sessions');
    writeFileSync(join(install, 'notes.txt'), 'mine');
    writeFileSync(join(m.home, 'config.json'), '{ "databasePath": "./install/nimbalyst.sqlite" }');
    expect((await m.run('uninstall', at)).facts).toMatchObject({ outcome: 'ok', uninstalled: 'yes', note: expect.stringContaining('nimbalyst.sqlite, notes.txt') });
    expect(readdirSync(install).sort()).toEqual(['nimbalyst-setup.json', 'nimbalyst.sqlite', 'notes.txt']);
    expect(readFileSync(join(install, 'nimbalyst.sqlite'), 'utf8')).toBe('sessions');
    expect(snapshot(m.home)).toEqual(expect.arrayContaining(mine));
    // What was kept does not stand in the way of a later setup.
    expect((await m.run('setup', at)).facts.outcome).toBe('ok');
    expect(readFileSync(join(install, 'notes.txt'), 'utf8')).toBe('mine');
  });

  it('refuses to touch a program folder that holds the configured data or was replaced by a link, with the host left running (R4-01)', async (context) => {
    const m = machine(context);
    await m.run('setup');
    const host = await m.stub('host');
    const inside = join(m.install, 'node_modules/data');
    mkdirSync(inside);
    writeFileSync(join(inside, 'db.sqlite'), 'sessions');
    symlinkSync(inside, join(m.state, 'data'));
    // Through a link, and in a config that is not even valid JSON.
    writeFileSync(join(m.state, 'config.json'), '{ "databasePath": "./data/db.sqlite", }');
    for (const [action, failedStage] of [['uninstall', 'stop'], ['update', 'install']] as const) expect((await m.run(action)).facts, action).toMatchObject({ outcome: 'failed', reason: 'protectedData', failedStage });
    expect(readFileSync(join(inside, 'db.sqlite'), 'utf8')).toBe('sessions');

    writeFileSync(join(m.state, 'config.json'), '{ "databasePath": "./nimbalyst.sqlite" }');
    const elsewhere = join(m.root, 'elsewhere');
    renameSync(join(m.install, 'node_modules'), elsewhere);
    symlinkSync(elsewhere, join(m.install, 'node_modules'));
    const before = snapshot(elsewhere);
    for (const action of ['uninstall', 'update', 'setup'] as const) expect((await m.run(action)).facts, action).toMatchObject({ outcome: 'failed', reason: 'notOurDirectory' });
    expect(snapshot(elsewhere)).toEqual(before);
    expect(host.alive()).toBe(true);
    expect(m.calls('npm')).toHaveLength(1);
  });

  it('reads the config again after the host has stopped, and keeps the program its data was moved into meanwhile (R4-01)', async (context) => {
    const m = machine(context);
    await m.run('setup');
    const inside = 'install/node_modules/data/db.sqlite';
    writeFileSync(join(m.state, 'on-stop.js'), MOVES_DATA(inside));
    const update = await m.run('update');
    expect(update.facts).toMatchObject({ outcome: 'failed', reason: 'protectedData', stopped: 'yes', stageFailed: 'install', failedStage: 'install', started: 'yes' });
    expect(readFileSync(join(m.state, inside), 'utf8')).toBe('sessions');
    expect(m.agent()).toBe('the whole agent');
    expect((await m.lastHost()).alive()).toBe(true);

    // The same for an uninstall.
    writeFileSync(join(m.state, 'config.json'), '{ "databasePath": "./nimbalyst.sqlite" }');
    rmSync(join(m.state, 'install/node_modules/data'), { recursive: true });
    const uninstall = await m.run('uninstall');
    // It leaves the machine as it was: what is on disk is started again, and that is reported as an update reports it.
    expect(uninstall.facts).toMatchObject({ outcome: 'failed', reason: 'protectedData', stopped: 'yes', stageFailed: 'uninstall', failedStage: 'uninstall', started: 'yes' });
    expect(uninstall.stages).toEqual(['stop', 'uninstall', 'start']);
    expect(uninstall.stdout).not.toContain('note=deleting');
    expect((await m.lastHost()).alive()).toBe(true);
    expect(m.calls('host')).toHaveLength(3);
    expect(uninstall.facts).not.toHaveProperty('uninstalled');
    expect(readFileSync(join(m.state, inside), 'utf8')).toBe('sessions');
  });

  it.for<[string, string, 'folder' | 'none']>([
    ['the manifest it set aside', 'fs.lstatSync = (file, o) => { if (gone() && file.includes("/.nimbalyst-gone-") && file.endsWith("nimbalyst-setup.json")) throw broken(); return real.lstatSync(file, o); };', 'folder'],
    ['the install folder', 'fs.lstatSync = (file, o) => { if (gone() && file === install) throw broken(); return real.lstatSync(file, o); };', 'folder'],
    ['the state directory', 'fs.readdirSync = (file, o) => { if (gone() && file === state) throw broken(); return real.readdirSync(file, o); };', 'none'],
  ])('ends an uninstall as done with a note when, after its last moment to refuse, it cannot read %s (R6-01)', async ([, code, left], context) => {
    // From the rename that commits it until the helper ends.
    const m = machine(context, { replace: withFs(`let done = false; after((from, to) => { if (action === "uninstall" && from.includes("/.nimbalyst-old-") && to.includes("/.nimbalyst-gone-")) done = true; });
      let gone = () => done, broken = () => Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); ${code}`) });
    await m.run('setup');
    const done = await m.run('uninstall');
    expect(done.facts).toMatchObject({ outcome: 'ok', stopped: 'yes', uninstalled: 'yes' });
    expect(done.facts).not.toHaveProperty('failedStage');
    expect(done.stages).toEqual(['stop', 'uninstall']);
    expect(existsSync(m.launcher)).toBe(false);
    const folders = leftovers(m.state);
    expect(folders).toHaveLength(left === 'folder' ? 1 : 0);
    expect(done.stdout).toMatch(new RegExp(`note=.*${left === 'folder' ? folders[0].replaceAll('.', '\\.') : m.state}.* not deleted: EIO`));
    // The next one finishes it, and nothing of the last one stands in its way.
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(leftovers(m.state)).toEqual([]);
  });

  it('starts no host after a refused uninstall when none was running', async (context) => {
    const m = machine(context, { replace: withFs(`after((from) => { if (${SET_ASIDE}) config("./install/node_modules/db"); });`) });
    await m.run('setup');
    (await m.lastHost()).tell('crash');
    await m.free(join(m.state, 'keeper.lock'));
    const refused = await m.run('uninstall');
    expect(refused.facts).toMatchObject({ outcome: 'failed', reason: 'protectedData', stopped: 'notRunning', failedStage: 'uninstall' });
    expect(refused.stages).toEqual(['stop', 'uninstall']);
    expect(m.calls('host')).toHaveLength(1);
  });

  it.for<[string, string]>([
    ['the config came to name data in the program', 'after((from) => { if (LAST) config("./install/node_modules/data/db.sqlite"); });'],
    ['the config came to name that data through a link', 'after((from) => { if (LAST) config("./data/db.sqlite"); });'],
    ['the rename that would have committed it failed', 'before((from, to) => { if (action === "uninstall" && to.includes("/.nimbalyst-gone-")) throw new Error("EIO"); });'],
    ['a file could not be renamed', 'before((from) => { if (action === "uninstall" && from === install + "/package.json") throw new Error("EIO"); });'],
  ])('puts everything back and starts the host again when %s (R5-01)', async ([, code], context) => {
    const m = machine(context, { replace: withFs(code.replace('LAST', SET_ASIDE)) });
    await m.run('setup');
    mkdirSync(join(m.install, 'node_modules/data'));
    writeFileSync(join(m.install, 'node_modules/data/db.sqlite'), 'sessions');
    symlinkSync(join(m.install, 'node_modules/data'), join(m.state, 'data'));
    const before = snapshot(m.install);
    const refused = await m.run('uninstall');
    expect(refused.facts).toMatchObject({ outcome: 'failed', reason: code.includes('EIO') ? 'stepFailed' : 'protectedData', stopped: 'yes', stageFailed: 'uninstall', failedStage: 'uninstall', started: 'yes' });
    expect(refused.stages).toEqual(['stop', 'uninstall', 'start']);
    expect(refused.facts).not.toHaveProperty('uninstalled');
    expect(refused.stdout).not.toContain('note=deleting');
    expect(snapshot(m.install)).toEqual(before);
    expect(leftovers(m.state)).toEqual([]);
    expect((await m.lastHost()).alive()).toBe(true);
  });

  /** Whether this disk takes either case for a name; the helper has to find the same. */
  const FOLDS = existsSync(__filename.toUpperCase());
  const NAMED = (at: string) => `config(${at} + "/node_modules/data/db.sqlite")`;
  it.for<[string, 'uninstall' | 'update', string]>([
    ['by an uninstall', 'uninstall', `after((from, to) => { if (${SET_ASIDE} && once("named")) ${NAMED('to.replace("/nimbalyst-setup.json", "")')}; });`],
    ['by an uninstall, in capitals', 'uninstall', `after((from, to) => { if (${SET_ASIDE} && once("named")) config(to.replace("nimbalyst-setup.json", "node_modules/data/db.sqlite").replace(".nimbalyst-old-", ".NIMBALYST-OLD-")); });`],
    ['by an uninstall that could not commit', 'uninstall', `before((from, to) => { if (action === "uninstall" && to.includes("/.nimbalyst-gone-") && once("named")) { ${NAMED('from')}; throw new Error("EIO"); } });`],
    ['by an update', 'update', 'after((from, to) => { if (action === "update" && from === install + "/node_modules" && once("named")) config(to + "/data/db.sqlite"); });'],
    ['by an update that could not put the new one in place', 'update', 'before((from, to) => { if (action === "update" && from === install + "/next/nimbalyst-node" && once("named")) { config(real.readdirSync(state).filter((name) => name.startsWith(".nimbalyst-old-")).map((name) => state + "/" + name)[0] + "/node_modules/data/db.sqlite"); throw new Error("EIO"); } });'],
  ])('moves nothing back, and starts nothing, when the config came to name data in the folder it was set aside in %s (R8-01)', async ([how, action, code], context) => {
    const m = machine(context, { replace: withFs(code) });
    await m.run('setup');
    mkdirSync(join(m.install, 'node_modules/data'));
    writeFileSync(join(m.install, 'node_modules/data/db.sqlite'), 'sessions');
    const refused = await m.run(action);
    if (how.includes('capitals') && !FOLDS) { expect(refused.facts).toMatchObject({ outcome: 'ok' }); return; }
    expect(refused.facts, refused.stdout).toMatchObject({ outcome: 'failed', reason: 'protectedData', stopped: 'yes', failedStage: action === 'update' ? 'install' : 'uninstall' });
    expect(refused.facts).not.toHaveProperty('started');
    const [left] = leftovers(m.state);
    expect(leftovers(m.state)).toEqual([left]);
    const { databasePath: data } = JSON.parse(readFileSync(join(m.state, 'config.json'), 'utf8')) as { databasePath: string };
    const aside = snapshot(join(m.state, left));
    expect(readFileSync(data, 'utf8')).toBe('sessions');
    for (const authority of ['person', 'connect']) expect((await m.run('start', { authority })).facts).toMatchObject({ outcome: 'failed', reason: 'notInstalled' });
    expect(snapshot(join(m.state, left))).toEqual(aside);
    const setup = await m.run('setup');
    expect(setup.facts, setup.stdout).toMatchObject({ outcome: 'ok', started: 'yes' });
    for (const next of ['update', 'uninstall', 'uninstall'] as const) {
      const { facts, stdout } = await m.run(next);
      expect(facts, stdout).toMatchObject({ outcome: 'ok' });
      expect(readFileSync(data, 'utf8'), next).toBe('sessions');
      expect(leftovers(m.state)).toEqual([left]);
    }
  });

  it.for([['the old program', 'aside'], ['the new one alone', 'new']] as const)('keeps the new program and its host when the config came to name data in %s as that host started (R8-01)', async ([, where], context) => {
    const m = machine(context);
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/a'), 'sessions');
    // In the second, that host ends as well, so without the data in it the old program would come back.
    if (where === 'new') writeFileSync(join(m.state, 'fails-once'), '');
    writeFileSync(join(m.state, 'on-start.js'), where === 'new' ? MOVES_DATA('install/node_modules/data/db.sqlite')
      : `const fs = require('fs'), left = fs.readdirSync(__dirname).find((name) => name.startsWith('.nimbalyst-old-')); fs.writeFileSync(__dirname + '/config.json', JSON.stringify({ databasePath: './' + left + '/node_modules/a' }));`);
    const update = await m.run('update');
    expect(update.facts, update.stdout).toMatchObject({ outcome: 'failed', reason: 'protectedData', failedStage: 'start', installedVersion: '0.1.0', started: where === 'new' ? 'yes' : 'already', hostFrom: 'setup' });
    // On the card "install" failed and "start" done means that the old program runs again.
    expect(update.facts).not.toHaveProperty('stageFailed');
    const [left] = leftovers(m.state);
    expect(readFileSync(join(m.state, left, 'node_modules/a'), 'utf8')).toBe('sessions');
    expect(existsSync(join(m.install, 'node_modules/a'))).toBe(false);
    if (where === 'new') expect(readFileSync(join(m.install, 'node_modules/data/db.sqlite'), 'utf8')).toBe('sessions');
    expect((await m.lastHost()).alive()).toBe(true);
  });

  it('leaves what it set aside where it is while the config cannot be read, and puts it back when it can', async (context) => {
    const m = machine(context, { replace: withFs(`after((from) => { if (${SET_ASIDE} && once("unreadable")) { real.renameSync(state + "/config.json", state + "/config.mine"); real.mkdirSync(state + "/config.json"); } });`) });
    await m.run('setup');
    const before = snapshot(m.install);
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'failed', reason: 'stepFailed', failedStage: 'uninstall' });
    expect(leftovers(m.state)).toHaveLength(1);
    rmSync(join(m.state, 'config.json'), { recursive: true });
    renameSync(join(m.state, 'config.mine'), join(m.state, 'config.json'));
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(snapshot(m.install)).toEqual(before);
    // All that is left is the manifest, of which install had got a copy.
    expect(leftovers(m.state).flatMap((name) => readdirSync(join(m.state, name))).sort()).toEqual(['nimbalyst-aside.json', 'nimbalyst-setup.json']);
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'ok', uninstalled: 'yes' });
    expect(leftovers(m.state)).toEqual([]);
  });

  it('puts back what it can of a refused uninstall, and never over a file that has come meanwhile', async (context) => {
    const m = machine(context, { replace: withFs(`after((from) => { if (${SET_ASIDE}) { real.writeFileSync(install + "/package.json", "mine"); config("./install/node_modules/db"); } });`) });
    await m.run('setup');
    const ours = readFileSync(join(m.install, 'package.json'), 'utf8');
    const refused = await m.run('uninstall');
    expect(refused.facts).toMatchObject({ outcome: 'failed', reason: 'protectedData', stageFailed: 'uninstall', failedStage: 'uninstall', started: 'yes' });
    const [left] = leftovers(m.state);
    expect(refused.stdout).toContain(`see ${join(m.state, left)} (package.json)`);
    expect(readFileSync(join(m.install, 'package.json'), 'utf8')).toBe('mine');
    expect(readFileSync(join(m.state, left, 'package.json'), 'utf8')).toBe(ours);
    expect((await m.lastHost()).alive()).toBe(true);
  });

  it.for(['uninstall', 'update'] as const)('puts everything back when what it set aside for an %s is not what it had checked', async (action, context) => {
    // Someone saves a file of their own by that name between the check and the rename.
    const m = machine(context, { replace: withFs(`before((from) => { if (action === "${action}" && from === install + "/package.json") { real.writeFileSync(state + "/mine", "mine"); real.renameSync(state + "/mine", from); } });`) });
    await m.run('setup');
    const before = snapshot(m.install);
    const refused = await m.run(action);
    const step = action === 'update' ? 'install' : action;
    expect(refused.facts).toMatchObject({ outcome: 'failed', reason: 'notOurDirectory', stopped: 'yes', stageFailed: step, failedStage: step, started: 'yes' });
    expect(readFileSync(join(m.install, 'package.json'), 'utf8')).toBe('mine');
    const others = (lines: string[]) => lines.filter((line) => !line.includes('install/package.json'));
    expect(others(snapshot(m.install))).toEqual(others(before));
    expect(leftovers(m.state)).toEqual([]);
  });

  it('moves nothing out of a folder that took the place of install, by a link, after all of it was checked', async (context) => {
    const m = machine(context, { replace: (root) => ['    were.forEach(function (each) {\n', `    if (action === "uninstall") { require("fs").renameSync(p.install, "${root}/elsewhere"); require("fs").symlinkSync("${root}/elsewhere", p.install); }\n    were.forEach(function (each) {\n`] });
    await m.run('setup');
    const names = readdirSync(m.install).sort();
    const refused = await m.run('uninstall');
    expect(refused.facts).toMatchObject({ outcome: 'failed', reason: 'stepFailed', failedStage: 'uninstall', message: expect.stringContaining('not inside') });
    expect(readdirSync(join(m.root, 'elsewhere')).sort()).toEqual(names);
    expect(leftovers(m.state)).toEqual([]);
  });

  it.for<[string, string]>([
    ['as it deletes', 'fs.rmSync = (file, o) => { real.rmSync(file, o); if (action === "uninstall" && file.includes("node_modules") && once("a")) ARRIVE };'],
    ['once nothing can be refused any more', 'after((from, to) => { if (action === "uninstall" && to.includes("/.nimbalyst-gone-")) ARRIVE });'],
  ])('finishes an uninstall whatever the config says %s, and leaves what has come under an old name (R5-01)', async ([, code], context) => {
    const m = machine(context, { replace: withFs(code.replace('ARRIVE', '{ real.mkdirSync(install + "/node_modules/mine", { recursive: true }); real.writeFileSync(install + "/package.json", "sessions"); config("./install/package.json"); }')) });
    await m.run('setup');
    const done = await m.run('uninstall');
    expect(done.facts).toMatchObject({ outcome: 'ok', stopped: 'yes', uninstalled: 'yes' });
    expect(readFileSync(join(m.install, 'package.json'), 'utf8')).toBe('sessions');
    expect(readdirSync(join(m.install, 'node_modules'))).toEqual(['mine']);
    expect(existsSync(m.launcher)).toBe(false);
    expect(leftovers(m.state)).toEqual([]);
    expect(m.calls('host')).toHaveLength(1);
  });

  it('refuses to delete a config that is a link into the program, with the host left running (R4-R3-01)', async (context) => {
    const m = machine(context);
    await m.run('setup');
    const host = await m.lastHost();
    const kept = join(m.install, 'node_modules/mine/config.json');
    mkdirSync(join(m.install, 'node_modules/mine'));
    renameSync(join(m.state, 'config.json'), kept);
    symlinkSync(kept, join(m.state, 'config.json'));
    const text = readFileSync(kept, 'utf8');
    for (const action of ['uninstall', 'update'] as const) expect((await m.run(action)).facts, action).toMatchObject({ outcome: 'failed', reason: 'protectedData', message: expect.stringContaining(`leads to ${kept}`) });
    expect(readFileSync(join(m.state, 'config.json'), 'utf8')).toBe(text);
    expect(m.calls('npm')).toHaveLength(1);
    expect(host.alive()).toBe(true);
  });

  it('starts no host whose log leads to the config or to data the config names, and writes nothing there (R4-R3-02)', async (context) => {
    const m = machine(context);
    await m.run('setup');
    (await m.lastHost()).tell('crash');
    await m.free(join(m.state, 'keeper.lock'));
    const [config, log, data] = [join(m.state, 'config.json'), join(m.state, 'host.log'), join(m.home, 'data')];
    mkdirSync(join(data, 'checkouts/repo'), { recursive: true });
    for (const name of ['db.sqlite', 'credential.json', 'workspaces.json', 'checkouts/repo/README']) writeFileSync(join(data, name), name);
    writeFileSync(config, JSON.stringify({ databasePath: '../data/db.sqlite', workspacesPath: '../data/workspaces.json', checkoutRoot: '../data/checkouts', sync: { credentialPath: '../data/credential.json' } }));
    const before = snapshot(m.home).filter((entry) => !entry.includes('.lock') && !entry.includes('host.log'));
    for (const target of [config, ...['db.sqlite', 'credential.json', 'workspaces.json', 'checkouts/repo/README'].map((name) => join(data, name))]) {
      rmSync(log);
      symlinkSync(target, log);
      expect((await m.run('start')).facts, target).toMatchObject({ outcome: 'failed', reason: 'protectedData', failedStage: 'start', message: expect.stringContaining('host.log') });
      expect(snapshot(m.home).filter((entry) => !entry.includes('.lock') && !entry.includes('host.log')), target).toEqual(before);
    }
    // One the host has not made yet: the log would become the database.
    rmSync(join(data, 'db.sqlite'));
    rmSync(log);
    symlinkSync('../data/db.sqlite', log);
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'failed', reason: 'protectedData' });
    expect(existsSync(join(data, 'db.sqlite'))).toBe(false);
    expect(m.calls('host')).toHaveLength(1);
  });

  it('starts no host whose log is, by a second name or a link, a file it would damage', async (context) => {
    const m = machine(context);
    await m.run('setup');
    (await m.lastHost()).tell('crash');
    await m.free(join(m.state, 'keeper.lock'));
    const [config, log, data] = [join(m.state, 'config.json'), join(m.state, 'host.log'), join(m.home, 'data')];
    mkdirSync(data);
    const names = ['db.sqlite', 'db.sqlite-wal', 'db.sqlite-shm', 'db.sqlite-journal', 'credential.json', 'workspaces.json'];
    for (const name of names) writeFileSync(join(data, name), name);
    writeFileSync(config, JSON.stringify({ databasePath: '../data/db.sqlite', workspacesPath: '../data/workspaces.json', sync: { credentialPath: '../data/credential.json' } }));
    const start = async (file: string) => expect((await m.run('start')).facts, file).toMatchObject({ outcome: 'failed', reason: 'protectedData', failedStage: 'start', message: expect.stringContaining('host.log') });
    const text = readFileSync(config, 'utf8');
    for (const file of [config, ...names.map((name) => join(data, name))]) {
      rmSync(log);
      linkSync(file, log);
      await start(file);
    }
    for (const name of names.filter((each) => each.startsWith('db.sqlite-'))) {
      for (const there of [true, false]) {
        if (!there) rmSync(join(data, name));
        rmSync(log);
        symlinkSync(join(data, name), log);
        await start(name);
        expect(existsSync(join(data, name))).toBe(there);
        if (there) expect(readFileSync(join(data, name), 'utf8')).toBe(name);
      }
    }
    expect(readFileSync(config, 'utf8')).toBe(text);
    for (const name of ['db.sqlite', 'credential.json', 'workspaces.json']) expect(readFileSync(join(data, name), 'utf8')).toBe(name);
    expect(m.calls('host')).toHaveLength(1);
    // A second name for anything else is a log like any other.
    writeFileSync(join(data, 'other.log'), '');
    rmSync(log);
    linkSync(join(data, 'other.log'), log);
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
  });

  it('starts a host whose log is a link to anywhere else, or a plain file under a wide checkoutRoot', async (context) => {
    const m = machine(context);
    await m.run('setup');
    const log = join(m.state, 'host.log');
    const end = async () => { (await m.lastHost()).tell('crash'); await m.free(join(m.state, 'keeper.lock')); };
    await end();
    writeFileSync(join(m.state, 'config.json'), JSON.stringify({ databasePath: './nimbalyst.sqlite', checkoutRoot: '..' }));
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    await end();
    writeFileSync(join(m.state, 'config.json'), JSON.stringify({ databasePath: './nimbalyst.sqlite' }));
    // Whether the file is there already or not.
    for (const name of ['new.log', 'old.log']) {
      const elsewhere = join(m.home, name);
      if (name === 'old.log') writeFileSync(elsewhere, 'earlier\n');
      rmSync(log);
      symlinkSync(elsewhere, log);
      expect((await m.run('start')).facts, name).toMatchObject({ outcome: 'ok', started: 'yes' });
      expect(readFileSync(elsewhere, 'utf8')).toContain('started the host');
      await end();
    }
  });

  it('leaves the program under a host a person started from it while Set up ran npm', async (context) => {
    const m = machine(context);
    await m.run('setup');
    (await m.lastHost()).tell('crash');
    await m.free(join(m.state, 'keeper.lock'));
    writeFileSync(join(m.install, 'node_modules/running'), '');
    m.mode('npm-holds');
    const again = await m.begin('setup');
    const npm = await m.stub('npm', 1);
    await npm.heard('half');
    const mine = await m.byHand();
    npm.tell('install');
    // As when it was running from the start.
    const { facts, stdout } = await again.result;
    expect(facts).toMatchObject({ outcome: 'ok', installedVersion: '0.1.0', launcher: m.launcher, started: 'already', hostFrom: 'other' });
    expect(stdout).toContain(`note=a host is running from ${m.install}, which was left as it is`);
    expect(existsSync(join(m.install, 'node_modules/running'))).toBe(true);
    expect(existsSync(join(m.install, 'next'))).toBe(false);
    expect(mine.alive()).toBe(true);
  });

  it.for(['update', 'uninstall'] as const)('%s leaves the program under a host that took the place of the one it stopped', async (action, context) => {
    // The moment after the stop, as if a person had started one then: what a running host holds is its lock.
    const m = machine(context, { replace: () => ['  say("stopped", "yes");\n', '  say("stopped", "yes"); globalThis.mine = new (sqlite())(p.hostLock); globalThis.mine.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");\n'] });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/running'), '');
    expect((await m.run(action)).facts).toMatchObject({ outcome: 'failed', reason: 'hostNotKeeperOwned', failedStage: action === 'update' ? 'install' : 'uninstall', stopped: 'yes' });
    expect(existsSync(join(m.install, 'node_modules/running'))).toBe(true);
    expect(existsSync(m.launcher)).toBe(true);
  });

  it('writes and runs nothing through a link that took the place of the folder npm worked in', async (context) => {
    const m = machine(context);
    m.mode('npm-holds');
    const setup = await m.begin('setup');
    const npm = await m.stub('npm');
    await npm.heard('half');
    const elsewhere = join(m.root, 'elsewhere');
    renameSync(join(m.install, 'next'), elsewhere);
    symlinkSync(elsewhere, join(m.install, 'next'));
    npm.tell('install');
    expect((await setup.result).facts).toMatchObject({ outcome: 'failed', reason: 'notOurDirectory', failedStage: 'install' });
    expect(readdirSync(elsewhere).sort()).toEqual(['node_modules', 'package.json']);
    expect(m.calls('tried')).toEqual([]);
  });

  it('writes no launcher through such a link after it has tried the new program either', async (context) => {
    const m = machine(context, { replace: () => ['    // hostSetupScript.ts reads the node line back', '    require("fs").renameSync(p.next, p.state + "/elsewhere"); require("fs").symlinkSync(p.state + "/elsewhere", p.next);\n    // hostSetupScript.ts reads the node line back'] });
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'failed', reason: 'notOurDirectory', failedStage: 'install' });
    expect(readdirSync(join(m.state, 'elsewhere')).sort()).toEqual(['node_modules', 'package.json']);
    expect(m.calls('tried')).toHaveLength(1);
  });

  it.for([
    ['the install folder', '  var lock = takeSetupLock(p);\n', 'install'],
    ['the config', '  stage("configure");\n', 'config.json'],
    ['the log, or starts a host,', '  delete env.NIMBALYST_BRIDGE;\n', 'host.log'],
  ])('does not write %s in a state directory opened to others since the action began', async ([, moment, file], context) => {
    const m = machine(context, { replace: () => [moment, `${moment}  require("fs").chmodSync(p.state, 511);\n`] });
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'failed', reason: 'stateDirNotOwned' });
    expect(readdirSync(m.state).filter((name) => name.startsWith(file) || name.startsWith('.nimbalyst'))).toEqual([]);
    expect(m.calls('host')).toEqual([]);
  });

  it('does not run a launcher that was replaced after the start was asked for', async (context) => {
    const m = machine(context, { replace: () => ['  if (old) fs.unlinkSync(p.keeperSocket);\n', '  if (old) fs.unlinkSync(p.keeperSocket);\n  fs.writeFileSync(p.launcher, "#!/bin/sh\\ntouch ran\\n");\n'] });
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'failed', reason: 'hostDidNotStart', message: expect.stringContaining('was not put there by Nimbalyst') });
    expect(existsSync(join(m.state, 'ran'))).toBe(false);
  });

  it.for([['only in the old program', 'old'], ['in both', 'both'], ['only in the new one', 'new']] as const)('asks once more before the program an update replaced is given up: data %s', async ([, where], context) => {
    // The host that starts is a person's moment too: here they name a file in the config that was in the program all along, or that the new host has just made.
    const m = machine(context);
    await m.run('setup');
    const [old, inside] = [join(m.install, 'node_modules/old'), join(m.install, 'node_modules/data/db.sqlite')];
    writeFileSync(old, '');
    if (where !== 'new') { mkdirSync(join(m.install, 'node_modules/data')); writeFileSync(inside, 'sessions'); }
    writeFileSync(join(m.state, 'on-start.js'), where === 'old' ? `require('fs').writeFileSync(__dirname + '/config.json', '{ "databasePath": "./install/node_modules/data/db.sqlite" }');`
      : MOVES_DATA('install/node_modules/data/db.sqlite').replace("'sessions'", "'new'"));
    const update = await m.run('update');
    if (where === 'both') {
      // Not the same data (R9-01): what the config names now is in the new program and stays there, and so does what the old one has.
      expect(update.facts, update.stdout).toMatchObject({ outcome: 'failed', reason: 'protectedData', failedStage: 'start', started: 'already', installedVersion: '0.1.0', message: expect.stringContaining(`is inside ${join(m.install, 'node_modules')},`) });
      expect(update.facts).not.toHaveProperty('stageFailed');
      expect(readFileSync(inside, 'utf8')).toBe('new');
      const [left, ...more] = leftovers(m.state);
      expect(more).toEqual([]);
      expect(readFileSync(join(m.state, left, 'node_modules/data/db.sqlite'), 'utf8')).toBe('sessions');
      expect((await m.lastHost()).alive()).toBe(true);
      return;
    }
    if (where === 'old') {
      expect(readFileSync(inside, 'utf8')).toBe('sessions');
      // Given back with the program it is in, whose host serves again.
      expect(update.facts).toMatchObject({ outcome: 'failed', reason: 'protectedData', stageFailed: 'install', failedStage: 'install', started: 'yes' });
      expect(update.facts).not.toHaveProperty('installedVersion');
      expect(update.stages).toEqual(['install', 'stop', 'start', 'stop', 'start']);
      expect(m.calls('host')).toHaveLength(3);
    } else {
      expect(update.facts).toMatchObject({ outcome: 'ok', started: 'yes', installedVersion: '0.1.0' });
      expect(readFileSync(inside, 'utf8')).toBe('new');
    }
    expect(existsSync(old)).toBe(where === 'old');
    expect(leftovers(m.state)).toEqual([]);
    expect((await m.lastHost()).alive()).toBe(true);
  });

  it.for<[string, Record<string, number>, string, string[]]>([
    ['ends', {}, 'fails-once', ['install', 'stop', 'start', 'start']],
    ['never listens', { START_WAIT_MS: 2000 }, 'deaf-once', ['install', 'stop', 'start', 'stop', 'start']],
  ])('puts the old program back and starts it when the host of the new one %s', async ([, edit, fails, stages], context) => {
    const m = machine(context, { edit });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/old'), '');
    const before = snapshot(m.install);
    // The first host after the update fails, the one after it does not.
    writeFileSync(join(m.state, fails), '');
    const update = await m.run('update');
    expect(update.facts).toMatchObject({ outcome: 'failed', reason: 'hostDidNotStart', stopped: 'yes', stageFailed: 'install', failedStage: 'install', started: 'yes' });
    expect(update.facts).not.toHaveProperty('installedVersion');
    expect(update.stages).toEqual(stages);
    expect(snapshot(m.install)).toEqual(before);
    expect(leftovers(m.state)).toEqual([]);
    expect(m.calls('host')).toHaveLength(3);
    expect((await m.stub('host', 1)).alive()).toBe(false);
    expect((await m.lastHost()).alive()).toBe(true);
  });

  it.for<[string, string]>([
    ['an old file cannot be set aside', 'from === install + "/package.json"'],
    ['the new launcher cannot be put in place', 'from === install + "/next/nimbalyst-node"'],
    ['the new program cannot be put in place', 'from === install + "/next/node_modules"'],
  ])('puts every old file back when, in an update, %s', async ([, when], context) => {
    const m = machine(context, { replace: withFs(`before((from) => { if (action === "update" && ${when}) throw new Error("EIO"); });`) });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/old'), '');
    const before = snapshot(m.install);
    const update = await m.run('update');
    expect(update.facts).toMatchObject({ outcome: 'failed', message: 'EIO', stopped: 'yes', stageFailed: 'install', failedStage: 'install', started: 'yes' });
    expect(snapshot(m.install)).toEqual(before);
    expect(leftovers(m.state)).toEqual([]);
  });

  it('finishes an update that cannot delete the program it replaced, says so, and deletes that the next time', async (context) => {
    const m = machine(context, { replace: withFs('fs.rmSync = (file, o) => { if (action === "update" && file.includes("node_modules")) throw new Error("EACCES"); real.rmSync(file, o); };') });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/old'), '');
    const update = await m.run('update');
    expect(update.facts).toMatchObject({ outcome: 'ok', stopped: 'yes', started: 'yes', installedVersion: '0.1.0' });
    const [left, ...more] = leftovers(m.state);
    expect(more).toEqual([]);
    expect(update.stdout).toContain(`note=${join(m.state, left)} was not deleted: EACCES`);
    expect(existsSync(join(m.state, left, 'node_modules/old'))).toBe(true);
    expect(existsSync(join(m.install, 'node_modules/old'))).toBe(false);
    expect((await m.lastHost()).alive()).toBe(true);
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'ok', uninstalled: 'yes' });
    expect(leftovers(m.state)).toEqual([]);
  });

  /** Aside folders named in the order they are made, and listed in that order or the other: a file system promises neither. */
  const listed = (order: 'first' | 'last') => `fs.mkdtempSync = (prefix) => { let n = 0; while (!once("made-" + n)) n++; const dir = prefix + String(n).padStart(6, "0"); real.mkdirSync(dir, { mode: 448 }); return dir; };
    fs.readdirSync = (dir, o) => { const names = real.readdirSync(dir, o); return dir === state ? names.sort()${order === 'last' ? '.reverse()' : ''} : names; };`;
  const KILL = 'process.kill(process.pid, "SIGKILL")';
  /** An update killed once its new program was in place leaves the one before it, `a`; then the config names a file in there. */
  const leaveOne = async (m: ReturnType<typeof machine>) => {
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/a'), 'sessions');
    expect((await m.run('update')).facts).not.toHaveProperty('outcome');
    const [left, ...more] = leftovers(m.state);
    expect(more).toEqual([]);
    const data = join(m.state, left, 'node_modules/a');
    writeFileSync(join(m.state, 'config.json'), JSON.stringify({ databasePath: data }));
    return { left, data };
  };

  // Both look at the older one first and are done with it. When neither that nor the mark can be written down, its number still says that it is older.
  it.for([['update', 'first', 'marked'], ['update', 'last', 'marked'], ['update', 'first', 'not marked'], ['uninstall', 'first', 'not marked'], ['uninstall', 'last', 'not marked']] as const)('puts back the program an %s was killed with, not an older one, listed %s and %s as kept (R6-02)', async ([action, order, marked], context) => {
    const m = machine(context, { replace: withFs(`${listed(order)} ${marked === 'marked' ? '' : 'fs.writeFileSync = (file, ...more) => { if (String(file).endsWith("/nimbalyst-kept")) throw new Error("ENOSPC"); real.writeFileSync(file, ...more); };'} let second = real.existsSync(state + "/../../once-one");
      after((from) => { if (action === "update" && from === install + "/next/node_modules" && once("one")) ${KILL}; if (second && action === "${action}" && from === install + "/node_modules" && once("two")) ${KILL}; });`) });
    const { left, data } = await leaveOne(m);
    writeFileSync(join(m.install, 'node_modules/b'), '');
    if (marked === 'not marked') inRecord(m, `${RECORD} CREATE TRIGGER full BEFORE INSERT ON committed BEGIN SELECT RAISE(ABORT, 'no space for the record'); END;`);
    expect((await m.run(action)).facts).not.toHaveProperty('outcome');
    if (marked === 'not marked') inRecord(m, 'DROP TRIGGER full');
    expect(leftovers(m.state)).toHaveLength(2);
    const started = await m.run('start', { authority: 'connect' });
    expect(started.facts, started.stdout).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(readdirSync(join(m.install, 'node_modules')).filter((name) => /^[ab]$/.test(name))).toEqual(['b']);
    expect(leftovers(m.state)).toEqual([left]);
    expect(readFileSync(data, 'utf8')).toBe('sessions');
    // The older one stays through a whole update too, for the data in it.
    expect((await m.run('update')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(leftovers(m.state)).toEqual([left]);
    expect(readFileSync(data, 'utf8')).toBe('sessions');
  });

  it('does not bring an older program back after an uninstall that was killed once it was committed', async (context) => {
    const m = machine(context, { replace: withFs(`after((from, to) => { if (action === "update" && from === install + "/next/node_modules" && once("one")) ${KILL}; if (action === "uninstall" && to.includes("/.nimbalyst-gone-") && real.existsSync(to + "/nimbalyst-setup.json") && once("two")) ${KILL}; });`) });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/a'), '');
    expect((await m.run('update')).facts).not.toHaveProperty('outcome');
    // Keeps the install folder there after the uninstall.
    writeFileSync(join(m.install, 'notes.txt'), 'mine');
    expect((await m.run('uninstall')).facts).not.toHaveProperty('outcome');
    expect((await m.run('start', { authority: 'connect' })).facts).toMatchObject({ outcome: 'failed', reason: 'notInstalled' });
    expect(existsSync(join(m.install, 'node_modules'))).toBe(false);
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'ok' });
    expect(leftovers(m.state)).toEqual([]);
    expect(readFileSync(join(m.install, 'notes.txt'), 'utf8')).toBe('mine');
  });

  /** Writing the file that marks a folder as kept fails, each time. */
  const NO_KEPT_FILE = 'fs.writeFileSync = (file, ...more) => { if (String(file).endsWith("/nimbalyst-kept")) throw new Error("EIO: kept"); real.writeFileSync(file, ...more); };';
  /** Changes what the machine's own record says, between two actions. */
  const inRecord = (m: ReturnType<typeof machine>, sql: string) => { const db = new Database(join(m.state, 'setup.lock')); try { db.exec(sql); } finally { db.close(); } };
  const RECORD = 'CREATE TABLE IF NOT EXISTS committed (id INTEGER PRIMARY KEY, highest INTEGER);';

  it('never brings back a program from before an uninstall, nor deletes the data in it, when it could not mark it as kept (R7-01)', async (context) => {
    const m = machine(context, { replace: withFs(`${NO_KEPT_FILE} after((from) => { if (action === "update" && from === install + "/next/node_modules" && once("one")) ${KILL}; });`) });
    const { left, data } = await leaveOne(m);
    // Keeps the install folder there after the uninstall.
    writeFileSync(join(m.install, 'notes.txt'), 'mine');
    const uninstalled = await m.run('uninstall');
    expect(uninstalled.facts).toMatchObject({ outcome: 'ok', uninstalled: 'yes' });
    expect(uninstalled.stdout).toContain('EIO: kept');
    for (const action of ['setup', 'update'] as const) {
      const { facts, stdout } = await m.run(action);
      expect(facts, stdout).toMatchObject({ outcome: 'ok', started: 'yes' });
      expect(existsSync(join(m.install, 'node_modules/a')), action).toBe(false);
      expect(readFileSync(data, 'utf8'), action).toBe('sessions');
      expect(leftovers(m.state)).toEqual([left]);
    }
  });

  it('puts everything back and deletes nothing when the order of what it is about to commit cannot be recorded (R7-01)', async (context) => {
    const m = machine(context);
    await m.run('setup');
    const before = snapshot(m.install);
    inRecord(m, `${RECORD} CREATE TRIGGER full BEFORE INSERT ON committed BEGIN SELECT RAISE(ABORT, 'no space for the record'); END;`);
    const refused = await m.run('uninstall');
    expect(refused.facts).toMatchObject({ outcome: 'failed', reason: 'stepFailed', message: expect.stringContaining('no space for the record'), stageFailed: 'uninstall', failedStage: 'uninstall', started: 'yes' });
    expect(refused.facts).not.toHaveProperty('uninstalled');
    expect(snapshot(m.install)).toEqual(before);
    expect(leftovers(m.state)).toEqual([]);
    expect((await m.lastHost()).alive()).toBe(true);
    inRecord(m, 'DROP TRIGGER full');
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'ok', uninstalled: 'yes' });
  });

  it.for(['nimbalyst-node', 'nimbalyst-setup.json'])('does not put back even the last program set aside, up to %s, when the config names data in it (R7-01)', async (upTo, context) => {
    const m = machine(context, { replace: withFs(`after((from) => { if (action === "uninstall" && from === install + "/${upTo}" && once("one")) ${KILL}; });`) });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/a'), 'sessions');
    await m.run('uninstall');
    const [left] = leftovers(m.state);
    const data = join(m.state, left, 'node_modules/a');
    writeFileSync(join(m.state, 'config.json'), JSON.stringify({ databasePath: data }));
    const started = await m.run('start');
    expect(started.facts).toMatchObject({ outcome: 'failed', reason: 'notInstalled' });
    expect(started.stdout).toMatch(new RegExp(`note=nothing was put back into .*${left.replaceAll('.', '\\.')}`));
    expect(readFileSync(data, 'utf8')).toBe('sessions');
    for (const action of ['setup', 'update', 'uninstall'] as const) {
      const { facts, stdout } = await m.run(action);
      expect(facts, stdout).toMatchObject({ outcome: 'ok' });
      expect(readFileSync(data, 'utf8'), action).toBe('sessions');
    }
  });

  /** An update whose new host ends and whose old program cannot go back at once: that stays aside, and npm's folder is thrown away after it. */
  const oldNotBack = `before((from, to) => { if (action === "update" && from.includes("/.nimbalyst-old-") && to === install + "/node_modules" && once("eio")) throw new Error("EIO"); });`;
  const leaveOld = async (m: ReturnType<typeof machine>) => {
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/a'), 'sessions');
    writeFileSync(join(m.state, 'fails-once'), '');
    const failed = await m.run('update');
    expect(failed.stdout).toContain('(node_modules)');
    return failed;
  };

  it('puts the old program back later although the update that left it threw npm\'s own folder away after that', async (context) => {
    const m = machine(context, { replace: withFs(oldNotBack) });
    expect((await leaveOld(m)).facts).toMatchObject({ outcome: 'failed', reason: 'hostDidNotStart', failedStage: 'install' });
    expect(existsSync(join(m.install, 'next'))).toBe(false);
    // Nor does an install that gets no further than npm count.
    mkdirSync(join(m.install, 'node_modules'));
    m.mode('npm-fails');
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'failed', reason: 'npmFailed' });
    rmSync(join(m.install, 'node_modules'), { recursive: true });
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(readFileSync(join(m.install, 'node_modules/a'), 'utf8')).toBe('sessions');
    expect(leftovers(m.state)).toEqual([]);
  });

  it.for(['uninstall', 'setup'] as const)('does not put that program back once an %s has committed after it', async (action, context) => {
    const m = machine(context, { replace: withFs(`${oldNotBack} ${NO_KEPT_FILE}`) });
    await leaveOld(m);
    const [left] = leftovers(m.state);
    const data = join(m.state, left, 'node_modules/a');
    // What keeps it there meanwhile, and the install folder too.
    writeFileSync(join(m.state, 'config.json'), JSON.stringify({ databasePath: data }));
    writeFileSync(join(m.install, 'notes.txt'), 'mine');
    expect((await m.run(action)).facts).toMatchObject({ outcome: 'ok' });
    writeFileSync(join(m.state, 'config.json'), '{ "databasePath": "./nimbalyst.sqlite" }');
    if (action === 'setup') {
      (await m.lastHost()).tell('crash');
      await m.free(join(m.state, 'keeper.lock'));
      rmSync(join(m.install, 'node_modules'), { recursive: true });
    }
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'failed', reason: 'notInstalled' });
    expect(readFileSync(data, 'utf8')).toBe('sessions');
  });

  it('never puts npm\'s own folder back from an action that was killed, and puts back the program under it', async (context) => {
    const m = machine(context, { replace: withFs(`let old = 0; fs.renameSync = (from, to) => { if (action === "update" && from.includes("/.nimbalyst-old-") && to === install + "/node_modules" && once("eio")) throw new Error("EIO"); real.renameSync(from, to); if (action === "update" && from === install + "/next" && once("one")) ${KILL}; };`) });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/a'), '');
    writeFileSync(join(m.state, 'fails-once'), '');
    expect((await m.run('update')).facts).not.toHaveProperty('outcome');
    expect(leftovers(m.state)).toHaveLength(2);
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(existsSync(join(m.install, 'node_modules/a'))).toBe(true);
    expect(existsSync(join(m.install, 'next'))).toBe(false);
    const [left, ...more] = leftovers(m.state);
    expect(more).toEqual([]);
    expect(existsSync(join(m.state, left, 'next/node_modules'))).toBe(true);
    expect((await m.run('update')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(leftovers(m.state)).toEqual([]);
  });

  it.for([['an update that was killed', 'KILL'], ['an update that failed at it', 'EIO']] as const)('puts the old program back also when %s had deleted npm\'s own folder but not its mark (R8-02)', async ([, how], context) => {
    const m = machine(context, { replace: withFs(`before((from, to) => { if (action === "update" && from.includes("/.nimbalyst-old-") && to === install + "/node_modules" && once("eio")) throw new Error("EIO"); });
      fs.rmSync = (file, ...more) => { let part = file.split("/").pop(), last = action === "update" && real.existsSync(state + "/../../once-eio"); if (last && (part === "nimbalyst-scratch.json" || (part === "nimbalyst-aside.json" && file.includes("-gone-"))) && once("cut")) { ${how === 'KILL' ? KILL : 'throw new Error("EIO: mark")'}; } real.rmSync(file, ...more); };`) });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/a'), '');
    writeFileSync(join(m.state, 'fails-once'), '');
    const update = await m.run('update');
    if (how === 'KILL') expect(update.facts).not.toHaveProperty('outcome');
    else expect(update.facts).toMatchObject({ outcome: 'failed', reason: 'hostDidNotStart' });
    const scratch = leftovers(m.state).filter((name) => !name.startsWith('.nimbalyst-old-'));
    expect(scratch).toHaveLength(1);
    expect(readdirSync(join(m.state, scratch[0]))).toHaveLength(1);
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(existsSync(join(m.install, 'node_modules/a'))).toBe(true);
    expect(leftovers(m.state)).toEqual(scratch);
    expect((await m.run('update')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(leftovers(m.state)).toEqual([]);
  });

  it('deletes no folder named as npm\'s that is not whole as such, and says so (R8-02)', async (context) => {
    const m = machine(context);
    await m.run('setup');
    const mark = '{ "name": "nimbalyst-agent-host-aside", "kind": "scratch" }';
    const folders: Record<string, Record<string, string>> = {
      program: { 'nimbalyst-scratch.json': mark, 'next/x': '', 'node_modules/a': '' },
      own: { 'nimbalyst-scratch.json': mark, 'next/x': '', 'notes.txt': 'mine' },
      unmarked: { 'next/x': '' },
      otherwise: { 'nimbalyst-scratch.json': mark.replace('scratch', 'program'), 'next/x': '' },
      whole: { 'nimbalyst-scratch.json': mark, 'next/x': '' },
      named: { 'nimbalyst-scratch.json': mark, 'next/db.sqlite': 'sessions' },
    };
    for (const [name, files] of Object.entries(folders)) for (const [file, text] of Object.entries(files)) {
      const at = join(m.state, `.nimbalyst-scratch-${name}`, file);
      mkdirSync(dirname(at), { recursive: true });
      writeFileSync(at, text);
    }
    // A whole one, by its contents, but not a folder of that name.
    cpSync(join(m.state, '.nimbalyst-scratch-whole'), join(m.state, 'mine'), { recursive: true });
    symlinkSync(join(m.state, 'mine'), join(m.state, '.nimbalyst-scratch-link'));
    writeFileSync(join(m.state, 'config.json'), JSON.stringify({ databasePath: './.nimbalyst-scratch-named/next/db.sqlite' }));
    const before = leftovers(m.state).filter((name) => !name.endsWith('whole'));
    const contents = () => before.flatMap((name) => (name.endsWith('link') ? [] : snapshot(join(m.state, name))));
    const were = contents();
    for (const action of ['update', 'uninstall'] as const) {
      const { facts, stdout } = await m.run(action);
      expect(facts, stdout).toMatchObject({ outcome: 'ok' });
      for (const name of before) expect(stdout).toContain(`note=${join(m.state, name)} was not deleted: `);
      expect(leftovers(m.state)).toEqual(before);
      expect(contents()).toEqual(were);
      expect(existsSync(join(m.state, 'mine/next/x'))).toBe(true);
    }
  });

  it.for<[string, string, 'back' | 'aside']>([
    ['goes back when the config came to name data in it', 'after((from, to) => { if (NEXT) { real.writeFileSync(to + "/db.sqlite", "sessions"); config("./install/next/db.sqlite"); } });', 'back'],
    ['goes back when it is not the one that was looked at', 'before((from) => { if (NEXT) { real.renameSync(from, state + "/npms"); real.mkdirSync(from); real.writeFileSync(from + "/db.sqlite", "sessions"); } });', 'back'],
    ['stays where the config came to name data in it', 'after((from, to) => { if (NEXT) { real.writeFileSync(to + "/db.sqlite", "sessions"); config(to + "/db.sqlite"); } });', 'aside'],
  ])('npm\'s own folder, on its way out, %s', async ([, code, where], context) => {
    const m = machine(context, { replace: withFs(code.replace('NEXT', 'action === "update" && from === install + "/next" && once("named")')) });
    await m.run('setup');
    m.mode('npm-fails');
    const update = await m.run('update');
    expect(update.facts).toMatchObject({ outcome: 'failed', reason: 'npmFailed' });
    expect(update.stdout).toContain(`note=something was left in ${m.install}`);
    const left = leftovers(m.state);
    expect(left).toHaveLength(where === 'back' ? 0 : 1);
    const data = where === 'back' ? join(m.install, 'next/db.sqlite') : join(m.state, left[0], 'next/db.sqlite');
    expect(readFileSync(data, 'utf8')).toBe('sessions');
    if (where === 'back') return;
    // Nor is it npm's to delete later, whatever the config says then.
    writeFileSync(join(m.state, 'config.json'), '{ "databasePath": "./nimbalyst.sqlite" }');
    m.mode('npm-fails', false);
    expect((await m.run('update')).facts).toMatchObject({ outcome: 'ok' });
    expect(readFileSync(data, 'utf8')).toBe('sessions');
  });

  const FORMAT = (m: ReturnType<typeof machine>) => { const db = new Database(join(m.state, 'setup.lock'), { readOnly: true }); try { return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version; } finally { db.close(); } };
  const ENTRIES = [['setup', 'person'], ['update', 'person'], ['uninstall', 'person'], ['start', 'person'], ['start', 'connect']] as const;

  it.for(['with its host running', 'with a program set aside', 'with an install it does not know'] as const)('changes nothing on a machine a newer Nimbalyst set up, %s, and still looks at it', async (how, context) => {
    const m = machine(context, { replace: withFs(`after((from) => { if (action === "uninstall" && from === install + "/nimbalyst-node" && once("killed")) ${KILL}; });`) });
    await m.run('setup');
    const host = await m.lastHost();
    if (how.includes('aside')) { await m.run('uninstall'); expect(leftovers(m.state)).toHaveLength(1); }
    if (how.includes('not know')) writeFileSync(join(m.install, 'nimbalyst-setup.json'), '{ "name": "another" }');
    // A newer one need not have the tables this one makes, either.
    inRecord(m, `${how.includes('not know') ? 'DROP TABLE committed; ' : ''}PRAGMA user_version = 2`);
    const all = () => [m.state, ...readdirSync(m.state, { recursive: true, encoding: 'utf8' }).sort().map((name) => join(m.state, name))].map((file) => { const { ino, size, mtimeMs, ctimeMs, mode } = lstatSync(file); return [file, ino, size, mtimeMs, ctimeMs, mode].join(' '); });
    const [before, bytes, hosts] = [all(), snapshot(m.state), m.calls('host').length];
    for (const [action, authority] of ENTRIES) {
      const { facts, stages } = await m.run(action, { authority });
      expect(facts, action).toMatchObject({ outcome: 'failed', reason: 'newerSetup', message: 'This machine was set up by a newer version of Nimbalyst. Update Nimbalyst on this computer to change the host there.' });
      expect(stages).toEqual([]);
      expect(all(), action).toEqual(before);
    }
    expect(snapshot(m.state)).toEqual(bytes);
    expect(m.calls('host')).toHaveLength(hosts);
    expect(m.calls('npm')).toHaveLength(1);
    expect(host.alive()).toBe(!how.includes('aside'));
    expect((await m.run('look')).facts).toMatchObject({ outcome: 'ok', host: how.includes('aside') ? 'notServing' : 'serving' });
    expect(all()).toEqual(before);
    if (!how.includes('aside')) return;
    // With its own number, or none, the same action does all of it.
    inRecord(m, 'PRAGMA user_version = 0');
    expect((await m.run('start', { authority: 'connect' })).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(leftovers(m.state)).toEqual([]);
  });

  it('writes the number of its format where there is none, or a lower one', async (context) => {
    const m = machine(context);
    await m.run('setup');
    expect(FORMAT(m)).toBe(1);
    for (const lower of ['PRAGMA user_version = 0', 'PRAGMA user_version = -1', 'DROP TABLE committed; PRAGMA user_version = 0']) {
      inRecord(m, lower);
      expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'already' });
      expect(FORMAT(m), lower).toBe(1);
    }
  });

  it('puts back what was set aside after the clock was set back', async (context) => {
    const m = machine(context, { replace: withFs(`after((from) => { if (action === "uninstall" && from === install + "/nimbalyst-node" && once("one")) ${KILL}; });`) });
    await m.run('setup');
    inRecord(m, `${RECORD} INSERT OR REPLACE INTO committed VALUES (1, ${Date.now() + 1e10})`);
    writeFileSync(join(m.install, 'node_modules/a'), '');
    await m.run('uninstall');
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(existsSync(join(m.install, 'node_modules/a'))).toBe(true);
  });

  it('puts back what a helper without that record set aside, but nothing older than what such a helper committed', async (context) => {
    const m = machine(context, { replace: withFs(`after((from, to) => { if (action === "uninstall" && from === install + "/nimbalyst-node" && once("one")) ${KILL}; if (action === "update" && from === install + "/next/node_modules" && once("two")) ${KILL}; if (action === "uninstall" && to.includes("/.nimbalyst-gone-") && real.existsSync(to + "/nimbalyst-setup.json") && once("three")) ${KILL}; });`) });
    const forget = () => inRecord(m, 'DROP TABLE IF EXISTS committed');
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/a'), '');
    await m.run('uninstall');
    forget();
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(existsSync(join(m.install, 'node_modules/a'))).toBe(true);
    // An older program is there, and the uninstall after it was killed as it had committed.
    expect((await m.run('update')).facts).not.toHaveProperty('outcome');
    writeFileSync(join(m.state, 'config.json'), JSON.stringify({ databasePath: './nimbalyst.sqlite' }));
    const [older] = leftovers(m.state);
    cpSync(join(m.state, older), join(m.root, 'older'), { recursive: true });
    writeFileSync(join(m.install, 'notes.txt'), 'mine');
    expect((await m.run('uninstall')).facts).not.toHaveProperty('outcome');
    if (!existsSync(join(m.state, older))) cpSync(join(m.root, 'older'), join(m.state, older), { recursive: true });
    forget();
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'failed', reason: 'notInstalled' });
    expect(existsSync(join(m.state, older, 'node_modules/a'))).toBe(true);
  });

  it('does not put a program it had kept in the place of a missing one, and says where it is (R6-02)', async (context) => {
    const m = machine(context, { replace: withFs(`after((from) => { if (action === "update" && from === install + "/next/node_modules" && once("one")) ${KILL}; });`) });
    const { left, data } = await leaveOne(m);
    m.mode('npm-fails');
    expect((await m.run('update')).facts).toMatchObject({ outcome: 'failed', reason: 'npmFailed' });
    rmSync(join(m.install, 'node_modules'), { recursive: true });
    for (const action of ['start', 'setup'] as const) {
      const { facts, stdout } = await m.run(action);
      expect(facts).toMatchObject({ outcome: 'failed', reason: action === 'start' ? 'notInstalled' : 'npmFailed' });
      expect(stdout).toMatch(new RegExp(`note=nothing was put back into .*${left.replaceAll('.', '\\.')}`));
      expect(existsSync(join(m.install, 'node_modules'))).toBe(false);
      expect(readFileSync(data, 'utf8')).toBe('sessions');
    }
    m.mode('npm-fails', false);
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(readFileSync(data, 'utf8')).toBe('sessions');
  });

  it('puts back nothing and deletes nothing when it cannot tell which of two folders is the last', async (context) => {
    const m = machine(context, { replace: withFs(`after((from) => { if (action === "uninstall" && from === install + "/nimbalyst-node" && once("one")) ${KILL}; });`) });
    await m.run('setup');
    await m.run('uninstall');
    const [left] = leftovers(m.state);
    // As if copied by hand, but for the program: the same mark twice.
    const copy = join(m.state, '.nimbalyst-old-copy');
    cpSync(join(m.state, left), copy, { recursive: true });
    rmSync(join(copy, 'node_modules'), { recursive: true });
    const before = [left, '.nimbalyst-old-copy'].flatMap((name) => snapshot(join(m.state, name)));
    m.mode('npm-fails');
    for (const action of ['start', 'setup'] as const) {
      const { facts, stdout } = await m.run(action);
      expect(facts).toMatchObject({ outcome: 'failed', reason: action === 'start' ? 'notInstalled' : 'npmFailed' });
      for (const dir of [join(m.state, left), copy]) expect(stdout).toMatch(new RegExp(`note=nothing was put back into .*${dir.replaceAll('.', '\\.')}`));
      expect([left, '.nimbalyst-old-copy'].flatMap((name) => snapshot(join(m.state, name)))).toEqual(before);
    }
    m.mode('npm-fails', false);
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
  });

  it('leaves both programs, the old one marked as kept, when the new one\'s host does not end', async (context) => {
    const m = machine(context, { edit: { START_WAIT_MS: 2000 }, replace: () => ['stage("stop"); await stopHost(p); } }', 'stage("stop"); fail("hostDidNotStop", "it did not end"); } }'] });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/a'), '');
    writeFileSync(join(m.state, 'deaf-once'), '');
    const update = await m.run('update');
    const [left] = leftovers(m.state);
    expect(update.facts).toMatchObject({ outcome: 'failed', reason: 'hostDidNotStart', failedStage: 'start', installedVersion: '0.1.0' });
    expect(update.stdout).toContain(`the program from before is in ${join(m.state, left)}`);
    expect(existsSync(join(m.state, left, 'node_modules/a'))).toBe(true);
    expect((await m.lastHost()).alive()).toBe(true);
    // Not even when the new one has gone missing.
    (await m.lastHost()).tell('crash');
    await m.free(join(m.state, 'keeper.lock'));
    rmSync(join(m.install, 'node_modules'), { recursive: true });
    const started = await m.run('start');
    expect(started.facts).toMatchObject({ outcome: 'failed', reason: 'notInstalled' });
    expect(started.stdout).toMatch(new RegExp(`note=nothing was put back into .*${left.replaceAll('.', '\\.')}`));
    expect(existsSync(join(m.state, left, 'node_modules/a'))).toBe(true);
  });

  it('finishes an update that cannot commit the program it replaced, and deletes that the next time', async (context) => {
    const m = machine(context, { replace: withFs('before((from, to) => { if (action === "update" && to.includes("/.nimbalyst-gone-") && real.existsSync(from + "/node_modules/a")) throw new Error("EIO"); });') });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/a'), '');
    const update = await m.run('update');
    expect(update.facts).toMatchObject({ outcome: 'ok', started: 'yes', installedVersion: '0.1.0' });
    const [left] = leftovers(m.state);
    expect(update.stdout).toContain(`note=${join(m.state, left)} was not deleted: EIO`);
    expect(existsSync(join(m.state, left, 'node_modules/a'))).toBe(true);
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'ok', uninstalled: 'yes' });
    expect(leftovers(m.state)).toEqual([]);
  });

  const KILLED: Array<[string, 'uninstall' | 'update', string, 'old' | 'new' | 'none']> = [
    ['an uninstall that had set part of the program aside', 'uninstall', 'from === install + "/nimbalyst-node"', 'old'],
    ['an uninstall that had set all of it aside', 'uninstall', 'from === install + "/nimbalyst-setup.json"', 'old'],
    ['an uninstall that had begun to delete', 'uninstall', 'to.includes("/.nimbalyst-gone-")', 'none'],
    ['an update that had set the old program aside', 'update', 'from === install + "/nimbalyst-node"', 'old'],
    ['an update that had put part of the new one in place', 'update', 'from === install + "/next/nimbalyst-node"', 'old'],
    ['an update that had put the new one in place', 'update', 'from === install + "/next/node_modules"', 'new'],
  ];
  it.for(KILLED.flatMap((each) => (['start', 'setup', 'update', 'uninstall'] as const).map((next) => [next, ...each] as const)))('%s works after %s and was killed there', async ([next, , action, when, program], context) => {
    const m = machine(context, { replace: withFs(`after((from, to) => { if (action === "${action}" && ${when} && once("killed")) process.kill(process.pid, "SIGKILL"); });`) });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/old'), '');
    expect((await m.run(action)).facts).not.toHaveProperty('outcome');
    const { facts, stdout } = await m.run(next, next === 'start' ? { authority: 'connect' } : {});
    if (program === 'none' && (next === 'start' || next === 'update')) { expect(facts).toMatchObject({ outcome: 'failed', reason: 'notInstalled' }); return; }
    expect(facts, stdout).toMatchObject({ outcome: 'ok', ...(next === 'uninstall' ? { uninstalled: program === 'none' ? 'nothing' : 'yes' } : { started: 'yes' }) });
    if (next === 'uninstall') expect(existsSync(m.install)).toBe(false);
    else expect((await m.lastHost()).alive()).toBe(true);
    if (next !== 'start') { expect(leftovers(m.state)).toEqual([]); return; }
    // Start puts back what is missing and deletes nothing.
    expect(existsSync(join(m.install, 'node_modules/old'))).toBe(program === 'old');
    expect(leftovers(m.state).some((name) => existsSync(join(m.state, name, 'node_modules/old')))).toBe(program === 'new');
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'ok', uninstalled: 'yes' });
    expect(leftovers(m.state)).toEqual([]);
  });

  it('sets a machine up again after such an uninstall also when someone has deleted the lock file', async (context) => {
    const m = machine(context, { replace: withFs(`after((from) => { if (${SET_ASIDE} && once("killed")) ${KILL}; });`) });
    await m.run('setup');
    await m.run('uninstall');
    rmSync(join(m.state, 'setup.lock'));
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(leftovers(m.state)).toEqual([]);
  });

  it('never deletes a program it set aside earlier while there is no other, nor data the config names in it', async (context) => {
    const m = machine(context, { replace: withFs('after((from) => { if (action === "uninstall" && from === install + "/node_modules" && once("killed")) process.kill(process.pid, "SIGKILL"); });') });
    await m.run('setup');
    writeFileSync(join(m.install, 'node_modules/old'), 'sessions');
    await m.run('uninstall');
    const [left] = leftovers(m.state);
    // Someone's own folder has the name now, so the program cannot go back.
    mkdirSync(join(m.install, 'node_modules'));
    m.mode('npm-fails');
    for (const action of ['start', 'setup'] as const) {
      const { facts, stdout } = await m.run(action);
      expect(facts).toMatchObject({ outcome: 'failed', reason: action === 'start' ? 'notInstalled' : 'npmFailed' });
      expect(stdout).toContain(join(m.state, left));
      expect(readFileSync(join(m.state, left, 'node_modules/old'), 'utf8')).toBe('sessions');
    }
    m.mode('npm-fails', false);
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    // There is another now, but the config names a file in this one.
    writeFileSync(join(m.state, 'config.json'), JSON.stringify({ databasePath: `./${left}/node_modules/old` }));
    expect((await m.run('update')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(readFileSync(join(m.state, left, 'node_modules/old'), 'utf8')).toBe('sessions');
    writeFileSync(join(m.state, 'config.json'), '{ "databasePath": "./nimbalyst.sqlite" }');
    expect((await m.run('update')).facts).toMatchObject({ outcome: 'ok' });
    expect(leftovers(m.state)).toEqual([]);
  });

  it('leaves a host a person started alone, and works again once it has ended (R4-02)', async (context) => {
    const m = machine(context);
    mkdirSync(m.state, { mode: 0o700 });
    const mine = await m.byHand();
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'ok', started: 'already', hostFrom: 'other', installedVersion: '0.1.0' });
    expect((await m.run('look')).facts).toMatchObject({ host: 'serving', hostFrom: 'other' });
    const before = snapshot(m.install);
    for (const action of ['update', 'uninstall'] as const) expect((await m.run(action)).facts, action).toMatchObject({ outcome: 'failed', reason: 'hostNotKeeperOwned' });
    expect(snapshot(m.install)).toEqual(before);
    // Told before an npm run is spent on it.
    expect(m.calls('npm')).toHaveLength(1);
    expect(mine.alive()).toBe(true);
    mine.tell('crash');
    await mine.ended;
    expect((await m.run('update')).facts).toMatchObject({ outcome: 'ok', stopped: 'notRunning', started: 'yes' });
  });

  it('does not signal a host whose keeper was killed, and one that ignores SIGTERM is ended by its keeper (R4-02)', async (context) => {
    const m = machine(context, { edit: { STOP_WAIT_MS: 300 } });
    await m.run('setup');
    const orphan = await m.stub('host');
    process.kill(orphan.ppid, 'SIGKILL');
    await m.free(join(m.state, 'keeper.lock'));
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'failed', reason: 'hostNotKeeperOwned' });
    expect(orphan.alive()).toBe(true);
    orphan.tell('crash');
    await orphan.ended;

    // The dead keeper's socket is still there; the lock says nobody answers on it.
    expect(existsSync(join(m.state, 'keep.sock'))).toBe(true);
    writeFileSync(join(m.state, 'stubborn'), '');
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    const stubborn = await m.stub('host', 1);
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'ok', stopped: 'yes', uninstalled: 'yes' });
    await stubborn.heard('SIGTERM');
    expect(stubborn.alive()).toBe(false);
  });

  it.for(['as the host ran', 'before the keeper had looked at it'] as const)('deletes nothing that has come to be where its own socket was %s, at the end or before it makes a new one', async (when, context) => {
    const LISTENS = 'server.listen(inRoot(p.keeperSocket), resolve); });\n', atOnce = when !== 'as the host ran';
    const m = machine(context, atOnce ? { replace: (root) => [LISTENS, `${LISTENS}  try { require("fs").writeFileSync("${root}/replaced", "", { flag: "wx" }); require("fs").rmSync(p.keeperSocket); require("fs").writeFileSync(p.keeperSocket, "mine"); } catch (e) { /* only the first time */ }\n`] } : {});
    await m.run('setup');
    const host = await m.stub('host'), socket = join(m.state, 'keep.sock');
    if (atOnce) expect(readFileSync(socket, 'utf8')).toBe('mine');
    else { rmSync(socket); writeFileSync(socket, 'mine'); }
    host.tell('crash');
    await m.free(join(m.state, 'keeper.lock'));
    // Until the keeper has ended, however it does.
    for (const until = Date.now() + 10_000; Date.now() < until;) { try { process.kill(host.ppid, 0); } catch { break; } await new Promise((resolve) => setTimeout(resolve, 20)); }
    expect(() => process.kill(host.ppid, 0)).toThrow();
    expect(readFileSync(socket, 'utf8')).toBe('mine');
    expect(readFileSync(join(m.state, 'host.log'), 'utf8').split(`${socket} is not this process's any more`)).toHaveLength(2);
    const refused = await m.run('start', { authority: 'connect' });
    expect(refused.facts).toMatchObject({ outcome: 'failed', reason: 'notOurDirectory', message: expect.stringContaining(socket) });
    expect(readFileSync(socket, 'utf8')).toBe('mine');
    // That was no start: the one an outage gets is still there.
    rmSync(socket);
    expect((await m.run('start', { authority: 'connect' })).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    // Its own it takes with it.
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'ok', stopped: 'yes' });
    expect(existsSync(socket)).toBe(false);
  });

  it('lets one action at a time change a machine, however its state directory is spelled (R4-03)', async (context) => {
    const m = machine(context);
    m.mode('npm-holds');
    symlinkSync(m.home, join(m.root, 'link'));
    const holder = await m.begin('setup');
    const npm = await m.stub('npm');
    const spellings = [m.state, `${m.state}/`, join(m.home, 'x').replace(/x$/, '../home/.nimbalyst-node'), join(m.root, 'link/.nimbalyst-node')];
    const others = await Promise.all(spellings.flatMap((stateDir) => (['setup', 'uninstall'] as const).map((action) => m.run(action, { stateDir }))));
    for (const other of others) expect(other.facts).toMatchObject({ outcome: 'failed', reason: 'busy' });
    expect((await m.run('look', { stateDir: spellings[1] })).facts).toMatchObject({ outcome: 'ok', working: 'yes' });
    expect(m.calls('npm')).toHaveLength(1);
    npm.tell('install');
    expect((await holder.result).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect((await m.run('look')).facts.working).toBe('no');
  });

  it('keeps the machine to itself after its connection dropped, until npm has really ended (R4-03)', async (context) => {
    // The supervisor's own SIGKILL is far off: npm ends when the test says so.
    const m = machine(context, { edit: { GROUP_GRACE_MS: 600_000 } });
    m.mode('npm-holds');
    m.mode('npm-stubborn');
    const dropped = await m.begin('setup');
    const npm = await m.stub('npm');
    dropped.drop();
    await npm.heard('SIGTERM');
    expect((await m.run('uninstall')).facts).toMatchObject({ outcome: 'failed', reason: 'busy' });
    expect(npm.alive()).toBe(true);
    npm.tell('install');
    await npm.ended;
    await m.free(join(m.state, 'setup.lock'));
    m.mode('npm-holds', false);
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
  });

  it('ends even an npm that ignores SIGTERM when the helper is told to stop or is killed, and forgets it (R4-03)', async (context) => {
    const m = machine(context, { edit: { GROUP_GRACE_MS: 100 } });
    m.mode('npm-holds');
    m.mode('npm-stubborn');
    for (const [n, signal] of (['SIGTERM', 'SIGHUP', 'SIGKILL'] as const).entries()) {
      const helper = await m.begin('setup');
      const npm = await m.stub('npm', n);
      // sh became the helper (exec), so this is the helper's own handle.
      helper.child.kill(signal);
      await npm.ended;
      await helper.result;
      await m.free(join(m.state, 'setup.lock'));
    }
    m.mode('npm-holds', false);
    expect((await m.run('setup')).facts.outcome).toBe('ok');
  });

  it('ends an npm that takes too long, and says so', async (context) => {
    const m = machine(context, { edit: { NPM_MAX_MS: 1 } });
    m.mode('npm-holds');
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'failed', reason: 'npmFailed', failedStage: 'install', message: expect.stringContaining('had not finished') });
    expect((await m.run('look')).facts.working).toBe('no');
  });

  it('after a helper and its supervisor both died, waits for what is left, and forgets it after a reboot, without a signal (R4-03)', async (context) => {
    const m = machine(context);
    m.mode('npm-holds');
    m.mode('npm-stubborn');
    const lock = join(m.state, 'setup.lock');
    const orphan = async (n: number) => {
      const helper = await m.begin('setup');
      const npm = await m.stub('npm', n);
      // The supervisor first, stopped so that it cannot react to the helper's end.
      process.kill(npm.ppid, 'SIGSTOP');
      helper.child.kill('SIGKILL');
      process.kill(npm.ppid, 'SIGKILL');
      // Not until its streams close: npm still has one of them.
      await m.free(lock);
      return npm;
    };
    const left = await orphan(0);
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'failed', reason: 'busy', message: expect.stringContaining(`process ${left.pid}: `) });
    expect((await m.run('look')).facts.working).toBe('yes');
    left.tell('install');
    await left.ended;
    // The group has gone: the next action goes on by itself.
    const second = await orphan(1);
    expect(m.calls('npm')).toHaveLength(2);

    // The same record from before a restart of the machine protects nothing, although a group of that number lives now.
    const db = new Database(lock);
    db.exec("UPDATE work SET boot = 'an earlier boot'");
    db.close();
    m.mode('npm-holds', false);
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(second.alive()).toBe(true);
    second.tell('install');
    await second.ended;
  });

  it('starts a host by itself once per outage, whoever asks, until it has served for a while or a person asks', async (context) => {
    const m = machine(context, { edit: { SERVED_MS: 1 } });
    const long = machine(context);
    for (const each of [m, long]) await each.run('setup');
    const crash = async (each: typeof m) => {
      const host = await each.lastHost();
      host.tell('crash');
      await host.ended;
      await each.free(join(each.state, 'keeper.lock'));
    };
    const automatic = { authority: 'connect' };
    // A start the person asked for is not this outage's automatic one.
    await crash(long);
    const both = await Promise.all([long.run('start', automatic), long.run('start', { ...automatic, stateDir: `${long.state}/` })]);
    expect(both.filter((r) => r.facts.started === 'yes')).toHaveLength(1);
    expect(long.calls('host')).toHaveLength(2);
    await crash(long);
    for (let i = 0; i < 2; i++) expect((await long.run('start', automatic)).facts).toMatchObject({ outcome: 'failed', reason: 'startSpent' });
    expect(long.calls('host')).toHaveLength(2);
    // Retry starts it, and the next outage has its own again.
    expect((await long.run('start')).facts).toMatchObject({ started: 'yes' });
    await crash(long);
    expect((await long.run('start', automatic)).facts).toMatchObject({ started: 'yes' });
    // A restart of the machine is a new outage.
    await crash(long);
    const db = new Database(join(long.state, 'keeper.lock'));
    db.exec("UPDATE started SET boot = 'an earlier boot'");
    db.close();
    expect((await long.run('start', automatic)).facts).toMatchObject({ started: 'yes' });

    // One that has served for the time it takes gets another.
    await crash(m);
    expect((await m.run('start', automatic)).facts).toMatchObject({ started: 'yes' });
    await context.expect.poll(() => readFileSync(join(m.state, 'host.log'), 'utf8'), { timeout: 15_000 }).toContain('may be started automatically again');
    await crash(m);
    expect((await m.run('start', automatic)).facts).toMatchObject({ started: 'yes' });
  });

  it('stops looking for a host that never listens, keeps it, and looks again when it is asked', async (context) => {
    // SIGUSR2 has the keeper say what keeps it awake.
    const m = machine(context, { edit: { START_WAIT_MS: 700 }, replace: () => ['process.on("SIGHUP", function () {});', 'process.on("SIGHUP", function () {}); process.on("SIGUSR2", function () { log("awake for " + process.getActiveResourcesInfo().join()); });'] });
    const log = () => readFileSync(join(m.state, 'host.log'), 'utf8');
    mkdirSync(m.state);
    writeFileSync(join(m.state, 'deaf'), '');
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'failed', reason: 'hostDidNotStart', message: expect.stringContaining('still running') });
    const host = await m.stub('host');
    await context.expect.poll(log, { timeout: 15_000 }).toContain('is not listening after');
    process.kill(host.ppid, 'SIGUSR2');
    await context.expect.poll(log, { timeout: 15_000 }).toContain('awake for');
    expect(/awake for (.*)/.exec(log())![1]).not.toContain('Timeout');
    expect(host.alive()).toBe(true);
    // It listens in the end. The next question finds that out, and with it that the start the person asked for has worked.
    host.tell('listen');
    await host.heard('serving');
    expect((await m.run('look')).facts).toMatchObject({ host: 'serving', hostFrom: 'setup' });
    await context.expect.poll(log, { timeout: 15_000 }).toContain('is listening now');
    rmSync(join(m.state, 'deaf'));
    host.tell('crash');
    await m.free(join(m.state, 'keeper.lock'));
    // The wait is 0.7 s here, so on a loaded machine this start can end before its host listens, or find it listening only
    // when it looks once more. That it was allowed shows in the host it launched, which the keeper keeps either way.
    expect((await m.run('start', { authority: 'connect' })).facts).not.toMatchObject({ reason: 'startSpent' });
    await context.expect.poll(async () => (await m.run('look')).facts, { timeout: 15_000 }).toMatchObject({ host: 'serving', hostFrom: 'setup' });
  });

  it('does not allow another automatic start for a host that is alive but no longer answers', async (context) => {
    // The keeper's five minutes are over when this test says so, by SIGUSR2; the real timer is in the test of the outages.
    const m = machine(context, { replace: () => ['setTimeout(function () { safely(served); }, SERVED_MS);', 'process.once("SIGUSR2", function () { safely(served); });'] });
    await m.run('setup');
    const crash = async () => { (await m.lastHost()).tell('crash'); await m.free(join(m.state, 'keeper.lock')); };
    await crash();
    expect((await m.run('start', { authority: 'connect' })).facts).toMatchObject({ started: 'yes' });
    const host = await m.lastHost();
    host.tell('deafen');
    await host.heard('deaf');
    process.kill(host.ppid, 'SIGUSR2');
    await context.expect.poll(() => readFileSync(join(m.state, 'host.log'), 'utf8'), { timeout: 15_000 }).toMatch(/did not answer|automatically again/);
    expect(host.alive()).toBe(true);
    await crash();
    expect((await m.run('start', { authority: 'connect' })).facts).toMatchObject({ outcome: 'failed', reason: 'startSpent' });
  });

  it.for(['the connection drops', 'the helper is killed'])('never uses or builds on what an npm left when %s, in a first setup or an update (O2, real run 2026-12-22)', async (how, context) => {
    const m = machine(context, { edit: { GROUP_GRACE_MS: 100 } });
    const cutOff = async (action: 'setup' | 'update') => {
      m.mode('npm-holds');
      const n = m.calls('npm').length;
      const cut = await m.begin(action);
      const npm = await m.stub('npm', n);
      await npm.heard('half');
      if (how === 'the helper is killed') cut.child.kill('SIGKILL'); else cut.drop();
      await npm.ended;
      await m.free(join(m.state, 'setup.lock'));
      m.mode('npm-holds', false);
    };
    await cutOff('setup');
    expect((await m.run('look')).facts).not.toHaveProperty('installedVersion');
    expect((await m.run('start', { authority: 'connect' })).facts).toMatchObject({ outcome: 'failed', reason: 'notInstalled' });
    expect(m.calls('host')).toEqual([]);
    // Another entry's Set up adopts nothing half done, and starts from empty.
    expect((await m.run('setup', { stateDir: `${m.state}/` })).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect(m.calls('npm')).toHaveLength(2);
    expect(m.agent()).toBe('the whole agent');

    // An update cut off interrupts nothing: the host serves on, from the program that was there, whole.
    const host = await m.lastHost();
    await cutOff('update');
    expect(m.agent()).toBe('the whole agent');
    expect((await m.run('look')).facts).toMatchObject({ installedVersion: '0.1.0', host: 'serving', hostFrom: 'setup' });
    expect(host.alive()).toBe(true);
    expect(m.calls('host')).toHaveLength(1);
    expect((await m.run('update')).facts).toMatchObject({ outcome: 'ok', stopped: 'yes', started: 'yes' });
    expect(m.agent()).toBe('the whole agent');
    expect(readdirSync(m.install).sort()).toEqual(['nimbalyst-node', 'nimbalyst-setup.json', 'node_modules', 'package.json']);
  });

  it('updates with the host serving until npm is done, and stops it only then', async (context) => {
    const m = machine(context);
    await m.run('setup');
    const host = await m.lastHost();
    m.mode('npm-holds');
    const update = await m.begin('update');
    const npm = await m.stub('npm', 1);
    await npm.heard('half');
    expect((await m.run('look')).facts).toMatchObject({ host: 'serving', hostFrom: 'setup', installedVersion: '0.1.0', working: 'yes' });
    let npmEnded = false;
    void npm.ended.then(() => { npmEnded = true; });
    const stopped = host.heard('SIGTERM').then(() => npmEnded);
    npm.tell('install');
    expect((await update.result).facts).toMatchObject({ outcome: 'ok', stopped: 'yes', started: 'yes' });
    expect(await stopped).toBe(true);
    expect((await m.lastHost()).alive()).toBe(true);
    expect(m.calls('host')).toHaveLength(2);
  });

  it.for([
    [['codex'], 'Codex'],
    [['claude'], 'Claude'],
    [['codex', 'claude'], 'Claude, Codex'],
  ] as const)('sets up without an agent npm left out, and names it: %s', async ([omitted, names], context) => {
    const m = machine(context);
    for (const agent of omitted) m.mode(`npm-omits-${agent}`);
    const made = await m.run('setup');
    expect(made.facts).toMatchObject({ outcome: 'ok', started: 'yes', missingAgents: names });
    expect(made.stdout).toMatch(new RegExp(`note=${names.replace(', ', ' and ')} (is|are) not installed`));
    const looked = (await m.run('look')).facts;
    expect(looked).toMatchObject({ host: 'serving', installedVersion: '0.1.0', missingAgents: names });
    // No path to a program that is not there.
    expect(Object.keys(looked).filter((key) => key.endsWith('Program')).sort()).toEqual(['claude', 'codex'].filter((agent) => !(omitted as readonly string[]).includes(agent)).map((agent) => `${agent}Program`));
    // An update that finds them again says so by saying nothing.
    for (const agent of omitted) m.mode(`npm-omits-${agent}`, false);
    for (const action of ['update', 'look'] as const) {
      const { facts } = await m.run(action);
      expect(facts).toMatchObject({ outcome: 'ok', installedVersion: '0.1.0' });
      expect(facts).not.toHaveProperty('missingAgents');
    }
  });

  it('leaves the host serving when an update\'s install fails, and reports the install', async (context) => {
    const m = machine(context);
    await m.run('setup');
    const host = await m.lastHost();
    m.mode('npm-fails');
    const failed = await m.run('update');
    expect(failed.facts).toMatchObject({ outcome: 'failed', reason: 'npmFailed', message: 'npm install ended with code 228.', failedStage: 'install' });
    expect(failed.stages).toEqual(['install']);
    expect(failed.stderr).toContain('ENOSPC');
    expect(host.alive()).toBe(true);
    expect(m.calls('host')).toHaveLength(1);
    expect(m.agent()).toBe('the whole agent');
    expect(existsSync(join(m.install, 'next'))).toBe(false);
  });

  it('starts what is on disk again when the new program cannot be put in place, and reports the install', async (context) => {
    const m = machine(context);
    await m.run('setup');
    // The host spoils what npm built as it is stopped, so only the replacement after that finds out.
    writeFileSync(join(m.state, 'on-stop.js'), SPOILS_SWAP);
    const failed = await m.run('update');
    expect(failed.facts).toMatchObject({ outcome: 'failed', stopped: 'yes', stageFailed: 'install', failedStage: 'install', started: 'yes' });
    expect(failed.stages).toEqual(['install', 'stop', 'start']);
    expect((await m.stub('host', 1)).alive()).toBe(true);
    expect(m.agent()).toBe('the whole agent');
  });

  it('keeps the old program when the new one cannot be put in place and the connection has gone as well', async (context) => {
    const m = machine(context, { replace: (root) => ['  gone = true;\n', `  gone = true;\n  require("fs").writeFileSync("${root}/noticed", "");\n`] });
    await m.run('setup');
    const host = await m.lastHost();
    writeFileSync(join(m.state, 'on-stop.js'), SPOILS_SWAP);
    writeFileSync(join(m.state, 'stubborn'), '');
    const update = await m.begin('update');
    await host.heard('SIGTERM');
    update.drop();
    // The helper has seen that, and only then the host ends and the helper goes on.
    await context.expect.poll(() => existsSync(join(m.root, 'noticed')), { timeout: 15_000 }).toBe(true);
    host.tell('crash');
    await m.free(join(m.state, 'setup.lock'));
    expect(m.agent()).toBe('the whole agent');
    // It began nothing more: the update did not start the host.
    expect(m.calls('host')).toHaveLength(1);
    expect((await m.run('start', { authority: 'connect' })).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
  });

  it('reports a host that ends before it listens, with its own output, and one kept config', async (context) => {
    const m = machine(context);
    mkdirSync(m.state);
    chmodSync(m.state, 0o755);
    writeFileSync(join(m.state, 'config.json'), '{ "mine": true }');
    writeFileSync(join(m.state, 'broken'), '');
    const start = await m.run('setup');
    expect(start.facts).toMatchObject({ outcome: 'failed', reason: 'hostDidNotStart', failedStage: 'start', config: 'kept', message: 'The host ended with code 1 before it was listening.' });
    expect(start.stderr).toContain('disk I/O error');
    expect(readFileSync(join(m.state, 'config.json'), 'utf8')).toBe('{ "mine": true }');
    expect(statSync(m.state).mode & 0o777).toBe(0o755);
    rmSync(join(m.state, 'broken'));
    expect((await m.run('start')).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
  });

  it('uses the state directory and node path it is given, whatever characters they hold, and the recorded node afterwards', async (context) => {
    const m = machine(context);
    const odd = join(m.root, "it's $(touch pwned) dir");
    mkdirSync(odd);
    m.stubNode(join(odd, 'node'));
    m.stubNpm(join(odd, 'npm'));
    const nodeless = '/usr/bin:/bin';
    const stateDir = join(m.home, "st'ate $HOME");
    const given = { stateDir, node: join(odd, 'node'), path: nodeless };
    expect((await m.run('look', given)).facts).toMatchObject({ node: given.node, nodeFrom: 'given', npm: join(odd, 'npm') });
    expect((await m.run('setup', given)).facts).toMatchObject({ outcome: 'ok', launcher: join(stateDir, 'install/nimbalyst-node'), started: 'yes' });
    // Not given again, and not on PATH: the install knows it, also when an action was killed as it had set that aside.
    const aside = join(stateDir, '.nimbalyst-old-killed');
    mkdirSync(aside);
    writeFileSync(join(aside, 'nimbalyst-aside.json'), JSON.stringify({ name: 'nimbalyst-agent-host-aside', order: Date.now() + 60_000, action: 'uninstall', install: (({ dev, ino }) => `${dev}:${ino}`)(lstatSync(join(stateDir, 'install'), { bigint: true })) }));
    for (const name of ['nimbalyst-node', 'nimbalyst-setup.json']) renameSync(join(stateDir, 'install', name), join(aside, name));
    expect((await m.run('update', { stateDir, path: nodeless })).facts).toMatchObject({ outcome: 'ok', started: 'yes' });
    expect((await m.run('uninstall', { stateDir, path: `${m.bin}:${nodeless}` })).facts).toMatchObject({ outcome: 'ok', stopped: 'yes' });
    expect(readdirSync(m.home)).toEqual(["st'ate $HOME"]);
  });

  it('says so when there is no Node, the given one does not run, it is too old, or npm is missing', async (context) => {
    const m = machine(context);
    const nodeless = '/usr/bin:/bin';
    const none = await m.run('look', { path: nodeless });
    expect(none.facts).toMatchObject({ outcome: 'ok', host: 'unknown' });
    expect(none.facts).not.toHaveProperty('node');
    expect((await m.run('setup', { path: nodeless })).facts).toMatchObject({ outcome: 'failed', reason: 'noNode' });
    // The person's path is the only one tried.
    for (const node of [join(m.root, 'nothing/node'), 'node']) expect((await m.run('setup', { node })).facts).toMatchObject({ outcome: 'failed', reason: 'nodeNotUsable' });
    m.stubNode(join(m.bin, 'node'), '18.20.4');
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'failed', reason: 'nodeTooOld', message: expect.stringContaining('18.20.4') });
    expect(readdirSync(m.home)).toEqual([]);
    m.stubNode(join(m.bin, 'node'));
    rmSync(join(m.bin, 'npm'));
    expect((await m.run('setup')).facts).toMatchObject({ outcome: 'failed', reason: 'noNpm', failedStage: 'install' });
  });

  it('touches nothing in a state directory other people can write, or one inside such a folder', async (context) => {
    const m = machine(context);
    mkdirSync(m.state);
    for (const open of [m.state, m.home]) {
      chmodSync(open, 0o777);
      for (const action of ['setup', 'update', 'start', 'uninstall'] as const) expect((await m.run(action)).facts, action).toMatchObject({ outcome: 'failed', reason: 'stateDirNotOwned' });
      chmodSync(open, 0o700);
    }
    expect(readdirSync(m.state)).toEqual([]);
  });

  it('does nothing at all when it arrives cut short', async (context) => {
    const m = machine(context);
    expect((await m.run('setup', { cut: true })).stdout).toBe('');
    expect(readdirSync(m.home)).toEqual([]);
  });

  it('accepts exactly the Node versions the published package does, and installs the version this checkout publishes', async (context) => {
    const { bundleHost, publishedManifest } = await import(join(REPO, 'packages/node/scripts/build-package.mjs')) as { bundleHost(o: { write: boolean }): Promise<unknown>; publishedManifest(metafile: unknown): { name: string; version: string; engines: { node: string } } };
    expect(publishedManifest(await bundleHost({ write: false }))).toMatchObject({ name: HOST_PACKAGE_NAME, version: HOST_PACKAGE_VERSION, engines: { node: HOST_NODE_RANGE } });
    const m = machine(context);
    const { satisfies } = require_('semver') as { satisfies(version: string, range: string): boolean };
    const versions = ['8.17.0', '18.20.4', '21.7.0', '22.0.0', '22.13.1', '22.14.0', '22.20.1', '23.0.0', '23.5.0', '23.6.0', '24.0.0', '100.1.0'];
    const accepted = await Promise.all(versions.map(async (version) => {
      const node = join(m.root, `node-${version}`);
      m.stubNode(node, version);
      return (await m.run('look', { node })).facts.nodeSupported;
    }));
    expect(accepted).toEqual(versions.map((version) => (satisfies(version, HOST_NODE_RANGE) ? 'yes' : 'no')));
  });
});

interface HelperPaths { state: string; install: string; config: string; modules: string; next: string }
interface Helper { paths(state: string): HelperPaths; checkProtected(p: HelperPaths): void; checkHeld(p: HelperPaths, dir: string): void; under(p: HelperPaths, file: string, folder: string): string | null; discard(p: HelperPaths, folders: string[]): void }

type Fs = Record<string, unknown>;
/** `require` for those functions: these modules and `path`, and nothing that could change a file or start a program. */
const only = (modules: Record<string, unknown>) => (id: string) => modules[id] ?? (id === 'path' ? require_('path') : {});
const READS = /^(lstat|fstat|stat|readFile|read|readdir|readlink|realpath|exists|close)Sync$/;
/** Which arguments of a function that changes something name what it changes. */
const CHANGED: Record<string, number[]> = { renameSync: [0, 1], copyFileSync: [1], rmSync: [0], rmdirSync: [0], unlinkSync: [0], mkdirSync: [0], mkdtempSync: [0], writeFileSync: [0], openSync: [0] };
/**
 * An `fs` for helper functions that run in this process, whose working directory is the checkout: nothing the helper asks of it
 * changes anything outside `folder`, whatever the helper's own guard does and whatever a test puts in the place of a function.
 */
function confined(folder: string, real: Fs, instead: () => Fs = () => ({})): Fs {
  const check = (name: string, file: unknown) => {
    const refuse = (): never => { throw new Error(`${name} outside the test's folder: ${String(file)}`); };
    if (typeof file !== 'string' || !isAbsolute(file) || file.endsWith('/') || ['', '.', '..'].includes(basename(file))) return refuse();
    // Where it really is: a folder that is not there is refused as well.
    const parent = (real.realpathSync as typeof realpathSync).native(dirname(file));
    if (parent !== folder && !parent.startsWith(`${folder}/`)) refuse();
  };
  /** The same for a call that writes into what has that name already: where a link leads, and a file with a second name could be anyone's. */
  const checkTarget = (name: string, file: string) => {
    const stat = (real.lstatSync as typeof lstatSync)(file, { throwIfNoEntry: false });
    if (!stat) return;
    // A link to nothing makes a file where it leads.
    const at = stat.isSymbolicLink() ? (() => { try { return (real.realpathSync as typeof realpathSync).native(file); } catch { return null; } })() : file;
    const there = at === null ? null : (real.lstatSync as typeof lstatSync)(at);
    if (at === null || !at.startsWith(`${folder}/`) || (there!.isFile() && there!.nlink > 1)) throw new Error(`${name} outside the test's folder: ${file} leads to ${at}`);
  };
  // Not a proxy of node's own `fs`: that is not to be had from it in any other way either.
  return new Proxy({} as Fs, { get: (_target, name: string) => {
    const does = instead()[name] ?? real[name];
    if (name === 'constants') return { ...(real.constants as object) };
    if (typeof does !== 'function') return undefined;
    if (READS.test(name)) return does;
    return (...args: unknown[]) => {
      // `writeSync` takes what is open already.
      const paths = name === 'writeSync' ? [] : CHANGED[name];
      if (!paths) throw new Error(`${name} is not for a test in this process`);
      for (const at of paths) check(name, args[at]);
      if (['openSync', 'writeFileSync', 'copyFileSync'].includes(name)) checkTarget(name, args[paths[0]] as string);
      return (does as (...a: unknown[]) => unknown)(...args);
    };
  } });
}

describe('what the config names as data (R4-01)', () => {
  /** The helper's own functions on a folder setup made, with `fs` as given; what only reads is taken at the start, so it comes in `reads`. */
  function installed(fsOf: (p: HelperPaths) => object = () => ({}), reads: Fs = {}) {
    const state = realpathSync(mkdtempSync('/tmp/e16s-data-'));
    onTestFinished(() => rmSync(state, { recursive: true, force: true }));
    let p: HelperPaths | undefined;
    const fs = confined(state, require_('node:fs'), () => ({ ...reads, ...(p ? fsOf(p) : {}) }));
    const helper = new Function('require', `${HOST_SETUP_HELPER_FUNCTIONS}; return { paths: paths, checkProtected: checkProtected, checkHeld: checkHeld, under: under, discard: discard };`)(only({ fs })) as Helper;
    const at = helper.paths(state);
    mkdirSync(join(at.modules, 'data'), { recursive: true });
    writeFileSync(join(at.install, 'nimbalyst-setup.json'), '{ "name": "nimbalyst-agent-host-install" }');
    writeFileSync(join(at.modules, 'data/db.sqlite'), 'sessions');
    p = at;
    return { helper, p: at };
  }
  const INSIDE = './install/node_modules/data/db.sqlite';
  const refusal = (what: () => void) => { try { what(); return null; } catch (error) { return (error as { code?: string }).code ?? String(error); } };

  /** Every property of the config the host accepts: a path to what a person would lose (`data`), or not. */
  const PROPERTIES: Record<string, 'data' | 'other'> = {
    databasePath: 'data', workspacesPath: 'data', checkoutRoot: 'data', 'sync.credentialPath': 'data',
    // Read only, and rightly inside the program when a person points them there.
    schemaDir: 'other', claudeCodePath: 'other',
    providerApiKeys: 'other', trust: 'other', mcpServers: 'other',
    // One origin for developing the relay, not a path.
    relay: 'other',
    'sync.serverUrl': 'other', 'sync.encryptionKeySeed': 'other', 'sync.personalOrgId': 'other', 'sync.personalUserId': 'other', 'sync.deviceId': 'other', 'sync.deviceName': 'other',
  };

  it('knows every property of the host\'s config', async () => {
    const ts = (await import('typescript')).default;
    const file = join(REPO, 'packages/node/src/config.ts');
    const members = (name: string) => ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest).statements
      .filter(ts.isInterfaceDeclaration).find((each) => each.name.text === name)!.members.map((member) => (member.name as import('typescript').Identifier).text);
    // A new one goes into this list, and into DATA_PATHS in the helper when it is a path to a person's data.
    expect([...members('NodeConfig').filter((name) => name !== 'sync'), ...members('NodeSyncConfig').map((name) => `sync.${name}`)].sort()).toEqual(Object.keys(PROPERTIES).sort());
  });

  it('protects exactly the data the host would use, however the JSON spells it', async () => {
    const { helper, p } = installed();
    const { loadConfig } = await import('../../../../../../node/src/config');
    const check = (text: string) => { writeFileSync(p.config, text); return refusal(() => helper.checkProtected(p)); };
    for (const [name, kind] of Object.entries(PROPERTIES)) {
      const [outer, inner] = name.split('.');
      const config: Record<string, unknown> = { databasePath: './db.sqlite', trust: { mode: 'bypass-all' } };
      config[outer] = inner ? { [inner]: INSIDE } : outer === 'trust' ? config.trust : outer === 'mcpServers' || outer === 'providerApiKeys' ? { databasePath: INSIDE } : INSIDE;
      const text = JSON.stringify(config);
      // The host reads the escaped name as the same one.
      const last = inner ?? outer;
      const escaped = text.replaceAll(`"${last}"`, `"\\u${last.charCodeAt(0).toString(16).padStart(4, '0')}${last.slice(1)}"`);
      expect(escaped).not.toBe(text);
      for (const each of [text, escaped]) expect(check(each), `${name}: ${each}`).toBe(kind === 'data' ? 'protectedData' : null);
      const read = loadConfig(p.config);
      check(text);
      expect(read).toEqual(loadConfig(p.config));
    }
    // One the host cannot parse still protects by its text, and refuses nothing else.
    expect(check(`{ "databasePath": "${INSIDE}", }`)).toBe('protectedData');
    expect(check('{ "databasePath": "./db.sqlite", ')).toBe(null);
    expect(check('not a config')).toBe(null);
  });

  it('keeps a program whose data the config names through a link', () => {
    const { helper, p } = installed();
    symlinkSync(join(p.modules, 'data'), join(p.state, 'data'));
    writeFileSync(p.config, JSON.stringify({ databasePath: './data/db.sqlite' }));
    expect(refusal(() => helper.discard(p, ['node_modules']))).toBe('protectedData');
    expect(readFileSync(join(p.state, 'data/db.sqlite'), 'utf8')).toBe('sessions');
  });

  it.for(['this disk\'s', 'either case', 'one case'] as const)('compares a path with its own by the rule of the file system: %s (R8-01)', (rule) => {
    const missing = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
    // The only name it asks about to find out.
    const { helper, p } = installed(undefined, rule === 'this disk\'s' ? {} : { lstatSync: (file: string, ...more: []) => (basename(file) !== 'CONFIG.JSON' ? lstatSync(file, ...more) : rule === 'either case' ? lstatSync(join(dirname(file), 'config.json'), ...more) : missing()) });
    writeFileSync(p.config, '{}');
    const folds = rule === 'this disk\'s' ? existsSync(join(p.state, 'CONFIG.JSON')) : rule === 'either case';
    const now = join(p.state, '.nimbalyst-old-now');
    cpSync(p.modules, join(now, 'node_modules'), { recursive: true });
    // As this disk has it, while there is something by that name to ask about.
    if (rule === 'this disk\'s') for (const name of ['NODE_MODULES', 'node_module\u017f', 'node_modules ', 'node_modulesx']) expect(helper.under(p, join(p.install, name, 'x'), join(p.install, 'node_modules')) !== null, name).toBe(existsSync(join(p.install, name)));
    rmSync(p.modules, { recursive: true });
    const names = (file: string) => { writeFileSync(p.config, JSON.stringify({ databasePath: file })); return [refusal(() => helper.checkProtected(p)), refusal(() => helper.checkHeld(p, now))]; };
    // Nothing is there by these names now: only the rule says whether they are ours.
    expect(names('./install/node_modules/data/db.sqlite')).toEqual(['protectedData', 'protectedData']);
    for (const name of ['NODE_MODULES', 'Node_Modules', 'node_module\u017f']) expect(names(`./install/${name}/data/db.sqlite`), name).toEqual(folds ? ['protectedData', 'protectedData'] : [null, null]);
    for (const name of ['node_modules2', 'node_module', '../.nimbalyst-old-never/node_modules']) expect(names(`./install/${name}/data/db.sqlite`), name).toEqual([null, null]);
    expect(names('./.nimbalyst-old-now/node_modules/data/db.sqlite')).toEqual([null, 'protectedData']);
    const other = names('./.NIMBALYST-OLD-now/node_modules/data/db.sqlite');
    // Where it exists by that name as well, the disk says so whatever the rule.
    expect(other).toEqual([null, folds || existsSync(join(p.state, '.NIMBALYST-OLD-now')) ? 'protectedData' : null]);
  });

  it.for([['either case', 'once', true], ['one case', 'once', false], ['either case', 'each time', true], ['one case', 'each time', true]] as const)('does not take a config that is saved as it looks for another case of its name: %s, saved %s (R9-02)', ([rule, how, folds]) => {
    let looks = 0, at = 0;
    const save = (config: string) => {
      if (++looks !== at && how === 'once') return;
      writeFileSync(`${config}-save`, readFileSync(config));
      renameSync(`${config}-save`, config);
    };
    const { helper, p } = installed(undefined, { lstatSync: (file: string, ...more: []) => {
      if (basename(file) !== 'CONFIG.JSON') return lstatSync(file, ...more);
      const config = join(dirname(file), 'config.json');
      // Between the look at one name and the look at the other.
      save(config);
      if (rule === 'one case') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return lstatSync(config, ...more);
    } });
    const now = join(p.state, '.nimbalyst-old-now');
    mkdirSync(now);
    renameSync(p.modules, join(now, 'node_modules'));
    writeFileSync(p.config, JSON.stringify({ databasePath: './install/NODE_MODULES/data/db.sqlite' }));
    // Once: at each of the looks in turn, as only one of them decides.
    do { looks = 0; at++; expect(refusal(() => helper.checkHeld(p, now)), `look ${at}`).toBe(folds ? 'protectedData' : null); } while (how === 'once' && looks >= at);
    expect(at).toBeGreaterThan(how === 'once' ? 5 : 0);
  });

  it('deletes nothing once the state directory is open to others or leads somewhere else', () => {
    const { helper, p } = installed();
    chmodSync(p.state, 0o777);
    expect(refusal(() => helper.discard(p, ['node_modules']))).toBe('stateDirNotOwned');
    chmodSync(p.state, 0o700);
    const moved = `${p.state}-moved`;
    onTestFinished(() => rmSync(moved, { recursive: true, force: true }));
    renameSync(p.state, moved);
    symlinkSync(moved, p.state);
    expect(refusal(() => helper.discard(p, ['node_modules']))).toBe('stateDirNotOwned');
    expect(readFileSync(join(moved, INSIDE), 'utf8')).toBe('sessions');
  });

  it('puts a program back when the config came to name data in it as it was renamed away', () => {
    let edits = 0;
    const { helper, p } = installed((at) => ({ renameSync: (from: string, to: string) => {
      if (from === at.modules && !edits++) writeFileSync(at.config, JSON.stringify({ databasePath: INSIDE }));
      renameSync(from, to);
    } }));
    expect(refusal(() => helper.discard(p, ['node_modules']))).toBe('protectedData');
    expect(edits).toBe(1);
    expect(readFileSync(join(p.state, INSIDE), 'utf8')).toBe('sessions');
  });
});

describe('the only folder the helper changes', () => {
  /** The helper on an `fs` that reads this disk and records every change without making it: safe also when the helper asks for one it must not. */
  function recorded() {
    const state = realpathSync(mkdtempSync('/tmp/e16s-guard-'));
    onTestFinished(() => rmSync(state, { recursive: true, force: true }));
    mkdirSync(join(state, 'install'));
    const asked: string[] = [];
    const real = require_('node:fs') as Fs;
    const fs = Object.fromEntries(Object.entries(real).filter(([name, value]) => typeof value === 'function' || name === 'constants').map(([name, value]) => [name, typeof value !== 'function' || READS.test(name) ? value : (...args: unknown[]) => { asked.push(`${name} ${args.filter((arg) => typeof arg === 'string').join(' ')}`); return name === 'mkdtempSync' ? `${args[0]}x` : undefined; }]));
    const helper = new Function('require', `${HOST_SETUP_HELPER_FUNCTIONS}; return { paths: paths, fs: fs, takeLock: takeLock };`)(only({ fs, 'node:sqlite': { DatabaseSync: class { constructor(file: string) { asked.push(`database ${file}`); } exec() {} close() {} } } })) as { paths(state: string): HelperPaths; fs: Record<string, ((...args: unknown[]) => unknown) | undefined>; takeLock(file: string, table: string): unknown };
    return { state, asked, helper, fs };
  }
  const CHANGES: Array<[string, (file: string, inside: string) => unknown[]]> = [
    ['renameSync', (file, inside) => [file, inside]], ['renameSync', (file, inside) => [inside, file]], ['copyFileSync', (file, inside) => [inside, file, 1]],
    ['rmSync', (file) => [file, { recursive: true, force: true }]], ['rmdirSync', (file) => [file]], ['unlinkSync', (file) => [file]],
    ['mkdirSync', (file) => [file, { mode: 0o700 }]], ['mkdtempSync', (file) => [file]], ['writeFileSync', (file) => [file, 'x', { flag: 'wx' }]], ['openSync', (file) => [file, 'a', 0o600]],
  ];

  /** Paths that are not in this folder, by every way one can be written; `link` in it leads to `elsewhere`. */
  function around(state: string) {
    const elsewhere = realpathSync(mkdtempSync('/tmp/e16s-other-'));
    onTestFinished(() => rmSync(elsewhere, { recursive: true, force: true }));
    symlinkSync(elsewhere, join(state, 'link'));
    return { elsewhere, outside: ['node_modules', './node_modules', '', '.', '/', state, `${state}/`, `${state}/.`, `${state}/install/..`, `${state}/../x`, `${state}/install/../../x`, `${state}-other/x`, join(elsewhere, 'x'), `${state}/link/x`] };
  }

  it('is held to by the tests as well, whatever the helper does and whatever a test puts in the place of a function (R6-04)', () => {
    // Asked of the test's own guard directly, on the `fs` that only records: nothing here changes a file, also when the guard is broken.
    const { state, asked, fs } = recorded();
    const { outside } = around(state);
    const replaced = Object.fromEntries(Object.keys(CHANGED).map((name) => [name, (...args: unknown[]) => { asked.push(`${name} replaced ${args.join(' ')}`); }]));
    for (const instead of [{}, replaced]) {
      const held = confined(state, fs, () => instead) as Record<string, (...args: unknown[]) => unknown>;
      for (const [name, args] of CHANGES) for (const file of outside) expect(() => held[name](...args(file, join(state, 'install/x'))), `${name} ${args(file, 'x').join(' ')}`).toThrow();
      // One this file does not know, also when a test brings it, is not let through.
      for (const name of ['symlinkSync', 'cpSync', 'rm', 'createWriteStream', 'mine']) expect(() => (confined(state, { ...fs, mine: () => {} }, () => ({ ...instead, cpSync: () => asked.push('cpSync') })) as typeof held)[name](join(state, 'install/x'), join(state, 'install/y')), name).toThrow();
      expect(asked).toEqual([]);
      for (const [name, args] of CHANGES) held[name](...args(join(state, 'install/y'), join(state, 'link')));
      expect(asked.splice(0)).toHaveLength(CHANGES.length);
    }
  });

  it('is held to by the tests also behind an object of node\'s and through a link or a second name (R7-03)', () => {
    // As above: on the `fs` that only records.
    const { state, asked, fs } = recorded();
    const { elsewhere } = around(state);
    const promises = { rm: (file: string) => { asked.push(`promises.rm ${file}`); } };
    for (const [real, instead] of [[{ ...fs, promises }, {}], [fs, { promises }]]) {
      const held = confined(state, real, () => instead) as Fs & Record<string, (...args: unknown[]) => unknown>;
      expect(held.promises).toBeUndefined();
      for (const name of ['promises', 'rmSync']) expect(Object.getOwnPropertyDescriptor(held, name)?.value, name).toBeUndefined();
      // To read only: what is written to it does not reach node's own.
      expect(held.constants).toEqual(fs.constants);
      expect(held.constants).not.toBe(fs.constants);
    }
    const held = confined(state, fs) as Record<string, (...args: unknown[]) => unknown>;
    const through: Array<[string, (file: string) => unknown[]]> = [
      ['openSync', (file) => [file, 'a', 0o600]], ['openSync', (file) => [file, 'w']], ['openSync', (file) => [file, 'r+']],
      ['writeFileSync', (file) => [file, 'x']], ['writeFileSync', (file) => [file, 'x', { flag: 'a' }]],
      ['copyFileSync', (file) => [join(state, 'install/x'), file]], ['copyFileSync', (file) => [join(state, 'install/x'), file, 0]],
    ];
    writeFileSync(join(elsewhere, 'there'), 'mine');
    writeFileSync(join(state, 'own'), '');
    symlinkSync(join(elsewhere, 'there'), join(state, 'to-there'));
    symlinkSync(join(elsewhere, 'not-there'), join(state, 'to-nothing'));
    symlinkSync(join(state, 'to-there'), join(state, 'to-link'));
    linkSync(join(elsewhere, 'there'), join(state, 'second-name'));
    symlinkSync(join(state, 'own'), join(state, 'to-own'));
    for (const [name, args] of through) {
      for (const file of ['to-there', 'to-nothing', 'to-link', 'second-name', 'link']) expect(() => held[name](...args(join(state, file))), `${name} ${args(file).join(' ')}`).toThrow(/outside/);
      expect(asked).toEqual([]);
      for (const file of ['own', 'to-own', 'new']) held[name](...args(join(state, file)));
      expect(asked.splice(0)).toHaveLength(3);
    }
    // These act on the name itself.
    held.rmSync(join(state, 'to-there'));
    held.renameSync(join(state, 'own'), join(state, 'to-there'));
    expect(asked).toHaveLength(2);
  });

  it('refuses, at the call that would do it, to change anything outside the state directory it was started for', () => {
    const { state, asked, helper } = recorded();
    // Before it knows its directory there is nothing it may change.
    expect(() => helper.fs.rmSync!(join(state, 'install'))).toThrow();
    helper.paths(state);
    const { elsewhere, outside } = around(state);
    for (const [name, args] of CHANGES) {
      for (const file of outside) expect(() => helper.fs[name]!(...args(file, join(state, 'install/x'))), `${name} ${args(file, 'x').join(' ')}`).toThrow(/not inside/);
    }
    expect(() => helper.takeLock(join(elsewhere, 'setup.lock'), 'work (id INTEGER)')).toThrow(/not inside/);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(asked).toEqual([]);
    // One process works in one directory, by its real name.
    for (const other of ['', '.', elsewhere, join(state, 'link')]) expect(() => helper.paths(other), other).toThrow();
    // What is inside goes through, a link by its own name included.
    for (const [name, args] of CHANGES) helper.fs[name]!(...args(join(state, 'install/y'), join(state, 'link')));
    expect(asked).toHaveLength(CHANGES.length);
  });

  it('has no other way to change a file', () => {
    const { state, helper } = recorded();
    helper.paths(state);
    for (const name of ['appendFileSync', 'chmodSync', 'cpSync', 'createWriteStream', 'linkSync', 'symlinkSync', 'truncateSync', 'renameSyncUnchecked', 'rm', 'rename', 'writeFile', 'promises']) expect(helper.fs[name], name).toBeUndefined();
  });
});

describe('the shipped script', () => {
  it('is valid for each shell here, and its helper for this node', () => {
    for (const shell of ['/bin/sh', '/bin/dash'].filter(existsSync)) expect(spawnSync(shell, ['-n'], { input: HOST_SETUP_SCRIPT, encoding: 'utf8' }).stderr, shell).toBe('');
  });

  it('reads a Linux process table: the live members of one group, with names that hold brackets, and never a zombie', () => {
    const proc = realpathSync(mkdtempSync('/tmp/e16s-proc-'));
    onTestFinished(() => rmSync(proc, { recursive: true, force: true }));
    const process_ = (pid: number, name: string, state: string, group: number) => {
      mkdirSync(join(proc, String(pid)));
      writeFileSync(join(proc, `${pid}/stat`), `${pid} (${name}) ${state} 1 ${group} ${group} 0 -1 4194560 1 0 0 0 1 2 0 0 20 0 7 0 98765 1 1`);
      writeFileSync(join(proc, `${pid}/cmdline`), ['node', name, ''].join('\0'));
    };
    process_(50, 'npm) S 1 99 99', 'S', 40);
    process_(51, 'npm', 'Z', 40);
    process_(52, 'other', 'S', 41);
    writeFileSync(join(proc, 'uptime'), '1 1');
    const members = new Function('require', `${HOST_SETUP_HELPER_FUNCTIONS}; return groupMembers;`)(require_) as (group: number, platform: string, proc: string) => unknown;
    expect(members(40, 'linux', proc)).toEqual([{ pid: 50, start: '98765', command: 'node npm) S 1 99 99' }]);
    expect(members(39, 'linux', proc)).toEqual([]);
  });
});
