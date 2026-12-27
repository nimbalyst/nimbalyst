---
description: Prepare and execute an iOS release of the version already in Info.plist
---
Takes no arguments. The version being released is whatever `CFBundleShortVersionString` already holds in `packages/ios/NimbalystApp/Sources/Info.plist`. After a release is accepted in the App Store the user moves the plist to the next expected version by hand, which is what TestFlight builds carry until it ships. Do NOT bump or ask for patch/minor/major; the script only increments the build number.

Prepare an iOS release following this workflow:

Before running the release script, reconcile the iOS release's notable Added/Changed/Removed capabilities against `docs/FEATURE_INVENTORY.md`, including the Mobile (iOS) and shared feature sections. Follow the root `CLAUDE.md` feature-inventory rule: preserve platform limitations, verify unclear scope against current code, and report the updated sections or a short "No inventory impact" reason. Keep desktop-only and unfinished mobile features out of iOS capability claims.

## iOS RELEASE WORKFLOW

1. **Get commits since last iOS release**:
  - Find the last iOS git tag: `git tag --list 'ios/*' --sort=-v:refname | head -1`
  - If no iOS tags exist, note this is the first tracked iOS release and use a reasonable cutoff (e.g., last 30 commits touching iOS paths)
  - Get commits since that tag touching iOS-relevant paths:
    ```
    git log [last-ios-tag]..HEAD --oneline -- packages/ios/ packages/runtime/
    ```
  - Also check for root-level changes that affect iOS (package.json dependency changes, etc.)

2. **Generate release notes**:
  - Create TWO versions of release notes:

   **A. Developer Changelog (for IOS_CHANGELOG.md)**:
  - Include all meaningful iOS changes (features, fixes, improvements, refactors)
  - Can include internal changes (Swift refactoring, build config, dependency updates)
  - Technical language is fine
  - Categorize using: Added, Changed, Fixed, Removed

   **B. App Store "What's New" text**:
  - ONLY user-facing changes that affect the iOS app experience
  - Write in marketing/user-friendly language
  - Each bullet should answer "what can I now do?" or "what problem is fixed?"
  - Filter out ALL internal details:
    - NO code quality changes (Swift refactoring, type improvements)
    - NO internal architecture changes
    - NO performance optimizations unless user-perceptible
    - NO developer tooling changes
  - Keep it concise -- App Store allows ~4000 chars but shorter is better
  - Use present tense
  - No category headers -- just a clean bulleted list

3. **Update IOS_CHANGELOG.md**:
  - Add DEVELOPER CHANGELOG notes to the `[Unreleased]` section in `IOS_CHANGELOG.md` (repository root)
  - Use the standard format with ### headings for each category
  - Only include categories that have changes

4. **Show BOTH versions to user**:
  - Display the developer changelog (what will go in IOS_CHANGELOG.md)
  - Display the App Store "What's New" text separately
  - Show the version in Info.plist that will be released and the build number it will move to
  - Ask for approval before proceeding

5. **Execute iOS release** (after user approval):
  - Run `./scripts/ios-release.sh`
  - The script will:
    - Keep the version in Info.plist as is (CFBundleShortVersionString)
    - Increment build number in Info.plist (CFBundleVersion)
    - Move [Unreleased] notes to a new versioned section in IOS_CHANGELOG.md
    - Create commit with release notes
    - Create annotated git tag `ios/v[VERSION]` with release notes

6. **Show next steps**:
  - Push main and tag: `git push origin main && git push origin ios/v[VERSION]`
  - Upload to TestFlight from a clean worktree of the release commit with `pnpm install` done: `SOURCE_DIR=/path/to/worktree ./scripts/ios-testflight-upload.sh`. It archives, checks that `PlugIns/NimbalystWidgets.appex` is embedded with a matching version, and uploads. The user approves the App Store Connect key in keywicket's window, so allow the command at least 10 minutes.
  - If the key is not available, archive in Xcode (Product > Archive, NimbalystApp scheme) and use Distribute App in the Organizer
  - Copy the App Store "What's New" text into the version description

  The first archive after the widget extension was added will prompt to create an App ID for `com.nimbalyst.app.widgets`; accept it. The release script keeps the widget's `Info.plist` version in step with the app's, which App Store Connect requires.

7. **Done**: Show the App Store "What's New" text for easy copy-paste into App Store Connect.


Example IOS_CHANGELOG.md format:
```markdown
## [Unreleased]

### Added
- Hierarchical session navigation with worktree sync

### Fixed
- Fixed transcript blank screen on session load

## [1.0.1] - 2026-03-01
...
```
