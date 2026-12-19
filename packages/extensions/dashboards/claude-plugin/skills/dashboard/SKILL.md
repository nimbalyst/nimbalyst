---
name: dashboard
description: Author Nimbalyst dashboards, ordinary self-contained HTML files named *.dashboard.html that show approved local reports, and the local collector scripts that write those reports. Use when the user asks for a dashboard, a status or health page, a morning view, a metrics page over GitHub, tracker, analytics or release data, or to change an existing *.dashboard.html.
---

# Nimbalyst dashboards

A dashboard is one ordinary HTML file named `*.dashboard.html`. Nimbalyst opens it in an isolated view with no network, no navigation, no popups and no project access. The page gets data only through `window.nimbalystDashboard`, and only for sources the user approved in the Nimbalyst toolbar. Opened in an ordinary browser, the same file shows its embedded sample data.

The work has two halves that never mix:

- **The page** (`*.dashboard.html`): layout, charts, filters, detail views. It is shareable and contains no private data.
- **Collectors**: small scripts the user runs that write local JSON reports. They hold the authenticated work (GitHub CLI, tracker CLI, an MCP export). The page cannot start them.

## Before you write

Ask, or infer from the request:

1. Which questions should the page answer at a glance? Lead with "what changed" and "what needs attention", not a grid of totals.
2. Which sources, and for each one the alias the page will read (`reviews`, `work`, `runs`). An alias is a name only. The user picks the file for it in Nimbalyst.
3. Does a collector already produce that report? Collectors exist for GitHub reviews and issues, tracker work, a UserCurrent aggregate export, SDK releases against a lockfile, a cited news brief and GitHub Actions runs (see Collectors below). Reuse their row shapes when they fit.

## The page API

```js
const api = window.nimbalystDashboard            // undefined in an ordinary browser
const snap = await api.read('reviews')           // one snapshot
const stop = api.subscribe('reviews', next => {}) // later snapshots; returns an unsubscribe function
```

A snapshot is either `{status: "unavailable"}` or:

```js
{ status: "ok", sourceTime: "2026-12-18T08:00:00Z", complete: true, rows: [{ kind: "pr", number: 42, title: "…" }], stale: false, previousVisit: "2026-12-17T18:42:00Z" }
```

- Rows are flat records of strings, finite numbers, booleans and null, separated by `kind`. The host removes the collector's `source` row.
- `stale` means this is the last good report and a newer one could not be read. Keep showing it, marked stale, with its `sourceTime`.
- `complete: false` means part of the report is missing or truncated. Label it partial. Show a total derived from a partial list as "at least N".
- `previousVisit` is the host's record of the user's previous visit. Freeze it for the visit: keep the first value you receive. When it is absent, say "first visit" and use an explicit recent period.
- `unavailable` covers unknown aliases, sources the user has not approved, revoked access and failures. Show "unavailable" for that card. Never show zero and never show sample data in its place.
- `read` can reject. Treat a rejection as unavailable.
- The host installs `window.nimbalystDashboard` before the page's first script. Check for it once at startup.

## Rules the page must follow

**Self-contained.** Inline `<style>` and `<script>` only. No remote script, stylesheet, font, image, iframe, `fetch`, XHR, WebSocket, worker, `eval` or `new Function`. Nimbalyst blocks all of these anyway; a page that relies on them breaks. Charts are SVG built in the page. Images are `data:` URLs.

**Every report value is untrusted text.** A GitHub title can be `<img src=x onerror=…>`.

- Build DOM with `document.createElement`, `textContent`, `append` and `replaceChildren`. For SVG use `createElementNS` and put tooltips in a `<title>` element's text.
- Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write` or template strings that become markup with report data. A mockup that uses `innerHTML` with fixed sample data is not a pattern to copy.
- Never put a report value into `href`, `src`, `style`, an event handler attribute or a script.
- Check numbers with `Number.isFinite` before charting. Drop or mark rows whose types are wrong.
- Do not pass `null` to `append` or `replaceChildren`; the browser prints the text "null". Filter first.

**No actions from the page.** Do not navigate, open windows, submit forms, download, or write to the clipboard. Show a link as selectable text in a monospace block, only after checking it parses as `https:`. For "investigate" flows, build an editable prompt in a `<textarea>` with the evidence quoted as data (`JSON.stringify(title)`), let the user choose evidence with checkboxes, and offer a button that only calls `textarea.select()`. Never send a prompt anywhere.

**Never mix sample and real data.**

- With no `window.nimbalystDashboard`, show the embedded samples and label the whole page "Sample data" with a sentence saying the numbers are invented.
- With the host, show only delivered data. If nothing is available, say "Not connected" and offer a button that switches the whole page to labelled samples. Switching back is the user's choice too.
- Keep samples in `<script type="application/json" id="sample-snapshots">` as snapshots. In that JSON text, write every `<` as the six characters `\u003c` (backslash, `u`, `0`, `0`, `3`, `c`), and the characters U+2028 and U+2029 as `\u2028` and `\u2029`. Then no value can close the script element, and `JSON.parse` returns the original text. The example generator does this with `JSON.stringify(value).replace(/</g, '\\u003c')` plus the same replacement for U+2028 and U+2029. Read the block with `JSON.parse(element.textContent)`, never by evaluating it.

**Refresh in place.** A `subscribe` update replaces data in memory and re-renders. It must keep the active filters, the selected row, the open detail or brief, the text the user typed (do not rebuild a focused `<textarea>`), the checkbox state and the list's scroll position. When the selected item is no longer in the new report, keep showing the last copy and say it is not in the latest report.

**One source per card.** Each card says which source it uses, that source's time and whether it is stale or partial. A missing part is missing, not zero. Times are labelled with their timezone (UTC is simplest).

**Count only what the report vouches for.** An empty list is not zero activity: the user may not have approved those fields, or the collector may have stopped at a limit. Count a series over a period only when the report says it was read for that whole period, for example a `coverage` row whose `start` is no later than the period start and whose `count` equals the rows you received. Otherwise show "unknown" and why. Opened minus closed is not the change in an open total; say opened and closed.

**Select by identity.** Remember a selected row or brief by a stable key (an id, number or URL), never by its position in the list, and keep showing the last copy, marked, when a refresh drops it.

## Page skeleton

```html
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="dark light">
<title>Review queue</title>
<style>/* variables for dark and light, then layout */</style>
</head>
<body data-mode="sample">
  <header><h1>Review queue</h1><span id="mode"></span></header>
  <div id="notice" role="status" hidden></div>
  <ul id="rows"></ul>
  <aside id="detail" aria-live="polite"></aside>
<script type="application/json" id="sample-snapshots">{"reviews":{"status":"ok","sourceTime":"2026-12-18T08:00:00Z","complete":true,"rows":[]}}</script>
<script>
(function () {
  'use strict';
  function el(tag, props, children) { /* createElement, setAttribute for fixed names, textContent children, skip null */ }
  function normalize(raw) { /* copy; status ok needs a valid sourceTime, boolean complete and a rows array; keep scalar rows only */ }

  var host = window.nimbalystDashboard && typeof window.nimbalystDashboard.read === 'function' ? window.nimbalystDashboard : null;
  var sample = JSON.parse(document.getElementById('sample-snapshots').textContent);
  var live = { reviews: { status: host ? 'pending' : 'unavailable' } };
  var ui = { mode: host ? 'live' : 'sample', filter: 'all', selected: null };

  function current(alias) { return ui.mode === 'sample' ? normalize(sample[alias]) : live[alias]; }
  function render() { /* rebuild lists from current(); keep ui; restore scrollTop */ }

  if (host) {
    var pushed = false;
    var apply = function (raw) { live.reviews = normalize(raw); render(); };
    Promise.resolve(host.read('reviews')).then(function (r) { if (!pushed) apply(r); }, function () { if (!pushed) apply({ status: 'unavailable' }); });
    host.subscribe('reviews', function (r) { pushed = true; apply(r); });
  }
  render();
})();
</script>
</body>
</html>
```

The Dashboards extension includes two complete examples and the collectors, at the same paths relative to the extension's folder. This file is `claude-plugin/skills/dashboard/SKILL.md` inside that folder, so the extension folder is three levels above it. In the Nimbalyst source repository the folder is `packages/extensions/dashboards/`.

- `samples/maintainer.dashboard.html`: a morning view over five sources with a ranked queue, flow and activity charts, a detail panel and an investigation brief.
- `samples/ci-health.dashboard.html`: a workflow-by-day grid over one source.
- `collectors/*.mjs`, `collectors/lib/report.mjs` and `collectors/README.md`: the collectors, their shared helpers and how to run them.

Read one example before writing a new page. Copy a collector into the user's project when one fits.

## Collectors

A collector is a script the user runs. It writes one report:

```json
{ "sourceTime": "ISO 8601", "complete": true, "rows": [{ "kind": "source", "target": "github.com/owner/name" }, { "kind": "pr", "number": 42 }] }
```

- Copy only the fields the page needs, per row kind. Never copy bodies, comments, emails, tokens or local paths.
- Include exactly one `{ "kind": "source", "target": "…" }` row naming the repository, project or account. Nimbalyst binds approval to it.
- Compute counts and deltas in code, not with a model. Use authoritative totals or full pagination. Mark a total from a truncated list incomplete.
- On a partial failure, leave that part out, add `{ "kind": "gap", "part": "…" }` and set `complete: false`. On a failure of the essential read, exit non-zero and do not touch the existing report.
- Write atomically and privately: create a temporary file in the same folder with an unpredictable name, exclusively (`wx`) and with mode 0600, flush it, then rename it over the report. Never reuse or delete a temporary file you did not create.
- Run CLIs with an argument array (`execFile`), never through a shell string, with a timeout.
- Write reports outside the project or in a gitignored, unsynced folder.

`collectors/lib/report.mjs` in the extension folder has these helpers, including the private atomic write (an unpredictable temporary name created exclusively with mode 0600, flushed, then renamed). `collectors/README.md` documents each collector, its definitions and how to run it from a terminal, a Run Manager target or a schedule. Copy a collector into the user's project when one fits, rather than writing a new one.

## Testing

Write fixtures first, then tests that drive the page the way a person would.

1. Make synthetic reports in the collector's row shapes. Include tag-like titles, quotes, `javascript:` and `http:` URLs, a partial report, a stale snapshot and an unavailable source.
2. Drive the page in a headless browser (Playwright with Chromium) from a `file://` URL. Abort every request that is not the file, and install a fake `window.nimbalystDashboard` with `addInitScript` so it exists before the page's scripts. To match the Nimbalyst view, also serve the page once with its policy header: `sandbox allow-scripts`, `default-src 'none'`, inline scripts and styles only, `data:` images. Check:
   - with no host, every card is labelled sample;
   - with the host, sample-only values never appear and unavailable cards contain no numbers;
   - a pushed update keeps filters, selection, typed text and scroll;
   - hostile text stays literal and no `img`, `a`, `iframe` or `script` element is created from data;
   - no request leaves the page, and there is no console error or policy violation;
   - labels do not wrap mid-word and no card scrolls sideways at a few widths.
3. jsdom is faster for unit-style checks, but with script execution enabled it is not a sandbox: the page's code runs with your test process's privileges. Use it only for the page you are writing and its own fixtures, never for an HTML file from someone else.
4. Test collectors against fake CLIs that print fixture JSON, never against live services.

## Connect it

Do the whole setup so the user's only step is the access review. Do each step for every alias the page reads. `collectors/README.md` has the full formats.

1. **Collector.** Copy the matching collector and `collectors/lib/` into a dedicated folder in the project, for example `tools/dashboard-collectors/` with `lib/` inside it. Write a new one with the same helpers only when none fits. Check its prerequisites, such as `gh auth status`.
2. **First report.** Run the collector once with `--out ~/dashboard-reports/<project>/<alias>.json`, using the absolute path. Confirm it exits 0 and the file has a `source` row. On failure, fix the cause; do not write a placeholder report.
3. **Run target.** Add a one-shot target to the project's `.nimbalyst/run.json`, through the Run Manager tools if available. The target has an `id` of lowercase letters, digits, `-` and `_`, the exact command from step 2 and no `port` or `readyPattern`. Keep existing targets.
4. **Connection.** Merge an entry into `~/dashboard-reports/connections.json`. The entry has the absolute, canonical `projectPath` and `documentPath` and one source per alias: `alias`, `label`, `file` (relative to `~/dashboard-reports/`) and `runTarget`. Add `runTimeoutSeconds` only if a run takes over 120 seconds; the maximum is 600. Read the file first and keep other entries, because other dashboards use it.
5. **Hand off.** Tell the user to open the dashboard and click **Connect dashboard**. The review shows each source's fields, the target's command and the script it runs. **Allow refresh** lets **Refresh** and the schedule rerun the collectors. **Allow once** only reads the reports. If the review says a source stays read-only, tell the user why instead of promising fresh data.

Only some commands can be rerun on Refresh. The command must be one of three plain shapes:

- `path/to/script [arguments]`, for example `./tools/dashboard-collectors/run.sh --out ...`
- `<interpreter> path/to/script [arguments]`, where the interpreter is `node`, `bun`, `python`, `python3`, `sh`, `bash`, `zsh` or `tsx`, for example `node tools/dashboard-collectors/github-reviews.mjs --repo owner/name --out /Users/me/dashboard-reports/demo/github.json`
- `deno run path/to/script [arguments]`

No interpreter flags, and none of `;` `&` `|` `<` `>` `(` `)` `` ` `` `$` `\` or line breaks anywhere in the command. The interpreter and script path use plain path characters, with no quotes or spaces. Write the report path out in full instead of using `~` or `$HOME`, and put settings and secrets in the target's `env`. When a collector needs flags, a pipeline or variables, put the command in a wrapper script inside the collector's folder, such as `tools/dashboard-collectors/run.sh`, and name that script.

The script must sit in its own folder inside the project, not at the project root. Nimbalyst binds consent to that whole folder tree (at most 200 files and 8 MB, no symbolic links). Keep only collectors, wrappers and `lib/` there, never reports or large fixtures. Any other command stays a read-only source, and the review says why.

Dashboard runs happen in the background, with no terminal tab. A failed run keeps the last good report, marked stale, and the toolbar shows its output. A collector that leaves processes running counts as failed; they are stopped. If Run Manager is disabled, the project is untrusted, or Nimbalyst runs on Windows (collectors don't run in the background there yet), the review says so and Refresh only rereads the report. A collector whose processes can't be stopped blocks its target until the project is reopened or Nimbalyst restarts.

After a recurring approval, the user must review again whenever the target's command or any file in the collector's folder changes.

Two kinds of edit keep the dashboard's access: saves in the Nimbalyst editor (including history restore and accepting a diff), and successful Edit, Write or MultiEdit calls in Claude Code sessions in Nimbalyst. Every other change disconnects it, including shell commands, other agents, git and sync. Edit the dashboard HTML with those tools, not with shell commands.

If you only wrote the page and did not connect it, tell the user which aliases it reads, which report file each expects and which collector command produces it.
