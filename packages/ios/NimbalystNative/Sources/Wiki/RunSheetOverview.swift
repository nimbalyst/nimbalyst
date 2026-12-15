import Foundation

/// The session screen's "Overview" entry: the run sheet that covers a session,
/// and how a sheet opened from it is shown and answered.
///
/// Mirrors `resolveRunSheetForSession` in
/// `packages/electron/src/main/services/runSheet/runSheetDiscovery.ts`: start
/// with the session itself and follow the spawn edge (`createdBySessionId`)
/// upward until a session id names a synced file at
/// `nimbalyst-local/orchestration/<id>.md` whose frontmatter has `runSheet:`.
/// A same-named file without it (an older ledger) is not a sheet, and the walk
/// goes on. The phone only sees the files synced for the session's project, so
/// a sheet kept in a worktree is not found here. The desktop also follows a
/// moved session's original spawner, which the phone does not receive.
public enum RunSheetOverview {
    public static let directory = "nimbalyst-local/orchestration"
    /// The desktop walk's runaway bound.
    public static let maxWalk = 256

    /// What the walk needs from one session row.
    public struct SessionLink: Equatable {
        public var createdBySessionId: String?
        public init(createdBySessionId: String?) { self.createdBySessionId = createdBySessionId }
    }

    public struct Found: Equatable {
        public var coordinatorSessionId: String
        /// Relative to the project root.
        public var relativePath: String
        public init(coordinatorSessionId: String, relativePath: String) {
            self.coordinatorSessionId = coordinatorSessionId
            self.relativePath = relativePath
        }
    }

    public static func sheetRelativePath(coordinatorSessionId: String) -> String {
        "\(directory)/\(coordinatorSessionId).md"
    }

    /// True when `text` starts with frontmatter that has a top-level `runSheet` key.
    public static func hasRunSheetFrontmatter(_ text: String) -> Bool {
        // "\r\n" is one Character in Swift, so split only after normalizing it.
        var body = Substring(text.replacingOccurrences(of: "\r\n", with: "\n"))
        if body.hasPrefix("\u{FEFF}") { body = body.dropFirst() }
        var lines = body.split(separator: "\n", omittingEmptySubsequences: false).makeIterator()
        guard let first = lines.next(), isDelimiter(first) else { return false }
        var sawKey = false
        while let line = lines.next() {
            if isDelimiter(line) { return sawKey }
            if line.hasPrefix("runSheet") {
                let rest = line.dropFirst("runSheet".count).drop(while: { $0 == " " || $0 == "\t" })
                if rest.hasPrefix(":") { sawKey = true }
            }
        }
        // Never closed: not frontmatter.
        return false
    }

    private static func isDelimiter(_ line: Substring) -> Bool {
        var value = line
        while value.last == " " || value.last == "\t" { value = value.dropLast() }
        return value == "---"
    }

    /// The sheet covering `sessionId`, or nil. `spawnerOf` answers nil for a
    /// session this device does not have, which ends the walk (as on the
    /// desktop). `sheetContent` answers the synced, decrypted text of a
    /// project-relative path, or nil when it is not on this device. Bounded by
    /// `maxWalk` and a visited set, so a cycle in the spawn edges ends it.
    public static func findSheet(
        startingAt sessionId: String,
        spawnerOf: (String) -> SessionLink?,
        sheetContent: (String) -> String?
    ) -> Found? {
        var seen = Set<String>()
        var current: String? = sessionId
        while let id = current, !id.isEmpty, !seen.contains(id), seen.count < maxWalk {
            seen.insert(id)
            guard let link = spawnerOf(id) else { return nil }
            let path = sheetRelativePath(coordinatorSessionId: id)
            if let content = sheetContent(path), hasRunSheetFrontmatter(content) {
                return Found(coordinatorSessionId: id, relativePath: path)
            }
            current = link.createdBySessionId
        }
        return nil
    }
}

import GRDB

extension RunSheetOverview {
    /// What the walk reads, so an observation can tell when it must run again:
    /// the project's spawn edges and the stamps of the synced files under the
    /// orchestration folder.
    struct WalkInputs: Equatable {
        /// Session id to its `createdBySessionId`, for every session in the project.
        var spawners: [String: String?]
        /// Relative path to (sync id, content hash, updated at).
        var files: [String: FileStamp]

        struct FileStamp: Equatable {
            var syncId: String
            var contentHash: String?
            var updatedAt: Int
        }

        static func fetch(_ db: Database, projectId: String) throws -> WalkInputs {
            var spawners: [String: String?] = [:]
            for row in try Row.fetchAll(db, sql: "SELECT id, createdBySessionId FROM sessions WHERE projectId = ?", arguments: [projectId]) {
                spawners[row["id"]] = .some(row["createdBySessionId"])
            }
            var files: [String: FileStamp] = [:]
            let rows = try SyncedDocument
                .filter(SyncedDocument.Columns.projectId == projectId)
                .filter(SyncedDocument.Columns.relativePath.like("\(directory)/%"))
                .fetchAll(db)
            for doc in rows {
                files[doc.relativePath] = FileStamp(syncId: doc.id, contentHash: doc.contentHash, updatedAt: doc.updatedAt)
            }
            return WalkInputs(spawners: spawners, files: files)
        }
    }

    /// Runs the walk for `sessionId` now and whenever a session of the project
    /// arrives or changes its spawn edge, or a synced file under the
    /// orchestration folder changes (review P5). Ancestors are looked up in the
    /// session's own project, as the desktop looks them up in its workspace.
    /// `content` decrypts a candidate file; it runs only for files the walk reaches.
    @MainActor
    public static func observe(
        in database: DatabaseManager,
        projectId: String,
        sessionId: String,
        content: @escaping @MainActor (SyncedDocument) -> String?,
        onChange: @escaping @MainActor (Found?) -> Void
    ) -> AnyDatabaseCancellable {
        ValueObservation
            .tracking { db in try WalkInputs.fetch(db, projectId: projectId) }
            .removeDuplicates()
            .start(
                in: database.writer,
                onError: { error in print("Run sheet observation error: \(error)") },
                // Delivered on the main queue (GRDB's default scheduling).
                onChange: { inputs in MainActor.assumeIsolated {
                    onChange(findSheet(
                        startingAt: sessionId,
                        spawnerOf: { id in inputs.spawners[id].map { SessionLink(createdBySessionId: $0) } },
                        sheetContent: { path in
                            guard let stamp = inputs.files[path],
                                  let doc = try? database.document(byId: stamp.syncId) else { return nil }
                            return content(doc)
                        }
                    ))
                } }
            )
    }
}

/// How an open document may be written from the phone.
public enum DocumentEditMode: Equatable {
    /// Ordinary documents: every edit saves.
    case editable
    /// Nothing saves.
    case readOnly
    /// A run sheet opened from the session's Overview entry: nothing saves
    /// except the answer to a decision block, which the bundle sends as its
    /// own message with the whole file sealed at that one block.
    case answerOnly
}

/// The two facts an answer-only editor keeps, without UIKit so they are
/// testable. Answers are saved exactly as ordinary edits are (last write
/// wins); the stored row is the only authority for what the editor shows.
public struct AnswerOnlyEditor {
    /// The text native last passed to `loadMarkdown`. Never advanced by a save:
    /// the stored-row observer loads the saved answer because it differs.
    public private(set) var lastLoadedInWebView: String?
    /// The newest answer revision taken from the bundle; a replay is ignored.
    private var lastAnswerRevision = 0

    public init() {}

    /// The bundle (re)started: its revisions number from 1 again.
    public mutating func ready() { lastAnswerRevision = 0 }

    /// Native called `loadMarkdown` with `text`.
    public mutating func loaded(_ text: String) { lastLoadedInWebView = text }

    /// Whether a stored copy should be loaded into the editor.
    public func shouldLoad(_ stored: String?) -> Bool {
        guard let stored else { return false }
        return stored != lastLoadedInWebView
    }

    /// Saves an answer with the ordinary save function. Nil for a replayed
    /// revision (ignored: no second save, no reply of its own); otherwise
    /// whether the save reported the row written and the push sent or queued.
    public mutating func answer(revision: Int, save: () -> Bool) -> Bool? {
        guard revision > lastAnswerRevision else { return nil }
        lastAnswerRevision = revision
        return save()
    }
}

/// A file opened from the session screen; `answerOnly` for the Overview entry's run sheet.
struct OpenedDocument: Identifiable {
    var document: SyncedDocument
    var answerOnly = false
    var id: String { "\(document.id)|\(answerOnly)" }
}
