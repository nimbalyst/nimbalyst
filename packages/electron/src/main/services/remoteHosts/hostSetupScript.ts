/**
 * The setup script the desktop sends to a remote machine, on the stdin of
 *
 *   ssh <the bridge's options> -- <alias> 'sh' '-s' '--' '<action>' '<run>' '<state dir>' '<node>' '<package>' '<authority>'
 *
 * A constant: what a person typed goes in as quoted arguments, never into the
 * text. It is plain POSIX `sh` (dash, bash, busybox ash) up to the point where
 * it knows which `node` to use, then hands over to `hostSetupHelper.ts` under
 * that `node`. Never a login shell, never `sudo`, never a global install.
 *
 * Arguments: `action` is one of `HOST_SETUP_REMOTE_ACTIONS`; `run` is this
 * attempt's nonce, repeated on every line so a login banner cannot speak for
 * the script; an empty state directory means `~/.nimbalyst-node`; `node` is a
 * full path the person gave, or empty; `package` is npm's spec, for `setup` and
 * `update`; `authority` is `person` or `connect`, for `start`.
 *
 * Output, one fact per line, the value running to the end of the line:
 *
 *   nimbalyst-setup action=setup run=<nonce> stage=install
 *   nimbalyst-setup action=setup run=<nonce> outcome=ok
 *
 * `stage=<step>` says which step has begun and `stageFailed=<step>` that one
 * failed while the action goes on. A failed action ends with
 * `failedStage=<step>`, `reason=<code>`, `message=<text>`, `outcome=failed`.
 * `note=` lines are for the person. Everything else (npm, the host's log) is
 * on stderr. The body is one function called on the last line, so a script cut
 * short by a lost connection does nothing. An action that changes something
 * keeps this stdin, whose end tells it that the desktop has gone.
 *
 * Which `node`: the one the person gave, and no other; else the one the last
 * install recorded in its launcher, if it still runs and is new enough; else
 * the one on the PATH ssh commands get. Nothing searches login profiles.
 */

import { HOST_SETUP_HELPER_SOURCE } from './hostSetupHelper';

/** One ssh command each, holding the machine's setup lock from beginning to end (`look` changes nothing and holds none). */
export const HOST_SETUP_REMOTE_ACTIONS = ['look', 'setup', 'update', 'start', 'uninstall'] as const;
export type HostSetupRemoteAction = (typeof HOST_SETUP_REMOTE_ACTIONS)[number];

/** What the remote machine's npm installs. A test holds the version to `packages/node/package.json`. */
export const HOST_PACKAGE_NAME = '@nimbalyst/agent-host';
export const HOST_PACKAGE_VERSION = '0.1.0';
/** The package's `engines.node`, which `supported` in the script implements. A test compares the two. */
export const HOST_NODE_RANGE = '^22.14.0 || >=23.6.0';

const BEFORE_HELPER = String.raw`# Nimbalyst host setup. One action per run.
say() {
  printf 'nimbalyst-setup action=%s run=%s %s=%s\n' "$action" "$run" "$1" "$(printf '%s' "$2" | tr '\r\n' '  ')"
}

failed() {
  say reason "$1"
  say message "$2"
  say outcome failed
  exit 1
}

# Sets node, node_version, node_api and node_from when the program runs and answers as Node.
try_node() {
  case "$1" in /*) ;; *) return 1 ;; esac
  answer=$("$1" -p 'process.versions.node + " " + process.versions.napi + " " + process.execPath' 2>/dev/null </dev/null) || return 1
  version=$(printf '%s\n' "$answer" | tail -n 1 | cut -d ' ' -f 1)
  case "$version" in [0-9]*.[0-9]*) ;; *) return 1 ;; esac
  node=$1
  node_version=$version
  node_api=$(printf '%s\n' "$answer" | tail -n 1 | cut -d ' ' -f 2)
  node_from=$2
  # fnm puts a folder made for one shell on PATH, and it goes with that shell: use what it points to.
  case "$1" in */fnm_multishells/*) node=$(printf '%s\n' "$answer" | tail -n 1 | cut -d ' ' -f 3-) ;; esac
}

# ^22.14.0 || >=23.6.0
supported() {
  major=$(printf '%s' "$node_version" | cut -d . -f 1)
  minor=$(printf '%s' "$node_version" | cut -d . -f 2)
  case "$major$minor" in *[!0-9]*) return 1 ;; esac
  if [ "$major" -ge 24 ]; then return 0; fi
  if [ "$major" -eq 23 ] && [ "$minor" -ge 6 ]; then return 0; fi
  [ "$major" -eq 22 ] && [ "$minor" -ge 14 ]
}

find_node() {
  node='' node_version='' node_api='' node_from=''
  if [ -n "$wanted" ]; then try_node "$wanted" given; return; fi
  if [ -f "$state/install/nimbalyst-setup.json" ] && [ ! -L "$state/install/nimbalyst-node" ]; then
    recorded=$(sed -n 's/^# node=//p' "$state/install/nimbalyst-node" 2>/dev/null | head -n 1)
    if try_node "$recorded" install && supported; then return; fi
    node='' node_version='' node_api='' node_from=''
  fi
  # An action that was cut off can have left the launcher in a folder the next one puts it back from.
  for aside in "$state"/.nimbalyst-old-*; do
    if [ ! -f "$aside/nimbalyst-aside.json" ] || [ -L "$aside/nimbalyst-node" ]; then continue; fi
    recorded=$(sed -n 's/^# node=//p' "$aside/nimbalyst-node" 2>/dev/null | head -n 1)
    if try_node "$recorded" install && supported; then return; fi
    node='' node_version='' node_api='' node_from=''
  done
  try_node "$(command -v node)" path
}

find_npm() {
  npm='' npm_version=''
  if [ -z "$node" ]; then return; fi
  node_dir=$(dirname "$node")
  if [ -x "$node_dir/npm" ]; then npm=$node_dir/npm; else npm=$(command -v npm); fi
  case "$npm" in
    /*) npm_version=$(PATH="$node_dir:$PATH" "$npm" --version 2>/dev/null </dev/null | tail -n 1) ;;
    *) npm='' ;;
  esac
}

look() {
  say user "$(id -un 2>/dev/null)"
  say uid "$(id -u)"
  say os "$(uname -s)"
  say arch "$(uname -m)"
  say home "$HOME"
  say stateDir "$state"
  at=$state
  while [ ! -d "$at" ]; do at=$(dirname "$at"); done
  say diskFreeKb "$(df -Pk "$at" 2>/dev/null | tail -n 1 | awk '{ print $4 }')"
  find_npm
  if [ -z "$node" ]; then
    say host unknown
    say outcome ok
    exit 0
  fi
  say node "$node"
  say nodeVersion "$node_version"
  say nodeApi "$node_api"
  say nodeFrom "$node_from"
  if [ -n "$npm" ]; then say npm "$npm"; say npmVersion "$npm_version"; fi
  if supported; then say nodeSupported yes; return; fi
  say nodeSupported no
  say host unknown
  say outcome ok
  exit 0
}

main() {
  action=$1 run=$2 state=$3 wanted=$4 spec=$5 authority=$6
  umask 077
  say begin 1
  if [ -z "$HOME" ]; then failed stepFailed 'HOME is not set for ssh commands.'; fi
  case "$state" in
    '') state=$HOME/.nimbalyst-node ;;
    /*) ;;
    *) state=$PWD/$state ;;
  esac
  find_node
  if [ "$action" = look ]; then
    look
    exec "$node" --disable-warning=ExperimentalWarning -e "$helper" -- look "$run" "$state" </dev/null
  fi
  if [ -z "$node" ]; then
    if [ -n "$wanted" ]; then failed nodeNotUsable "$wanted did not run as Node."; fi
    failed noNode 'There is no node on the PATH ssh commands get.'
  fi
  if ! supported; then failed nodeTooOld "Node $node_version at $node is too old for the host."; fi
  case "$action" in setup | update) find_npm ;; *) npm='' ;; esac
  exec "$node" --disable-warning=ExperimentalWarning -e "$helper" -- "$action" "$run" "$state" "$node" "$npm" "$spec" "$authority"
}

helper=`;

export const HOST_SETUP_SCRIPT = `${BEFORE_HELPER}'${HOST_SETUP_HELPER_SOURCE.replace(/'/g, `'\\''`)}'\n\nmain "$@"\n`;
