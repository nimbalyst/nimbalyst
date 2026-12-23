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
 *   it half wrote is deleted, never run and never handed to npm again.
 * - Files. Setup writes in `<state>/install`, a folder it makes complete with
 *   its manifest and renames into place, so one without the manifest is someone
 *   else's. What it may move or delete is the list in `NAMES`, each checked by
 *   type and owner without following a link, and never with the config file
 *   itself or a path it names as data (`DATA_PATHS`) inside. That is read from
 *   the config as the host reads it, each time, since a person can edit the
 *   config during any wait. Outside `install` it writes only the state
 *   directory itself, a missing `config.json`, `host.log`, the two locks, the
 *   keeper's socket (while that is its own), and the folders described next. `host.log` may be a link,
 *   but not to the config or that data, and not a second name of such a file:
 *   then no host is started.
 *   Whatever the code around it does, `fs` in here is not node's: `within`
 *   refuses any change outside the state directory at the call that makes it.
 * - Deleting and replacing. Several names change as one: `setAside` renames all
 *   of them into one new folder, `.nimbalyst-old-*` in the state directory, sees
 *   that each is the file or folder it had checked, and then reads the config
 *   again. Until `commit` renames that folder to `.nimbalyst-gone-*`, whatever
 *   goes wrong puts everything back (`putBack`), and a host that was stopped for
 *   it is started again; an update commits only when the new host serves. Only
 *   when the config has come to name data in that folder does all of it stay
 *   there: what a person named is not moved from where they named it. After
 *   `commit` nothing is refused any more: only that folder is deleted, whatever
 *   has come under an old name since is someone else's and stays, and what cannot
 *   be deleted is a note. A helper that was killed leaves such a folder, and its
 *   name says which it is: the next action puts back what is missing (`settle`)
 *   and all but Start delete what is of no more use (`sweep`). There can be
 *   several: each has a number higher than those before it, and `commit` writes
 *   its number into `setup.lock` before its rename. Only the last one is put
 *   back, and none with a number below the one written there: what an action
 *   finished with does not come back, whatever could not be deleted or marked.
 *   npm's own folder is no program and goes another way (`throwNextAway`): in a
 *   `.nimbalyst-scratch-*` of its own, without a number, only ever deleted.
 * - Comparing. Whether a path from the config is in one of ours is asked in one
 *   place (`under`), by where both lead and by whether this file system takes
 *   either case.
 *
 * Versions: `setup.lock` holds the number of the format all of this is written in
 * (`FORMAT`). Every action but a look reads it first, and one that finds a higher
 * number than its own changes nothing (`newerSetup`).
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
// Everything setup and npm put in install, in the order it is moved away. The manifest is last, so that an install folder without it holds nothing of setup's.
var FOLDERS = ["node_modules", "next"], NAMES = FOLDERS.concat("nimbalyst-node", "package.json", "package-lock.json", "nimbalyst-setup.json");
var action, run, current = null;

function Failure(code, message) { this.code = code; this.message = message; }
function fail(code, message) { throw new Failure(code, message); }
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
function quote(word) { return "'" + word.replace(/'/g, "'\\''") + "'"; }

// The one comparison of paths in here: what follows folder in file, "" for the folder itself, null when file is not in it. Name by name; same(name) is equal for two names that are one.
function beyond(file, folder, same) {
  function names(of) { return of === path.sep ? [""] : of.split(path.sep); }
  var at = names(file), above = names(folder);
  return above.every(function (name, n) { return n < at.length && same(at[n]) === same(name); }) ? at.slice(above.length).join(path.sep) : null;
}
// The one state directory this process works in, by its real path. paths sets it.
var root = null;
// Fails unless file is something in that directory: by its full path, with every folder on the way resolved. Its own last name is not followed, as the calls below do not follow it either.
function inRoot(file) {
  var named = String(file), name = path.basename(named);
  function inside(folder) { return beyond(folder, root, String) !== null; }
  // The names first, which a relative one never passes, so that a folder that is not there any more gives the system's own error and not this one.
  if (root === null || named.slice(-1) === path.sep || name === "." || name === ".." || path.normalize(named) === root || !inside(path.normalize(named)) || !inside(fs.realpathSync.native(path.dirname(named))))
    fail("stepFailed", "Setup stopped before it changed " + JSON.stringify(named) + ", which is not inside " + root + ". Nothing was done to it.");
  return file;
}
// node's fs with what this file uses of it and nothing else. Every call that changes something asks inRoot first, so a mistake elsewhere in this file ends here.
function within(disk) {
  var checked = { constants: disk.constants };
  ["closeSync", "existsSync", "fstatSync", "lstatSync", "readFileSync", "readSync", "readdirSync", "readlinkSync", "realpathSync", "statSync", "writeSync"].forEach(function (name) { checked[name] = disk[name]; });
  function change(name, which) {
    checked[name] = function () {
      var given = arguments;
      which.forEach(function (at) { inRoot(given[at]); });
      return disk[name].apply(disk, given);
    };
  }
  ["rmSync", "rmdirSync", "unlinkSync", "mkdirSync", "mkdtempSync", "writeFileSync"].forEach(function (name) { change(name, [0]); });
  change("renameSync", [0, 1]);
  change("copyFileSync", [1]);
  checked.openSync = function (file, flags, mode) { return disk.openSync(flags === "r" ? file : inRoot(file), flags, mode); };
  // The one exception: the state directory itself, which has to be made before anything can be in it. Makes folders only, and only where nothing is.
  checked.makeStateDir = function (dir) { disk.mkdirSync(dir, { recursive: true, mode: 448 }); };
  return checked;
}
fs = within(fs);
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
  if (!path.isAbsolute(real) || fs.realpathSync.native(real) !== real || (root !== null && root !== real)) fail("stateDirNotOwned", real + " is not the state directory this began with.");
  root = real;
  var install = path.join(real, "install"), next = path.join(install, "next");
  return {
    state: real, install: install, manifest: path.join(install, "nimbalyst-setup.json"), launcher: path.join(install, "nimbalyst-node"),
    // The program, and where npm builds one.
    modules: path.join(install, "node_modules"), next: next, nextModules: path.join(next, "node_modules"), nextLauncher: path.join(next, "nimbalyst-node"),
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
  NAMES.forEach(function (name) { own(path.join(p.install, name), FOLDERS.indexOf(name) >= 0); });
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
// What a person would lose, as [what it is, path]: the config itself, which can be a link, and the data it names.
function personsOwn(p) {
  if (!lstat(p.config)) return [];
  return [["The config file " + p.config, p.config]].concat(dataPaths(fs.readFileSync(p.config, "utf8")).map(function (data) { return ["The " + data[0] + " in " + p.config, path.resolve(p.state, data[1]), data[0]]; }));
}
// Whether names that differ only in case are one file here, as the file system of the state directory shows with the config, which is there when a path in it is compared. When it does not show, they count as one.
// A save can put another file in the config's place at any moment, so "not the same" counts only between two looks that found the same config.
function foldsCase(p) {
  for (var tries = 0; tries < 3; tries++) {
    try {
      var is = identityOf(p.config), other = identityOf(path.join(p.state, path.basename(p.config).toUpperCase()));
      if (is !== null && is !== other && is === identityOf(p.config)) return false;
      if (is !== null && is === other) return true;
    } catch (e) { /* it went between two looks */ }
  }
  return true;
}
// Both ways, for the letters that have a second small or capital one; and a letter and its accent are one name or two there.
function folded(name) { return name.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD"); }
// Every question whether a path a person wrote is in, or is, one of ours goes through here: where both really lead, also when they lead to nothing yet or any more.
function under(p, file, folder) { return beyond(target(file), target(folder), foldsCase(p) ? folded : String); }
function protectedIn(data, file, part) { return new Failure("protectedData", data[0] + (file === data[1] ? "" : " leads to " + file + ", which") + " is inside " + part + ", which belongs to the installed program and was left as it is. Move it out of there first."); }
// Fails when any of that is in what npm rewrites or uninstall deletes.
function checkProtected(p) {
  personsOwn(p).forEach(function (data) {
    NAMES.forEach(function (name) {
      var part = path.join(p.install, name);
      if (under(p, data[1], part) !== null) throw protectedIn(data, target(data[1]), part);
    });
  });
}
// Where a path leads, link by link, also while something on the way, or what it names, is not there.
function target(file) {
  var at = path.parse(file).root, left = file.split(path.sep), links = 0;
  while (left.length) {
    var name = left.shift();
    if (name === "" || name === ".") continue;
    if (name === "..") { at = path.dirname(at); continue; }
    var next = path.join(at, name), to = null;
    try { to = fs.readlinkSync(next); } catch (e) { /* no link */ }
    if (to === null || ++links > 40) { at = next; continue; }
    if (path.isAbsolute(to)) at = path.parse(to).root;
    left = to.split(path.sep).concat(left);
  }
  return resolved(at);
}
// Fails when any of that is in dir, which holds what was moved out of install: by the name it has there, or by the one it had.
function checkHeld(p, dir) {
  personsOwn(p).forEach(function (data) {
    if (under(p, data[1], dir) !== null) throw protectedIn(data, target(data[1]), dir);
    NAMES.forEach(function (name) {
      var part = path.join(p.install, name), rest = under(p, data[1], part);
      if (rest !== null && lstat(path.join(dir, name)) && lstat(path.join(dir, name, rest))) throw protectedIn(data, target(data[1]), part);
    });
  });
}
// The first of that which the config names in dir, or null.
function namedIn(p, dir) { return personsOwn(p).filter(function (data) { return under(p, data[1], dir) !== null; })[0] || null; }
// Which file it is, whatever its name: device and number. Null when it is not there.
function identity(stat) { return stat.dev + ":" + stat.ino; }
function identityOf(file) { return lstat(file) ? identity(fs.lstatSync(file, { bigint: true })) : null; }
// What the host's output must not go into: the same, and the files SQLite keeps beside a database.
function notForOutput(p) {
  return personsOwn(p).reduce(function (all, data) {
    return all.concat([data], data[2] === "databasePath" ? ["-wal", "-shm", "-journal"].map(function (end) { return [data[0] + " (its " + end + " file)", target(data[1]) + end]; }) : []);
  }, []);
}
// The log, open for the host, or a failure with nothing written when that would go into any of that.
// A plain host.log is fine even under a checkoutRoot that holds the state directory.
function openLog(p) {
  var log = target(p.log), stat = lstat(p.log), linked = !!stat && stat.isSymbolicLink(), fd;
  function refuse(what, how) { fail("protectedData", p.log + " " + how + ". " + what + " is there, and the host's output would damage it, so no host was started and nothing was written. Remove that link first."); }
  notForOutput(p).forEach(function (data) {
    var rest = under(p, p.log, data[1]);
    if (rest === "" || (linked && rest !== null)) refuse(data[0], "leads to " + log);
  });
  fd = fs.openSync(p.log, "a", 384);
  try {
    // Of the file that is open now, which is the one that gets the output.
    var open = identity(fs.fstatSync(fd, { bigint: true }));
    notForOutput(p).forEach(function (data) {
      var file = target(data[1]), its = null;
      try { its = identityOf(file); } catch (e) { /* it cannot be looked at */ }
      if (its === open) refuse(data[0], "is another name of " + file);
    });
  } catch (e) { fs.closeSync(fd); throw e; }
  return fd;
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
// For look only: the full path of each agent's own program, for a person to sign in with. The packages are looked for as in missingAgents.
function sayPrograms(modules) {
  var host = path.join(modules, PACKAGE, "node_modules");
  function program(name, within) {
    var base = name + "-" + process.platform + "-" + process.arch, found = null;
    [base, base + "-musl"].forEach(function (n) {
      [modules, host, path.join(modules, name, "node_modules"), path.join(host, name, "node_modules")].forEach(function (at) {
        within(path.join(at, n)).forEach(function (file) { if (!found && fs.existsSync(file)) found = file; });
      });
    });
    return found;
  }
  var claude = program("@anthropic-ai/claude-agent-sdk", function (dir) { return [path.join(dir, "claude")]; });
  var codex = program("@openai/codex", function (dir) {
    var vendor = path.join(dir, "vendor"), targets = [];
    try { targets = fs.readdirSync(vendor); } catch (e) { /* no such package */ }
    return targets.reduce(function (files, target) { return files.concat(path.join(vendor, target, "bin", "codex"), path.join(vendor, target, "codex", "codex")); }, []);
  });
  if (claude) say("claudeProgram", claude);
  if (codex) say("codexProgram", codex);
}

// ---- Deleting and replacing ----

var OLD = ".nimbalyst-old-", GONE = ".nimbalyst-gone-", ASIDE_FILE = "nimbalyst-aside.json", ASIDE_NAME = "nimbalyst-agent-host-aside", KEPT_FILE = "nimbalyst-kept";
// The folders setAside made that are still there: { dir, gone: committed, kept, order, action, install: which install folder it is from }.
// One that holds something and cannot be read, or has no mark, is { dir, unknown: why }.
function asides(p) {
  return fs.readdirSync(p.state).filter(function (name) { return name.indexOf(OLD) === 0 || name.indexOf(GONE) === 0; }).map(function (name) {
    var dir = path.join(p.state, name), gone = name.indexOf(GONE) === 0;
    try {
      var stat = lstat(dir), file = path.join(dir, ASIDE_FILE);
      if (!stat || !stat.isDirectory() || stat.uid !== process.getuid()) return null;
      var mark = lstat(file), made = mark && mark.isFile() ? readJson(file) : null;
      if (made && made.name === ASIDE_NAME) return { dir: dir, gone: gone, kept: !!lstat(path.join(dir, KEPT_FILE)), order: Number(made.order) || 0, action: made.action, install: made.install };
      // The mark is on the disk before anything is moved in, so without one there is normally nothing in it.
      return NAMES.some(function (each) { return lstat(path.join(dir, each)); }) ? { dir: dir, unknown: "it has no mark" } : null;
    } catch (e) { return { dir: dir, unknown: e.message }; }
  }).filter(Boolean);
}
// Moves these names out of install as one, or fails with all of them where they were. Nothing is deleted or refused for good yet: commit or putBack follows.
function setAside(p, names) {
  // Which ones, before they are checked: one that is replaced after that is not the one that was checked.
  var were = names.map(function (name) { return [name, identityOf(path.join(p.install, name))]; }).filter(function (each) { return each[1]; });
  mayChange(p);
  // Higher than every one that is there or was committed; the clock covers one that could not be read.
  var order = asides(p).reduce(function (most, each) { return Math.max(most, (each.order || 0) + 1); }, Math.max(Date.now(), committed() + 1));
  var aside = { dir: fs.mkdtempSync(path.join(p.state, OLD)), gone: false, install: identityOf(p.install), order: order, placed: [] };
  try {
    fs.writeFileSync(path.join(aside.dir, ASIDE_FILE), JSON.stringify({ name: ASIDE_NAME, install: aside.install, order: order, action: action }) + "\n", { flag: "wx", flush: true });
    were.forEach(function (each) {
      var from = path.join(p.install, each[0]), to = path.join(aside.dir, each[0]);
      fs.renameSync(from, to);
      if (identityOf(to) !== each[1]) notOurs(from);
    });
    // What a person said meanwhile. Nothing can be put into any of it by its old name any more.
    sameDir(p);
    checkProtected(p);
    checkHeld(p, aside.dir);
  } catch (e) { throw putBack(p, aside) || e; }
  return aside;
}
// Why nothing of this may go back, as the failure for the action to end with, or null. What the config names now is not moved from where it is, so then all of it stays.
function staysAside(p, aside) {
  var where = aside.dir, data = null, why;
  try {
    data = namedIn(p, where);
    // Or in the new program, which has to go first. What is there now counts, also when the old one has something by that name: that is not the same data.
    if (!data) personsOwn(p).forEach(function (each) {
      (aside.placed || []).forEach(function (name) {
        var part = path.join(p.install, name), rest = under(p, each[1], part);
        if (!data && rest !== null && lstat(path.join(part, rest))) { data = each; where = part; }
      });
    });
    if (!data) return null;
    why = protectedIn(data, target(data[1]), where);
  } catch (e) { why = e; }
  say("note", "nothing was put back into " + p.install + ": " + (data ? data[0] + " is in " + where + " and stays there" : why.message) + (where === aside.dir && data ? "" : ". What was there before is in " + aside.dir));
  // So that the folder is still known as setup's, and the next step can go on in it.
  try {
    var manifest = path.join(aside.dir, path.basename(p.manifest));
    if (lstat(manifest) && !lstat(p.manifest) && aside.install === identityOf(p.install)) fs.copyFileSync(manifest, p.manifest, fs.constants.COPYFILE_EXCL);
  } catch (e) { say("note", p.manifest + " could not be written again: " + e.message); }
  return why;
}
// Everything back in its place, the new files first when there are any in it. Never fails and never overwrites: what cannot go back stays, and is said.
// Null, or why all of it stays aside.
function putBack(p, aside) {
  var stays = staysAside(p, aside), left = [];
  if (stays) return stays;
  function move(from, to) {
    try {
      if (!lstat(from)) return;
      // Not into a folder that is there instead of the one it came from.
      if (lstat(to) || aside.install !== identityOf(p.install)) left.push(path.basename(from));
      else fs.renameSync(from, to);
    } catch (e) { left.push(path.basename(from)); }
  }
  (aside.placed || []).splice(0).reverse().forEach(function (name) { move(path.join(p.install, name), path.join(p.next, name)); });
  NAMES.slice().reverse().forEach(function (name) { move(path.join(aside.dir, name), path.join(p.install, name)); });
  if (!left.length) {
    try { fs.rmSync(path.join(aside.dir, ASIDE_FILE), { force: true }); fs.rmdirSync(aside.dir); return null; } catch (e) { left.push(e.message); }
  }
  say("note", "not everything went back into " + p.install + ": see " + aside.dir + " (" + left.join(", ") + ")");
  return null;
}
// The highest number of what was committed or finished with on this machine; 0 when none is written down.
function committed() {
  var row = ledger && ledger.prepare("SELECT highest FROM committed").get();
  return row ? Number(row.highest) || 0 : 0;
}
// On the disk when this returns: nothing with a lower number is put back from now on. Fails when it could not be written.
function supersede(aside, order) {
  if (!ledger) fail("stepFailed", "The setup lock is not held.");
  ledger.prepare("INSERT INTO committed VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET highest = max(highest, excluded.highest)").run(order);
}
// The point after which nothing is refused and nothing goes back. Fails only when its number cannot be written or its rename fails, and then nothing has happened:
// this folder's own number is still not too low to be put back.
// All that follows from it is in here, so none of it can fail the action: what goes wrong is a note, and the next action goes on with the folder.
function commit(p, aside, note) {
  var dir = aside.dir;
  if (!aside.gone) {
    dir = path.join(p.state, GONE + path.basename(aside.dir).slice(OLD.length));
    supersede(aside, aside.order);
    fs.renameSync(aside.dir, dir);
  }
  onlyNote(dir, function () {
    if (note) say("note", note);
    leaveInstall(p, dir, aside.install);
    remove(dir);
  });
}
// Runs what may leave something behind but not fail.
function onlyNote(what, work) { try { work(); } catch (e) { say("note", what + " was not deleted: " + e.message); } }
// Ends an install folder whose manifest was committed. The folder goes only when it is empty; with anything else in it, it gets the manifest back, so it is still known as setup's.
function leaveInstall(p, dir, install) {
  var manifest = path.join(dir, path.basename(p.manifest));
  if (!lstat(manifest) || install !== identityOf(p.install) || lstat(p.manifest)) return;
  try { fs.rmdirSync(p.install); return; } catch (e) { /* it holds something */ }
  say("note", "keeping " + p.install + ", which holds other files: " + fs.readdirSync(p.install).slice(0, 5).join(", "));
  fs.copyFileSync(manifest, p.manifest, fs.constants.COPYFILE_EXCL);
}
// Deletes a committed folder, its mark last, so that what is left of one is still known.
function remove(dir) {
  fs.readdirSync(dir).forEach(function (name) { if (name !== ASIDE_FILE) fs.rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 3 }); });
  fs.rmSync(path.join(dir, ASIDE_FILE), { force: true });
  fs.rmdirSync(dir);
}
// For a folder this action is done with and leaves. That it is not put back has its number for it; the file only tells a person who looks, and the notes, that it was left on purpose.
function keepAside(aside) {
  try {
    supersede(aside, aside.order + 1);
    fs.writeFileSync(path.join(aside.dir, KEPT_FILE), "", { flag: "wx", flush: true }); }
  catch (e) { if (e.code !== "EEXIST") say("note", aside.dir + " could not be marked as kept: " + e.message); }
}
// Deletes these as one, or fails with all of them where they were.
function discard(p, names, note) {
  var aside = setAside(p, names);
  try { commit(p, aside, note); } catch (e) { throw putBack(p, aside) || e; }
}
// The folder npm builds in, on its way out. Not a program and never one again, so this has no number, says nothing about what is set aside, and is never put back by a later action:
// a folder of its own kind, which holds "next" and its mark and nothing else. One that holds anything more, or has no mark, is left as it is.
var SCRATCH = ".nimbalyst-scratch-", SCRATCH_FILE = "nimbalyst-scratch.json";
function throwNextAway(p) {
  var was = identityOf(p.next), moved = false;
  if (!was) return;
  mayChange(p);
  var dir = fs.mkdtempSync(path.join(p.state, SCRATCH)), mark = path.join(dir, SCRATCH_FILE), to = path.join(dir, "next");
  try {
    fs.writeFileSync(mark, JSON.stringify({ name: ASIDE_NAME, kind: "scratch" }) + "\n", { flag: "wx", flush: true });
    fs.renameSync(p.next, to);
    moved = true;
    if (identityOf(to) !== was) notOurs(p.next);
    sameDir(p);
    checkProtected(p);
    checkHeld(p, dir);
  } catch (e) {
    // Refused, so this one rename is undone, unless the config names what is in there now. What cannot go back loses its mark, so that nothing deletes it later.
    try {
      if (moved && !namedIn(p, dir) && !lstat(p.next)) { fs.renameSync(to, p.next); moved = false; }
      fs.rmSync(mark, { force: true });
      if (!moved) fs.rmdirSync(dir);
    } catch (again) { say("note", dir + " was left: " + again.message); }
    if (moved) say("note", "what was " + p.next + " is in " + dir + " now and stays there");
    throw e;
  }
  onlyNote(dir, function () { deleteScratch(p, dir); });
}
// The mark goes last, so that what is left of one is still known.
function deleteScratch(p, dir) {
  var stat = lstat(dir), file = path.join(dir, SCRATCH_FILE), mark = stat && stat.isDirectory() && stat.uid === process.getuid() ? lstat(file) : null, made = mark && mark.isFile() ? readJson(file) : null;
  if (!made || made.name !== ASIDE_NAME || made.kind !== "scratch") fail("stepFailed", "it has no mark");
  var others = fs.readdirSync(dir).filter(function (name) { return name !== "next" && name !== SCRATCH_FILE; });
  if (others.length) fail("stepFailed", "it also holds " + others.slice(0, 5).join(", "));
  sameDir(p);
  checkHeld(p, dir);
  fs.rmSync(path.join(dir, "next"), { recursive: true, force: true, maxRetries: 3 });
  fs.rmSync(file, { force: true });
  fs.rmdirSync(dir);
}
function sweepScratch(p) {
  fs.readdirSync(p.state).filter(function (name) { return name.indexOf(SCRATCH) === 0; }).forEach(function (name) {
    var dir = path.join(p.state, name);
    onlyNote(dir, function () { deleteScratch(p, dir); });
  });
}
// What npm built and nobody uses, where another failure or a success is what gets reported.
function tidy(p) { try { throwNextAway(p); } catch (e) { say("note", "something was left in " + p.install + ": " + e.message); } }
// What an action that was killed set aside: back where it is missing, before the install folder is looked at. Deletes nothing.
// Only the last one is that action's, and only when nothing was committed after it. An earlier one is from an action that ended, and its program is not the one that is missing.
var unclear = false;
function settle(p) {
  var all = asides(p), old = all.filter(function (aside) { return !aside.gone && !aside.unknown; });
  all.forEach(function (aside) { if (aside.gone && !aside.unknown) onlyNote(aside.dir, function () { sameDir(p); leaveInstall(p, aside.dir, aside.install); }); });
  // As written down; for a helper that did not do that yet, as the folder it left says.
  var highest = all.reduce(function (most, aside) { return aside.gone && !aside.unknown ? Math.max(most, aside.order) : most; }, committed());
  var unknown = all.filter(function (aside) { return aside.unknown; }), last = old.filter(function (aside) { return aside.order >= highest; }).sort(function (a, b) { return b.order - a.order; });
  var lacks = last.some(function (aside) { return missing(p, aside); });
  unclear = (unknown.length > 0 || (last.length > 1 && last[0].order === last[1].order)) && (lacks || !installedVersion(p));
  if (unclear) { say("note", "nothing was put back into " + p.install + ", because it is not clear which of these was the last there: " + names(unknown.concat(old))); return; }
  var tried = last.length > 0 && missing(p, last[0]), program = tried && holdsProgram(last[0]);
  if (tried) { sameDir(p); if (putBack(p, last[0])) return; }
  if (!program && !installedVersion(p) && old.some(holdsProgram)) say("note", "nothing was put back into " + p.install + ". A program from before is kept in: " + names(old.filter(holdsProgram)));
}
function names(list) { return list.map(function (aside) { return aside.dir + " (" + (aside.unknown || (aside.kept ? "kept, " : "") + "from " + aside.action) + ")"; }).join(", "); }
function holdsProgram(aside) { return !!lstat(path.join(aside.dir, "node_modules")); }
// Whether install lacks what is in there. With the program itself in there, one that is in install now is a newer one, which was put there last and so is complete.
function missing(p, aside) {
  if (holdsProgram(aside)) return !installedVersion(p);
  return NAMES.some(function (name) { return lstat(path.join(aside.dir, name)) && !lstat(path.join(p.install, name)); });
}
// Deletes such folders, but not the only program there is (unless it is being uninstalled), nor data the config names. What stays is marked as kept and said. Never fails.
function sweep(p, uninstalled) {
  onlyNote("what an earlier action set aside in " + p.state, function () {
    asides(p).forEach(function (aside) {
      if (!aside.gone && !aside.unknown && !uninstalled && (unclear || (holdsProgram(aside) && !installedVersion(p)))) return;
      giveUp(p, aside);
    });
    sweepScratch(p);
  });
}
// The end of one such folder that is not needed any more. Never fails.
function giveUp(p, aside) {
  try {
    if (aside.unknown) fail("stepFailed", aside.unknown);
    sameDir(p);
    checkHeld(p, aside.dir);
    commit(p, aside);
  } catch (e) {
    say("note", aside.dir + " was not deleted: " + e.message);
    if (!aside.gone && !aside.unknown) keepAside(aside);
  }
}

// ---- Locks ----

var held = [], ledger = null;
function sqlite() { return require("node:sqlite").DatabaseSync; }
function busyError(e) { return (e.errcode & 255) === 5; }
// Held until it is closed or this process ends. Null when another process holds it. first is asked with the lock held and nothing written; when it fails, nothing is.
function takeLock(file, table, first) {
  var stat = lstat(file), Database = sqlite();
  if (stat && (!stat.isFile() || stat.uid !== process.getuid())) notOurs(file);
  var db = new Database(inRoot(file));
  try {
    db.exec("PRAGMA busy_timeout=" + LOCK_WAIT_MS + "; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;");
    if (first) first(db);
    db.exec("CREATE TABLE IF NOT EXISTS " + table + "; COMMIT;");
  }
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

// The npm that runs, and the number of the last commit. A lock file from before the second one gets it here.
var WORK = "work (id INTEGER PRIMARY KEY, boot TEXT, pgid INTEGER, leader TEXT); CREATE TABLE IF NOT EXISTS committed (id INTEGER PRIMARY KEY, highest INTEGER)";
// What is written on a machine is in this format. Raise it when the meaning of a mark or a prefix changes, the set of managed names, the order of recovery,
// what a commit or its number means, or any rule that an older helper could break. Not for messages, bounds, facts the card reads, or fields and tables
// that an older helper safely ignores. It is the lock database's user_version, in every format, so that any helper can read it before anything else.
// That database stays in the journal mode it has now: a helper that finds a higher number must be able to read it without SQLite writing anything, and in another mode it is not.
var FORMAT = 1;
function checkFormat(db) {
  var its = Number(db.prepare("PRAGMA user_version").get().user_version);
  if (its > FORMAT) fail("newerSetup", "This machine was set up by a newer version of Nimbalyst. Update Nimbalyst on this computer to change the host there.");
  // Lower, or 0 for none: there is nothing to carry over yet.
  if (its < FORMAT) db.exec("PRAGMA user_version = " + FORMAT);
}
function takeSetupLock(p) {
  var db = takeLock(p.setupLock, WORK, checkFormat);
  if (!db) fail("busy", "Another setup action is running in " + p.state + " on this machine. Try again when it has ended.");
  var left = unfinished(db.prepare("SELECT * FROM work").get(), bootIdentity());
  if (left.length) fail("busy", "An earlier install in " + p.state + " is still running (process " + left[0].pid + ": " + left[0].command.slice(0, 120) + "). Try again when it has ended.");
  db.exec("DELETE FROM work");
  ledger = db;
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
  sweep(p);
  throwNextAway(p);
  mayChange(p);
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
    if (!lock.prepare("SELECT id FROM work").get()) tidy(p);
    throw e;
  }
}
// Puts what build made in place, by renames alone, and returns what was there before, set aside. Fails with everything where it was.
function swap(p) {
  mayChange(p);
  if (inUse(p)) notKept(p);
  // npm's own two files are for a person who looks with npm ls; every install starts without them. The program is last: with it in place, all of the new one is.
  var names = ["package.json", "package-lock.json", "nimbalyst-node", "node_modules"], aside = setAside(p, names);
  try {
    names.forEach(function (name) {
      var from = path.join(p.next, name), to = path.join(p.install, name);
      if (!lstat(from) && FOLDERS.concat("nimbalyst-node").indexOf(name) < 0) return;
      if (lstat(to)) notOurs(to);
      fs.renameSync(from, to);
      aside.placed.push(name);
    });
  } catch (e) { throw putBack(p, aside) || e; }
  return aside;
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

// Whether there was one to stop.
async function stopHost(p) {
  if (!(await kept(p))) { say("stopped", "notRunning"); return false; }
  if (gone) fail("cancelled", "The connection ended before the host was stopped.");
  var reply = await ask(p, "stop", STOP_WAIT_MS + REAP_MS + ASK_MS);
  // No answer can also mean that it ended by itself just now.
  if (reply ? reply.stopped !== true : await kept(p)) fail("hostDidNotStop", "The host in " + p.state + " did not end.");
  say("stopped", "yes");
  return true;
}

function printLog(p, from) {
  try {
    var size = fs.statSync(p.log).size, start = Math.max(from, size - 4096), fd = fs.openSync(p.log, "r"), bytes = Buffer.alloc(size - start);
    fs.readSync(fd, bytes, 0, bytes.length, start);
    fs.closeSync(fd);
    fs.writeSync(2, bytes);
  } catch (e) { /* no log to show */ }
}

// The socket a dead keeper left, or null. One that is not a socket of this user's is not a keeper's, and stays.
function staleSocket(p) {
  var old = lstat(p.keeperSocket);
  if (old && (!old.isSocket() || old.uid !== process.getuid())) notOurs(p.keeperSocket);
  return old;
}

// One keeper's word on its start: { is: "serving" | "ended" | "spent" | "busy" | "silent" }.
function launchKeeper(p, authority) {
  var env = Object.assign({}, process.env);
  delete env.NIMBALYST_BRIDGE;
  sameDir(p);
  // The keeper asks this again before it deletes one; here it is still the answer of the action.
  staleSocket(p);
  var log = openLog(p);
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
  if (!checkInstall(p) || !installedVersion(p) || !lstat(p.launcher)) fail("notInstalled", "Nimbalyst has not installed a host in " + p.state + ".");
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
  if (ours && installedVersion(p)) { sayInstalled(p); sayPrograms(p.modules); }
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
  checkInstall(p);
  checkProtected(p);
  if (!(await leftRunning())) {
    await build(p, lock, node, npm, spec);
    // Again: a person can have started one from there while npm ran.
    if (!(await leftRunning())) {
      var before = swap(p);
      sayInstalled(p);
      giveUp(p, before);
    }
    tidy(p);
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
  } catch (e) { tidy(p); throw e; }
  // The host is down from here until it has started: renames only. The old program is kept until the new one's host serves.
  var failure = null, before = null;
  try { before = swap(p); } catch (e) { failure = e; }
  if (before) {
    try {
      await start(p, "person");
      checkHeld(p, before.dir);
    } catch (e) {
      failure = e;
      // Where the old program may not go back, the new one stays, with its host.
      var stays = staysAside(p, before);
      if (!stays) {
        say("note", "the new program is not used: " + e.message);
        // Its host can be running and not answer. Without its end the old program cannot come back, and the new one stays.
        try { if (await kept(p)) { stage("stop"); await stopHost(p); } }
        catch (again) {
          keepAside(before);
          say("note", "the program from before is in " + before.dir + ", because the new one's host could not be stopped: " + again.message);
          sayInstalled(p);
          current = "start";
          throw failure;
        }
        stays = putBack(p, before);
      }
      if (stays) {
        // As above: the new program is the one that is there, so that is what is said and what runs.
        sayInstalled(p);
        await startAgain(p);
        tidy(p);
        current = "start";
        throw stays;
      }
    }
  }
  if (!failure) { sayInstalled(p); giveUp(p, before); tidy(p); return; }
  say("stageFailed", "install");
  await startAgain(p);
  tidy(p);
  current = "install";
  throw failure;
}

// The host that was stopped for an action which then left the program as it was.
async function startAgain(p) {
  try { await start(p, "person"); }
  catch (e) { say("note", "the host did not start again: " + e.message); say("stageFailed", "start"); }
}

async function uninstall(p) {
  stage("stop");
  var there = checkInstall(p), stopped = false;
  if (there) { checkProtected(p); stopped = await stopHost(p); }
  stage("uninstall");
  if (!there) { sweep(p, true); say("uninstalled", "nothing"); return; }
  if (inUse(p)) notKept(p);
  // The older ones first: after an uninstall that is killed, none of them may be taken for the program that is missing.
  sweep(p);
  // Once it is uninstalled, what is left to do can only leave something behind.
  try { discard(p, NAMES, "deleting the program that was in " + p.install); }
  catch (e) {
    // Refused with the program whole: the host that was stopped for this runs again, as after an update that could not go on.
    if (stopped && installedVersion(p)) {
      say("stageFailed", "uninstall");
      await startAgain(p);
      current = "uninstall";
    }
    throw e;
  }
  sweep(p, true);
  say("uninstalled", "yes");
}

async function act(dir, node, npm, spec, authority) {
  if (action === "setup" && !lstat(dir)) { fs.makeStateDir(dir); say("note", "created " + dir); }
  var p = paths(checkedDir(dir));
  // Again under the lock; here so that a refusal leaves not even a lock file. Where there is one, its format comes first.
  if (action === "setup" && !lstat(p.setupLock) && !asides(p).length) { checkInstall(p); checkProtected(p); }
  var lock = takeSetupLock(p);
  settle(p);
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
  var old = staleSocket(p);
  if (old) fs.unlinkSync(p.keeperSocket);
  // Private to this user: the script sets the umask.
  await new Promise(function (resolve, reject) { server.once("error", reject); server.listen(inRoot(p.keeperSocket), resolve); });
  // server.close deletes whatever has that name, so at the end only while it is still this one. Its number is not used again as long as it is open.
  // What is no socket of this user's by now is not this one: then nothing there is ever its to delete.
  var bound = null;
  try {
    var made = fs.lstatSync(p.keeperSocket, { bigint: true });
    if (made.isSocket() && Number(made.uid) === process.getuid()) bound = identity(made);
  } catch (e) { /* it is gone */ }
  function stillBound() { try { return bound !== null && identityOf(p.keeperSocket) === bound; } catch (e) { return false; } }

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
  if (stillBound()) server.close(); else log(p.keeperSocket + " is not this process's any more and was left as it is");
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
