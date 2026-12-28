import Foundation

// MARK: - Server -> Client Messages

/// Top-level server message envelope.
struct ServerMessage: Codable {
    let type: String
}

/// Full index sync response from the server.
struct IndexSyncResponse: Codable, @unchecked Sendable {
    let type: String
    let sessions: [ServerSessionEntry]
    let projects: [ServerProjectEntry]
    /// Total session count from server COUNT(*) - used to detect truncation
    let totalSessionCount: Int?
    /// Echo of the `since` value from the request. Present only for incremental responses.
    let since: Int?
}


struct PendingExecution: Codable {
    let messageId: String
    let sentAt: Int
    let sentBy: String
}

struct EncryptedQueuedPrompt: Codable {
    let id: String
    let encryptedPrompt: String
    let iv: String
    let timestamp: Int
    let source: String?
    /// Encrypted image attachments (each independently encrypted).
    var encryptedAttachments: [WireEncryptedAttachment]?
    /// Turn options the sender pinned for this prompt (mode, model, effort).
    /// Declared last so the memberwise initializer keeps its existing shape.
    var options: RemoteTurnOptions?
}

/// Per-turn options carried alongside a queued prompt.
///
/// Mirrors `RemoteTurnOptions` in `packages/runtime/src/sync/types.ts`. Every
/// field is optional there, and a shipped phone must keep decoding a prompt from
/// a desktop that pins none of them.
struct RemoteTurnOptions: Codable {
    /// "agent" or "planning".
    let mode: String?
    let model: String?
    /// Reasoning effort label; a free-form string so a new level from a newer
    /// desktop still decodes.
    let effortLevel: String?
}

/// An encrypted image attachment on the wire. Desktop decrypts and writes to temp file.
public struct WireEncryptedAttachment: Codable {
    public let id: String
    public let filename: String
    public let mimeType: String
    /// Base64 AES-GCM ciphertext of the image data or text.
    public let encryptedData: String
    /// Base64 IV for decryption.
    public let iv: String
    /// Original size in bytes (before encryption).
    public let size: Int
    public let width: Int?
    public let height: Int?
    /// "deflate" when the plaintext bytes are raw DEFLATE. Absent otherwise.
    public let compression: String?
}

struct ContextInfo: Codable {
    let tokens: Int
    let contextWindow: Int
}

/// Decrypted client metadata blob - opaque to server, only clients read it.
/// Add new display-only fields here without touching the server.
struct ClientMetadata: Codable {
    let currentContext: ContextInfo?
    let hasPendingPrompt: Bool?
    /// Kanban phase: backlog, planning, implementing, validating, complete
    let phase: String?
    /// Arbitrary tags for categorization
    let tags: [String]?
    /// Draft input text (unsent message) for cross-device sync
    let draftInput: String?
    /// Epoch ms when draftInput was last updated by the sending device
    let draftUpdatedAt: Int?
    /// Whether the session has been given a real title, as opposed to still
    /// carrying its placeholder one.
    var hasBeenNamed: Bool?
    /// The desktop lists the session but withholds its transcript because its
    /// project is not enabled for sync. Absent means false.
    var transcriptSyncDisabled: Bool?
}

/// A project entry as received from the server (encrypted fields).
struct ServerProjectEntry: Codable {
    let encryptedProjectId: String
    let projectIdIv: String
    let encryptedName: String?
    let nameIv: String?
    let encryptedPath: String?
    let pathIv: String?
    let sessionCount: Int?
    let lastActivityAt: Int?
    let syncEnabled: Bool?
    /// Encrypted project config blob (commands, settings, etc.)
    let encryptedConfig: String?
    /// IV for config decryption
    let configIv: String?
    /// SHA-256 hash of the git remote URL, used for ProjectSyncRoom routing
    let gitRemoteHash: String?
}

/// Decrypted project config containing commands and future project-level settings.
struct ProjectConfig: Codable {
    let commands: [SyncedSlashCommand]
    let lastCommandsUpdate: Int
    /// Absent on desktops that predate action sync.
    let actions: [SyncedActionPrompt]?
    let lastActionsUpdate: Int?
    /// Carried in the blob by the desktop; the phone reads it from the plaintext entry field instead.
    let gitRemoteHash: String?
    /// Absent when the project has no Local wiki or the desktop predates wiki sync.
    let localWiki: LocalWikiConfig?
}

/// Where the project's Local wiki lives, relative to the project root, and
/// the wiki's type definitions (their YAML does not sync as files).
struct LocalWikiConfig: Codable {
    let folder: String
    let types: [SyncedWikiType]?
}

/// A wiki type definition from the desktop (`.nimbalyst/trackers/<type>.yaml`
/// with `storage:`), as `loadTypeDefs` in `packages/local-wiki` reads it.
public struct SyncedWikiType: Codable, Hashable, Sendable {
    public let typeId: String
    public let displayName: String
    public let displayNamePlural: String
    /// "pages" or "table".
    public let storage: String
    /// Field holding the item title.
    public let titleField: String
    public let fields: [SyncedWikiField]
}

public struct SyncedWikiField: Codable, Hashable, Sendable {
    public let name: String
    /// Tracker field type: string, text, number, select, multiselect, relationship, ...
    public let type: String
    public let itemType: String?
    public let multiValue: Bool?
}

/// The parts of the project config blob that get stored on `Project`.
///
/// Each is nil when the blob carried nothing for it, which is distinct from an
/// empty list only in that we avoid writing "[]" over a column needlessly.
struct DecodedProjectConfig {
    let commandsJson: String?
    let actionsJson: String?
    let localWikiFolder: String?
    /// Raw JSON text of `localWiki.types`; nil without a wiki or without types.
    let localWikiTypesJSON: String?

    static let empty = DecodedProjectConfig(commandsJson: nil, actionsJson: nil, localWikiFolder: nil, localWikiTypesJSON: nil)
}

/// `localWiki.types` re-serialized from the raw blob rather than from
/// `SyncedWikiType`, so a field a newer desktop adds survives to the reader.
private func rawLocalWikiTypes(_ configData: Data) -> String? {
    guard let root = try? JSONSerialization.jsonObject(with: configData) as? [String: Any],
          let wiki = root["localWiki"] as? [String: Any],
          let types = wiki["types"] as? [Any],
          let data = try? JSONSerialization.data(withJSONObject: types, options: [.sortedKeys]) else {
        return nil
    }
    return String(data: data, encoding: .utf8)
}

/// Accept a wiki folder only if it is a relative path inside the project.
///
/// The desktop sends `/`-separated paths with no trailing slash; anything
/// absolute or climbing out with `..` is dropped rather than trusted, since
/// views join it onto synced document paths.
func normalizeLocalWikiFolder(_ raw: String?) -> String? {
    guard var folder = raw?.trimmingCharacters(in: .whitespaces) else { return nil }
    while folder.hasSuffix("/") { folder.removeLast() }
    guard !folder.isEmpty, !folder.hasPrefix("/") else { return nil }
    let segments = folder.split(separator: "/", omittingEmptySubsequences: false)
    guard !segments.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) else { return nil }
    return folder
}

/// Project a decrypted project-config JSON string onto the columns `Project`
/// stores.
///
/// Free function rather than inline at the call sites because the blob is
/// decoded in two places (index sync response and project broadcast) that must
/// not drift, and because this way it is testable without crypto or a socket.
func decodeProjectConfig(fromJson configJson: String) -> DecodedProjectConfig {
    guard let configData = configJson.data(using: .utf8),
          let config = try? JSONDecoder().decode(ProjectConfig.self, from: configData) else {
        return .empty
    }

    var commandsJson: String? = nil
    if let encoded = try? JSONEncoder().encode(config.commands),
       let jsonStr = String(data: encoded, encoding: .utf8) {
        commandsJson = jsonStr
    }

    var actionsJson: String? = nil
    if let actions = config.actions,
       !actions.isEmpty,
       let encoded = try? JSONEncoder().encode(actions),
       let jsonStr = String(data: encoded, encoding: .utf8) {
        actionsJson = jsonStr
    }

    let localWikiFolder = normalizeLocalWikiFolder(config.localWiki?.folder)
    return DecodedProjectConfig(
        commandsJson: commandsJson,
        actionsJson: actionsJson,
        localWikiFolder: localWikiFolder,
        localWikiTypesJSON: localWikiFolder == nil ? nil : rawLocalWikiTypes(configData)
    )
}

/// Lightweight slash command manifest synced from desktop.
public struct SyncedSlashCommand: Codable, Identifiable {
    public let name: String
    public let description: String?
    public let source: String  // "builtin" | "project" | "user" | "plugin"
    public var id: String { name }
}

/// An action prompt from the desktop workspace's ai-actions.md.
///
/// Unlike `SyncedSlashCommand` this carries the prompt `body`: the desktop
/// pastes it into its composer for the user to edit before sending, and the
/// phone cannot reproduce that from a name alone.
///
/// Every field past `body` is optional because same-session actions -- the
/// common case -- send none of them, and because older desktops send a subset.
public struct SyncedActionPrompt: Codable, Identifiable {
    /// kebab-case slug of the heading; stable across edits to the body.
    public let id: String
    public let label: String
    public let body: String
    /// Set when the desktop cut the body to fit the payload budget.
    public let truncated: Bool?
    /// "new-session" for launcher actions; absent for same-session actions.
    public let launch: String?
    /// provider:variant the action pins, when it declares one.
    public let model: String?
    public let autoSubmit: Bool?
    public let worktree: Bool?

    public init(
        id: String,
        label: String,
        body: String,
        truncated: Bool? = nil,
        launch: String? = nil,
        model: String? = nil,
        autoSubmit: Bool? = nil,
        worktree: Bool? = nil
    ) {
        self.id = id
        self.label = label
        self.body = body
        self.truncated = truncated
        self.launch = launch
        self.model = model
        self.autoSubmit = autoSubmit
        self.worktree = worktree
    }

    /// Whether picking this action should open a new session rather than
    /// prefill the current composer.
    public var launchesNewSession: Bool { launch == "new-session" }

    /// Worktree launches need a worktree created first, which the phone cannot
    /// drive yet. Such actions are shown but not offered as launchers.
    public var isSupportedOnMobile: Bool { !(worktree ?? false) }
}

/// Session broadcast from index room.
struct IndexBroadcast: Codable {
    let type: String
    let session: ServerSessionEntry
    let fromConnectionId: String?
}

/// Session deletion broadcast.
struct IndexDeleteBroadcast: Codable {
    let type: String
    let sessionId: String
    let fromConnectionId: String?
}

/// New project broadcast.
struct ProjectBroadcast: Codable {
    let type: String
    let project: ServerProjectEntry
    let fromConnectionId: String?
}

/// Device info for presence.
public struct DeviceInfo: Codable {
    /// Personal inventory visibility; does not affect execution ownership.
    public var inventoryHidden: Bool?
    public let deviceId: String
    public let name: String
    // Intentionally a String rather than a closed enum so shipped clients keep
    // decoding device lists when newer hosts add a type such as "headless".
    public let type: String
    public let platform: String
    public let appVersion: String?
    public let connectedAt: Int
    public let lastActiveAt: Int
    public let isFocused: Bool?
    public let status: String?    // "active" | "idle" | "away"
    /// Set by the server, never by a client, so it stays absent on the announce
    /// this device sends. `var` keeps the memberwise initializer's existing shape.
    public var isOnline: Bool?
    /// Epoch ms the server last saw this device; server-set, same as above.
    public var lastSeenAt: Int?
}

/// The room's current device roster.
struct DevicesListMessage: Codable {
    let type: String
    let devices: [DeviceInfo]
}

struct DeviceJoinedMessage: Codable {
    let type: String
    let device: DeviceInfo
}

struct DeviceLeftMessage: Codable {
    let type: String
    let deviceId: String
}

/// Create session response.
struct CreateSessionResponseBroadcast: Codable {
    let type: String
    let response: CreateSessionResponse
    let fromConnectionId: String?
}

/// The desktop-to-server leg of the same answer, before the server fans it out.
///
/// Declared for the fixture contract: the phone never sends one, but an envelope
/// with no Swift type is an envelope whose shape nothing checks.
struct CreateSessionResponseMessage: Codable {
    var type: String = "createSessionResponse"
    let response: CreateSessionResponse
}

/// The server's fan-out of a phone's session request to the desktops.
struct CreateSessionRequestBroadcast: Codable {
    let type: String
    let request: EncryptedCreateSessionRequest
    let targetDeviceId: String?
    let fromConnectionId: String?
}

struct CreateSessionResponse: Codable {
    let requestId: String
    let success: Bool
    let sessionId: String?
    let error: String?
}

/// Server error message.
struct ServerError: Codable {
    let type: String
    let code: String
    let message: String
    /// Echoed back when the failure answers a specific request.
    let requestId: String?
}

/// Voice-tool response broadcast (desktop -> mobile) for a proxied voice tool.
struct VoiceToolResponseBroadcast: Codable {
    let type: String
    let response: EncryptedVoiceToolResponse
    let fromConnectionId: String?
}

/// The desktop-to-server leg of the voice-tool answer.
struct VoiceToolResponseMessage: Codable {
    var type: String = "voiceToolResponse"
    let response: EncryptedVoiceToolResponse
}

/// The server's fan-out of a phone's voice-tool request to the desktops.
struct VoiceToolRequestBroadcast: Codable {
    let type: String
    let request: EncryptedVoiceToolRequest
    let fromConnectionId: String?
}

/// Encrypted voice-tool response payload (result/error carry project knowledge).
struct EncryptedVoiceToolResponse: Codable {
    let requestId: String
    let success: Bool
    let encryptedResult: String?
    let resultIv: String?
    let encryptedError: String?
    let errorIv: String?
}

/// Encrypted settings payload from desktop (e.g., API keys, voice mode config).
struct EncryptedSettingsPayload: Codable {
    let encryptedSettings: String
    let settingsIv: String
    let deviceId: String
    let timestamp: Int
    let version: Int
}

/// The desktop-to-server leg of a settings publish.
struct SettingsSyncMessage: Codable {
    var type: String = "settingsSync"
    let settings: EncryptedSettingsPayload
}

/// Settings sync broadcast from server (desktop -> mobile).
struct SettingsSyncBroadcast: Codable {
    let type: String
    let settings: EncryptedSettingsPayload
    let fromConnectionId: String?
}

/// The desktop-to-server leg of live context usage. iOS never sends it; the
/// mirror exists so the wire fixture pins its shape.
struct SessionContextUpdateMessage: Codable {
    var type: String = "sessionContextUpdate"
    let update: LiveSessionContext
}

/// Live context-window usage relayed by the server (desktop -> mobile) and
/// never stored. The index row still carries the turn-boundary value.
struct SessionContextBroadcast: Codable {
    let type: String
    let update: LiveSessionContext
    let fromConnectionId: String?
}

/// `encryptedContext` decrypts to client-metadata JSON holding only
/// `currentContext`, so it decodes as `ClientMetadata`.
struct LiveSessionContext: Codable {
    let sessionId: String
    let encryptedContext: String
    let contextIv: String
    /// Epoch ms on the sending desktop; orders frames per session.
    let at: Int
}

/// Decrypted settings received from desktop.
public struct SyncedSettings: Codable {
    public let openaiApiKey: String?
    public let voiceMode: SyncedVoiceModeSettings?
    public let availableModels: [SyncedAvailableModel]?
    public let defaultModel: String?
    /// Whether the desktop "meta-agent" alpha feature is enabled (gates the mobile Meta Agent UI).
    public let metaAgentEnabled: Bool?
    /// Desktop's preferred agent language. The voice agent pins its spoken
    /// language to this so it never starts up in a different language than the
    /// desktop is configured for. Nil/empty means no preference -> English.
    public let preferredAgentLanguage: String?
    /// Provider labels, picker grouping and badge accent, owned by the desktop
    /// so a new provider or relabel needs no app release. Absent from older desktops.
    public var providers: [SyncedProviderInfo]? = nil
    /// Model id ("provider:model") to short label, for models a session may use
    /// that are not in `availableModels` (hidden or pinned older versions).
    public var modelLabels: [String: String]? = nil
    public let version: Int
}

/// Voice mode settings synced from desktop.
public struct SyncedVoiceModeSettings: Codable {
    public var engine: String? = nil
    public var liveVoice: String? = nil
    public var liveControllerModel: String? = nil
    public let voice: String?
    public let submitDelayMs: Int?
}

/// An AI model available on the desktop, synced to mobile for the model picker.
public struct SyncedAvailableModel: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let provider: String
    /// Badge label such as "Opus 5.5". Absent from older desktops.
    public var shortName: String? = nil

    public init(id: String, name: String, provider: String, shortName: String? = nil) {
        self.id = id
        self.name = name
        self.provider = provider
        self.shortName = shortName
    }
}

/// A provider as the desktop labels and groups it.
public struct SyncedProviderInfo: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let kind: Kind
    public var accent: Accent? = nil

    public init(id: String, label: String, kind: Kind, accent: Accent? = nil) {
        self.id = id
        self.label = label
        self.kind = kind
        self.accent = accent
    }

    /// Open string set: a value a newer desktop adds still decodes and
    /// round-trips; the app treats anything but `agent` as chat.
    public struct Kind: RawRepresentable, Codable, Hashable, Sendable {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public static let agent = Kind(rawValue: "agent")
        public static let chat = Kind(rawValue: "chat")
    }

    /// Semantic colour token. The app owns the palette; unknown tokens render neutral.
    public struct Accent: RawRepresentable, Codable, Hashable, Sendable {
        public let rawValue: String
        public init(rawValue: String) { self.rawValue = rawValue }
        public static let primary = Accent(rawValue: "primary")
        public static let green = Accent(rawValue: "green")
        public static let purple = Accent(rawValue: "purple")
        public static let neutral = Accent(rawValue: "neutral")
    }
}

// MARK: - Client -> Server Messages

struct IndexSyncRequest: Codable {
    var type: String = "indexSyncRequest"
    let projectId: String?
    /// When set, server returns only entries updated after this timestamp (Unix ms).
    let since: Int?
}

struct DeviceAnnounceMessage: Codable {
    var type: String = "deviceAnnounce"
    let device: DeviceInfo
}

public struct RegisterPushTokenMessage: Encodable {
    let type = "registerPushToken"
    public let token: String
    public let platform: String
    public let deviceId: String
    public let environment: String
}

public struct UnregisterPushTokenMessage: Encodable {
    let type = "unregisterPushToken"
    public let deviceId: String
}

/// Register an ActivityKit token for the Live Activity lane.
///
/// A separate message from `registerPushToken` because it is a separate lane:
/// different APNs topic, different payload shape, and two token kinds that are
/// never interchangeable. `kind` is the wire form of `LiveActivityTokenKind`.
public struct RegisterLiveActivityTokenMessage: Encodable {
    let type = "registerLiveActivityToken"
    public let token: String
    public let kind: String
    public let deviceId: String
    public let platform: String
    public let environment: String
}

/// Drop a Live Activity token. Omitting `kind` drops every kind for this device.
public struct UnregisterLiveActivityTokenMessage: Encodable {
    let type = "unregisterLiveActivityToken"
    public let deviceId: String
    public let kind: String?
    public var token: String? = nil
}

struct CreateSessionRequestMessage: Codable {
    var type: String = "createSessionRequest"
    let request: EncryptedCreateSessionRequest
    var targetDeviceId: String? = nil
}

struct EncryptedCreateSessionRequest: Codable {
    let requestId: String
    let encryptedProjectId: String
    let projectIdIv: String
    let encryptedInitialPrompt: String?
    let initialPromptIv: String?
    let sessionType: String?
    let parentSessionId: String?
    let provider: String?
    let model: String?
    let agentRole: String?
    let timestamp: Int
    var targetDeviceId: String? = nil
}

// MARK: - Worktree Creation Request

struct CreateWorktreeRequestMessage: Codable {
    var type: String = "createWorktreeRequest"
    let request: CreateWorktreeRequest
    /// Routes the request to the desktop that owns the project. Absent means
    /// broadcast, which is what a project with no known host has always done.
    var targetDeviceId: String? = nil
}

/// The server's fan-out of a worktree request to the desktops.
struct CreateWorktreeRequestBroadcast: Codable {
    let type: String
    let request: CreateWorktreeRequest
    let targetDeviceId: String?
    let fromConnectionId: String?
}

struct CreateWorktreeRequest: Codable {
    let requestId: String
    let encryptedProjectId: String
    let projectIdIv: String
    let timestamp: Int
}

/// Desktop's answer to a worktree creation request.
///
/// Declared but not yet consumed: `SyncManager` still reads the broadcast as
/// untyped JSON. The type exists so the fixture contract covers the shape, and
/// so the pending-request registry has something to decode into.
struct CreateWorktreeResponse: Codable {
    let requestId: String
    let success: Bool
    let error: String?
}

struct CreateWorktreeResponseBroadcast: Codable {
    let type: String
    let response: CreateWorktreeResponse
    let fromConnectionId: String?
}

/// The desktop-to-server leg of the worktree answer.
struct CreateWorktreeResponseMessage: Codable {
    var type: String = "createWorktreeResponse"
    let response: CreateWorktreeResponse
}

// MARK: - Voice Tool Request (mobile -> desktop)

struct VoiceToolRequestMessage: Codable {
    var type: String = "voiceToolRequest"
    let request: EncryptedVoiceToolRequest
}

/// Encrypted voice-tool request payload (toolName/args carry project knowledge).
struct EncryptedVoiceToolRequest: Codable {
    let requestId: String
    let encryptedProjectId: String
    let projectIdIv: String
    let encryptedToolName: String
    let toolNameIv: String
    let encryptedArgs: String
    let argsIv: String
    let timestamp: Int
}

/// Send an indexUpdate to notify desktop of queued prompts or metadata changes.
struct IndexUpdateMessage: Codable {
    var type: String = "indexUpdate"
    let session: IndexUpdateEntry
}

/// Session entry for indexUpdate messages (client -> server).
/// Extra fields like encryptedQueuedPrompts pass through the server broadcast
/// even though the server doesn't persist them.
///
/// This is the outbound mirror of `ServerSessionEntry` and must carry every
/// field the inbound side understands: a field the phone can receive but not
/// send is a change the phone can only make locally. The hierarchy and state
/// fields below are the ones that gap covered, and `WireFixtureTests` pins the
/// shape against `indexUpdate.mobile.json`.
struct IndexUpdateEntry: Codable {
    let sessionId: String
    let encryptedProjectId: String
    let projectIdIv: String
    let encryptedTitle: String?
    let titleIv: String?
    let provider: String?
    let model: String?
    let mode: String?
    /// Omitted when the sender does not know the count; the server COALESCEs an
    /// absent count with the stored one rather than writing a synthetic zero.
    let messageCount: Int?
    let lastMessageAt: Int
    let createdAt: Int
    let updatedAt: Int
    let isExecuting: Bool?
    let queuedPromptCount: Int?
    let encryptedQueuedPrompts: [EncryptedQueuedPrompt]?
    /// Encrypted client metadata blob (context, draft, phase, tags, etc.)
    var encryptedClientMetadata: String?
    var clientMetadataIv: String?
    /// Structural type: "session", "workstream", or "blitz"
    var sessionType: String?
    /// Parent session ID for workstream/worktree hierarchy
    var parentSessionId: String?
    /// Worktree ID for git worktree association
    var worktreeId: String?
    /// Stable ID of the desktop or headless host that owns execution
    var hostDeviceId: String?
    /// Agent role marker (e.g. "meta-agent")
    var agentRole: String?
    /// Session ID of the meta-agent that spawned this sub-agent
    var createdBySessionId: String?
    var isArchived: Bool?
    var isPinned: Bool?
    var branchedFromSessionId: String?
    var branchPointMessageId: Int?
    var branchedAt: Int?
    var pendingExecution: PendingExecution?
    var hasPendingPrompt: Bool?
    var lastReadAt: Int?
    /// Desktop-owned. Declared so the wire shape matches the contract, but the
    /// phone never sets it: an omitted field keeps the host desktop's value.
    var transcriptSyncDisabled: Bool?
}

/// Patch just the client-metadata columns of an index row, without republishing
/// the whole session entry.
///
/// Declared for the fixture contract; the phone still publishes whole entries.
struct IndexClientMetadataPatchMessage: Codable {
    var type: String = "indexClientMetadataPatch"
    let patch: IndexClientMetadataPatch
}

struct IndexClientMetadataPatch: Codable {
    let sessionId: String
    /// Optional, as in TypeScript: a patch may carry only `isExecuting` or
    /// `lastReadAt` and touch no metadata blob at all.
    let encryptedClientMetadata: String?
    let clientMetadataIv: String?
    let isExecuting: Bool?
    let lastReadAt: Int?
    /// Desktop-owned; the phone never sends a patch carrying it.
    let transcriptSyncDisabled: Bool?
}

struct SessionControlMessage: Codable {
    var type: String = "sessionControl"
    let message: SessionControlPayload
}

/// The server's fan-out of a session control message to the other side.
struct SessionControlBroadcast: Codable {
    let type: String
    let message: SessionControlPayload
    let fromConnectionId: String?
}

struct SessionControlPayload: Codable {
    let sessionId: String
    let messageType: String
    let payload: [String: AnyCodable]?
    let timestamp: Int
    let sentBy: String
    /// Stable ID of this device, for the receiving host's own filtering.
    let sentByDeviceId: String?
    /// Host that owns the session. nil routes as a broadcast, which is what a
    /// session with no known host has always done.
    let targetDeviceId: String?
}

// MARK: - Session Room Messages (Client -> Server)

/// Request messages for a session room.
struct SessionSyncRequest: Codable {
    var type: String = "syncRequest"
    /// Message id cursor; the server accepts either this or `sinceSeq`.
    var sinceId: String? = nil
    let sinceSeq: Int?
}

/// Append a message to the session.
struct AppendMessageRequest: Codable {
    var type: String = "appendMessage"
    let message: ServerMessageEntry
}

// MARK: - Session Room Messages (Server -> Client)

/// Sync response with paginated messages.
struct SessionSyncResponse: Codable {
    let type: String
    let messages: [ServerMessageEntry]
    let metadata: SessionRoomMetadata?
    let hasMore: Bool
    let cursor: String?
}

/// A message entry from the session room.
struct ServerMessageEntry: Codable {
    let id: String
    let sequence: Int
    let createdAt: Int
    let source: String
    let direction: String
    let encryptedContent: String
    let iv: String
    let metadata: [String: AnyCodable]?
}

/// Session metadata returned with syncResponse.
///
/// Titles are E2E encrypted: the server only ever returns ciphertext under
/// `encryptedTitle` / `titleIv`. The session list pulls decrypted titles
/// from the IndexRoom path; this struct does not currently surface a title
/// to the UI, but the fields are declared so future consumers can decrypt
/// without re-introducing a plaintext server-side field.
struct SessionRoomMetadata: Codable {
    let encryptedTitle: String?
    let titleIv: String?
    let provider: String?
    let model: String?
    let mode: String?
    let isExecuting: Bool?
    let createdAt: Int?
    let updatedAt: Int?
    let encryptedProjectId: String?
    let projectIdIv: String?
    let encryptedClientMetadata: String?
    let clientMetadataIv: String?
    /// The in-flight turn, when the room has one.
    let pendingExecution: PendingExecution?
    /// Queued prompts ride along on a metadata broadcast so a phone that is
    /// only in the session room still sees the queue change.
    let encryptedQueuedPrompts: [EncryptedQueuedPrompt]?
}

/// Real-time message broadcast in a session room.
struct MessageBroadcast: Codable {
    let type: String
    let message: ServerMessageEntry
    let fromConnectionId: String?
}

/// Session metadata broadcast in a session room.
struct MetadataBroadcast: Codable {
    let type: String
    let metadata: SessionRoomMetadata
    let fromConnectionId: String?
}

// MARK: - ProjectSync Room Messages (Client -> Server)

/// Initial sync: client sends manifest of what it has.
struct ProjectSyncRequestMessage: Encodable {
    let type = "projectSyncRequest"
    let files: [ProjectSyncManifestEntry]
}

/// A file entry in the client's sync manifest.
struct ProjectSyncManifestEntry: Codable {
    let syncId: String
    let contentHash: String
    let lastModifiedAt: Int
    let hasYjs: Bool
    let yjsSeq: Int
}

/// Push file content (markdown phase).
struct FileContentPushMessage: Encodable {
    let type = "fileContentPush"
    let syncId: String
    let encryptedContent: String
    let contentIv: String
    let contentHash: String
    let encryptedPath: String
    let pathIv: String
    let encryptedTitle: String
    let titleIv: String
    let lastModifiedAt: Int
}

/// Batch push for startup sync sweep.
struct FileContentBatchPushMessage: Encodable {
    let type = "fileContentBatchPush"
    let files: [FileContentPushEntry]
}

/// Individual file entry in a batch push (same shape as FileContentPushMessage minus type).
struct FileContentPushEntry: Codable {
    let syncId: String
    let encryptedContent: String
    let contentIv: String
    let contentHash: String
    let encryptedPath: String
    let pathIv: String
    let encryptedTitle: String
    let titleIv: String
    let lastModifiedAt: Int
}

/// Delete a file.
struct FileDeleteMessage: Encodable {
    let type = "fileDelete"
    let syncId: String
}

/// Yjs update (phase 2 - file being actively edited).
struct FileYjsUpdateMessage: Encodable {
    let type = "fileYjsUpdate"
    let syncId: String
    let encryptedUpdate: String
    let iv: String
}

/// Upgrade file from markdown to Yjs phase.
struct FileYjsInitMessage: Encodable {
    let type = "fileYjsInit"
    let syncId: String
    let encryptedSnapshot: String
    let iv: String
}

/// Yjs snapshot compaction.
struct FileYjsCompactMessage: Encodable {
    let type = "fileYjsCompact"
    let syncId: String
    let encryptedSnapshot: String
    let iv: String
    let replacesUpTo: Int
}

// MARK: - ProjectSync Room Messages (Server -> Client)

/// Response to projectSyncRequest.
struct ProjectSyncResponse: Codable {
    enum CodingKeys: String, CodingKey {
        case type, transferId, batchIndex, isLastBatch
        case updatedFiles, newFiles, yjsUpdates, needFromClient, deletedSyncIds
    }
    let type: String
    var transferId: String? = nil
    var batchIndex: Int? = nil
    var isLastBatch: Bool? = nil
    /// Files the client is missing or has stale content for.
    let updatedFiles: [ProjectSyncFileEntry]
    /// Yjs updates the client hasn't seen.
    let yjsUpdates: [ProjectSyncYjsUpdate]
    /// Files on server that client doesn't have.
    let newFiles: [ProjectSyncFileEntry]
    /// syncIds of files client has that server needs.
    let needFromClient: [String]
    /// syncIds of files deleted on another device.
    let deletedSyncIds: [String]
}

/// A file entry in the sync response.
struct ProjectSyncFileEntry: Codable {
    let syncId: String
    let encryptedContent: String
    let contentIv: String
    let contentHash: String
    let encryptedPath: String
    let pathIv: String
    let encryptedTitle: String
    let titleIv: String
    let lastModifiedAt: Int
    let hasYjs: Bool
}

/// A Yjs update in the sync response.
struct ProjectSyncYjsUpdate: Codable {
    let syncId: String
    let encryptedUpdate: String
    let iv: String
    let sequence: Int
}

/// Broadcast when another device pushes content.
struct FileContentBroadcast: Codable {
    let type: String
    let syncId: String
    let encryptedContent: String
    let contentIv: String
    let contentHash: String
    let encryptedPath: String
    let pathIv: String
    let encryptedTitle: String
    let titleIv: String
    let lastModifiedAt: Int
    let fromConnectionId: String
}

/// Broadcast Yjs update from another device.
struct FileYjsUpdateBroadcast: Codable {
    let type: String
    let syncId: String
    let encryptedUpdate: String
    let iv: String
    let sequence: Int
    let fromConnectionId: String
}

/// Broadcast file deletion.
struct FileDeleteBroadcast: Codable {
    let type: String
    let syncId: String
    let fromConnectionId: String
}

/// Broadcast Yjs init (file upgraded to Yjs phase).
struct FileYjsInitBroadcast: Codable {
    let type: String
    let syncId: String
    let fromConnectionId: String
}

// MARK: - Utility Types

/// Type-erased Codable wrapper for arbitrary JSON values.
struct AnyCodable: Codable {
    let value: Any

    init(_ value: Any) {
        self.value = value
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let bool = try? container.decode(Bool.self) {
            value = bool
        } else if let int = try? container.decode(Int.self) {
            value = int
        } else if let double = try? container.decode(Double.self) {
            value = double
        } else if let string = try? container.decode(String.self) {
            value = string
        } else if let array = try? container.decode([AnyCodable].self) {
            value = array.map(\.value)
        } else if let dict = try? container.decode([String: AnyCodable].self) {
            value = dict.mapValues(\.value)
        } else {
            value = NSNull()
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch value {
        case let bool as Bool:
            try container.encode(bool)
        case let int as Int:
            try container.encode(int)
        case let double as Double:
            try container.encode(double)
        case let string as String:
            try container.encode(string)
        case let array as [Any]:
            try container.encode(array.map { AnyCodable($0) })
        case let dict as [String: Any]:
            try container.encode(dict.mapValues { AnyCodable($0) })
        default:
            try container.encodeNil()
        }
    }
}
