# Nimbalyst agent host

Run a Nimbalyst agent session from a plain Node process. No Electron, no renderer. Published on npm as `@nimbalyst/agent-host`, with the command `nimbalyst-node`; built from the private workspace package `@nimbalyst/node`.

This is the first consumer of `@nimbalyst/runtime`'s `node` export condition. It imports only deep `node`-condition subpaths — never the `@nimbalyst/runtime` barrel, which drags in the whole Lexical editor tree and is not emitted into `dist-node/` at all.

## `host`: a machine the desktop reaches over SSH (alpha)

The host runs Claude Code and Codex sessions on a machine of yours and serves them to the Nimbalyst desktop app over SSH. Sessions keep running when the desktop disconnects, and a desktop that reconnects catches up on the transcript and on any open question or plan approval. It needs no Nimbalyst account.

### Install

On the machine that will run the agent, with Node 22.14 or newer (on Node 23, 23.6 or newer):

```sh
npm install -g @nimbalyst/agent-host
```

Where npm's global folder belongs to root (`npm prefix -g` prints it), run it with `sudo`, or give npm a folder of your own first (`npm config set prefix ~/.npm-global`; the command is then in `~/.npm-global/bin`). The same goes for updating and removing it.

This installs the `nimbalyst-node` command together with the Claude Code and Codex programs it runs, so it takes about 860 MB on disk (measured on an Apple silicon Mac). It does not use a `claude` or `codex` you installed yourself, only their sign-in. npm prints a peer dependency warning about `zod` during the install; the install still completes.

### Set up and start

```sh
mkdir -p ~/.nimbalyst-node && chmod 700 ~/.nimbalyst-node
printf '{ "databasePath": "./nimbalyst.sqlite", "trust": { "mode": "bypass-all" } }\n' > ~/.nimbalyst-node/config.json
nimbalyst-node host --config ~/.nimbalyst-node/config.json
```

The last command runs in the foreground until you stop it; leave it running. The host reports which of the two agents it can run.

### Sign in to Claude Code or Codex

The host uses the sign-in stored for your user on that machine. If you already use `claude` or `codex` there as the same user, there is nothing to do.

If not, the programs the host installed can sign in. They are not on your `PATH`, so find them (shown for an npm install):

```sh
ls "$(npm root -g)"/@nimbalyst/agent-host/node_modules/@anthropic-ai/claude-agent-sdk-*/claude
ls "$(npm root -g)"/@nimbalyst/agent-host/node_modules/@openai/codex-*/vendor/*/bin/codex
```

Run the first one and type `/login`. Run the second one with `login`, or `login --device-auth` on a machine with no browser. Until an agent is signed in, a session on the host ends with that agent's own sign-in error.

`~/.nimbalyst-node` is the default state directory. It must be owned by you and not writable by group or others. To use another one, pass `--state-dir <dir>`.

### Add it in the desktop app

Open Settings > Remote hosts and add the machine: a name, the SSH destination (an alias from your SSH config, or `user@host`), and the folder on that machine to work in. Under Advanced, set State directory only if you passed `--state-dir`.

`ssh` must reach the machine without a password prompt (a key in your SSH agent). The desktop runs the system `ssh` in batch mode and never asks for a password or reads SSH keys or configuration. If the connection fails, the host's card in Settings says why and what to run in a terminal.

### If the desktop says the command was not found

`ssh` runs commands in a non-login shell. When Node came from nvm, fnm or a similar tool, or npm installs into a folder in your home, that shell finds neither `nimbalyst-node` nor `node`. The full path to `nimbalyst-node` alone is not enough, because it starts `node` by name.

In a normal terminal on the machine, find both paths:

```sh
command -v node
command -v nimbalyst-node
```

Then add the host with both in the Host command field under Advanced, `node` first, separated by a space:

```
/full/path/to/node /full/path/to/nimbalyst-node
```

The desktop adds `bridge` itself.

### Update

```sh
npm install -g @nimbalyst/agent-host@latest
```

Then stop the host and start it again. The host and the desktop agree on a protocol number when they connect. If they have none in common, the host's card says which side to update.

| Host version | Protocol | Desktop version |
| --- | --- | --- |
| 0.1.0 | 1 | 0.87.2 or newer |

### Remove

Stop the host, remove it in Settings > Remote hosts, then on the machine:

```sh
npm uninstall -g @nimbalyst/agent-host
rm -rf ~/.nimbalyst-node
```

The second command deletes that machine's sessions and transcripts.

### What to know before trying it

- Every tool is allowed on a host without asking, as `trust.mode: "bypass-all"` says. The agent has your permissions on that machine. Questions the agent asks and plans it wants approved still come to you in the session.
- One host process owns a database and state directory at a time.
- A host cannot be edited after it is added (remove it and add it again), attachments cannot be sent to a host session, and search matches host session titles only.

What has and has not been run:

- macOS on Apple silicon: installed from the packed package with npm and with pnpm, started, and answered a client through `nimbalyst-node bridge`, the command the desktop runs over SSH.
- Alpine Linux (musl) on arm64: installed with npm and passed the same checks.
- Glibc Linux and Intel Macs: not run yet.
- SSH: the desktop connected to the Alpine host over a real SSH connection, registered a folder and started a session, which ended with Claude Code's sign-in error because nobody had signed in there. A turn that an agent answers has not been run over SSH yet; the desktop has run those only with a host on the same machine, through a stand-in for `ssh`. Signing in with the installed programs as described above has not been run either.
- Windows as a host: not supported.

### How it works

`nimbalyst-node host` serves a private socket (`<state-dir>/host.sock`) to clients running as the same OS user. The desktop runs `nimbalyst-node bridge` on the machine over `ssh`, which joins the SSH connection to that socket. The bridge starts nothing and stores nothing.

## Build from a checkout

Run these commands from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run build:workspace-deps
pnpm --filter @nimbalyst/runtime run build:node
pnpm --filter @nimbalyst/node run build
```

The Node package builds explicitly after runtime's Node exports and declarations exist. It does not compile during installation, when those artifacts are absent in a clean checkout.

To run a host from a checkout, use `node /path/to/checkout/packages/node/dist/bin/nimbalyst-node.js` wherever this page says `nimbalyst-node`, including in the Host command field.

### The published package

`packages/node/package.json` stays private. `@nimbalyst/agent-host` is a second build of the same source, which compiles the monorepo code in and leaves third-party packages as dependencies at their lockfile versions. It needs only the install, not the builds above:

```sh
pnpm install --frozen-lockfile
pnpm --filter @nimbalyst/node run build:package    # writes packages/node/package-dist/
pnpm --filter @nimbalyst/node run verify:package   # packs it, installs it with npm and pnpm, runs it
```

`verify:package` starts no model turn. To check a tarball on another machine, copy it there with `scripts/verify-package.mjs` and run `node verify-package.mjs --tarball <file>` (add `--no-pnpm` where pnpm is not installed).

## What it does

```
nimbalyst-node --config ./nimbalyst-node.config.json \
               --workspace /path/to/repo \
               --prompt "list the files in this directory"
```

Creates (or resumes) a session, runs one Claude Code turn against the workspace, streams the output, and persists the transcript to `ai_agent_messages` in a SQLite database with the same schema the desktop app uses.

Add `--session <id>` to continue an existing session. The `providerSessionId` is persisted at the end of every turn and handed back to the SDK on the next one, so a second process resumes the same conversation rather than starting a fresh one.

## `serve`: a headless device on the user's personal sync

```sh
nimbalyst-node serve --config ./nimbalyst-node.config.json
```

Long-running. Joins the user's personal index room as a device of type `headless`, claims create-session requests addressed to its `deviceId`, checks out the mapped repository branch, runs Claude Code turns, streams the transcript back through the session room, and drains queued prompts. `SIGTERM` exits 0; a revoked credential exits 3; a missing argument exits 2.

The one-turn CLI above is untouched and needs none of this configuration.

### What it does not do

Only the desktop performs the device-authorization handshake (`/auth/device/code`, `/approve`, `/token`). This process only ever **refreshes** an already-issued credential. It also never reads a credential, key or endpoint from the environment — see [Configuration](#configuration).

Anthropic authentication is likewise not this package's business: the container launcher clears the environment and sets `HOME`, and the `claude` CLI finds `~/.claude/.credentials.json` there.

### Configuration for `serve`

Two extra keys, on top of `databasePath` and `trust.mode`. See `nimbalyst-node.serve.config.example.json`.

| Key | Meaning |
| --- | --- |
| `sync.serverUrl` | Collab server origin, e.g. `https://sync.nimbalyst.com`. |
| `sync.credentialPath` | `node-credential.json`. Rewritten atomically on every refresh. |
| `sync.encryptionKeySeed` | Base64 seed the personal-sync AES key is derived from. |
| `sync.personalOrgId` / `sync.personalUserId` | The user's **personal** org and member id. A team member id here derives a different key and silently makes every synced row undecryptable. |
| `sync.deviceId` | Stable id this node announces under; create-session requests target it. Configured, not derived — a container's hostname changes every deployment, and a device id that moves is one the desktop can never address twice. |
| `sync.deviceName` | Shown in the desktop's device list. |
| `workspacesPath` | The project → checkout map below. |
| `checkoutRoot` | Optional. Absolute directory every `checkoutDir` must live under; defaults to `/workspace`. A confinement boundary, not a convenience — the update path resets a git tree, so a mapping pointing at `/` would reset it there. Set it explicitly when developing outside a container. |

### The workspaces file

A create-session request carries the **requester's** workspace path as `projectId` — an absolute path on their Mac, which does not exist here. This file maps it to something this node can check out. See `workspaces.example.json`.

```json
{
  "workspaces": [
    {
      "projectId": "/Users/someone/sources/stravu-editor",
      "repoUrl": "https://github.com/nimbalyst/nimbalyst.git",
      "branch": "main",
      "checkoutDir": "/workspace/stravu-editor"
    }
  ]
}
```

It is re-read on **every** request, so the desktop can map a new project without restarting the node. An unmapped `projectId` is answered with `success: false` and the reason, not ignored.

`branch`, `repoUrl` and `checkoutDir` are validated before any of them reaches git's argv. Passing an argv array stops the *shell*, not git's own option parsing — a branch named `--upload-pack=/bin/sh` is read as an option and executes either way — so branch names are allowlisted, remotes must be `https://` with a hostname, and `checkoutDir` must resolve (through symlinks) to somewhere under `checkoutRoot`.

`checkoutDir` is the agent's working directory and nothing else. The session published to the index carries the requester's `projectId`, so the desktop groups it under the project the user actually has open. git runs once, when the session is created (`clone --depth 1`, or `fetch` + `checkout -B <branch> FETCH_HEAD`); a queued follow-up turn reuses the tree as the previous turn left it, because resetting to the branch head between turns would discard work the agent has not committed.

### Five things that are load-bearing and not obvious

**The refresh token rotates on every use, and presenting a superseded one destroys the credential.** The dangerous window is not the write, it is the gap between the server rotating and the node learning it did — a crash there leaves the old token on disk and the next start replays it into a permanent revocation. So a rotation is a three-phase durable transaction: fsync a `refreshInFlightAt` marker *before* presenting the token, fsync the replacement on the response, and only then hand the access token out. A token that is not on disk is never used.

A marker found on disk at startup is **terminal, and nothing is sent**: phase 2 writes the replacement without the marker, so a marker that survived proves the replacement was never stored, and this process cannot know whether the server rotated. Replaying there is the one move that can destroy a credential which is still alive, so the node exits 3 and the desktop re-provisions. A crash that happened to beat the server pays the same price — a re-provision is a defined recovery, a destroyed credential is not.

A refresh has three outcomes, and the line between them is **whether the request was sent** — not what the status code says:

| Outcome | Trigger | What happens |
| --- | --- | --- |
| transient | the request provably never left this machine: `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `EHOSTUNREACH`, `ENETUNREACH`, `EADDRNOTAVAIL`, `UND_ERR_CONNECT_TIMEOUT` | retry with backoff (5s, doubling to a 60s cap), and **clear** the marker — nothing was transmitted, so the token is untouched. Never exit 3. |
| uncertain | anything else once the request has gone out: 5xx, a lost response, a malformed 2xx, a 400 without a revocation code, or a replacement that could not be persisted | terminal, exit 3, marker kept. The token is never presented again. |
| revoked | HTTP 400 with `invalid_grant` or `expired_token`, and nothing else | terminal, exit 3. Latched, so the rejected token is never presented twice. |

**A 5xx does not mean the server did nothing.** It mints the access token *after* committing the rotation, so a mint failure returns 503 on a credential it has already spent — and retrying there is exactly the replay that destroys it. The asymmetry is deliberate: a needless re-provision costs one dialog, a replayed refresh token costs the credential. Backoff still matters for the one case that does retry: the access token expires at minute fifteen and rotation runs at twelve, so "retry on the next tick" would leave the node up, healthy and answering nothing until minute twenty-four.

**One submission path for the initial prompt, and de-duplication by identity only.** The prompt that arrives inside a create-session request is run directly and recorded in the queue as already completed under the id `request:<requestId>`. The desktop does not also queue it; if an older client does, that row collides with the recorded id and is skipped — forever, not for sixty seconds. Nothing compares prompt text or timestamps: text is not identity, so a text-and-clock rule both misses a copy that arrives late and silently swallows a user who deliberately sends the same words twice.

**A restart must not replay a turn.** Prompts the previous process left `pending` never started, so they are driven at startup. A prompt left `executing` is a different thing: its turn wrote files and ran commands, so re-running it is a second uncoordinated attempt rather than a retry. Those are failed, with a note in the session's own transcript saying so.

**A claim belongs to a socket, not to the node.** The server accepts a create-session response only on the socket that received the broadcast; answering on a later one is rejected and the requester is told the host vanished. Each request therefore carries `receiptGeneration` — `getConnectionGeneration()` as it was when the broadcast *arrived*, stamped by the provider **before** it decrypts, because decryption is asynchronous and the socket can die inside it. Reading the generation on delivery instead would read the new socket's and conclude the claim was still ours. It is re-checked on delivery, after the checkout, after the session is created, and before the prompt runs; abandoning before anything exists also un-marks the requestId, so the requester's retry is not suppressed as a duplicate. None of this is inferred from `isIndexReady()`, which cannot see a disconnect and reconnect that both complete between two reads — precisely the shape the twelve-minute rotation has.

**Announced is not the same as eligible.** The server routes work only to a socket that is both `synced` and announced as an execution host. `deviceAnnounce` is automatic (on open, then every 30s); `synced` is not — it is set when the server answers an index read, which `CollabV3Sync` issues from `fetchIndex()` and nowhere on connect. A node that only connects looks entirely healthy — open socket, device in the presence list, no errors — and is silently skipped by every host selection. `serve` therefore reads the index on connect, after each reconnect, and on a slow heartbeat. See `src/serve/indexEligibility.ts`.

### Not implemented yet

- **Interactive prompt answers.** `prompt_response` / `question_response` control messages are logged and dropped. Under `trust.mode: bypass-all` tool permissions never prompt, but an `AskUserQuestion` from an MCP server will sit unanswered until the turn's own timeout.
- **Worktree requests.** `onCreateWorktreeRequest` is not subscribed; the desktop is still the only worktree host.
- **Durable replay of unpublished transcript rows.** A publication covers the whole send (`onMessageCreated` awaits the provider's `pushChange`, so encryption and transport are included) and reports what happened rather than throwing — a failed connect or a withheld write comes back as `{ published: false }`, which is *not* success, and treating it as such meant a node that had never connected reported zero failures while sending nothing. Shutdown waits up to 10s for in-flight publications and 15s for everything, and a row that did not publish is held and retried on **every** reconnect via `onConnectionGenerationChange`, not just the twelve-minute rotation. But that buffer is memory only and capped at 500 rows: a row still unsent when the process exits stays correct in the local database and invisible to every other device. Durable replay needs a published-watermark per session and is deferred.

## Running `serve` on your own server

The desktop app can export everything `serve` needs for a machine you control, such as a VPS. The node then appears in the machine picker as another headless device on your personal sync. It makes outbound TLS connections to the sync server only and listens on no port.

### Get the settings folder

1. Sign in, turn on session sync (Settings → Account) and enable developer mode (Settings → Advanced). The section is alpha and hidden otherwise.
2. Open Settings → Cloudflare Sandboxes → **Your own server**, enter a name and the absolute directory on the server where the node will live (for example `/home/nimbalyst/nimbalyst-node`), press **Add your own server** and choose where to save the folder.

The server name is sent to the sync server in plain text, so keep anything private out of it. The folder holds:

| File | Contents | Mode |
| --- | --- | --- |
| `config.json` | Sync server URL, **`encryptionKeySeed`**, personal org and user ids, device id and name, `checkoutRoot`, `trust.mode: bypass-all` | `0600` |
| `node-credential.json` | Node id, access token and refresh token. The node rewrites it on every refresh | `0600` |
| `workspaces.json` | Maps the project you had open to a repository URL, branch and checkout directory on the server | `0600` |
| `nimbalyst-node.service` | systemd user unit. No secrets | `0644` |

The Claude Code login is not exported. One project is mapped per folder; for a second project, add a second server. The mapped project must have an `https://` remote the server can reach; a private repository needs a git credential helper on the server.

### Install it on the server

Run as the dedicated user the node will run under (see [Security](#security)). It needs Node.js 24 and git.

Run the commands in this order. The folder you saved is named `nimbalyst-node-<name>-<id>`; use that name below.

```sh
# 1. From your computer: copy the folder, then delete the local copy.
#    <serverDir> must not exist yet, or the folder is copied inside it.
scp -r ./nimbalyst-node-<name>-<id> nimbalyst@server:/home/nimbalyst/nimbalyst-node

# 2. On the server: the node is not published to npm, so build it from a checkout.
git clone https://github.com/nimbalyst/nimbalyst.git /home/nimbalyst/nimbalyst-node/app
corepack enable
cd /home/nimbalyst/nimbalyst-node/app
pnpm install --frozen-lockfile
pnpm run build:workspace-deps
pnpm --filter @nimbalyst/runtime run build:node
pnpm --filter @nimbalyst/node run build

# 3. Log in to Claude Code as the node's user. The SDK reads ~/.claude/.credentials.json.
claude

# 4. Write the absolute path of node into the unit.
sed -i "s|/usr/bin/env node|$(command -v node)|" /home/nimbalyst/nimbalyst-node/nimbalyst-node.service

# 5. Keep user services running without a login session (may need an administrator on some systems).
loginctl enable-linger "$USER"

# 6. Start the node.
systemctl --user link /home/nimbalyst/nimbalyst-node/nimbalyst-node.service && systemctl --user enable --now nimbalyst-node
journalctl --user -u nimbalyst-node
```

systemd user units do not see Node from nvm or fnm, which is why step 4 replaces `/usr/bin/env node` with an absolute path.

The unit runs `node <dir>/app/packages/node/dist/bin/nimbalyst-node.js serve --config <dir>/config.json`, restarts on failure, and does not restart on exit codes 2 (bad arguments) and 3 (credential revoked or in an unknown state). The log shows `credential-ready`, `connected`, `index-synced`, `announced` and `serving` as the node comes up.

### Security

- **Use a separate OS user.** The agent runs with `trust.mode: bypass-all`, so any device paired with your account can start a session that has a shell on the server with that user's permissions. Nothing confines it to the checkout: it can read `config.json` and the credential, and anything else that user can read. Keep other secrets and privileged accounts off that user.
- **The folder holds your sync key.** `encryptionKeySeed` decrypts your personal sync data. Delete the local copy after `scp`. The refresh token in the local copy stops working after the node's first rotation, but the seed does not.
- **Revoking.** Press **Remove** next to the server in Settings. The node's credential is revoked, and the node exits with code 3 at its next refresh (within about 12 minutes); systemd does not restart it. If the folder or `config.json` leaked, also reset the sync key in the desktop settings, and re-pair your phone afterwards.
- The sync server sees the device name, type, platform and connection metadata. Prompts, transcripts and project paths are encrypted with the key above.

### Limitations

- Files on the server do not open in the desktop editors.
- No terminal and no worktree sessions on the server.
- Answers to agent questions (`AskUserQuestion`) are not supported; see [Not implemented yet](#not-implemented-yet).
- Sessions are matched by the project path on the computer that exported the folder; the same repository at another path is not shown under that project.
- A server that has not yet run a session for this project does not appear in the machine picker while it is offline. One that has been used before stays visible.

## Configuration

`--config` is required and has no default. Provider API keys and MCP servers must be explicitly provisioned in that file. The agent child receives only OS/runtime environment locations plus Nimbalyst's managed options; ambient provider keys and endpoint overrides are excluded. CLI OAuth login can still use the current user's credential store.

```json
{
  "databasePath": "./data/nimbalyst.sqlite",
  "trust": { "mode": "bypass-all" }
}
```

| Key | Required | Meaning |
| --- | --- | --- |
| `databasePath` | yes | SQLite file. Relative paths resolve against the config file's directory. |
| `schemaDir` | no | Migration directory. Defaults to the copy in the published package, or the one under `packages/electron` in a checkout. |
| `claudeCodePath` | no | Explicit `claude` executable. Otherwise the SDK's bundled native binary is resolved. |
| `providerApiKeys` | no | Explicitly-provisioned credentials by provider id. Claude Code needs none. |
| `trust.mode` | yes | Explicit `bypass-all`. Missing, invalid, `ask`, and `allow-all` policies are rejected before opening the database; the latter two need a permission responder. |
| `mcpServers` | no | Explicit MCP server map; defaults to no external servers. Provision literal values: unexpanded `${...}` references are rejected with the server and field name, never expanded against the host environment. |

`trust.mode` grants the agent the operating-system user's permissions. `--workspace` sets the working directory; it does not confine file access. Use a disposable isolated environment for untrusted repositories, and keep unrelated workspaces and privileged credentials outside it.

Headless runs disable implicit MCP discovery and user/project/local settings sources, including executable repository hooks and automatic `CLAUDE.md` project-instruction loading. The SDK also receives `skills: []`, `agents: {}`, and `plugins: []`; Nimbalyst's extension plugin loader is skipped. Only the `mcpServers` map you provision is supplied to the SDK. Desktop configuration discovery is unaffected.

## Schema

The DDL is **not** restated in this package. `db/migrations.ts` reads the same numbered `.sql` files `packages/electron`'s `MigrationRunner` reads, applies them through an identical `_migrations` ledger, and `src/__tests__/migrations.test.ts` asserts the derived list matches `getMigrations()` exactly — so the day someone adds a non-file migration this fails here rather than producing a database that is silently a version behind.

Those files live inside the Electron app package. The published package carries a copy in `schemas/`, made when it is built, so a host migrates its database to the schema it was built with.

## Not in scope

Team collaboration. `serve` speaks **personal** sync only — the personal index room and session rooms, authorized by this node's own personal-scoped access token. Tracker rooms, shared documents and the team room all require a team JWT this process never holds.
