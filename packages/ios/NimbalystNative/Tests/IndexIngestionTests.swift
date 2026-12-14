import XCTest
import Combine
import CryptoKit
import GRDB
@testable import NimbalystNative

/// Ordered background index ingestion: correctness of what reaches SQLite, and
/// of the cursor/state that survives a failure.
@MainActor
final class IndexIngestionTests: XCTestCase {
    private let crypto = CryptoManager(key: SymmetricKey(data: Data(repeating: 7, count: 32)))
    private let otherCrypto = CryptoManager(key: SymmetricKey(data: Data(repeating: 8, count: 32)))
    private let projectPath = "/test/ingestion"

    func testPhoneMoveReconcilesAcceptedManagerAndExplicitNullRejection() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)
        _ = try await receive(sync, sessions: [try entry("child", updatedAt: 1)])
        try sync.updateSessionParent(sessionId: "child", parentSessionId: "manager")
        var canonical = try entry("child", updatedAt: 2)
        canonical["parentSessionId"] = "manager"
        canonical["createdBySessionId"] = "manager"
        _ = try await receive(sync, sessions: [canonical])
        XCTAssertEqual(try db.session(byId: "child")?.parentSessionId, "manager")
        XCTAssertEqual(try db.session(byId: "child")?.createdBySessionId, "manager")

        // Legacy partial updates omit these fields and must retain the edges.
        _ = try await receive(sync, sessions: [try entry("child", updatedAt: 3)])
        XCTAssertEqual(try db.session(byId: "child")?.parentSessionId, "manager")
        try sync.updateSessionParent(sessionId: "child", parentSessionId: "invalid-target")
        canonical["updatedAt"] = 4
        canonical["parentSessionId"] = NSNull()
        canonical["createdBySessionId"] = NSNull()
        _ = try await receive(sync, sessions: [canonical])
        XCTAssertNil(try db.session(byId: "child")?.parentSessionId,
                     "A desktop rejection back to top level must undo the optimistic phone move")
        XCTAssertNil(try db.session(byId: "child")?.createdBySessionId)
    }

    func testMalformedPageReportsFieldWithoutLoggingPayload() throws {
        let data = try JSONSerialization.data(withJSONObject: [
            "type": "indexPageResponse", "protocolVersion": 2, "requestId": "request", "mode": "bootstrap", "complete": false,
            "entries": [["entity": "session", "id": "private-session", "revision": 1, "deleted": false,
                         "session": ["sessionId": "private-session", "encryptedProjectId": "private-ciphertext", "projectIdIv": "iv",
                                     "createdAt": "private-invalid-value", "updatedAt": 1]]],
        ])
        let message = IndexMessageDecoder.decode(data).message
        guard case .undecodable = message else { return XCTFail("Malformed pages must remain rejected") }
        let diagnostic = String(describing: message)
        XCTAssertTrue(diagnostic.contains("entries.0.session.createdAt"), diagnostic)
        XCTAssertFalse(diagnostic.contains("private-"), "Diagnostics must not expose record values")
    }

    func testCreatedSessionIsReadyOnlyAfterItsRowArrivesAndOnlyForRequester() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)
        var opened: [String] = []
        sync.onSessionCreated = { _, id in opened.append(id) }
        let requestId = try sync.createSession(projectId: projectPath)
        func response(_ request: String, _ session: String) throws -> Data {
            try JSONSerialization.data(withJSONObject: [
                "type": "createSessionResponseBroadcast",
                "response": ["requestId": request, "success": true, "sessionId": session],
            ])
        }
        await sync.receiveIndexMessage(try response("another-phone", "foreign"))
        XCTAssertTrue(opened.isEmpty, "Another device must not steal navigation")
        await sync.receiveIndexMessage(try response(requestId, "created"))
        XCTAssertTrue(opened.isEmpty, "A creation acknowledgement is not yet a locally resolvable session")
        _ = try await receive(sync, sessions: [try entry("created", updatedAt: 10)])
        XCTAssertEqual(opened, ["created"])
        await sync.receiveIndexMessage(try response(requestId, "created"))
        XCTAssertEqual(opened, ["created"], "A replay must not reopen the session")
    }

    func testActionDraftWaitsForMatchingCreationAndIndexRow() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)
        let requestId = try sync.createSession(projectId: projectPath, targetDeviceId: "sandbox-one", initialDraft: "Review these changes")
        let response: [String: Any] = ["type": "createSessionResponseBroadcast", "response": ["requestId": requestId, "success": true, "sessionId": "created"]]
        await sync.receiveIndexMessage(try JSONSerialization.data(withJSONObject: response))
        _ = try await receive(sync, sessions: [try entry("created", updatedAt: 1)])
        XCTAssertEqual(try db.session(byId: "created")?.draftInput, "Review these changes")
        XCTAssertFalse(try db.session(byId: "created")?.isExecuting ?? true)
    }

    func testCreationObservesLiveIngestionWithoutAFullIndexResponse() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)
        let ready = expectation(description: "Live row opens the session")
        sync.onSessionCreated = { _, id in
            XCTAssertEqual(id, "live-created")
            ready.fulfill()
        }
        let requestId = try sync.createSession(projectId: projectPath)
        await sync.receiveIndexMessage(try JSONSerialization.data(withJSONObject: [
            "type": "createSessionResponseBroadcast",
            "response": ["requestId": requestId, "success": true, "sessionId": "live-created"],
        ]))
        await sync.receiveIndexMessage(try JSONSerialization.data(withJSONObject: [
            "type": "indexBroadcast", "session": try entry("live-created", updatedAt: 20),
        ]))
        await fulfillment(of: [ready], timeout: 3)
    }

    func testCreationLookupExistingRowFailureAndCancellation() async throws {
        let db = try DatabaseManager()
        try db.upsertProject(Project(id: projectPath, name: "Test"))
        var lookups: [String] = []
        var opened: [String] = []
        let tracker = SessionCreationTracker(database: db, timeout: .milliseconds(40), lookup: { lookups.append($0) }, onReady: { _, id in opened.append(id) })
        tracker.register("missing")
        tracker.receive(CreateSessionResponse(requestId: "missing", success: true, sessionId: "new", error: nil))
        XCTAssertEqual(lookups, ["new"], "A normal request without a draft still fetches its returned ID")
        try db.upsertSession(Session(id: "cached", projectId: projectPath, createdAt: 1, updatedAt: 1))
        tracker.register("cached-request")
        tracker.receive(CreateSessionResponse(requestId: "cached-request", success: true, sessionId: "cached", error: nil))
        XCTAssertEqual(opened, ["cached"])
        tracker.register("failure")
        tracker.receive(CreateSessionResponse(requestId: "failure", success: false, sessionId: nil, error: "No desktop connected"))
        XCTAssertEqual(tracker.completion?.error, "No desktop connected")
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(tracker.completion?.requestId, "missing")
        XCTAssertNotNil(tracker.completion?.error)
        tracker.register("cancelled")
        tracker.receive(CreateSessionResponse(requestId: "cancelled", success: true, sessionId: "late", error: nil))
        tracker.cancel()
        try db.upsertSession(Session(id: "late", projectId: projectPath, createdAt: 1, updatedAt: 1))
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertNil(tracker.completion)
        XCTAssertEqual(opened, ["cached"], "Retired account observations cannot navigate")
    }

    /// NIM-5925: when the acknowledgement beats index ingestion, the row can
    /// still arrive on its own -- a v2 lookup page writes it straight to GRDB
    /// with no ingestion outcome behind it. The draft used to sit in memory
    /// until some unrelated bulk response happened along.
    func testPendingCreationDraftIsAppliedWhenTheRowArrivesWithoutAnIndexResponse() async throws {
        let db = try DatabaseManager()
        try db.upsertProject(Project(id: projectPath, name: "Test"))
        let sync = manager(db)
        let requestId = try sync.createSession(projectId: projectPath, initialDraft: "Carry me across")
        await sync.receiveIndexMessage(try JSONSerialization.data(withJSONObject: [
            "type": "createSessionResponseBroadcast",
            "response": ["requestId": requestId, "success": true, "sessionId": "created"],
        ]))
        XCTAssertNil(try db.session(byId: "created"), "The acknowledgement arrived before the row")

        try db.upsertSession(Session(id: "created", projectId: projectPath, createdAt: 1, updatedAt: 1))

        let applied = expectation(description: "The pending draft lands on the row")
        for _ in 0..<50 {
            if try db.session(byId: "created")?.draftInput == "Carry me across" {
                applied.fulfill()
                break
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        await fulfillment(of: [applied], timeout: 2)
    }

    func testCreationSendFailureCompletesRegisteredRequestImmediately() throws {
        let sync = manager(try DatabaseManager(), sendError: NSError(domain: "test", code: 1,
            userInfo: [NSLocalizedDescriptionKey: "Send failed"]))
        let requestId = try sync.createSession(projectId: projectPath, initialDraft: "Preserve me")
        XCTAssertEqual(sync.sessionCreations.completion?.requestId, requestId)
        XCTAssertEqual(sync.sessionCreations.completion?.error, "Send failed")
        XCTAssertEqual(sync.sessionCreation.pendingCount, 0)
    }

    private func manager(_ db: DatabaseManager, sendError: Error? = nil) -> SyncManager {
        let sync = SyncManager(crypto: crypto, database: db, serverUrl: "https://invalid.example", userId: "test", registerDeviceCallbacks: false,
            sender: { _, _, completion in completion(sendError) })
        sync.isConnected = true
        sync.connectedDevices = [
            DeviceInfo(deviceId: "desktop", name: "Mac", type: "desktop", platform: "macos", appVersion: nil,
                connectedAt: 1, lastActiveAt: 1, isFocused: false, status: "away"),
            DeviceInfo(deviceId: "sandbox-one", name: "Sandbox", type: "headless", platform: "linux", appVersion: nil,
                connectedAt: 1, lastActiveAt: 2, isFocused: false, status: "active"),
        ]
        return sync
    }

    /// A session entry. `valid: false` encrypts the project id under a key this
    /// manager cannot authenticate, which is how a decryption failure reaches
    /// the importer without corrupting anything else about the entry.
    private func entry(
        _ id: String,
        updatedAt: Int,
        title: String? = nil,
        phase: String? = nil,
        draft: String? = nil,
        draftUpdatedAt: Int? = nil,
        isExecuting: Bool? = nil,
        transcriptSyncDisabled: Bool? = nil,
        topLevelTranscriptSyncDisabled: Bool? = nil,
        valid: Bool = true
    ) throws -> [String: Any] {
        var dict: [String: Any] = [
            "sessionId": id,
            "encryptedProjectId": try (valid ? crypto : otherCrypto).encryptProjectId(projectPath),
            "projectIdIv": CryptoManager.projectIdIvBase64,
            "createdAt": 1,
            "updatedAt": updatedAt,
        ]
        if let title {
            let encrypted = try crypto.encrypt(plaintext: title)
            dict["encryptedTitle"] = encrypted.encrypted
            dict["titleIv"] = encrypted.iv
        }
        if let isExecuting { dict["isExecuting"] = isExecuting }
        if let topLevelTranscriptSyncDisabled { dict["transcriptSyncDisabled"] = topLevelTranscriptSyncDisabled }
        if phase != nil || draft != nil || transcriptSyncDisabled != nil {
            let meta = ClientMetadata(
                currentContext: nil, hasPendingPrompt: nil, phase: phase,
                tags: nil, draftInput: draft, draftUpdatedAt: draft == nil ? nil : (draftUpdatedAt ?? updatedAt),
                transcriptSyncDisabled: transcriptSyncDisabled
            )
            let json = String(data: try JSONEncoder().encode(meta), encoding: .utf8)!
            let encrypted = try crypto.encrypt(plaintext: json)
            dict["encryptedClientMetadata"] = encrypted.encrypted
            dict["clientMetadataIv"] = encrypted.iv
        }
        return dict
    }

    /// Deliver an index response and wait for its import to settle.
    @discardableResult
    private func receive(
        _ sync: SyncManager,
        sessions: [[String: Any]],
        projects: [[String: Any]] = [],
        since: Int? = nil,
        total: Int? = nil
    ) async throws -> IndexLoadState {
        var payload: [String: Any] = ["type": "indexSyncResponse", "sessions": sessions, "projects": projects]
        if let since { payload["since"] = since }
        if let total { payload["totalSessionCount"] = total }
        let completed = expectation(description: "Index import finished")
        var settled: IndexLoadState = .loading
        let subscription = sync.$indexLoadState.dropFirst().filter { $0 != .loading }.prefix(1).sink {
            settled = $0
            completed.fulfill()
        }
        sync.handleIndexMessage(try JSONSerialization.data(withJSONObject: payload))
        await fulfillment(of: [completed], timeout: 5)
        subscription.cancel()
        return settled
    }

    // MARK: - Same-timestamp updates

    /// The server does not advance `updatedAt` for every metadata patch, and a
    /// legacy response carries no revision, so equal timestamps cannot be read
    /// as equal content. Skipping on timestamp equality drops the update.
    func testSameTimestampMetadataUpdateIsApplied() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        try await receive(sync, sessions: [try entry("s1", updatedAt: 200, title: "First", phase: "planning")])
        XCTAssertEqual(try db.session(byId: "s1")?.titleDecrypted, "First")

        try await receive(sync, sessions: [try entry("s1", updatedAt: 200, title: "Second", phase: "implementing")])
        let stored = try db.session(byId: "s1")
        XCTAssertEqual(stored?.titleDecrypted, "Second", "A same-timestamp metadata edit must still reach SQLite")
        XCTAssertEqual(stored?.phase, "implementing")
    }

    // MARK: - Cursor safety

    /// A watermark that advances past an entry we failed to apply makes the
    /// next incremental request skip that row forever.
    func testWatermarkDoesNotAdvancePastAFailedEntry() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        let state = try await receive(sync, sessions: [
            try entry("good", updatedAt: 10, title: "Kept"),
            try entry("undecryptable", updatedAt: 20, valid: false),
        ])
        XCTAssertEqual(state, .failed)
        XCTAssertNotNil(try db.session(byId: "good"), "Entries that did apply are still committed")
        XCTAssertNil(
            try db.syncState(forRoom: "index")?.lastSyncedAt,
            "A response containing a failed entry must not advance the applied cursor"
        )

        try await receive(sync, sessions: [try entry("good", updatedAt: 30, title: "Kept")])
        XCTAssertEqual(try db.syncState(forRoom: "index")?.lastSyncedAt, 30, "A clean response advances the cursor")
    }

    /// A rejected transaction is the same hazard as a rejected decryption: the
    /// rows never landed, so the cursor cannot claim they did.
    func testStorageFailureLeavesTheCursorWhereItWas() async throws {
        let db = try DatabaseManager()
        try await db.writer.write { db in
            try db.execute(sql: "CREATE TRIGGER reject_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(FAIL, 'injected storage failure'); END")
        }
        let sync = manager(db)

        let state = try await receive(sync, sessions: [try entry("s1", updatedAt: 40, title: "Rejected")])
        XCTAssertEqual(state, .failed)
        XCTAssertNil(try db.syncState(forRoom: "index")?.lastSyncedAt)
        XCTAssertFalse(sync.encryptionKeyMismatch, "A SQLite failure does not prove the pairing key is wrong")
    }

    // MARK: - Ordering

    /// Bulk history and live broadcasts share one queue. A broadcast that
    /// arrives after a bulk response must win, even though the response is far
    /// more work: applying them on independent tasks is how a stale history row
    /// lands on top of the update the user is watching.
    func testLiveBroadcastAfterABulkResponseIsNotOverwrittenByIt() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        var sessions = try (0..<250).map { try entry("bulk\($0)", updatedAt: 100, title: "Bulk") }
        sessions.append(try entry("s1", updatedAt: 100, title: "From history"))
        let response: [String: Any] = ["type": "indexSyncResponse", "sessions": sessions, "projects": []]

        let completed = expectation(description: "Index import finished")
        let subscription = sync.$indexLoadState.dropFirst().filter { $0 != .loading }.prefix(1).sink { _ in completed.fulfill() }
        sync.handleIndexMessage(try JSONSerialization.data(withJSONObject: response))
        sync.handleIndexMessage(try JSONSerialization.data(withJSONObject: [
            "type": "indexBroadcast",
            "session": try entry("s1", updatedAt: 101, title: "Live update"),
        ]))
        await fulfillment(of: [completed], timeout: 5)
        subscription.cancel()

        // The broadcast is applied after the response it followed, so drain the
        // queue before reading: completion belongs to the response, not to it.
        try await drainIngestion(sync)
        XCTAssertEqual(try db.session(byId: "s1")?.titleDecrypted, "Live update")
    }

    /// A delete is an ordering barrier: what follows it recreates the row rather
    /// than merging onto the row that was removed.
    func testRecreationAfterDeleteDoesNotInheritTheDeletedRow() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        try await receive(sync, sessions: [try entry("s1", updatedAt: 10, title: "Original", phase: "planning")])
        sync.handleIndexMessage(try JSONSerialization.data(withJSONObject: [
            "type": "indexDeleteBroadcast", "sessionId": "s1",
        ]))
        sync.handleIndexMessage(try JSONSerialization.data(withJSONObject: [
            "type": "indexBroadcast", "session": try entry("s1", updatedAt: 20, title: "Recreated"),
        ]))
        try await drainIngestion(sync)

        let stored = try db.session(byId: "s1")
        XCTAssertEqual(stored?.titleDecrypted, "Recreated")
        XCTAssertNil(stored?.phase, "The recreated row must not inherit the deleted row's metadata")
    }

    // MARK: - Bounded batches

    func testLargeResponseIsAppliedInBoundedTransactions() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        try await receive(sync, sessions: try (0..<250).map { try entry("s\($0)", updatedAt: 100 + $0, title: "T\($0)") })

        XCTAssertEqual(try db.sessions(forProject: projectPath).count, 250)
        let metrics = try XCTUnwrap(sync.lastIndexIngestionMetrics)
        XCTAssertEqual(metrics.entries, 250)
        XCTAssertEqual(metrics.applied, 250)
        XCTAssertGreaterThan(metrics.bytes, 0, "Transport size is part of the baseline instrumentation")
        XCTAssertLessThanOrEqual(metrics.largestBatch, IndexIngestion.maxEntriesPerBatch)
        XCTAssertEqual(metrics.batches, 3, "250 entries commit as three bounded transactions, not 250")
    }

    /// Repeated updates to one session inside a burst write once, and still
    /// merge every entry's fields in arrival order.
    func testRepeatedUpdatesInOneBatchWriteOnce() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        try await receive(sync, sessions: [
            try entry("s1", updatedAt: 10, title: "First", phase: "planning"),
            try entry("s1", updatedAt: 11),
            try entry("s1", updatedAt: 12, title: "Latest"),
        ])

        let stored = try db.session(byId: "s1")
        XCTAssertEqual(stored?.titleDecrypted, "Latest")
        XCTAssertEqual(stored?.updatedAt, 12)
        XCTAssertEqual(stored?.phase, "planning", "An entry that omits a field keeps what an earlier entry supplied")
        let metrics = try XCTUnwrap(sync.lastIndexIngestionMetrics)
        XCTAssertEqual(metrics.applied, 1)
        XCTAssertEqual(metrics.coalesced, 2)
    }

    // MARK: - Transcript sync disabled

    /// A desktop project that is not synced still lists its sessions; the blob
    /// says so, and a later blob that omits the flag clears it. An entry with no
    /// blob says nothing and leaves the row alone.
    func testTranscriptSyncDisabledFollowsTheLatestClientMetadata() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        try await receive(sync, sessions: [try entry("s1", updatedAt: 10, title: "T", transcriptSyncDisabled: true)])
        XCTAssertEqual(try db.session(byId: "s1")?.transcriptSyncDisabled, true)

        try await receive(sync, sessions: [try entry("s1", updatedAt: 11, title: "T")])
        XCTAssertEqual(try db.session(byId: "s1")?.transcriptSyncDisabled, true, "No blob says nothing about the flag")

        try await receive(sync, sessions: [try entry("s1", updatedAt: 12, title: "T", phase: "planning")])
        XCTAssertEqual(try db.session(byId: "s1")?.transcriptSyncDisabled, false, "A blob without the flag clears it")

        try await receive(sync, sessions: [try entry("s1", updatedAt: 13, title: "T", transcriptSyncDisabled: true)])
        try await receive(sync, sessions: [try entry("s1", updatedAt: 14, title: "T", transcriptSyncDisabled: false)])
        XCTAssertEqual(try db.session(byId: "s1")?.transcriptSyncDisabled, false)
    }

    /// The top-level wire field is authoritative, true or false. Without it a
    /// blob that arrived with the row decides; with neither the stored value stands.
    func testTopLevelTranscriptSyncDisabledThreeWayRule() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        // Top-level true, no blob.
        try await receive(sync, sessions: [try entry("s1", updatedAt: 10, title: "T", topLevelTranscriptSyncDisabled: true)])
        XCTAssertEqual(try db.session(byId: "s1")?.transcriptSyncDisabled, true)

        // Neither field nor blob keeps the stored value.
        try await receive(sync, sessions: [try entry("s1", updatedAt: 11, title: "T")])
        XCTAssertEqual(try db.session(byId: "s1")?.transcriptSyncDisabled, true)

        // Top-level false overrides a legacy blob that still says true.
        try await receive(sync, sessions: [try entry("s1", updatedAt: 12, title: "T", transcriptSyncDisabled: true, topLevelTranscriptSyncDisabled: false)])
        XCTAssertEqual(try db.session(byId: "s1")?.transcriptSyncDisabled, false)

        // Absent field falls back to the blob's legacy key.
        try await receive(sync, sessions: [try entry("s1", updatedAt: 13, title: "T", transcriptSyncDisabled: true)])
        XCTAssertEqual(try db.session(byId: "s1")?.transcriptSyncDisabled, true)

        // Top-level true overrides a blob without the key.
        try await receive(sync, sessions: [try entry("s1", updatedAt: 14, title: "T", phase: "planning")])
        XCTAssertEqual(try db.session(byId: "s1")?.transcriptSyncDisabled, false)
        try await receive(sync, sessions: [try entry("s1", updatedAt: 15, title: "T", phase: "planning", topLevelTranscriptSyncDisabled: true)])
        XCTAssertEqual(try db.session(byId: "s1")?.transcriptSyncDisabled, true)
    }

    /// The phone never sends the top-level field, whatever its cached value.
    func testPhoneWritesOmitTopLevelTranscriptSyncDisabled() throws {
        let session = Session(id: "s1", projectId: "/p", transcriptSyncDisabled: true)
        let json = try SessionIndexUpdates.draft(session: session, draft: "x", draftUpdatedAt: 1, messageCount: nil, crypto: crypto)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        let entry = try XCTUnwrap(object["session"] as? [String: Any])
        XCTAssertNil(entry["transcriptSyncDisabled"])
        XCTAssertNotNil(entry["encryptedClientMetadata"], "The legacy blob key still carries the mark for older desktops")
    }

    /// The live metadata broadcast applies the same rule as the index merge.
    func testBroadcastBlobClearsTranscriptSyncDisabled() {
        var session = Session(id: "s1", projectId: "/p", phase: "planning", transcriptSyncDisabled: true)
        IndexEntryDecryptor.apply(ClientMetadata(currentContext: nil, hasPendingPrompt: nil, phase: nil,
                                                 tags: nil, draftInput: nil, draftUpdatedAt: nil), to: &session)
        XCTAssertFalse(session.transcriptSyncDisabled)
        XCTAssertEqual(session.phase, "planning", "Other omitted fields keep their cached value")
    }

    /// A draft parked across a disconnect republishes the whole client-metadata
    /// blob from the cached row. Replayed before index catch-up, it restored a
    /// `transcriptSyncDisabled` the desktop had since cleared.
    func testParkedDraftReplaysAfterCatchUpWithTheServersCurrentFlag() async throws {
        let db = try DatabaseManager()
        final class Sends: @unchecked Sendable { var failing = false; var sent: [String] = [] }
        let sends = Sends()
        let sync = SyncManager(crypto: crypto, database: db, serverUrl: "https://invalid.example", userId: "test",
                               registerDeviceCallbacks: false, sender: { _, json, completion in
            if sends.failing { completion(NSError(domain: "test", code: 1)) } else { sends.sent.append(json); completion(nil) }
        })
        sync.isConnected = true

        try await receive(sync, sessions: [try entry("s1", updatedAt: 10, title: "T", transcriptSyncDisabled: true)])
        sends.failing = true
        sync.updateDraftInput(sessionId: "s1", draftInput: "typed offline")
        XCTAssertEqual(sync.requests.replayCount, 1)

        // Reconnect. The desktop has since enabled sync for the project.
        sends.failing = false
        sync.indexClient.onConnectionStateChanged?(true)
        let draftPushes = { sends.sent.filter { $0.contains("\"indexUpdate\"") && $0.contains("encryptedClientMetadata") } }
        XCTAssertTrue(draftPushes().isEmpty, "Parked writes wait for index catch-up")

        try await receive(sync, sessions: [try entry("s1", updatedAt: 11, title: "T", phase: "planning")])
        let json = try XCTUnwrap(draftPushes().last)
        let message = try JSONDecoder().decode(IndexUpdateMessage.self, from: Data(json.utf8))
        let plaintext = try XCTUnwrap(crypto.decryptOrNil(
            encryptedBase64: XCTUnwrap(message.session.encryptedClientMetadata),
            ivBase64: XCTUnwrap(message.session.clientMetadataIv)))
        let meta = try JSONDecoder().decode(ClientMetadata.self, from: Data(plaintext.utf8))
        XCTAssertEqual(meta.draftInput, "typed offline")
        XCTAssertNotEqual(meta.transcriptSyncDisabled, true, "The replay carries the desktop's current flag")
        XCTAssertEqual(sync.requests.replayCount, 0)
    }

    // MARK: - Local state during ingestion

    /// Drafts and read markers are local-first: an index entry that says nothing
    /// about them must leave them alone, and an explicit empty draft clears.
    func testLocalDraftSurvivesAnEntryThatOmitsIt() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        try await receive(sync, sessions: [try entry("s1", updatedAt: 10, title: "T")])
        try db.updateSessionDraftInput(sessionId: "s1", draftInput: "unsent local text", draftUpdatedAt: 50)
        try db.markSessionRead("s1")
        let readAt = try db.session(byId: "s1")?.lastReadAt

        try await receive(sync, sessions: [try entry("s1", updatedAt: 11, title: "T")])
        XCTAssertEqual(try db.session(byId: "s1")?.draftInput, "unsent local text")
        XCTAssertEqual(try db.session(byId: "s1")?.lastReadAt, readAt)

        try await receive(sync, sessions: [try entry("s1", updatedAt: 12, title: "T", draft: "", draftUpdatedAt: 51)])
        XCTAssertNil(try db.session(byId: "s1")?.draftInput, "A newer explicit empty draft is a clear, not an omission")
    }

    /// NIM-5923: `draftUpdatedAt` is the field that orders drafts, and it was
    /// never compared. A page built before the user's last keystroke -- a
    /// reconnect replay, or one already in flight -- overwrote the composer.
    func testOlderRemoteDraftCannotOverwriteANewerLocalOne() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)
        try await receive(sync, sessions: [try entry("s1", updatedAt: 10, title: "T")])
        try db.updateSessionDraftInput(sessionId: "s1", draftInput: "what the user is typing", draftUpdatedAt: 500)

        try await receive(sync, sessions: [try entry("s1", updatedAt: 11, title: "T",
                                                     draft: "stale remote text", draftUpdatedAt: 400)])
        XCTAssertEqual(try db.session(byId: "s1")?.draftInput, "what the user is typing")
        XCTAssertEqual(try db.session(byId: "s1")?.draftUpdatedAt, 500)

        try await receive(sync, sessions: [try entry("s1", updatedAt: 12, title: "T",
                                                     draft: "newer remote text", draftUpdatedAt: 600)])
        XCTAssertEqual(try db.session(byId: "s1")?.draftInput, "newer remote text", "A newer remote draft still wins")
    }

    /// An older clear is still an older write. Without the stamp comparison a
    /// replayed clear silently emptied the composer.
    func testOlderRemoteClearCannotEmptyANewerLocalDraft() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)
        try await receive(sync, sessions: [try entry("s1", updatedAt: 10, title: "T")])
        try db.updateSessionDraftInput(sessionId: "s1", draftInput: "unsent", draftUpdatedAt: 500)

        try await receive(sync, sessions: [try entry("s1", updatedAt: 11, title: "T",
                                                     draft: "", draftUpdatedAt: 400)])
        XCTAssertEqual(try db.session(byId: "s1")?.draftInput, "unsent")
    }

    // MARK: - Generations

    /// Work submitted by a connection that has gone away must not report
    /// completion for it, and must not stay queued.
    func testDisconnectRetiresQueuedWorkAndItsPublication() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        let sessions = try (0..<250).map { try entry("s\($0)", updatedAt: 100 + $0, title: "T\($0)") }
        sync.handleIndexMessage(try JSONSerialization.data(withJSONObject: [
            "type": "indexSyncResponse", "sessions": sessions, "projects": [],
        ]))
        sync.disconnect()

        XCTAssertEqual(sync.pendingIndexIngestionCount, 0, "The retired generation's backlog is dropped")
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(sync.indexLoadState, .loading, "A retired generation cannot complete the current load state")
    }

    /// Cancellation has to reach inside the response, not just the gap between
    /// items: a 3,000-entry import must stop mid-flight, not run to completion
    /// for an account that is gone.
    func testCancellationStopsWritesInsideALargeResponse() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)

        let sessions = try (0..<3000).map { try entry("s\($0)", updatedAt: 100 + $0, title: "T\($0)") }
        sync.handleIndexMessage(try JSONSerialization.data(withJSONObject: [
            "type": "indexSyncResponse", "sessions": sessions, "projects": [],
        ]))
        sync.disconnect()

        try await Task.sleep(nanoseconds: 300_000_000)
        let afterCancel = try db.sessions(forProject: projectPath).count
        try await Task.sleep(nanoseconds: 300_000_000)
        let later = try db.sessions(forProject: projectPath).count

        XCTAssertEqual(afterCancel, later, "No writes land after the generation is retired")
        XCTAssertLessThan(later, 3000, "and the import stopped rather than finishing the whole response")
    }

    /// The production path decodes off the main actor; the synchronous entry
    /// point, kept for callers that cannot await, does not.
    func testProductionPathDecodesOffTheMainActor() async throws {
        let db = try DatabaseManager()
        let sync = manager(db)
        let payload = try JSONSerialization.data(withJSONObject: [
            "type": "indexSyncResponse",
            "sessions": [try entry("s1", updatedAt: 5, title: "T")],
            "projects": [],
        ])

        await sync.receiveIndexMessage(payload)
        XCTAssertTrue(sync.lastIndexDecodeWasOffMainActor, "Index JSON must not be decoded on the main actor")

        sync.handleIndexMessage(payload)
        XCTAssertFalse(sync.lastIndexDecodeWasOffMainActor)
    }

    func testCoverageLoadsPersistedSkippedSessionsAndResetClearsThem() async throws {
        let db = try DatabaseManager()
        let store = IndexReplicationStore()
        try await db.writer.write { db in
            try store.ensureSchema(db)
            try store.recordRevision(db, entity: .session, id: "unreadable", revision: 1, deleted: false, unreadable: true)
            try store.recordRevision(db, entity: .project, id: "project", revision: 2, deleted: false, unreadable: true)
            try store.recordRevision(db, entity: .session, id: "deleted", revision: 3, deleted: true, unreadable: true)
        }
        var received: [IndexMaintenanceOutcome] = []
        let published = expectation(description: "Coverage load, async read, reset, and reload published")
        published.expectedFulfillmentCount = 4
        let ingestion = IndexIngestion(
            generation: 1, crypto: crypto, database: db,
            onOutcome: { _ in },
            onMaintenanceOutcome: { outcome in
                received.append(outcome)
                published.fulfill()
            }
        )
        ingestion.submit(.maintenance(.loadCoverage, id: 1), byteCount: 0)
        ingestion.submit(.maintenance(.missingAncestors(of: []), id: 2), byteCount: 0)
        ingestion.submit(.maintenance(.resetCursor, id: 3), byteCount: 0)
        ingestion.submit(.maintenance(.loadCoverage, id: 4), byteCount: 0)
        await fulfillment(of: [published], timeout: 5)
        ingestion.cancel()
        XCTAssertEqual(received.map(\.id), [1, 2, 3, 4], "The async read must not let later maintenance overtake it")
        XCTAssertEqual(received.map(\.skippedRowCount), [1, 0, 0, 0])
        XCTAssertTrue(received.allSatisfy { $0.failure == nil && $0.ranOffMainActor })
    }

    /// Crash recovery reconciles history, so it runs on the ingestion owner, not
    /// on the main actor where the driver lives. Resuming an interrupted
    /// bootstrap there would block the UI for as long as the reconciliation takes.
    func testInterruptedBootstrapIsFinalizedOffTheMainActor() async throws {
        let db = try DatabaseManager()
        let store = IndexReplicationStore()

        // A session cached before the interrupted enumeration, which that
        // enumeration never listed.
        _ = try await receive(manager(db), sessions: [try entry("orphaned", updatedAt: 10, title: "Gone")])
        try await db.writer.write { db in
            try store.ensureSchema(db)
            try store.beginFinalization(db, runId: "run-x", cursor: 55)
        }

        var received: IndexMaintenanceOutcome?
        let published = expectation(description: "Maintenance outcome published")
        let ingestion = IndexIngestion(
            generation: 1, crypto: crypto, database: db,
            onOutcome: { _ in },
            onMaintenanceOutcome: { outcome in
                received = outcome
                published.fulfill()
            }
        )
        ingestion.submit(.maintenance(.resumeFinalization(runId: "run-x"), id: 1), byteCount: 0)
        await fulfillment(of: [published], timeout: 5)
        ingestion.cancel()

        let outcome = try XCTUnwrap(received)
        XCTAssertTrue(outcome.ranOffMainActor, "Recovery must not run where the UI runs")
        XCTAssertNil(outcome.failure)
        XCTAssertTrue(outcome.cursorState.historyComplete)
        XCTAssertEqual(outcome.cursorState.cursor, 55)
        XCTAssertNil(try db.session(byId: "orphaned"), "The interrupted reconciliation finished")
        let pending = try await db.writer.read { try store.pendingFinalization($0) }
        XCTAssertNil(pending)
    }

    /// Finishing the queue drops the backlog and releases its consumer.
    func testQueueFinishClearsPendingWorkAndEndsConsumption() async throws {
        let queue = IndexIngestionQueue()
        queue.submit(.delete(sessionId: "a"), byteCount: 10)
        queue.submit(.delete(sessionId: "b"), byteCount: 10)
        XCTAssertEqual(queue.pendingCount, 2)

        queue.finish()
        XCTAssertEqual(queue.pendingCount, 0)
        let batch = await queue.nextBatch(maxEntries: 100)
        XCTAssertNil(batch, "A finished queue stops its consumer instead of stalling it")
    }

    func testQueuePreservesSubmissionOrderAcrossBatches() async throws {
        let queue = IndexIngestionQueue()
        for index in 0..<5 { queue.submit(.delete(sessionId: "s\(index)"), byteCount: 1) }
        var seen: [String] = []
        while seen.count < 5, let batch = await queue.nextBatch(maxEntries: 2) {
            for item in batch {
                if case .delete(let sessionId) = item.work { seen.append(sessionId) }
            }
        }
        XCTAssertEqual(seen, ["s0", "s1", "s2", "s3", "s4"])
    }

    // MARK: - Helpers

    /// Wait for submitted work to be applied. Live broadcasts publish no state,
    /// so tests that assert on their result need the queue to be empty first.
    private func drainIngestion(_ sync: SyncManager, timeout: TimeInterval = 5) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while sync.pendingIndexIngestionCount > 0, Date() < deadline {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        // The last dequeued batch may still be inside its transaction.
        try await Task.sleep(nanoseconds: 100_000_000)
    }
}
