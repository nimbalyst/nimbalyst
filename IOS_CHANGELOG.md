# iOS Changelog

All notable changes to the Nimbalyst iOS app will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).


## [Unreleased]

### Added
<!-- New features go here -->

### Changed
<!-- Changes to existing functionality go here -->
- Message box: the add button, text and send button line up, several photos can be added at once, photos and camera open as half-height sheets, and images paste from the text field's own menu
- A sent prompt shows Sending, then Queued, until its turn starts
- Pasted text of 25 or more lines or 2,000 or more characters is attached as a text file instead of filling the message field; attaching more than about 300 KB needs an updated desktop

### Fixed
<!-- Bug fixes go here -->
- A prompt queued during a running turn no longer appears mid-turn in the transcript or hides one of the agent's messages
- Three cases where the Thinking indicator was missing while a session was running (two need an updated desktop)

### Removed
<!-- Removed features go here -->

## [2.0.0] - 2026-12-26


### Added
<!-- New features go here -->
- Project drawer: tap the project capsule or swipe from the left edge to switch projects, with running and waiting session counts and waiting projects first
- Pin sessions, workstreams and worktree groups from the list or an open session, with a Pinned section synced with the desktop (needs an updated desktop)
- Run sheet Overview: open the run sheet of a multi-session effort from the session menu and answer its questions
- New Session with Model picks the model first and makes it the current one; New Session uses the current model

### Changed
<!-- Changes to existing functionality go here -->
- A floating bottom bar replaces the Sessions / Files / Wiki / Team control and holds search
- The computer indicator, account menu and Settings moved to the drawer footer
- Each project reopens on its last chosen tab, and the app reopens the last project
- iPad and wide landscape open the project list in the sidebar and keep the open session
- Model and agent labels come from the paired desktop instead of a built-in list
- The session Live Activity shows running and recently finished sessions as well as waiting ones
- Session status colors match the desktop

### Fixed
<!-- Bug fixes go here -->
- Sync not reconnecting on first open after a background launch, and not retrying after unlock when that launch could not open the protected database
- Session sidebar hidden after turning an iPhone to landscape a second time; a phone already in that state needs the sidebar shown once
- Lock Screen session card cut off at the top when it had three rows
- "Transcript not synced" marks not updating when a project is added to or removed from mobile sync
- Codex questions appearing more than once in the transcript
- Dollar amounts in replies rendering as math (#1385)
- Pasted images missing from Gemini session transcripts
- Transcript position shifting when earlier messages change height

### Removed
<!-- Removed features go here -->

## [1.3.2] - 2026-12-05


### Changed
- Analytics go to UserCurrent instead of PostHog; PostHog is disabled
- Approval prompts describe what a shell command or sub-agent will do, with the description clamped to three lines (#1792)
- Child-session update cards are more compact and collapse their file lists (#2001)
- Diagnostics report includes Live Activity state

### Fixed
- Duplicate session fleet Live Activity cards stacking on the Lock Screen: the app ends duplicates and reports the token of a Live Activity started in the background
- Transcript jumping to the newest open question again each time it is shown, and losing its place at the end after a remount (#1867)
- Long lines overflowing created-file previews (#2032)
- Gemini sessions: questions, tool results, pending forms, and patch cards (only changed lines) now render in the transcript
- Phone sync keeps the text of a stopped OpenCode reply and no longer re-sends unchanged messages

## [1.3.1] - 2026-11-23


### Changed
- Session model labels recognize Fable 5.2, GPT-6.2 Sol and Astra
- Feature flags are no longer fetched at launch, since the app does not use them
- The transcript test screen is compiled only in Debug builds

### Fixed
- Transcript image viewer not zooming or panning when the image loaded before the viewer measured it (#1990)
- Transcript jumping back to an image after scrolling past it
- Transcript pulling the reader back to the bottom while a reply streams
- Transcript jumping after a native touch pan ends, and stale jumps firing after returning to the end of the transcript (#919)
- Codex generated images showing as base64 text instead of an image
- Opus 5.5 progress updates between tool calls missing from the transcript
- Question and form cards: an answer closing a different question, denied forms still showing as waiting, and interrupted or backgrounded questions no longer answerable
- Decision blocks in documents that allow a written answer not showing an Other choice
- Nested lists under numbered items losing their nesting when a document is saved
- A malformed session field hiding the session from the list
- Creating a session failing against desktops on the SQLite database
- New sessions sent to an offline computer record instead of the active desktop

## [1.3.0] - 2026-10-19


### Added
- Wiki tab for projects with a Local wiki: page tree by title and order, in-app links between pages, read-only typed fields and table rows, and editable page bodies that keep frontmatter byte for byte (requires an updated desktop syncing the project)
- Team tab (alpha) for team projects: hosts the web console's Wiki and Trackers in the app, signed in from the phone's account; console links from Mail, Messages, the transcript and `nimbalyst://console` open in the app
- Synced Markdown shows embedded `.html` diagrams live; project sync now carries `.html` files
- Copy diagnostics (versions and recent sync errors, no session content) from Settings, the "Couldn't load sessions" screen and the sync error banner
- Sessions from desktop projects not synced to mobile show "Transcript not synced" with where to turn it on, instead of "Thinking..."

### Changed
- Wide document tables scroll sideways with the first column pinned, and show rows as cards on phone-width screens
- Computer picker lists only computers seen in the last week and hides when there is one
- Phone transcript rows sync inline instead of in chunks; only bulky tool output is shortened for mobile sync
- Per-page sync logging quieted

### Fixed
- Long assistant replies and question forms disappearing from the transcript
- Images shown with `display_to_user` appearing broken in the transcript
- Session list failing with "Couldn't load sessions" on iPhones with an older system SQLite; a database read failure now shows an error instead of an empty list
- Opening a session failing with "bad response from the server" after the sign-in token expired during reconnect
- "Sign in again" banner taking minutes to appear when sign-in refresh keeps failing
- A "different sync key" notice that re-pairing could not clear
- A prompt sent from the desktop staying in the phone's input box
- Sessions that finished while the desktop was disconnected staying marked as running
- Removing a project's last slash command or action prompt on the desktop not removing it on the phone
- Swipe from the left edge of the session list not returning to the project list
- Hidden landscape sidebar on iPhone reappearing after rotation or relaunch

## [1.2.1] - 2026-10-07


### Added
- Live voice: reach and answer questions for sessions started on the desktop, choose audio input/output devices, and use computer inventory controls
- Orchestrators and their workers appear as nested session trees
- Session model shown in the session detail status bar
- Remote sandbox sessions run with the shared composer
- More compact session list and header

### Changed
- Computer switching moved to the status button
- Reconnecting is quiet, and the transcript reloads after the app returns from the background

### Fixed
- App hanging on the launch screen
- Sync failures are now visible, and newer local state is preserved
- Newly created and mobile-created sessions load without reopening; creation failures are reported
- Consumed prompts no longer reappear in the queue
- False prompt delivery warnings
- Session search and history sync restored
- Sessions refresh after returning from the background
- Session list stalls and flashing during updates; desktop sessions stay listed while reconnecting
- Duplicate and out-of-order session messages
- iPhone fleet Live Activity recovers after reconnecting and after a card ends
- Session sidebar stays visible after rotation
- Transcript scrolls to the first message
- "Sync interrupted" notice clears on reconnect
- Session errors dismiss safely
- Live voice context and session loading
- Personal sync keeps publishing past index rows written under another key
- Reduced database contention during session sync

### Removed
<!-- Removed features go here -->

## [1.2.0] - 2026-09-09


### Added
- A Live Activity on the Lock Screen and in the Dynamic Island shows what your session fleet is doing, ranks the sessions waiting on you, and opens one when you tap it; turn it off in Settings.
- Answer desktop action prompts (permission requests, plan approvals, questions) from the mobile composer.
- Create and follow Meta Agent sessions from iOS, with child sessions grouped under their parent.
- Sign in to multiple accounts, with team rooms, direct messages, and team notifications.
- Claude Opus 5, GPT-5.6, Gemini, Grok Build, and Cursor Agent.
- Mobile voice agent can open new sessions, manage existing sessions, and surface and answer a session's pending prompts
- Voice mode shows live tool-call activity while the agent works
- Memory recall and search results render as transcript cards
- Live tracker reference links in transcripts

### Changed
- The session list loads from a persistent cache and pages in older sessions, so it opens fast and stops reshuffling mid-turn.
- Start a voice session from a session list, and voice replies are terser.
- Voice mode is pausable and stoppable from the floating mic
- Unified iOS voice onto the gpt-realtime model
- Session transcript images are zoomable, uncropped, and copyable
- More file paths and links in transcripts are tappable

### Fixed
- Large projects load, and interrupted file syncs resume.
- Notifications reach the right phone and open the session they name.
- Sessions survive layout changes and no longer open on another session's transcript.
- Desktop screenshots render in the mobile transcript again.
- Pairing links open the in-app scanner, and false "re-pair required" warnings are gone.
- Sign-in failures are reported instead of failing silently.
- Sync resilience after network changes, sleep, token refresh, and account switching.
- Voice mode no longer interrupts itself when speakers are open
- Fixed garbled and clicking voice audio on iOS
- Fixed iOS audio after waking from sleep
- Voice agent language now stays pinned to the selected language
- Restored voice mode after OpenAI retired the Realtime Beta API
- Voice agent summarizes a session by id rather than its title
- Newly created docs and their transcript links now sync to mobile
- Self-heal a stale personal sync identity that blocked personal sync
- Preserve nimbalyst:// tracker reference URNs so links no longer render blank
- Stop syncing redundant Claude Code raw-log and system/init data to mobile transcripts

## [1.1.1] - 2026-06-03

Reliability and responsiveness improvements for following and controlling desktop AI sessions from iPhone and iPad.

### Added
- Structured agent prompts now render on iOS for richer review and approval flows

### Changed
- Session transcripts stay live and visible during active AI turns
- Session back navigation feels smoother and more reliable
- Switching back to a recent session now feels instant

### Fixed
- Later-turn Codex tool calls now render correctly in transcripts
- Codex app-server transport sessions now display messages correctly
- Session archive state now syncs correctly from desktop to iOS
- Duplicate session titles no longer appear after sync
- Broken desktop auth discovery now recovers cleanly instead of silently stalling mobile sync
- Git commit proposal cancellation now completes correctly from iOS
- Synced drafts no longer jumble the compose input while you type

## [1.1.0] - 2026-04-29

First public App Store release since 1.0. The 1.0.1 draft was never shipped; its changes are folded into 1.1.0.

### Added
- Real-time E2E encrypted personal document sync
- Bidirectional draft sync and queued prompts between desktop and iOS
- Hierarchical session navigation with worktree and workstream sync
- Cancel button for running AI sessions
- AI model picker on iOS for picking what model new sessions will use
- Slash command typeahead and image attachments in compose bar
- Push notifications, with permission prompt after pairing
- QR code deep-linking opens Nimbalyst when scanned with the Camera app
- Jump-to-prompt sheet, clickable links, and tap-to-copy code blocks in transcripts

### Changed
- Voice playback routed through VPIO bus 0 for proper echo cancellation
- iPad layout polish: Files tab in sidebar, denser session list, single-tap session creation

### Fixed
- Transcript blank screen from React hooks ordering violation in WKWebView
- Voice mode crash on audio capture start
- Background SQLite crash from full index sync on every reconnect
- Sync resilience after network change, sleep, JWT refresh, and org switching
- Draft text jumbling, character loss, and bounce-back during fast typing
- Sessions failing to reorder when viewed; read state now syncs both ways
- QR scanner reliability in release builds
