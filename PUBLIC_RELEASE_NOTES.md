### New Features

- Gemini sessions can use Google's Antigravity CLI agent, with tool approvals and conversations that reopen after a restart. Gemini CLI chats also show tracker results, session metadata, links, and screenshots, and offer command and skill autocomplete.
- Sign in with Google, switch accounts, and sign out from Settings > Gemini (#2044, contributed by @klaasvk).
- Settings > Extensions > Tools & Token Cost lets you view, edit, turn off, or restore the instructions Nimbalyst adds to new Claude sessions.
- Set a default effort per model for Claude Agent, Claude Code CLI, Codex, and Gemini.
- Send chat messages with Cmd+Enter (Ctrl+Enter on Windows and Linux) via a setting in Settings > Advanced.
- On macOS, Cmd+K clears the terminal while it has focus.

### Improvements

- Launching and opening a project do less repeated database and disk work.
- Adding or deleting a file re-reads only that folder in the file tree.
- Listing or archiving sessions in large workstreams is faster.
- Markdown images can reference a parent folder, and line links into tables and lists scroll to the row or item.
- Spreadsheets open large CSV files, keep TSV columns with quoted commas, and recognize headers such as `3D model`.
- Memory search matches non-ASCII words and bare numbers.
- Meta-agent sessions load MCP tools on demand (#2065, contributed by @Knifiel).

### Fixed

- The Linux AppImage and .deb start again on distributions with glibc older than 2.42, such as Ubuntu 24.04 (#1949, contributed by @sweetld).
- The file watcher stays open when its event backlog overflows, and folders excluded by `.git/info/exclude` are no longer watched (#2022, #2046, contributed by @Knifiel).
- Sync no longer deletes or overwrites a doc that cannot be read, or one with a newer phone edit it could not write (#2088, contributed by @Knifiel).
- A remote update no longer overwrites a local save in progress.
- `nim-asset://` video streaming, Windows media paths, and some video formats work again (#2090, contributed by @klaasvk).
- The macOS menu bar island no longer blocks Space switching or bounces out of fullscreen (#2091, contributed by @klaasvk).
- Transcript links keep `file://` URLs (#2092, contributed by @klaasvk).
- The browser tool no longer shows a headless host window on macOS (#2038, contributed by @klaasvk).
- A restored terminal tab no longer types mouse codes into the new shell.
- Terminal themes that set pure black now draw it (#2078).
- Extension editors wait up to 30 seconds for a starting backend instead of failing (#2074).
- Reports and status updates can start a turn in an idle session (#2024, contributed by @Yogitmeister).
- A scheduled wakeup replaces any earlier queued wakeup in a busy session.
- With more than 16 sessions in use, a new message no longer re-sends the whole transcript to every window (#2063).
- On Windows, a failed update install shows the installer window on the next Relaunch (#2059).
- Windows commit proposals can commit case-only renames (#2031, contributed by @egsok).
- Opening an MP4 tab no longer loads the whole video into memory (#2035, contributed by @egsok).
- Moving an older session with sync enabled no longer blocks later session tree changes (#2033, contributed by @egsok).
- Long lines in a created-file preview scroll inside the card (#1723, contributed by @egsok).
- Local wiki documents in Tracker open Windows drive-letter and network-share paths (#2053).
- Gemini chats continue when Google retires their saved Flash tier.
- Recursive file masks in Quick Open and Git Changes match files directly in the named folder.
