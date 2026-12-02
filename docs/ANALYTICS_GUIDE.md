# Analytics Guide for Nimbalyst

Desktop events pass through one Electron main-process router, `AnalyticsService`, regardless of where the event originates.

## Architecture Overview

- Main callers keep using `AnalyticsService.getInstance().sendEvent(name, properties)`.
- Renderer callers import `track` and `setTraits` from `renderer/analytics/track`. The preload forwards `analytics:track` and `analytics:set-traits` to main using fire-and-forget IPC.
- Runtime components use a host-injected `track` function from `analytics/analyticsHost`; desktop registers it during renderer startup. Other hosts can supply their own adapter.
- The router owns consent, environment suppression, install identity, session identity and super-properties. `PostHogSink` retains posthog-node and its separate session-start client. `UserCurrentSink` uses the statically imported, vendored `@usercurrent/sdk-electron` artifact with a disk queue under `userData/usercurrent`.

### Provider selection

`analyticsProvider` is `posthog`, `both`, or `usercurrent`. Development builds default to `both`; other builds ship with `posthog`. Advanced settings in Developer Mode exposes a local override stored in the main electron-store. Restart to apply it. Fleet defaults change with a release, not remote configuration.

Public UserCurrent production and development keys live in `main/services/analytics/userCurrentConstants.ts`. Empty keys disable that sink with one startup log. Provision those keys before measuring parity. Both providers use the existing `nimbalyst_<ulid>` install ID. The router translates `$set` and `$set_once` to UserCurrent traits, sending only values that changed since the last trait update this process, strips `email` from UserCurrent traits and event properties, and maps the main session ID to the SDK session field.

PostHog's server-side allow-list and sampling remain unchanged, including in `both` mode. UserCurrent receives every emitted event without that allow-list or sampling. Only the volume caps for `app_foregrounded` (30 minutes) and tracker `field_changed` (10 minutes per item) are PostHog-only. Database-error signature throttling, file-save incident deduplication and once-per-day `daily_active` remain shared.

## Critical Privacy Requirements

**IMPORTANT: All analytics must be anonymous.**

### Anonymity Rules

1. **Never override the distinctId**: The service generates a unique anonymous ID (`nimbalyst_${ulid()}`). Do not attempt to override this with usernames, emails, or other identifying information.

2. **No identifying information in event properties**: Event properties must not contain:
  - Usernames or email addresses
  - IP addresses (PostHog privacy mode handles this)
  - File paths that could reveal user identity
  - API keys or tokens
  - Any personally identifiable information (PII)

3. **Consent applies to every usage event**, including session start. Environment suppression also blocks analytics in test launches. Opt-out updates both sinks; UserCurrent discards queued usage and retains its withdrawal marker.

### Dev User Tracking

Users are automatically marked with the `is_dev_user` person property if they have ever used a non-official build. This includes:
- Development builds (`pnpm run dev`)
- Local builds (`pnpm run build:mac:local`)
- Any build not created by the official GitHub release workflow

**Key characteristics:**
- The `is_dev_user` property is set using PostHog's `$set_once`, meaning once a user is marked as a dev user, they remain marked forever
- This allows you to filter out dev users in PostHog queries while still collecting their analytics
- Official GitHub release builds have `OFFICIAL_BUILD=true` environment variable set by the CI/CD workflow
- Every event carries main-owned `nimbalyst_version`, `release_channel`, `build_type` and `is_dev_user` super-properties

**Filtering dev users in PostHog:**
```
# Exclude dev users from your insights
WHERE is_dev_user != true

# Or only show dev users
WHERE is_dev_user = true
```

### Good vs Bad Event Properties

**Good (anonymous):**
```typescript
analyticsService.sendEvent('file_opened', {
  fileType: 'markdown',
  sizeCategory: 'medium',  // e.g., small/medium/large buckets
  hasImages: true,
});
```

**Bad (contains PII or customer secrets):**
```typescript
// DO NOT DO THIS
analyticsService.sendEvent('file_opened', {
  filePath: '/Users/john.smith/Documents/secret.md',  // Contains username and FS path
  fileName: 'client-contract.md',  // Could be sensitive
  userEmail: 'user@example.com',  // PII
});

// AND NEVER DO THIS!!
analyticsSession.sendEvent('ai_create_session', {
	provider: 'claude',
	apiKey: config.apiKey, // NEVER PUT SECRET VALUES IN EVENT PAYLOADS!
});
```

## Using the Analytics Service to capture events

### In the Electon Main process, use the singleton analytics service

The `AnalyticsService` is a singleton initialized at application startup:

```typescript
import { AnalyticsService } from './services/analytics/AnalyticsService';

const analyticsService = AnalyticsService.getInstance();
```

### Sending Events

Use the `sendEvent` method to track user actions:

```typescript
analyticsService.sendEvent('event_name', {
  property1: 'value1',
  property2: 123,
});
```

Events are sent only when the main consent gate allows them. Do not write `analyticsEnabled` directly; both the settings UI and MCP toggle use `applyAnalyticsEnabled` to persist consent and notify the selected sinks.

### Renderer events and traits

```typescript
import { track, setTraits } from './analytics/track';

track('button_clicked', { buttonType: 'primary', location: 'toolbar' });
setTraits({ developer_mode: true });
```

There is no browser PostHog SDK, provider, per-window identity or renderer consent mirror. Every window shares main's consent gate and sender. Keep the typed Teams and send-wall wrappers for schema validation; their adapters forward to this same seam.

### How to add an event

1. Emit through main `sendEvent`, renderer `track`, or the appropriate typed wrapper. Use categorical properties without paths, emails or identifiers.
2. Document the event in `POSTHOG_EVENTS.md`.
3. Classify the name in `posthogIngestAllowList.ts` and arrange any intended PostHog ingestion change on the server. Run `pnpm check:analytics-allowlist`; it scans the `track(` seam too. UserCurrent does not use this list.
4. Keep shared runaway guards. Apply a volume-only cap to the PostHog path without dropping the corresponding UserCurrent event.

### Event Naming Conventions

Follow these conventions for consistency:

- Use **snake\_case** for event names: `file_opened`, `window_closed`, `ai_chat_started`
- Use **noun\_verb** pattern: `file_opened`, `tab_switched`, `project_created`
- Group related events with prefixes:
  - `file_*`: File operations (`file_opened`, `file_created`, `file_deleted`)
  - `window_*`: Window management (`window_opened`, `window_closed`, `window_resized`)
  - `ai_*`: AI features (`ai_chat_started`, `ai_message_sent`, `ai_diff_applied`)
  - `project_*`: Project operations (`project_opened`, `project_created`)

### Property Guidelines

Properties should be:
- **Categorical**: Use buckets instead of exact values (`sizeCategory: 'large'` not `fileSize: 15234567`)
- **Enums**: Predefined sets of values (`theme: 'dark'`, `provider: 'claude'`)
- **Safe: **property values should NEVER contain secret values such as API keys or environment variables.

### Session Tracking

Main generates a UUIDv7 session ID on first activity and rotates it after 30 minutes without an emitted event. Every renderer window reports its load over IPC; PostHog receives one session-start event per load and again on idle rotation. All windows and both sinks share it. PostHog receives `$session_id`; UserCurrent receives its native session ID. Callers do not set or synchronize session IDs.

## Opt-In and Opt-Out

### User Consent

Users control analytics through application settings. The service respects their choice:

```typescript
// User opts in
await analyticsService.optIn();

// User opts out
await analyticsService.optOut();
```

When opting out, the service:
1. Sends a final `analytics_opt_out` event
2. Calls the opt-out functions on both the main and renderer services' posthog clients.
3. Updates settings to disable analytics

**Retention Ping**: Even after opt-out, a single `nimbalyst_session_start` event is sent on each application start via the `sessionTracker` PostHog instance (which is force-opted-in). This allows counting unique installations without tracking individual behavior. The `sessionTracker` client must never be modified to send normal events because it ignores the user's tracking preferences.

### Checking Analytics Status

Before sending events, you can check if analytics are enabled:

```typescript
if (analyticsService.allowedToSendAnalytics()) {
  // Send event
}
```

However, `sendEvent` already includes this check, so you typically don't need to check manually.

## Common Use Cases

### Tracking Feature Usage

```typescript
// User enables AI chat
analyticsService.sendEvent('ai_chat_enabled', {
  provider: 'claude',  // No API keys!
});

// User applies diff
analyticsService.sendEvent('ai_diff_applied', {
  acceptedAll: true,
});
```

### Tracking File Operations

```typescript
// File opened
analyticsService.sendEvent('file_opened', {
  sizeCategory: getSizeCategory(fileSize),    // 'small', 'medium', 'large'
});

// File created
analyticsService.sendEvent('file_created', {
  fileType: 'markdown',
});
```

### Tracking Window Events

```typescript
// Window opened
analyticsService.sendEvent('window_opened', {
  windowType: 'editor',
  isFirstWindow: BrowserWindow.getAllWindows().length === 1,
});

// Window closed
analyticsService.sendEvent('window_closed', {
  windowType: 'session_manager',
  openWindowCount: BrowserWindow.getAllWindows().length - 1,
});
```

### Setting Person Properties

Use `posthog.people.set()` to attach properties to a user's profile. These persist across sessions and can be used for segmentation.

```typescript
// In renderer process
const posthog = usePostHog();

// Set person properties (these persist to user profile)
posthog?.people.set({
  developer_mode: true,
  user_role: 'Software Developer',
});
```

**Guidelines for person properties:**

1. **Use for user-level attributes**: Things that describe the user, not individual actions
2. **Document in POSTHOG_EVENTS.md**: Add new properties to the "Person Properties" table
3. **Prefer set over set_once**: Use `$set_once` only for properties that should never change (like `is_dev_user`)
4. **Keep values categorical**: Use strings or booleans, not raw numbers

### Submitting Survey Responses

For API-type surveys (programmatic submission), use the `survey sent` event:

```typescript
track('survey sent', {
  $survey_id: 'your-survey-id',
  $survey_name: 'Survey Name',
  $survey_response: 'Answer to first question',
  $survey_response_1: 'Answer to second question',  // 0-indexed after first
});
```

### Tracking Known Errors

Use the `known_error` event to track recognized error conditions that we want to monitor. This provides a single event type for all known errors, with an `errorId` property to distinguish between them.

```typescript
// Track a known error condition
analyticsService.sendEvent('known_error', {
  errorId: 'pglite_wasm_runtime_crash',  // Unique identifier for this error type
  context: 'database_initialization',     // Where the error occurred
  errorCategory: 'availability',          // Fixed enum, never raw text
  errorCode: 'wasm_runtime_crash',        // Fixed enum, never raw text
});
```

**Guidelines for known errors:**

1. **Use a unique `errorId`**: Choose a descriptive snake_case identifier (e.g., `pglite_wasm_runtime_crash`)
2. **Include `context`**: Describe where in the application the error occurred
3. **Never include raw error text**: Truncation does not make paths, usernames, document names, or secrets anonymous. Map errors to fixed categories/codes and keep detailed text in local logs only
4. **Document in POSTHOG_EVENTS.md**: Add new error IDs to the "Known Error IDs" table
5. **Don't include file paths**: Error messages commonly contain paths, so omit them from analytics entirely

## Lifecycle Management

The service is initialized automatically when the main process starts and shut down when the application quits:

```typescript
// During app startup (already done in main/index.ts)
analyticsService.init();

// During app quit (already done in main/index.ts)
await analyticsService.destroy();
```

Normal quit, restart and update-install await sink shutdown with a five-second bound, inside the normal 15-second force-quit budget. A rejected or timed-out analytics flush does not stop update installation. UserCurrent attempts delivery and retains pending events on disk if the network is unavailable.

## Logging

Initialization and shutdown failures use the analytics logger. Event payload logging is disabled; do not log private properties while diagnosing delivery.

## Nimbalyst Teams Analytics

Teams and collaboration events use a stricter shared contract than the general analytics examples above:

- Event schemas, enums, privacy validation, bucket helpers, and error categorization live in `packages/electron/src/shared/analytics/teamAnalytics.ts`.
- Renderer code emits through `trackTeamAnalyticsEvent` or `captureTeamAnalyticsEvent` in `packages/electron/src/renderer/utils/teamAnalytics.ts`.
- Main-process code emits through `sendTeamAnalyticsEvent` in `packages/electron/src/main/services/analytics/TeamAnalytics.ts`.
- Runtime sync packages expose product-neutral callbacks and state only; they do not import PostHog.

The adapters fail closed. An unknown event property, a value outside an allowlisted enum, a raw path/URL/email shape, or an unsafe high-cardinality category is rejected locally and is not sent.

### Outcome timing and deduplication

Emit product events only after the authoritative client operation succeeds. Do not emit from the initiating button click, optimistic state, individual Yjs updates, awareness messages, WebSocket messages, or polling loops.

Connection telemetry represents one coalesced attempt. `connecting`, `syncing`, and repeated identical statuses are intermediate states; one `collab_sync_attempt_completed` event is emitted only when that attempt reaches `success`, `offline_ready`, or `failed`. Outbox events are emitted only for a replay cycle that had pending work.

`collab_document_first_edited` is once per document open/attachment lifecycle. An explicit shared-document open may emit `collab_document_opened`; automatic `restart_restore` opens are excluded from the `has_opened_shared_document` person property and primary retention queries.

### Volume discipline

Several authoritative seams are reached by a debounced autosave or a retrying transport, not by a discrete user action. Instrumenting them naively produces one event per typing pause and makes both the metric and the bill unusable. Before adding a Teams event, ask what drives the seam:

- **Discrete user decision** (create, status change, assign, comment, delete, invite, share) — emit every time.
- **Debounced autosave** (tracker field saves, tracker body saves) — either do not instrument it, or route it through `AnalyticsEmissionThrottle` (`packages/electron/src/shared/analytics/analyticsThrottle.ts`). The tracker path does this in `trackerMutationAnalytics.ts`: `field_changed` collapses to one event per item per 10 minutes for PostHog only; UserCurrent receives each mutation and body content saves are not instrumented at all.
- **Transport lifecycle** (connection attempts, outbox cycles) — cap per resource. `CollaborationHealthAttemptTracker` reports at most one attempt per resource per 60 seconds.

Apply a cap to **every outcome equally**. Throttling successes but not failures silently biases the failure-rate alerts upward. `docs/POSTHOG_EVENTS.md` records the caps currently in force; keep it in sync when you change one.

### Activation and retention

A user is Teams-activated after a meaningful collaboration outcome:

- a shared document is created or shared;
- an explicitly opened shared document receives its first local edit; or
- a tracker item with `collaborationScope=shared` is created or mutated.

Organization creation, invitation acceptance, and project attachment are setup stages, not terminal activation. Primary retention uses `collab_document_first_edited` and `tracker_item_mutated` filtered to shared scope. See `docs/TEAMS_ANALYTICS.md` for the reproducible dashboard and alert definitions.

### Teams privacy rules

Never send organization/project/document/folder/member/account/room identifiers, names, emails, titles, filenames, paths, git remotes, deep-link payloads, raw errors, URLs, tokens, content, sync payloads, or exact counts/durations/retries when the shared contract defines a bucket. Do not use PostHog Groups keyed by customer or collaboration entity.

## Best Practices

1. **Think in aggregates**: Instead of tracking exact values, use buckets and categories. Exact values have almost no queryable utility in posthog.
2. **Prefix related events**: Keep event names organized with consistent prefixes
3. **Document your events**: Add comments explaining what each event tracks and why
4. **Test with opt-out**: Ensure your code works correctly when analytics are disabled
5. **Review properties**: Before shipping, review all event properties to ensure no PII is included

## Examples of Good Analytics

### Feature Adoption

```typescript
// Track which AI providers are being used
analyticsService.sendEvent('ai_provider_configured', {
  provider: 'claude',  // or 'openai', 'lmstudio', 'claude-code'
  modelCount: 3,       // How many models selected
});
```

### Performance Monitoring

```typescript
// Track editor load time (bucketed)
const loadTime = Date.now() - startTime;
analyticsService.sendEvent('editor_loaded', {
  loadTimeCategory: getLoadTimeCategory(loadTime),  // 'fast', 'medium', 'slow'
  documentSize: getSizeCategory(documentLength),
});
```

### User Journey

```typescript
// Track onboarding completion
analyticsService.sendEvent('onboarding_completed', {
  stepsCompleted: 5,
  timeSpentCategory: 'medium',  // 'quick', 'medium', 'thorough'
});
```

## Security Considerations

- **Privacy**: These tracking clients are pre-configured for anonymity--do not attempt to override these configuration values. Never attempt to override the distinctID used to send events.
- **Minimal data**: Only send the minimum data needed to understand feature usage
- **No sensitive content**: Never include document content, file names, or file paths in events
- **User control**: Always respect the user's opt-out choice
- **Consent**: Opted-out installs emit no usage events

## Debugging

To verify analytics are working:

1. Check the logs in Console.app or `~/Library/Application Support/@nimbalyst/electron/logs/`
2. Look for log entries from the analytics logger
3. Verify events appear in the PostHog dashboard (for team members with access)
4. Test both opted-in and opted-out scenarios

## Client-Side Analytics (Renderer Process)

## Summary

The analytics service provides anonymous usage tracking that respects user privacy. Remember:

- All tracking is anonymous—never include PII
- Opted-out users send no usage events
- Use categorical properties instead of exact values
- Follow naming conventions for consistency
- Renderer events use `track()` over IPC
- Server-side events use `AnalyticsService.getInstance().sendEvent()`

Following these guidelines ensures we can understand how users interact with Nimbalyst while maintaining their privacy and trust.
