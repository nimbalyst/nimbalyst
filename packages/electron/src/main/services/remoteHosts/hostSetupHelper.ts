/**
 * The part of the remote setup script that runs under the remote machine's
 * own `node`, as `node -e <this> -- <action> <run> <state dir> <node> <npm> <spec> <authority>`.
 * `hostSetupScript.ts` embeds it in the POSIX script. It is a string constant,
 * not a function turned into source, for the reason `supervisedProcess.ts`
 * gives: a bundler may rename or inject helpers inside compiled functions. It
 * holds no backtick and no `${`.
 *
 * Every right to change something is held, or read again right before the
 * change with nothing awaited in between, never kept from before a wait:
 *
 * - The machine. The state directory is resolved first, so every spelling of it
 *   is one directory. An action that changes anything holds an exclusive
 *   SQLite lock on `<state>/setup.lock` from before its first change, and ends
 *   only when all the work it started has. The lock is the kernel's, on this
 *   process, and goes with it: when this process is killed, what makes later
 *   actions wait for the npm it left is the record described next, not the lock.
 * - npm. It runs in a process group led by `supervisedProcess.ts`'s own
 *   supervisor, a live child of this process joined to it by a pipe. A lost
 *   connection, a signal or the time limit ends that group through the child;
 *   if this process dies, the closed pipe makes the supervisor end it. The
 *   group is written into `setup.lock` before npm may start and taken out once
 *   nothing of it is left. A record found there under the lock means its writer
 *   died: it is dropped when the machine has restarted since or the group has
 *   ended, and until then the action answers `busy`. Reading the process table
 *   for that decides only whether to go on; nothing found there is signalled.
 * - The host. `keeper` runs in a session of its own, starts the host as its own
 *   child, and holds `<state>/keeper.lock` as long as it lives. Stopping a host
 *   is a request on the keeper's socket, and the keeper signals only that child
 *   while it has not been reaped. A host without a keeper (a person started
 *   it, or its keeper was killed) is used as it is, and never signalled.
 * - The program. npm always starts from nothing, in `install/next`. Only what an
 *   npm that ended with code 0 left there, and that holds a host that runs, is
 *   renamed to `install/node_modules`. An update builds with the host serving
 *   and stops it only to rename. So a program in that place is
 *   whole: an npm that was cut off leaves the one before it, or none, and what
 *   it half wrote is deleted, never run and never handed to npm again. Deleting
 *   a program starts with renaming it away, for the same reason.
 * - Files. Setup writes in `<state>/install`, a folder it makes complete with
 *   its manifest and renames into place, so one without the manifest is someone
 *   else's. What it deletes is the list in `parts`, each checked by type and
 *   owner without following a link, and never with a path the config names as
 *   data (`DATA_PATHS`) inside. That is read from the config as the host reads
 *   it, again right before each rename or deletion, since a person can edit the
 *   config during any wait. Outside `install` it writes only the state
 *   directory itself, a missing `config.json`, `host.log`, the two locks and
 *   the keeper's socket.
 *
 * Automatic starts: the keeper writes a note in `keeper.lock` before it starts
 * a host. An automatic start that finds one from this boot does nothing
 * (`startSpent`). The note goes when a start the person asked for has the host
 * listening, or when a host started automatically is listening five minutes later.
 */
import { SUPERVISOR_SOURCE } from '@nimbalyst/runtime/ai/server/protocols/supervisedProcess';

export const HOST_SETUP_HELPER_FUNCTIONS = `var SUPERVISOR = ${JSON.stringify(SUPERVISOR_SOURCE)};\n${String.raw`
var fs = require("fs"), path = require("path"), net = require("net"), cp = require("child_process");
var PACKAGE = "@nimbalyst/agent-host";
var MANIFEST_NAME = "nimbalyst-agent-host-install";
var LAUNCHER_MARK = "# Written by Nimbalyst host setup.";
var LOCK_WAIT_MS = 1000, ASK_MS = 5000, CHECK_MS = 30000, READ_MS = 10000;
var NPM_MAX_MS = 3000000, GROUP_GRACE_MS = 10000, GROUP_GONE_MS = 5000;
var START_WAIT_MS = 60000, STOP_WAIT_MS = 45000, REAP_MS = 5000, SERVED_MS = 300000;
var action, run, current = null;

function Failure(code, message) { this.code = code; this.message = message; }
function fail(code, message) { throw new Failure(code, message); }
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
function quote(word) { return "'" + word.replace(/'/g, "'\\''") + "'"; }
function lstat(file) { try { return fs.lstatSync(file); } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; throw e; } }

// The connection that asked for this. Once it is gone nothing new is begun and npm is ended.
var gone = false, whenGone = [];
function connectionGone() {
  if (gone) return;
  gone = true;
  whenGone.forEach(function (end) { end(); });
}
function say(key, value) {
  if (gone) return;
  try { fs.writeSync(1, "nimbalyst-setup action=" + action + " run=" + run + " " + key + "=" + String(value).replace(/[\r\n]+/g, " ") + "\n"); }
  catch (e) { connectionGone(); }
}
function stage(name) {
  if (gone) fail("cancelled", "The connection ended before this step.");
  current = name;
  say("stage", name);
}

// The checks of the host (checkStateDir) and of the bridge (checkAncestors). Returns the resolved path.
function checkedDir(dir) {
  var real;
  try { real = fs.realpathSync.native(dir); } catch (e) { fail("noStateDir", "There is no state directory at " + dir + "."); }
  var uid = process.getuid();
  var stat = fs.lstatSync(real);
  if (!stat.isDirectory()) fail("stateDirNotOwned", dir + " is not a directory.");
  if (stat.uid !== uid) fail("stateDirNotOwned", real + " belongs to another user.");
  if ((stat.mode & 18) !== 0) fail("stateDirNotOwned", real + " can be written by other users. Run chmod go-w on it.");
  for (var at = path.dirname(real); ; at = path.dirname(at)) {
    var above = fs.lstatSync(at);
    if (above.uid !== uid && above.uid !== 0) fail("stateDirNotOwned", at + ", which holds the state directory, belongs to another user.");
    if ((above.mode & 18) !== 0 && (above.mode & 512) === 0) fail("stateDirNotOwned", at + ", which holds the state directory, can be written by other users.");
    if (path.dirname(at) === at) return real;
  }
}
function paths(real) {
  var install = path.join(real, "install"), next = path.join(install, "next");
  return {
    state: real, install: install, manifest: path.join(install, "nimbalyst-setup.json"), launcher: path.join(install, "nimbalyst-node"),
    // The program; where npm builds one; and, between two renames, the program being replaced.
    modules: path.join(install, "node_modules"), next: next, nextModules: path.join(next, "node_modules"), nextLauncher: path.join(next, "nimbalyst-node"), previous: path.join(install, "node_modules.previous"),
    // Everything setup and npm put in install, besides the manifest.
    folders: ["node_modules", "next", "node_modules.previous"],
    parts: ["node_modules", "next", "node_modules.previous", "package-lock.json", "package.json", "nimbalyst-node"].map(function (name) { return path.join(install, name); }),
    config: path.join(real, "config.json"), log: path.join(real, "host.log"), setupLock: path.join(real, "setup.lock"),
    hostLock: path.join(real, "host.lock"), hostSocket: path.join(real, "host.sock"),
    // As long as host.sock, so a path short enough for the one is short enough for the other.
    keeperLock: path.join(real, "keeper.lock"), keeperSocket: path.join(real, "keep.sock")
  };
}

// ---- Files ----

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return null; } }
function notOurs(file) { fail("notOurDirectory", file + " was not put there by Nimbalyst setup, so it was left as it is. Move it somewhere else to set up a host here."); }
// False when there is no install folder. Fails when it, or a part of it, is not what setup put there.
function checkInstall(p) {
  var uid = process.getuid();
  function own(file, folder) {
    var stat = lstat(file);
    if (stat && (stat.uid !== uid || !(folder ? stat.isDirectory() : stat.isFile()))) notOurs(file);
    return !!stat;
  }
  if (!own(p.install, true)) return false;
  if (!own(p.manifest, false) || (readJson(p.manifest) || {}).name !== MANIFEST_NAME) notOurs(p.install);
  p.parts.forEach(function (part) { own(part, p.folders.indexOf(path.basename(part)) >= 0); });
  if (lstat(p.launcher) && fs.readFileSync(p.launcher, "utf8").indexOf(LAUNCHER_MARK) < 0) notOurs(p.launcher);
  return true;
}
function resolved(file) {
  try { return fs.realpathSync.native(file); }
  catch (e) { return path.dirname(file) === file ? file : path.join(resolved(path.dirname(file)), path.basename(file)); }
}
// The properties of the config that hold a path the host writes to or reads a person's data from. A test compares them with the host's config.ts.
var DATA_PATHS = [["databasePath"], ["workspacesPath"], ["checkoutRoot"], ["sync", "credentialPath"]];
// [name, path] of each, as the host reads them. The host refuses a config that is no JSON object, so what its text seems to name counts then.
function dataPaths(text) {
  var config = null, named = [];
  try { config = JSON.parse(text); } catch (e) { /* read as text below */ }
  if (config && typeof config === "object" && !Array.isArray(config)) {
    DATA_PATHS.forEach(function (keys) {
      var value = keys.reduce(function (at, key) { return at && at[key]; }, config);
      if (typeof value === "string" && value) named.push([keys.join("."), value]);
    });
    return named;
  }
  var names = DATA_PATHS.map(function (keys) { return keys[keys.length - 1]; }).join("|"), pair = new RegExp('"(' + names + ')"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")', "g"), found;
  while ((found = pair.exec(text))) { try { named.push([found[1], JSON.parse(found[2])]); } catch (e) { /* no string */ } }
  return named;
}
// Fails when data the config names is in what npm rewrites or uninstall deletes.
function checkProtected(p) {
  if (!lstat(p.config)) return;
  dataPaths(fs.readFileSync(p.config, "utf8")).forEach(function (data) {
    var file = resolved(path.resolve(p.state, data[1]));
    p.parts.concat(p.manifest).forEach(function (part) {
      var real = resolved(part);
      if (file === real || file.indexOf(real + path.sep) === 0) fail("protectedData", "The " + data[0] + " in " + p.config + " is inside " + part + ", which belongs to the installed program, so the program was left as it is. Move it out of there first.");
    });
  });
}
// Fails when the state directory is no longer the one, or no longer as private, as when this action began.
function sameDir(p) { if (checkedDir(p.state) !== p.state) fail("stateDirNotOwned", p.state + " leads somewhere else now."); }
// What allows a rename or deletion of the program. Asked right before it, never kept across a wait.
function mayChange(p) {
  sameDir(p);
  if (!checkInstall(p)) fail("notInstalled", "There is no " + p.install + " any more.");
  checkProtected(p);
}
function programIn(modules) { return path.join(modules, PACKAGE, "dist", "bin", "nimbalyst-node.js"); }
function versionIn(modules) {
  var manifest = readJson(path.join(modules, PACKAGE, "package.json"));
  return manifest && manifest.name === PACKAGE && fs.existsSync(programIn(modules)) ? String(manifest.version) : null;
}
function installedVersion(p) { return versionIn(p.modules); }
// Whether a host can be running from what is installed: one is starting or running in this state directory, and there is something to run.
function inUse(p) { return !!installedVersion(p) && (lockHeld(p.keeperLock) || lockHeld(p.hostLock)); }
function notKept(p) { fail("hostNotKeeperOwned", "The host running in " + p.state + " is not under the control of Nimbalyst on that machine, so it was left running and nothing was changed. Try again after it has ended."); }
// The agents whose package for this machine, by the names the host looks for, is not there. npm leaves an optional package out without failing when it cannot get it.
function missingAgents(modules) {
  var host = path.join(modules, PACKAGE, "node_modules");
  return [["Claude", "@anthropic-ai/claude-agent-sdk"], ["Codex", "@openai/codex"]].filter(function (agent) {
    var name = agent[1] + "-" + process.platform + "-" + process.arch;
    // On Linux either C library's will do, as for the host.
    return ![name, name + "-musl"].some(function (n) {
      return [modules, host, path.join(modules, agent[1], "node_modules"), path.join(host, agent[1], "node_modules")].some(function (at) { return !!lstat(path.join(at, n, "package.json")); });
    });
  }).map(function (agent) { return agent[0]; });
}
// Deletes npm's own folder, and these with it: each is renamed into it first, so nothing half deleted keeps its name and
// nothing can be put into it by that name any more. The config is read once more after that; if it now names data in there, all go back.
function discard(p, folders) {
  var moved = [];
  try {
    folders.filter(lstat).forEach(function (folder) {
      mayChange(p);
      if (!lstat(p.next)) fs.mkdirSync(p.next, { mode: 448 });
      var aside = path.join(fs.mkdtempSync(path.join(p.next, "old-")), "node_modules");
      fs.renameSync(folder, aside);
      moved.push([aside, folder]);
    });
    mayChange(p);
  } catch (e) {
    moved.forEach(function (move) { fs.renameSync(move[0], move[1]); });
    throw e;
  }
  fs.rmSync(p.next, { recursive: true, force: true, maxRetries: 3 });
}
// The same where another failure is what gets reported. What is not clearly setup's stays; the next install deletes it if it can. Never the only program there is.
function tidy(p, folders) { try { mayChange(p); settleProgram(p); discard(p, folders); } catch (e) { say("note", "something was left in " + p.install + ": " + e.message); } }
// A replacement cut between its two renames: the program before it is whole and goes back.
function settleProgram(p) { if (lstat(p.previous) && !lstat(p.modules)) fs.renameSync(p.previous, p.modules); }

// ---- Locks ----

var held = [];
function sqlite() { return require("node:sqlite").DatabaseSync; }
function busyError(e) { return (e.errcode & 255) === 5; }
// Held until it is closed or this process ends. Null when another process holds it.
function takeLock(file, table) {
  var stat = lstat(file), Database = sqlite();
  if (stat && (!stat.isFile() || stat.uid !== process.getuid())) notOurs(file);
  var db = new Database(file);
  try { db.exec("PRAGMA busy_timeout=" + LOCK_WAIT_MS + "; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS " + table + "; COMMIT;"); }
  catch (e) { db.close(); if (busyError(e)) return null; throw e; }
  held.push(db);
  return db;
}
function releaseLocks() { held.splice(0).forEach(function (db) { db.close(); }); }
// Reads an existing lock file without taking it: use(db), or "held" when another process holds it, or null.
function peek(file, use) {
  if (!lstat(file)) return null;
  var Database = sqlite(), db;
  try { db = new Database(file, { readOnly: true }); return use(db); }
  catch (e) { return busyError(e) ? "held" : null; }
  finally { if (db) db.close(); }
}
function lockHeld(file) { return peek(file, function (db) { db.prepare("SELECT count(*) FROM sqlite_master").get(); }) === "held"; }

// This start of the machine; a container's own when its first process says so. Empty when it cannot be told.
function bootIdentity() {
  try {
    if (process.platform === "linux") {
      var id = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      try { return id + " " + processStat("/proc", "1").start; } catch (e) { return id; }
    }
    var asked = cp.spawnSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: READ_MS, stdio: ["ignore", "pipe", "ignore"] });
    return asked.status === 0 ? asked.stdout.trim() : "";
  } catch (e) { return ""; }
}
function processStat(proc, pid) {
  // 42 (node) S 1 42 42 0 ... : the name can hold anything, so the fields count from its last bracket.
  var text = fs.readFileSync(path.join(proc, pid, "stat"), "utf8"), fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { pid: Number(pid), state: fields[0], group: Number(fields[2]), start: fields[19] };
}
// The live processes of a group: { pid, start, command }. For deciding whether our files are still being written, never for a signal.
function groupMembers(group, platform, proc) {
  var members = [];
  if (platform === "linux") {
    fs.readdirSync(proc).forEach(function (pid) {
      if (!/^\d+$/.test(pid)) return;
      try {
        var stat = processStat(proc, pid);
        if (stat.group !== group || /[ZXx]/.test(stat.state)) return;
        members.push({ pid: stat.pid, start: stat.start, command: fs.readFileSync(path.join(proc, pid, "cmdline"), "utf8").split("\0").join(" ").trim() });
      } catch (e) { /* it ended meanwhile */ }
    });
    return members;
  }
  var listed = cp.spawnSync("ps", ["-A", "-ww", "-o", "pid=,pgid=,stat=,lstart=,command="], { encoding: "utf8", timeout: READ_MS, maxBuffer: 67108864, env: { PATH: "/bin:/usr/bin", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] });
  if (listed.error || listed.status !== 0) fail("stepFailed", "This machine did not list its processes, so setup cannot tell whether an earlier npm is still running.");
  listed.stdout.split("\n").forEach(function (line) {
    var found = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(line);
    if (found && Number(found[2]) === group && found[3].indexOf("Z") < 0) members.push({ pid: Number(found[1]), start: found[4], command: found[5] });
  });
  return members;
}
function membersOf(group) { return groupMembers(group, process.platform, "/proc"); }
// What is left of the work a record names.
function unfinished(record, boot) {
  if (!record || (record.boot && boot && record.boot !== boot)) return [];
  var members = membersOf(record.pgid);
  // Another process leads a group of that number now, so the recorded one has ended.
  if (record.leader && members.some(function (m) { return m.pid === record.pgid && m.start !== record.leader; })) return [];
  return members;
}

var WORK = "work (id INTEGER PRIMARY KEY, boot TEXT, pgid INTEGER, leader TEXT)";
function takeSetupLock(p) {
  var db = takeLock(p.setupLock, WORK);
  if (!db) fail("busy", "Another setup action is running in " + p.state + " on this machine. Try again when it has ended.");
  var left = unfinished(db.prepare("SELECT * FROM work").get(), bootIdentity());
  if (left.length) fail("busy", "An earlier install in " + p.state + " is still running (process " + left[0].pid + ": " + left[0].command.slice(0, 120) + "). Try again when it has ended.");
  db.exec("DELETE FROM work");
  return db;
}

// ---- npm ----

// Runs one command in a group of its own and returns once nothing of the group is left.
async function runOwned(lock, command, args, options) {
  var child = cp.spawn(process.execPath, ["-e", SUPERVISOR, String(GROUP_GRACE_MS), command].concat(args), { cwd: options.cwd, env: options.env, detached: true, stdio: ["ignore", 2, 2, "pipe"] });
  var life = child.stdio[3], text = "", stopping = false, hard = null, timedOut = false;
  life.on("error", function () {});
  life.on("data", function (chunk) { text += chunk; });
  var lifeClosed = new Promise(function (resolve) { life.once("close", resolve); });
  var ended = new Promise(function (resolve) {
    child.once("error", function (error) { resolve(error); });
    child.once("exit", function () { resolve(null); });
  });
  function stop() {
    if (stopping) return;
    stopping = true;
    try { life.write("stop\n"); } catch (e) { /* it has ended */ }
    hard = setTimeout(function () {
      // Not reaped yet, so the group is still its own.
      if (child.exitCode === null && child.signalCode === null) { try { process.kill(-child.pid, "SIGKILL"); } catch (e) { /* it has ended */ } }
    }, GROUP_GRACE_MS + 2000);
  }
  if (child.pid === undefined) fail("npmFailed", "npm could not be started: " + (await ended).message);
  var record = { boot: bootIdentity(), pgid: child.pid, leader: "" };
  try {
    membersOf(child.pid).forEach(function (m) { if (m.pid === child.pid) record.leader = m.start; });
    lock.prepare("INSERT INTO work VALUES (1, ?, ?, ?)").run(record.boot, record.pgid, record.leader);
  } catch (e) { life.end(); await ended; throw e; }
  // Nothing has been written until this line lets the supervisor start npm.
  whenGone.push(stop);
  if (gone) stop(); else life.write("go\n");
  var limit = setTimeout(function () { timedOut = true; stop(); }, NPM_MAX_MS);
  await ended;
  clearTimeout(limit);
  clearTimeout(hard);
  await Promise.race([lifeClosed, sleep(1000)]);
  var left;
  for (var until = Date.now() + GROUP_GONE_MS; (left = unfinished(record, record.boot)).length && Date.now() < until;) await sleep(100);
  if (left.length) fail("npmFailed", "npm was ended, but process " + left[0].pid + " of it is still running. Another action answers busy until it has ended.");
  lock.exec("DELETE FROM work");
  var how = { exit: null, signal: null };
  text.split("\n").forEach(function (line) { try { Object.assign(how, JSON.parse(line)); } catch (e) { /* not a report */ } });
  if (gone) fail("cancelled", "The connection ended, so npm was ended.");
  if (timedOut) fail("npmFailed", "npm had not finished after " + Math.round(NPM_MAX_MS / 60000) + " minutes and was ended.");
  if (how.error) fail("npmFailed", "npm could not be started: " + how.message);
  if (how.exit !== 0) fail("npmFailed", "npm install ended with " + (how.signal || (how.exit === null ? "no result" : "code " + how.exit)) + ".");
}

// ---- Steps ----

function makeInstall(p) {
  sameDir(p);
  var made = fs.mkdtempSync(path.join(p.state, ".nimbalyst-install-"));
  fs.writeFileSync(path.join(made, path.basename(p.manifest)), JSON.stringify({ name: MANIFEST_NAME, format: 1 }) + "\n", { flag: "wx" });
  fs.writeFileSync(path.join(made, "package.json"), JSON.stringify({ name: MANIFEST_NAME, private: true }) + "\n", { flag: "wx" });
  if (lstat(p.install)) notOurs(p.install);
  fs.renameSync(made, p.install);
}

// Lets npm make a program in install/next, and leaves it there only when it is whole. Touches nothing a running host uses.
async function build(p, lock, node, npm, spec) {
  if (!npm) fail("noNpm", "There is no npm next to " + node + " or on the PATH ssh commands get.");
  if (!lstat(p.install)) makeInstall(p);
  mayChange(p);
  settleProgram(p);
  discard(p, [p.previous]);
  fs.mkdirSync(p.next, { mode: 448 });
  fs.writeFileSync(path.join(p.next, "package.json"), JSON.stringify({ name: MANIFEST_NAME, private: true }) + "\n", { flag: "wx" });
  var env = Object.assign({}, process.env, { PATH: path.dirname(node) + ":" + (process.env.PATH || "/usr/bin:/bin") });
  say("note", "npm install --prefix " + p.next + " " + spec);
  try {
    // No dependency has an install script the host needs. npm writes to stderr only here, so nothing it prints reads as this script talking.
    await runOwned(lock, npm, ["install", "--prefix", p.next, "--global=false", "--install-strategy=hoisted", "--include=optional", "--ignore-scripts", "--no-fund", "--no-audit", "--loglevel=http", "--", spec], { cwd: p.next, env: env });
    mayChange(p);
    if (!versionIn(p.nextModules)) fail("installIncomplete", "npm finished, but the host is not in what it installed.");
    var check = cp.spawnSync(node, [programIn(p.nextModules), "--help"], { encoding: "utf8", timeout: CHECK_MS, stdio: ["ignore", "ignore", "pipe"] });
    if (check.error || check.status !== 0) {
      if (check.stderr) fs.writeSync(2, check.stderr);
      fail("installIncomplete", "The installed program does not run: " + (check.error ? check.error.message : check.signal || "code " + check.status) + ".");
    }
    // hostSetupScript.ts reads the node line back, for the next action on this machine.
    mayChange(p);
    fs.writeFileSync(p.nextLauncher, "#!/bin/sh\n" + LAUNCHER_MARK + "\n# node=" + node + "\nexec " + quote(node) + " " + quote(programIn(p.modules)) + " \"$@\"\n", { flag: "wx", mode: 448 });
  } catch (e) {
    // Unless something of npm still writes there: then the next install does it.
    if (!lock.prepare("SELECT id FROM work").get()) tidy(p, []);
    throw e;
  }
}
// Puts what build made in place, by renames alone. The program before it stays in node_modules.previous for the caller to delete.
function swap(p) {
  mayChange(p);
  if (inUse(p)) notKept(p);
  if (lstat(p.modules)) fs.renameSync(p.modules, p.previous);
  fs.renameSync(p.nextModules, p.modules);
  fs.renameSync(p.nextLauncher, p.launcher);
  // For a person who looks with npm ls; every install starts without them.
  ["package.json", "package-lock.json"].forEach(function (name) { if (lstat(path.join(p.next, name))) fs.renameSync(path.join(p.next, name), path.join(p.install, name)); });
  sayInstalled(p);
}
function sayInstalled(p) {
  say("installedVersion", installedVersion(p));
  say("launcher", p.launcher);
  var missing = missingAgents(p.modules);
  if (!missing.length) return;
  say("missingAgents", missing.join(", "));
  say("note", missing.join(" and ") + (missing.length > 1 ? " are" : " is") + " not installed: npm left out the package for this machine (" + process.platform + "-" + process.arch + "). The host runs without " + (missing.length > 1 ? "them." : "it."));
}

function configure(p) {
  stage("configure");
  if (lstat(p.config)) { say("config", "kept"); return; }
  sameDir(p);
  fs.writeFileSync(p.config, "{ \"databasePath\": \"./nimbalyst.sqlite\", \"trust\": { \"mode\": \"bypass-all\" } }\n", { flag: "wx", mode: 384 });
  say("config", "written");
}

function serving(p) {
  return new Promise(function (resolve) {
    var stat = lstat(p.hostSocket);
    if (!stat || !stat.isSocket()) { resolve(false); return; }
    var socket = net.connect(p.hostSocket);
    var timer = setTimeout(function () { done(false); }, ASK_MS);
    function done(live) { clearTimeout(timer); socket.destroy(); resolve(live); }
    socket.once("connect", function () { done(true); });
    socket.once("error", function () { done(false); });
  });
}
// The keeper's answer, or null when none comes.
function ask(p, op, waitMs) {
  return new Promise(function (resolve) {
    var stat = lstat(p.keeperSocket), text = "";
    if (!stat || !stat.isSocket()) { resolve(null); return; }
    var socket = net.connect(p.keeperSocket);
    var timer = setTimeout(done, waitMs);
    function done() { clearTimeout(timer); socket.destroy(); try { resolve(JSON.parse(text)); } catch (e) { resolve(null); } }
    socket.on("connect", function () { socket.write(op + "\n"); });
    socket.on("data", function (chunk) { text += chunk; });
    socket.once("error", done);
    socket.once("close", done);
  });
}
// Whether a keeper runs the host here. Fails when a host runs without one: that host is not ours to stop.
async function kept(p) {
  for (var tries = 0; ; tries++) {
    if (await ask(p, "status", ASK_MS)) return true;
    if (!lockHeld(p.keeperLock)) break;
    if (tries === 4) fail("hostDidNotStop", "The process that runs the host in " + p.state + " did not answer. Nothing was changed.");
    await sleep(250);
  }
  if (await serving(p) || lockHeld(p.hostLock)) notKept(p);
  return false;
}

async function stopHost(p) {
  if (!(await kept(p))) { say("stopped", "notRunning"); return; }
  if (gone) fail("cancelled", "The connection ended before the host was stopped.");
  var reply = await ask(p, "stop", STOP_WAIT_MS + REAP_MS + ASK_MS);
  // No answer can also mean that it ended by itself just now.
  if (reply ? reply.stopped !== true : await kept(p)) fail("hostDidNotStop", "The host in " + p.state + " did not end.");
  say("stopped", "yes");
}

function printLog(p, from) {
  try {
    var size = fs.statSync(p.log).size, start = Math.max(from, size - 4096), fd = fs.openSync(p.log, "r"), bytes = Buffer.alloc(size - start);
    fs.readSync(fd, bytes, 0, bytes.length, start);
    fs.closeSync(fd);
    fs.writeSync(2, bytes);
  } catch (e) { /* no log to show */ }
}

// One keeper's word on its start: { is: "serving" | "ended" | "spent" | "busy" | "silent" }.
function launchKeeper(p, authority) {
  var env = Object.assign({}, process.env);
  delete env.NIMBALYST_BRIDGE;
  sameDir(p);
  var log = fs.openSync(p.log, "a", 384);
  // detached: libuv calls setsid() in the child, on Linux and macOS alike, so the keeper leads a session of its own
  // with no terminal and is not in the ssh session. Nothing of the ssh connection stays open in it.
  var child = cp.spawn(process.execPath, process.execArgv.concat("--", "keeper", run, p.state, authority), { cwd: p.state, env: env, detached: true, stdio: ["ignore", log, log, "pipe"] });
  fs.closeSync(log);
  child.unref();
  return new Promise(function (resolve) {
    var word = child.stdio[3], text = "";
    var timer = setTimeout(function () { done({ is: "silent" }); }, START_WAIT_MS);
    function done(said) { clearTimeout(timer); word.destroy(); resolve(said); }
    child.once("error", function (error) { done({ is: "ended", how: "could not be started: " + error.message }); });
    word.on("error", function () {});
    word.on("data", function (chunk) { text += chunk; if (text.indexOf("\n") >= 0) done(JSON.parse(text)); });
    word.once("close", function () { done({ is: "ended", how: "lost the process that runs it" }); });
  });
}

async function start(p, authority) {
  stage("start");
  async function already() {
    if (!(await serving(p))) return false;
    var ours = !!(await ask(p, "status", ASK_MS));
    say("hostFrom", ours ? "setup" : "other");
    if (!ours) say("note", "a host that is not under the control of Nimbalyst is already running, and is used as it is");
    say("started", "already");
    return true;
  }
  if (await already()) return;
  var there = checkInstall(p);
  if (there) settleProgram(p);
  if (!there || !installedVersion(p) || !lstat(p.launcher)) fail("notInstalled", "Nimbalyst has not installed a host in " + p.state + ".");
  if (!lstat(p.config)) fail("noConfig", "There is no " + p.config + ".");
  var log = lstat(p.log), from = log ? log.size : 0, said;
  // Another keeper may be ending, or be about to have its host listening.
  for (var until = Date.now() + START_WAIT_MS; ; ) {
    said = await launchKeeper(p, authority);
    if (said.is !== "busy" || Date.now() > until) break;
    await sleep(1000);
    if (await already()) return;
  }
  if (said.is === "serving") { say("hostFrom", "setup"); say("started", "yes"); return; }
  if (said.is === "spent") fail("startSpent", "Nimbalyst already started this host once by itself, and it ended again. Retry starts it once more.");
  if (await already()) return;
  printLog(p, from);
  if (said.is === "ended") fail("hostDidNotStart", "The host " + said.how + " before it was listening.");
  fail("hostDidNotStart", "The host was not listening after " + START_WAIT_MS / 1000 + " seconds. It is still running.");
}

// ---- Actions ----

async function look(dir) {
  if (!lstat(dir)) { say("host", "notServing"); return; }
  var p = paths(fs.realpathSync.native(dir)), ours = false;
  say("stateDirReal", p.state);
  try { ours = checkInstall(p); } catch (e) { if (!(e instanceof Failure)) throw e; }
  if (ours && installedVersion(p)) sayInstalled(p);
  if (lstat(p.config)) say("config", "present");
  var working = peek(p.setupLock, function (db) { return unfinished(db.prepare("SELECT * FROM work").get(), bootIdentity()).length > 0; });
  say("working", working ? "yes" : "no");
  var live = await serving(p);
  say("host", live ? "serving" : "notServing");
  if (live) say("hostFrom", (await ask(p, "status", ASK_MS)) ? "setup" : "other");
}

async function setup(p, lock, node, npm, spec) {
  // A running program must not be replaced, and setup says it interrupts nothing: that install is used as it is.
  async function leftRunning() {
    var live = await serving(p);
    if (!checkInstall(p) || !installedVersion(p) || !lstat(p.launcher) || !(live || inUse(p))) return false;
    say("note", "a host is running from " + p.install + ", which was left as it is");
    sayInstalled(p);
    return true;
  }
  stage("install");
  var there = checkInstall(p);
  checkProtected(p);
  if (there) settleProgram(p);
  if (!(await leftRunning())) {
    await build(p, lock, node, npm, spec);
    // Again: a person can have started one from there while npm ran.
    if (await leftRunning()) tidy(p, []);
    else {
      swap(p);
      tidy(p, [p.previous]);
    }
  }
  configure(p);
  await start(p, "person");
}

async function update(p, lock, node, npm, spec) {
  stage("install");
  if (!checkInstall(p)) fail("notInstalled", "Nimbalyst has not installed a host in " + p.state + ".");
  checkProtected(p);
  // Before npm: a host that is not ours to stop is said at once.
  await kept(p);
  await build(p, lock, node, npm, spec);
  // npm took minutes, so all of it again. Until the stop, a failure leaves the host as it was.
  try {
    mayChange(p);
    stage("stop");
    await stopHost(p);
  } catch (e) { tidy(p, []); throw e; }
  // The host is down from here until it has started: renames only, and the old program is deleted afterwards.
  var failure = null;
  try { swap(p); } catch (e) { failure = e; say("stageFailed", "install"); }
  // Puts the old program back first, when the new one is not in place.
  try { await start(p, "person"); }
  catch (e) {
    if (!failure) throw e;
    say("note", "the host that was there did not start again: " + e.message);
    say("stageFailed", "start");
  } finally { tidy(p, [p.previous]); }
  if (failure) { current = "install"; throw failure; }
}

async function uninstall(p) {
  stage("stop");
  var there = checkInstall(p);
  if (there) { checkProtected(p); await stopHost(p); }
  stage("uninstall");
  if (!there) { say("uninstalled", "nothing"); return; }
  if (inUse(p)) notKept(p);
  say("note", "deleting the program in " + p.install);
  discard(p, [p.modules, p.previous]);
  // The folders are gone with that. One of those names that is there again is someone else's and stays.
  p.parts.forEach(function (part) {
    if (p.folders.indexOf(path.basename(part)) >= 0) return;
    mayChange(p);
    fs.rmSync(part, { force: true });
  });
  // The manifest stays with anything else in there, so the folder is still known as setup's.
  var others = fs.readdirSync(p.install).filter(function (name) { return name !== path.basename(p.manifest); });
  if (others.length) say("note", "keeping " + p.install + ", which holds other files: " + others.slice(0, 5).join(", "));
  else {
    // Out of the way under another name first: an install folder without its manifest would be taken for someone else's.
    var old = fs.mkdtempSync(path.join(p.state, ".nimbalyst-install-"));
    fs.renameSync(p.install, old);
    fs.unlinkSync(path.join(old, path.basename(p.manifest)));
    fs.rmdirSync(old);
  }
  say("uninstalled", "yes");
}

async function act(dir, node, npm, spec, authority) {
  if (action === "setup" && !lstat(dir)) { fs.mkdirSync(dir, { recursive: true, mode: 448 }); say("note", "created " + dir); }
  var p = paths(checkedDir(dir));
  // Again under the lock; here so that a refusal leaves not even a lock file.
  if (action === "setup") { checkInstall(p); checkProtected(p); }
  var lock = takeSetupLock(p);
  if (action === "setup") await setup(p, lock, node, npm, spec);
  else if (action === "update") await update(p, lock, node, npm, spec);
  else if (action === "start") await start(p, authority === "connect" ? "connect" : "person");
  else if (action === "uninstall") await uninstall(p);
  else fail("stepFailed", "There is no setup action " + action + ".");
}

// ---- The keeper ----

async function keep(state, authority) {
  process.title = "nimbalyst-node keeper";
  var p = paths(state), boot = bootIdentity(), child = null, stopping = false, waiting = [], told = false;
  function tell(word) { if (told) return; told = true; try { fs.writeSync(3, JSON.stringify(word) + "\n"); } catch (e) { /* nobody waits any more */ } }
  function log(text) { try { fs.writeSync(2, "[nimbalyst-setup] " + text + "\n"); } catch (e) { /* no log */ } }
  function owned() { return !!child && child.pid !== undefined && child.exitCode === null && child.signalCode === null; }
  var db = takeLock(p.keeperLock, "started (id INTEGER PRIMARY KEY, boot TEXT)");
  if (!db) { tell({ is: "busy" }); return; }
  var before = db.prepare("SELECT boot FROM started").get();
  if (authority === "connect" && before && before.boot === boot) { tell({ is: "spent" }); return; }
  db.prepare("INSERT OR REPLACE INTO started VALUES (1, ?)").run(boot);

  function stop() {
    if (stopping || !owned()) return;
    stopping = true;
    log("stopping the host");
    child.kill("SIGTERM");
    setTimeout(function () {
      if (!owned()) return;
      log("the host had not ended after " + STOP_WAIT_MS / 1000 + " seconds: killing it");
      try { process.kill(-child.pid, "SIGKILL"); } catch (e) { /* it has ended */ }
      setTimeout(function () { waiting.splice(0).forEach(function (socket) { socket.end(JSON.stringify({ stopped: false })); }); stopping = false; }, REAP_MS);
    }, STOP_WAIT_MS);
  }
  var server = net.createServer(function (socket) {
    var text = "";
    socket.on("error", function () {});
    socket.setTimeout(STOP_WAIT_MS + REAP_MS + ASK_MS, function () { socket.destroy(); });
    socket.on("data", function (chunk) {
      text = (text + chunk).slice(0, 64);
      if (text === "status\n") { socket.end(JSON.stringify({ running: true })); probe(); }
      else if (text === "stop\n") { waiting.push(socket); stop(); }
    });
  });
  // The lock says no other keeper lives, so a socket left here is a dead one's.
  var old = lstat(p.keeperSocket);
  if (old && !old.isSocket()) notOurs(p.keeperSocket);
  if (old) fs.unlinkSync(p.keeperSocket);
  // Private to this user: the script sets the umask.
  await new Promise(function (resolve, reject) { server.once("error", reject); server.listen(p.keeperSocket, resolve); });

  var how = null, end;
  var ended = new Promise(function (resolve) { end = function (text) { if (how === null) { how = text; resolve(); } }; });
  // The one that asked for this looked too, but a while ago.
  sameDir(p);
  if (!checkInstall(p)) fail("notInstalled", "there is no " + p.install + " any more");
  // fd 3 is /dev/null in the host, so it never holds this process's line to the one that started it.
  child = cp.spawn(p.launcher, ["host", "--config", p.config, "--state-dir", state], { cwd: state, detached: true, stdio: ["ignore", 2, 2, "ignore"] });
  child.once("error", function (error) { end("could not be started: " + error.message); });
  child.once("exit", function (code, signal) { end("ended with " + (signal || "code " + code)); });
  ["SIGTERM", "SIGINT"].forEach(function (signal) { process.on(signal, stop); });
  process.on("SIGHUP", function () {});
  log("started the host as process " + child.pid);
  // Nothing in here may end this process: the host would be left without its keeper.
  function safely(work) { return work().catch(function (error) { log("could not look at the host: " + (error && error.message)); }); }
  var up = false, late = false;
  // Looks once whether the host answers, and does what follows when it does.
  async function look() {
    if (up || how !== null || stopping || !(await serving(p)) || up || how !== null) return;
    up = true;
    tell({ is: "serving" });
    if (late) log("the host is listening now");
    if (authority === "connect") setTimeout(function () { safely(served); }, SERVED_MS);
    else db.exec("DELETE FROM started");
  }
  async function served() {
    if (how !== null) return;
    var answers = await serving(p);
    if (how !== null) return;
    if (answers) { db.exec("DELETE FROM started"); log("the host has run for " + SERVED_MS / 1000 + " seconds: it may be started automatically again"); return; }
    // The next question that finds it answering begins the time again.
    up = false; late = true;
    log("the host did not answer after " + SERVED_MS / 1000 + " seconds: the automatic start stays used");
  }
  function probe() { return safely(look); }
  safely(async function () {
    // As long as the helper that started this waits. After that it is left to run, and looked at only when someone asks.
    for (var until = Date.now() + START_WAIT_MS; how === null && !up && Date.now() < until; await sleep(250)) await probe();
    if (how === null && !up) { late = true; log("the host is not listening after " + START_WAIT_MS / 1000 + " seconds: it is left running"); }
  });

  await ended;
  log("the host " + how);
  // In this order: the socket goes while the lock is held, and nobody is told it ended before the lock is free.
  server.close();
  releaseLocks();
  tell({ is: "ended", how: how });
  await Promise.race([sleep(1000), Promise.all(waiting.map(function (socket) { return new Promise(function (resolve) { socket.end(JSON.stringify({ stopped: true }), resolve); }); }))]);
}

async function main(argv) {
  action = argv[0]; run = argv[1];
  if (action === "keeper") {
    try { await keep(argv[2], argv[3]); }
    catch (error) {
      var why = "could not be started: " + error.message;
      try { fs.writeSync(2, "[nimbalyst-setup] the host " + why + "\n"); fs.writeSync(3, JSON.stringify({ is: "ended", how: why }) + "\n"); } catch (e) { /* nobody waits any more */ }
    }
    process.exit(0);
  }
  if (action !== "look") {
    // The script came over this stdin, which stays open for as long as the desktop waits.
    ["end", "close", "error"].forEach(function (event) { process.stdin.on(event, connectionGone); });
    process.stdin.resume();
    ["SIGTERM", "SIGINT", "SIGHUP"].forEach(function (signal) { process.on(signal, connectionGone); });
  }
  var failure = null;
  try {
    if (action === "look") await look(argv[2]);
    else await act(argv[2], argv[3], argv[4], argv[5], argv[6]);
  } catch (error) { failure = error; }
  // Free before the outcome is known, so an action that follows it at once is not told busy.
  releaseLocks();
  if (failure) {
    if (current) say("failedStage", current);
    say("reason", failure instanceof Failure ? failure.code : "stepFailed");
    say("message", failure.message);
  }
  say("outcome", failure ? "failed" : "ok");
  process.exit(failure ? 1 : 0);
}
`}`;

export const HOST_SETUP_HELPER_SOURCE = `"use strict";\n${HOST_SETUP_HELPER_FUNCTIONS}main(process.argv.slice(1));\n`;
