# Dashboard collectors

Small Node scripts that write the local JSON reports a dashboard reads. A collector is ordinary project code. You run it yourself, from a terminal, a Run Manager target or a scheduled job. A dashboard page cannot start one, and reading a report again in Nimbalyst does not rerun it.

After updating the files, click **Refresh all** in the desktop toolbar to reread every source you approved with **Allow refresh**. One-time approvals are excluded. To reread just one report, open its source in the toolbar and click **Refresh**.

Every script runs with Node 20 or later and has no dependencies. Each prints its options with `--help`.

## Report format

```json
{ "sourceTime": "2026-12-18T08:00:00Z", "complete": true, "rows": [{ "kind": "source", "target": "github.com/example/demo" }, { "kind": "pr", "number": 42, "title": "Review the update", "url": "https://github.com/example/demo/pull/42", "waitingHours": 96 }] }
```

- `sourceTime` is when the data was true, not when the file was written. For an export it is the export time.
- `complete` is false when any part is missing or truncated. The page labels it partial.
- Every row is flat. Values are strings, finite numbers, booleans or null. A `kind` field separates the series.
- Each collector copies only the fields it names, per row kind. A new upstream field never reaches a report by accident. Bodies, comments, descriptions, emails and local paths are never copied.
- One `source` row names the target, for example `github.com/owner/name` or `tracker:demo`. Nimbalyst shows it in the access review, binds approval to it and removes it before the page sees the data. A change of target needs a new review.
- A part that could not be read becomes a `gap` row and is left out. A count is never written as zero because a call failed.
- The file is replaced atomically and privately. The collector creates a temporary sibling with an unpredictable name, exclusively and with mode 0600, flushes it and renames it over the report, so the report is 0600 too. A reader sees the old report or the new one. A file someone else left at a temporary-looking name is never opened, overwritten or removed.
- If a required read fails, the collector exits with status 1 and leaves the previous report untouched. The dashboard keeps showing the last good report with its own date, and Nimbalyst marks it stale.

The helpers for all of this are in [lib/report.mjs](lib/report.mjs). A new collector should use them.

## Where to keep reports

Keep reports outside the project, or in a folder that is gitignored and excluded from sync. They hold private data, and the dashboard HTML must stay shareable. The examples below use `~/dashboard-reports/<project>/`.

### Connect several sources together

To prepare a dashboard for one review, add an entry to the array in `~/dashboard-reports/connections.json`. Keep this file on the local machine. Use the absolute, canonical paths of the project and dashboard. Report names are relative to `~/dashboard-reports/`. Use letters, digits, hyphens and underscores in folder and file names, with a `.json` extension.

```json
[
  {
    "projectPath": "/Users/me/demo",
    "documentPath": "/Users/me/demo/maintainer.dashboard.html",
    "sources": [
      { "alias": "reviews", "label": "GitHub", "file": "demo/github.json" },
      { "alias": "work", "label": "Tracker", "file": "demo/tracker.json" }
    ]
  }
]
```

Reopen the dashboard. When it requests a matching source, the desktop toolbar offers **Connect dashboard**. Review the sources, expand any row to choose fields, then allow access once or on a refresh schedule. The mapping itself grants no access. You can still choose an individual file from a source in the toolbar.

### Run the collector on Refresh

A source entry can name a Run Manager target that writes its report. **Refresh**, **Refresh all** and the approved schedule (only while the dashboard is visible) then run that target in the background, wait for it to exit, and reread the report. No terminal tab opens. The dashboard page itself can never start it.

```json
{ "alias": "reviews", "label": "GitHub", "file": "demo/github.json", "runTarget": "github-reviews", "runTimeoutSeconds": 120 }
```

- `runTarget` (optional): the `id` of a target in the dashboard project's `.nimbalyst/run.json`. Lowercase letters, digits, `-` and `_`, starting with a letter or digit. A malformed value drops the whole source entry.
- `runTimeoutSeconds` (optional): how long a run may take. Default 120, maximum 600. A run still going at the deadline is stopped.

The target is an ordinary one-shot command that exits when the report is written, with no `port` or `readyPattern`. The whole command must have one of three shapes, and its entry script must sit in its own folder inside the project:

- `<script> [arguments]`, where the script path contains a `/` (`collectors/run.sh --out x`, `./collectors/run.sh`),
- `<interpreter> <script> [arguments]`, where the interpreter is the bare name `node`, `bun`, `python`, `python3`, `sh`, `bash`, `zsh`, `tsx` or `deno`, and the script path contains a `/` or a `.`,
- `deno run <script> [arguments]`.

The interpreter and script use only letters, digits and `_ @ + . , / -`, and no flag may come before the script. The command may not contain `;` `&` `|` `<` `>` `(` `)` `` ` `` `$` `\` or a line break anywhere. Arguments after the script may be quoted. Interpreter flags (`node --enable-source-maps`, `deno run --allow-net`, `python -m`), compound commands, pipes, redirects and variables such as `$HOME` need a wrapper: put the command in a script inside the collector's folder (for example `collectors/run.sh`) and name that script as the command. The wrapper is then bound with the rest of the folder. Settings and secrets go in the target's `env`, which is bound too.

```json
{
  "targets": [
    {
      "id": "github-reviews",
      "name": "GitHub reviews report",
      "command": "node collectors/github-reviews.mjs --repo owner/name --out /Users/me/dashboard-reports/demo/github.json"
    }
  ]
}
```

Which commands can run on Refresh. Recurring access is bound to the command and to the SHA-256 of every file in the named script's folder and its subfolders (for `collectors/github-reviews.mjs`, everything under `collectors/`, including `collectors/lib/`). A source gets permission to run only when that binding is possible. It stays read-only, and the review says why, when:

- the command is not one of the three shapes, or uses shell syntax (for example `pnpm run collect fixtures/input.json`, `npx ...`, a tool on PATH, an `ENV=value` prefix, `node --require setup/x.cjs collectors/a.mjs`, or `node a.mjs && node b.mjs`); other file arguments never count as the script,
- the project runs on Windows (see below),
- the script sits at the project root rather than in its own folder,
- the folder holds more than 200 files or more than 8 MB, or contains a link or an unreadable entry.

How it behaves:

- The access review shows the target, its exact command, folder and environment, and the bound files, and says whether Allow refresh runs a command or only reads the file. In **Connect dashboard** the command stays visible for every source that will run one.
- If the command, folder, environment or any bound file changes, for example after a pull, Refresh does not run it and asks for a new review.
- Success is exit code 0. A failed, refused or timed-out run keeps the last good report, marked stale. The toolbar shows why, with the output of the last failed run. Run Manager keeps only the latest run's output (64 KB) per target.
- Runs never overlap: a second Refresh joins the run in progress, and a target already running from the Runs panel or an agent is waited for, not started again and never stopped from the dashboard. While a dashboard run is in progress, the Runs panel refuses to start the same target.
- Disconnect, closing the dashboard and losing project trust withdraw a pending or running dashboard run; a hidden page withdraws its scheduled runs. A background run nobody waits for any more is stopped.
- Run Manager asks Nimbalyst to run the command as a background job with no tab: the way a terminal target runs, through your login shell in the project folder, with the process group owned by Nimbalyst. A run ends only when every process it started is gone; anything the command left running is stopped and the run counts as failed. If processes survive even SIGKILL, the target is blocked: every Refresh reports that it could not be stopped and the Runs panel refuses to start it, until Nimbalyst sees the processes gone, the project is closed and reopened, or Nimbalyst is restarted. Nothing retries the stop on its own. Quitting, closing the project and turning Run Manager off stop it. Runs started from the Runs panel still open their terminal tab.
- Run Manager is available to every user and runs in every trusted project. If it is turned off or the project is not trusted, the review says so and Refresh only rereads the report.
- On Windows collectors do not run in the background yet: a source with `runTarget` is read-only, the review says why, and Refresh rereads the file. Run the target from the Runs panel or on your own schedule instead.
- A source without `runTarget` behaves as before: Refresh rereads the file.
- Only the entry script's folder tree is bound. Code imported from elsewhere in the project, `node_modules`, files passed as arguments, the interpreter itself, your login shell profile and the tools on PATH are not. The review's list of bound files is the complete statement of what a change will ask about again.
- Runs never overlap per target per project. Two targets, or two projects, that write the same report file can run at the same time.
- Residual risk: a file changed between the digest check and the moment the collector reads it runs once with the new bytes. The next refresh refuses it.

## The collectors

| Script | Alias in the example | Reads | Suggested cadence |
| --- | --- | --- | --- |
| [github-reviews.mjs](github-reviews.mjs) | `reviews` | `gh api graphql`, `gh pr list`, `gh issue list` | Every 15 minutes |
| [tracker-work.mjs](tracker-work.mjs) | `work` | `nim tracker list --json`, `nim tracker ready --json` | Every 5 minutes |
| [usercurrent-adoption.mjs](usercurrent-adoption.mjs) | `adoption` | An aggregate export written from a UserCurrent MCP session | Each new export |
| [sdk-releases.mjs](sdk-releases.mjs) | `releases` | `pnpm-lock.yaml` and `npm view` | Daily |
| [ai-news.mjs](ai-news.mjs) | `news` | A cited brief written by an agent automation | Daily |
| [github-runs.mjs](github-runs.mjs) | `runs` (CI health example) | `gh run list` | Every 15 minutes |

### GitHub reviews

Needs an authenticated GitHub CLI (`gh auth status`). Read-only.

```sh
node collectors/github-reviews.mjs --repo owner/name --out ~/dashboard-reports/demo/github.json
```

Rows: `total` (`open_issues`, `open_prs`, `draft_prs`, `awaiting_review`, `approved_unmerged`, `unanswered_reports`, each with `complete`), `pr` (with `waitingOn` and `reviewState`), `issue`, `event` (`issue_opened`, `issue_closed`, `pr_opened`, `pr_merged` in the window), `coverage` and `window`.

Each event series that was read has one `coverage` row: `series`, `start` (the start of the interval its events cover), `complete` and `count` (the number of `event` rows it contributed). A series that hit `--event-limit` is incomplete. Lists searched by creation come newest first, so a capped `issue_opened` or `pr_opened` covers from the oldest item returned; a capped `issue_closed` or `pr_merged` has `start: null` because those lists are not ordered by closing time. A series that failed has no coverage row and a `gap` row instead. A dashboard should count a series over a period only when its coverage row starts before that period and the number of `event` rows it received equals `count`. Otherwise the count is unknown, for example because the event fields were not approved.

Definitions:

- A maintainer is anyone with an OWNER, MEMBER or COLLABORATOR association on a comment or review in the data read, plus `--maintainer LOGIN`.
- Drafts are not in the review queue.
- Review decisions come before reply times. Each maintainer's latest `APPROVED`, `CHANGES_REQUESTED` or `DISMISSED` review is their decision. `reviewState` is `changes_requested` (an outstanding change request is newer than the author's latest update; `waitingOn: contributor`), `approved` (an approval is newer and no change request is; `waitingOn: maintainer`, to merge), `commented` (a maintainer comment or `COMMENTED` review is the latest word with no decision; `waitingOn: unknown`) or `awaiting_review` (the author's opening, commit, comment or review is the latest word; `waitingOn: maintainer`). `awaiting_review` and `approved_unmerged` count those states.
- The collector reads open PRs in pages of 25 up to `--pr-limit`. It uses the latest 100 comments, 100 reviews and 100 commits per PR. It skips inline review-thread replies.
- An issue is an unanswered report when its author is not a maintainer and no maintainer has commented.
- `open_issues` and `open_prs` are GitHub's own totals and stay complete. `draft_prs`, `awaiting_review` and `unanswered_reports` are counted from lists, and are marked incomplete (and the report partial) whenever the list returned fewer items than GitHub's total, even when it stopped below the limit. Raise `--issue-limit` or `--pr-limit` to cover more.
- `waitingHours` is measured at `sourceTime`.

### Tracker work

Uses the `nim` CLI for the project. Read-only.

```sh
node collectors/tracker-work.mjs --project demo --workspace /path/to/project --out ~/dashboard-reports/demo/tracker.json
```

Rows: `total` (`in_progress`, `blocked`, `ready`), `item` (`state` is `in_progress`, `blocked`, `ready` or `open`, with `linkedPr` when the item links a GitHub PR) and `milestone` (`dueDate` is null when unscheduled). Done and cancelled items are left out. If `nim tracker ready` fails, `ready` is left out rather than reported as zero.

### UserCurrent adoption

The numbers come from the UserCurrent MCP tools in an agent session that is already signed in to UserCurrent. The script then converts the saved export. It makes no request and holds no credentials. There is no browser scraping and no copied key.

1. In a Nimbalyst agent session with the UserCurrent MCP server connected, ask:

   > Run these UserCurrent queries for project `<project>` with `run_query`, over the last 30 complete days in UTC. (1) Trend, interval day, `unique_users` of `daily_active`, compare `previous_period`. (2) Trend, interval day, `unique_users` of `ai_message_sent`, compare `previous_period`. (3) `release_adoption`, interval day, last 14 complete days. Write the results to `~/dashboard-reports/demo/usercurrent-export.json` in the `nimbalyst-dashboards/usercurrent-export@1` format described in `collectors/README.md`. Copy the numbers exactly. Record each query's status and `partialLast` as the tool returned them. Do not fill any missing value.

2. Convert it:

   ```sh
   node collectors/usercurrent-adoption.mjs --input ~/dashboard-reports/demo/usercurrent-export.json --out ~/dashboard-reports/demo/usercurrent.json
   ```

Export format:

```json
{
  "format": "nimbalyst-dashboards/usercurrent-export@1",
  "exportedAt": "2026-12-18T07:02:00Z",
  "project": "demo-app",
  "timezone": "UTC",
  "queries": [
    { "name": "active_installs", "tool": "run_query", "status": "ok", "partialLast": false },
    { "name": "agent_senders", "tool": "run_query", "status": "ok", "partialLast": false },
    { "name": "release_adoption", "tool": "run_query", "status": "ok", "partialLast": false }
  ],
  "daily": [{ "date": "2026-12-17", "activeInstalls": 3418, "agentSenders": 1962, "previousActiveInstalls": 3222, "previousAgentSenders": 1730 }],
  "versions": [{ "date": "2026-12-17", "version": "0.86.1", "installs": 2085 }]
}
```

The converter refuses an export in which any query reports `sample` (generated) data or `error`. A `waiting` query becomes a gap and its numbers stay null. When any query reports `partialLast`, the last day is dropped and named in the `window` row. Version `share` is computed against that day's active installs. Only complete days, with the timezone, reach the report.

Not verified here: the exact shape of a live `run_query` result. The agent maps it into the export format, and the converter enforces the rules above. A later platform change ("follow-up A" in the plan) replaces this manual export with a direct authorized read.

### SDK releases

Reads resolved versions from a pnpm lockfile (v6 to v9) and compares each package with its `latest` dist-tag on the npm registry. Read-only.

```sh
node collectors/sdk-releases.mjs --lockfile pnpm-lock.yaml \
  --package @anthropic-ai/claude-agent-sdk --package @openai/codex-sdk --package @modelcontextprotocol/sdk \
  --out ~/dashboard-reports/demo/sdk-releases.json
```

`behind` counts stable releases newer than the locked version, up to the stable one. A prerelease on another tag never counts as an upgrade. When several versions are resolved, `locked` is the highest and `lockedVersions` lists all. A failed registry lookup gives `status: unknown`, never `current`. `notesUrl` is the GitHub releases page when the package's repository is on GitHub.

### AI news

An agent writes a short dated brief with citations, and the script keeps only what is cited. A scheduled automation is a good fit, for example a daily run with this prompt:

> Find at most five changes from the last seven days in the agent SDKs, model APIs and protocols this project depends on. Use primary sources only: release notes, changelogs, specifications, official announcements. For each, write one sentence on why it matters to this project. Write `~/dashboard-reports/demo/ai-news-brief.json` in the `nimbalyst-dashboards/news-brief@1` format from `collectors/README.md`. If you cannot complete the search, set `"failed": true`. Then run `node collectors/ai-news.mjs --input ~/dashboard-reports/demo/ai-news-brief.json --out ~/dashboard-reports/demo/ai-news.json`.

Brief format:

```json
{
  "format": "nimbalyst-dashboards/news-brief@1",
  "name": "ai-sdk",
  "writtenAt": "2026-12-18T06:10:00Z",
  "failed": false,
  "items": [{ "id": "agent-sdk-0.2.142", "date": "2026-12-17", "title": "Agent SDK 0.2.142 release notes", "source": "Provider changelog", "url": "https://example.org/releases/0.2.142", "primary": true, "affects": "Claude provider", "relevance": "Changes background task notifications." }]
}
```

Each kept item has an `id`: the brief's own `id` when it is a short identifier, else its URL. A dashboard uses it to keep the same story selected when a refreshed brief reorders or adds items. Items without an https link, a date or a title are dropped, and the report is marked partial with the number dropped. A brief marked `failed`, or with no valid item, is not written, so the dashboard keeps the last successful brief. Refreshing the dashboard never starts an agent. Only this explicit run does.

### CI runs

```sh
node collectors/github-runs.mjs --repo owner/name --limit 200 --out ~/dashboard-reports/other/runs.json
```

Rows: `run` with `conclusion` (null while running) and `minutes` (null until complete), plus `window` with the number of runs requested. URLs outside the repository are dropped.

## Running them on a schedule

From a terminal, run any command above. To refresh a report when the dashboard refreshes, name a one-shot target in `connections.json` (see [Run the collector on Refresh](#run-the-collector-on-refresh)). To keep reports fresh in the background regardless of the dashboard, add a long-running Run Manager target to the project's `.nimbalyst/run.json`:

```json
{
  "targets": [
    {
      "id": "dashboard-reports",
      "name": "Dashboard reports",
      "command": "while true; do node packages/extensions/dashboards/collectors/github-reviews.mjs --repo owner/name --out ~/dashboard-reports/demo/github.json; node packages/extensions/dashboards/collectors/tracker-work.mjs --project demo --out ~/dashboard-reports/demo/tracker.json; sleep 900; done"
    }
  ]
}
```

For collection while Nimbalyst is closed, use cron or a launchd agent with the same commands. Each run is independent. A failed run leaves the previous report in place.

## Tests

Collector tests run standalone with Node's test runner and fake `gh`, `nim` and `npm` executables that serve fixtures. Nothing reaches GitHub, the tracker, UserCurrent or a registry.

```sh
node --test packages/extensions/dashboards/collectors/test/*.test.mjs
```

The fixtures are in [test/fixtures](test/fixtures). The fake executables are in [test/bin](test/bin) and [test/fake-cli.mjs](test/fake-cli.mjs). Set `FAKE_FAIL=<fixture>` to make one call fail and `FAKE_VARIANT=<name>` to serve `<fixture>.<name>.json` instead.

The example dashboards' sample data is built by [../samples/fixtures/build-sample-reports.mjs](../samples/fixtures/build-sample-reports.mjs) in the same row shapes. A test checks the shapes against each collector's `ROW_FIELDS` export.
