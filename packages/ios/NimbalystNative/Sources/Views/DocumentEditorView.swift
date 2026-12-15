#if canImport(UIKit)
import SwiftUI
import WebKit
import GRDB
import os

/// Container view for editing a synced markdown document.
/// Wraps a WKWebView that loads the mobile Lexical editor bundle.
///
/// Bridge protocol:
///   Swift -> JS: `window.nimbalystEditor.loadMarkdown(content)`
///                `window.nimbalystEditor.setReadOnly(boolean)`
///                `window.nimbalystEditor.setAnswerOnly(boolean)`
///   JS -> Swift: `webkit.messageHandlers.editorBridge.postMessage({ type, ... })`
///
/// The bundle only reports user edits (a load never echoes back as a save), and
/// a remote update is not loaded over edits that have not been saved yet; the
/// next save wins, as on Android.
///
/// `answerOnly` opens a run sheet from the session's Overview entry: nothing
/// in it saves except a decision block's answer, which the bundle sends as
/// `decisionAnswered` and native saves like an ordinary edit. What it shows
/// comes only from the stored row (`observeStoredContent`).
public struct DocumentEditorView: View {
    @EnvironmentObject var appState: AppState
    let document: SyncedDocument
    let readOnly: Bool
    let answerOnly: Bool
    let header: AnyView?
    /// Handles a tapped link; return false to fall through to web links.
    let onLink: ((_ href: String, _ title: String?) -> Bool)?

    @State private var isLoading = true
    @StateObject private var edits = DocumentEditState()
    @State private var errorMessage: String?
    @State private var editorWebView: WKWebView?
    /// Answer-only: the stored row, so a newer sheet from any sync path reaches the editor.
    @State private var storedContentCancellable: AnyDatabaseCancellable?
    @Environment(\.scenePhase) private var scenePhase

    public init(document: SyncedDocument, readOnly: Bool = false, answerOnly: Bool = false, header: AnyView? = nil, onLink: ((_ href: String, _ title: String?) -> Bool)? = nil) {
        self.document = document
        self.readOnly = readOnly
        self.answerOnly = answerOnly
        self.header = header
        self.onLink = onLink
    }

    /// Document with content resolved (decrypted on demand if needed).
    private var resolvedDocument: SyncedDocument {
        if document.contentDecrypted != nil {
            return document
        }
        // Try on-demand decryption for bulk-synced documents
        if let content = appState.documentSyncManager?.decryptContentOnDemand(document) {
            var resolved = document
            resolved.contentDecrypted = content
            return resolved
        }
        return document
    }

    public var body: some View {
        ZStack {
            VStack(spacing: 0) {
                if let header { header }
                EditorWebView(
                    document: resolvedDocument,
                    mode: editMode,
                    onReady: {
                        isLoading = false
                        errorMessage = nil
                        // Started once the first content is in the editor: its first
                        // value delivers anything stored during startup (review P2).
                        if editMode == .answerOnly { observeStoredContent() }
                    },
                    onContentChanged: handleContentChanged,
                    onDirtyChanged: { edits.isDirty = $0 },
                    onLinkTapped: handleLink,
                    readEmbedFile: readEmbedFile,
                    onError: { errorMessage = $0 },
                    onWebViewCreated: { editorWebView = $0 }
                )
                .ignoresSafeArea(.container, edges: .bottom)
            }

            if isLoading {
                ProgressView("Loading editor...")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Color(hex: 0x1a1a1a))
            }

            if let error = errorMessage {
                VStack {
                    Spacer()

                    VStack(spacing: 12) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.title2)
                            .foregroundStyle(.orange)

                        Text("Editor Error")
                            .font(.headline)
                            .foregroundStyle(.primary)

                        Text(error)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)

                        HStack(spacing: 12) {
                            Button {
                                copyError(error)
                            } label: {
                                Label("Copy", systemImage: "doc.on.doc")
                            }
                            .buttonStyle(.bordered)

                            Button {
                                errorMessage = nil
                            } label: {
                                Label("Dismiss", systemImage: "xmark")
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(NimbalystColors.primary)
                        }
                    }
                    .padding(16)
                    .frame(maxWidth: 420)
                    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16)
                            .stroke(Color.white.opacity(0.12), lineWidth: 1)
                    )
                    .padding(.horizontal, 16)
                    .padding(.bottom, 20)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle(document.displayName)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar {
            if edits.isDirty {
                ToolbarItem(placement: .primaryAction) {
                    Circle()
                        .fill(NimbalystColors.primary)
                        .frame(width: 8, height: 8)
                }
            }
        }
        .onAppear {
            subscribeToRemoteUpdates()
            // An answer must go out now, not wait in the offline queue until some
            // other screen opens the project's room; the open room also brings
            // newer versions of the sheet into the editor. Idempotent when connected.
            if editMode == .answerOnly {
                appState.documentSyncManager?.connectProject(document.projectId)
            }
        }
        .onDisappear {
            flushPendingSave()
            unsubscribeFromRemoteUpdates()
            storedContentCancellable?.cancel()
            storedContentCancellable = nil
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { flushPendingSave() }
        }
    }

    /// Saves typing still inside the bundle's 500ms debounce. The coordinator
    /// outlives this view value, so the save uses the permission and handler
    /// current when the content arrives, not the ones captured here.
    private func flushPendingSave() {
        (editorWebView as? FormattingWebView)?.coordinator?.flush()
    }

    /// Read-only wins over answer-only; an `.html` file shown as its own embed is never written.
    private var editMode: DocumentEditMode {
        if readOnly || isEmbedOnly { return .readOnly }
        return answerOnly ? .answerOnly : .editable
    }

    /// An `.html` file opened on its own shows as its own embed, never as editable markdown.
    private var isEmbedOnly: Bool { WikiDocuments.isEmbedOnlyFile(document.relativePath) }

    /// The synced text of an `.html` file this document embeds, or why it is unavailable.
    private func readEmbedFile(_ src: String) -> EmbedFileRead {
        guard let path = WikiDocuments.embedPath(src: src, fromRelativePath: document.relativePath) else {
            return .failure("Only .html files in this project can be embedded")
        }
        guard let file = try? appState.databaseManager?.document(forProject: document.projectId, relativePath: path) else {
            return .failure("\(path) has not synced to this device")
        }
        guard let content = file.contentDecrypted ?? appState.documentSyncManager?.decryptContentOnDemand(file) else {
            return .failure("\(path) could not be decrypted")
        }
        return .content(content)
    }

    /// Persists an edit (or, in answer-only mode, an answer); true once it is in
    /// the local cache and sent or queued.
    private func handleContentChanged(_ markdown: String) -> Bool {
        guard editMode != .readOnly, let manager = appState.documentSyncManager else { return false }
        // Encrypt and push to ProjectSyncRoom via DocumentSyncManager. The push
        // queues when offline and writes the local cache; it reports failure
        // only in its log, so the cache is the evidence it worked.
        manager.pushEditedContent(document: document, markdown: markdown, projectId: document.projectId)
        let stored = try? appState.databaseManager?.document(byId: document.id)
        return stored?.contentDecrypted == markdown
    }

    private func handleLink(_ href: String, _ title: String?) {
        if onLink?(href, title) == true { return }
        guard let url = URL(string: href.trimmingCharacters(in: .whitespaces)),
              let scheme = url.scheme?.lowercased(),
              ["http", "https", "mailto"].contains(scheme) else { return }
        UIApplication.shared.open(url)
    }

    private func copyError(_ error: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = [
            "Document Editor Error",
            "=====================",
            "Document: \(document.displayName)",
            "Document ID: \(document.id)",
            "",
            error,
        ].joined(separator: "\n")
        #endif
    }

    /// Subscribe to remote content updates for this document's syncId.
    private func subscribeToRemoteUpdates() {
        // The editor shows an `.html` file as an embed of itself, not its text.
        // Answer-only mode loads only from the stored row (`observeStoredContent`),
        // which every live broadcast writes first.
        guard !isEmbedOnly, editMode != .answerOnly else { return }
        let syncId = document.id
        let edits = edits
        appState.documentSyncManager?.onRemoteContentUpdate = { [syncId] remoteSyncId, newMarkdown in
            guard remoteSyncId == syncId, let webView = editorWebView else { return }
            // Update the editor content via the JS bridge. With unsaved body
            // edits the bundle defers it: the frontmatter is taken now (the
            // phone never edits it), the body edits win on their next save
            // (last write wins), and undoing them shows the remote body.
            let escaped = newMarkdown
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\"", with: "\\\"")
                .replacingOccurrences(of: "\n", with: "\\n")
                .replacingOccurrences(of: "\r", with: "\\r")
                .replacingOccurrences(of: "\t", with: "\\t")
            let call = edits.shouldLoadRemote() ? "loadMarkdown" : "deferRemote"
            // Loaded or deferred, the remote version is what the cache holds now.
            (webView as? FormattingWebView)?.coordinator?.ledger.loaded(newMarkdown)
            webView.evaluateJavaScript("window.nimbalystEditor.\(call)(\"\(escaped)\")", completionHandler: nil)
        }
    }

    private func unsubscribeFromRemoteUpdates() {
        appState.documentSyncManager?.onRemoteContentUpdate = nil
    }

    /// Answer-only mode: the stored row is the only thing that loads the editor
    /// after the first load. It catches a newer sheet from a live broadcast or
    /// from the sync response when the room connects, and this phone's own
    /// saved answer, all through one path; text equal to what was last loaded
    /// is skipped.
    private func observeStoredContent() {
        guard let db = appState.databaseManager else { return }
        storedContentCancellable?.cancel()
        let syncId = document.id
        let docSync = appState.documentSyncManager
        let observation = ValueObservation.tracking { db in try SyncedDocument.fetchOne(db, id: syncId) }
        storedContentCancellable = observation.start(
            in: db.writer,
            onError: { _ in },
            onChange: { stored in
                guard let stored,
                      let coordinator = (editorWebView as? FormattingWebView)?.coordinator
                else { return }
                let text = stored.contentDecrypted ?? docSync?.decryptContentOnDemand(stored)
                if coordinator.answerOnly.shouldLoad(text), let text { coordinator.loadMarkdown(text) }
            }
        )
    }
}

enum EmbedFileRead: Equatable {
    case content(String)
    case failure(String)
}

/// Whether the open editor holds edits that have not been pushed yet.
@MainActor
final class DocumentEditState: ObservableObject {
    @Published var isDirty = false

    func shouldLoadRemote() -> Bool { !isDirty }
}

// MARK: - FormattingWebView (adds Bold/Italic/Code to native edit menu)

class FormattingWebView: WKWebView {
    /// The editor's coordinator, for saves that must outlive the SwiftUI view value.
    weak var coordinator: EditorWebView.Coordinator?

    private func formatText(_ format: String) {
        evaluateJavaScript("window.nimbalystEditor.formatText('\(format)')", completionHandler: nil)
    }

    @objc private func formatBold() { formatText("bold") }
    @objc private func formatItalic() { formatText("italic") }
    @objc private func formatCode() { formatText("code") }
    @objc private func formatStrikethrough() { formatText("strikethrough") }

    override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)

        let formatActions = [
            UIAction(title: "Bold", image: UIImage(systemName: "bold")) { [weak self] _ in
                self?.formatBold()
            },
            UIAction(title: "Italic", image: UIImage(systemName: "italic")) { [weak self] _ in
                self?.formatItalic()
            },
            UIAction(title: "Code", image: UIImage(systemName: "chevron.left.forwardslash.chevron.right")) { [weak self] _ in
                self?.formatCode()
            },
            UIAction(title: "Strikethrough", image: UIImage(systemName: "strikethrough")) { [weak self] _ in
                self?.formatStrikethrough()
            },
        ]

        let formatMenu = UIMenu(title: "", options: .displayInline, children: formatActions)
        builder.insertSibling(formatMenu, afterMenu: .standardEdit)
    }
}

// MARK: - Editor Web View (UIViewRepresentable)

struct EditorWebView: UIViewRepresentable {
    let document: SyncedDocument
    var mode: DocumentEditMode = .editable
    let onReady: () -> Void
    let onContentChanged: (String) -> Bool
    let onDirtyChanged: (Bool) -> Void
    var onLinkTapped: (String, String?) -> Void = { _, _ in }
    var readEmbedFile: (String) -> EmbedFileRead = { _ in .failure("Embeds are unavailable here") }
    let onError: (String) -> Void
    let onWebViewCreated: (WKWebView) -> Void

    private static let logger = Logger(subsystem: "com.nimbalyst.app", category: "EditorWebView")

    func makeCoordinator() -> Coordinator {
        Coordinator(
            document: document,
            mode: mode,
            onReady: onReady,
            onContentChanged: onContentChanged,
            onDirtyChanged: onDirtyChanged,
            onLinkTapped: onLinkTapped,
            readEmbedFile: readEmbedFile,
            onError: onError
        )
    }

    func makeUIView(context: Context) -> FormattingWebView {
        let config = WKWebViewConfiguration()

        let contentController = WKUserContentController()
        contentController.add(context.coordinator, name: "editorBridge")

        // Inject error handler
        let errorScript = WKUserScript(
            source: """
            function isBenignWindowErrorMessage(message) {
                return message === 'ResizeObserver loop completed with undelivered notifications.';
            }
            window.onerror = function(msg, url, line, col, error) {
                var messageText = error && error.message ? error.message : String(msg);
                if (isBenignWindowErrorMessage(messageText)) {
                    return true;
                }
                window.webkit.messageHandlers.editorBridge.postMessage({
                    type: 'error',
                    message: msg + ' at ' + url + ':' + line + ':' + col,
                    stack: error ? error.stack : ''
                });
            };
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        contentController.addUserScript(errorScript)

        config.userContentController = contentController
        config.preferences.setValue(true, forKey: "allowFileAccessFromFileURLs")
        config.setURLSchemeHandler(HtmlEmbedShellSchemeHandler(), forURLScheme: HtmlEmbedShellSchemeHandler.scheme)

        let webView = FormattingWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 0.1, green: 0.1, blue: 0.1, alpha: 1)
        webView.scrollView.backgroundColor = UIColor(red: 0.1, green: 0.1, blue: 0.1, alpha: 1)
        webView.scrollView.keyboardDismissMode = .interactive
        webView.allowsBackForwardNavigationGestures = false

        context.coordinator.webView = webView
        webView.coordinator = context.coordinator
        DispatchQueue.main.async {
            onWebViewCreated(webView)
        }

        // Load the editor HTML from the bundle
        if let editorURL = Bundle.main.url(forResource: "editor", withExtension: "html", subdirectory: "editor-dist") {
            let dirURL = editorURL.deletingLastPathComponent()
            webView.loadFileURL(editorURL, allowingReadAccessTo: dirURL)
        } else {
            Self.logger.error("Editor bundle not found in app bundle")
            onError("Editor bundle not found. Rebuild the app.")
        }

        return webView
    }

    func updateUIView(_ webView: FormattingWebView, context: Context) {
        // Content updates are handled via the bridge, not SwiftUI re-renders.
        // Permission and handlers can change while the editor is open (the wiki
        // turns unsupported, a page turns malformed, links resolve against a
        // newer snapshot), so the coordinator always uses the latest ones.
        let coordinator = context.coordinator
        coordinator.onContentChanged = onContentChanged
        coordinator.onLinkTapped = onLinkTapped
        coordinator.readEmbedFile = readEmbedFile
        coordinator.setMode(mode)
    }

    // MARK: - Coordinator

    class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        private let logger = Logger(subsystem: "com.nimbalyst.app", category: "EditorCoordinator")

        let document: SyncedDocument
        private(set) var mode: DocumentEditMode
        /// Answer-only: what was last loaded and the newest answer revision.
        var answerOnly = AnswerOnlyEditor()
        let onReady: () -> Void
        var onContentChanged: (String) -> Bool
        let onDirtyChanged: (Bool) -> Void
        var onLinkTapped: (String, String?) -> Void
        var readEmbedFile: (String) -> EmbedFileRead
        let onError: (String) -> Void
        weak var webView: WKWebView?
        private var hasLoadedContent = false
        var ledger = EditorSaveLedger()

        init(
            document: SyncedDocument,
            mode: DocumentEditMode,
            onReady: @escaping () -> Void,
            onContentChanged: @escaping (String) -> Bool,
            onDirtyChanged: @escaping (Bool) -> Void,
            onLinkTapped: @escaping (String, String?) -> Void,
            readEmbedFile: @escaping (String) -> EmbedFileRead,
            onError: @escaping (String) -> Void
        ) {
            self.document = document
            self.mode = mode
            self.onReady = onReady
            self.onContentChanged = onContentChanged
            self.onDirtyChanged = onDirtyChanged
            self.onLinkTapped = onLinkTapped
            self.readEmbedFile = readEmbedFile
            self.onError = onError
        }

        /// Saves with the permission and handler current now (they follow the
        /// view through `updateUIView`), then tells the bundle the outcome.
        func persist(_ markdown: String, revision: Int?) {
            // A teardown save of text native already wrote must not overwrite a
            // remote version persisted since.
            guard ledger.shouldPersist(markdown, revision: revision) else { return }
            // Answer-only mode saves nothing but `decisionAnswered`.
            let ok = mode == .editable && onContentChanged(markdown)
            if ok { ledger.persisted(markdown) }
            if let revision {
                webView?.evaluateJavaScript("window.nimbalystEditor && window.nimbalystEditor.saveResult(\(revision), \(ok))", completionHandler: nil)
            }
        }

        /// A decision answer from answer-only mode: the loaded file with one
        /// block sealed, saved with the same function as an ordinary edit. A
        /// replayed revision is ignored. Nothing is loaded here: on success the
        /// stored-row observer sees the saved text and loads it; on failure the
        /// block stays open with the choice intact.
        func persistAnswer(_ markdown: String, revision: Int) {
            guard mode == .answerOnly else {
                answerResult(revision, ok: false, error: "Answers cannot be saved from here.")
                return
            }
            guard let ok = answerOnly.answer(revision: revision, save: { onContentChanged(markdown) }) else { return }
            logger.info("Decision answer revision \(revision) \(ok ? "saved" : "not saved")")
            answerResult(revision, ok: ok, error: nil)
        }

        /// Loads the stored copy into the bundle (answer-only mode).
        func loadMarkdown(_ content: String) {
            answerOnly.loaded(content)
            let literal = (try? JSONSerialization.data(withJSONObject: content, options: .fragmentsAllowed))
                .flatMap { String(data: $0, encoding: .utf8) } ?? "\"\""
            webView?.evaluateJavaScript("window.nimbalystEditor && window.nimbalystEditor.loadMarkdown(\(literal))", completionHandler: nil)
        }

        private func answerResult(_ revision: Int, ok: Bool, error: String?) {
            let errorLiteral = error.flatMap { value -> String? in
                guard let data = try? JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed) else { return nil }
                return String(data: data, encoding: .utf8)
            } ?? "null"
            webView?.evaluateJavaScript("window.nimbalystEditor && window.nimbalystEditor.answerResult(\(revision), \(ok), \(errorLiteral))", completionHandler: nil)
        }

        /// Takes the bundle's unsaved content now (the editor is closing or the
        /// app leaving the foreground) and persists it. The completion holds the
        /// coordinator and web view, so the save and its ack finish even after
        /// SwiftUI has dropped the view.
        func flush() {
            guard mode == .editable, let webView else { return }
            webView.evaluateJavaScript("window.nimbalystEditor ? window.nimbalystEditor.flush() : null") { result, _ in
                withExtendedLifetime(webView) {
                    guard let request = result as? [String: Any],
                          let markdown = request["content"] as? String else { return }
                    self.persist(markdown, revision: (request["revision"] as? NSNumber)?.intValue)
                }
            }
        }

        func setMode(_ value: DocumentEditMode) {
            guard value != mode else { return }
            mode = value
            if hasLoadedContent {
                webView?.evaluateJavaScript(Self.modeScript(value), completionHandler: nil)
            }
        }

        static func modeScript(_ mode: DocumentEditMode) -> String {
            switch mode {
            case .answerOnly: return "window.nimbalystEditor.setAnswerOnly(true)"
            case .readOnly: return "window.nimbalystEditor.setAnswerOnly(false); window.nimbalystEditor.setReadOnly(true)"
            case .editable: return "window.nimbalystEditor.setAnswerOnly(false); window.nimbalystEditor.setReadOnly(false)"
            }
        }

        // MARK: - WKScriptMessageHandler

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: Any],
                  let type = body["type"] as? String else { return }

            switch type {
            case "editorReady":
                logger.info("Editor ready, loading content")
                answerOnly.ready()
                loadContent()
                onReady()

            case "contentChanged":
                if let markdown = body["content"] as? String {
                    let revision = (body["revision"] as? NSNumber)?.intValue
                    DispatchQueue.main.async { [weak self] in
                        self?.persist(markdown, revision: revision)
                    }
                }

            case "decisionAnswered":
                if let markdown = body["content"] as? String,
                   let revision = (body["revision"] as? NSNumber)?.intValue {
                    DispatchQueue.main.async { [weak self] in
                        self?.persistAnswer(markdown, revision: revision)
                    }
                }

            case "linkClicked":
                if let href = body["href"] as? String {
                    let title = body["title"] as? String
                    DispatchQueue.main.async { [weak self] in
                        self?.onLinkTapped(href, title)
                    }
                }

            case "readEmbedFile":
                guard let requestId = (body["requestId"] as? NSNumber)?.intValue,
                      let src = body["src"] as? String else { return }
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    let js = Self.embedFileResultScript(requestId: requestId, result: self.readEmbedFile(src))
                    self.webView?.evaluateJavaScript(js, completionHandler: nil)
                }

            case "dirty":
                if let isDirty = body["isDirty"] as? Bool {
                    DispatchQueue.main.async { [weak self] in
                        self?.onDirtyChanged(isDirty)
                    }
                }

            case "error":
                let errorMsg = body["message"] as? String ?? "Unknown editor error"
                if errorMsg.contains("ResizeObserver loop completed with undelivered notifications.") {
                    return
                }
                logger.error("Editor error: \(errorMsg)")
                DispatchQueue.main.async { [weak self] in
                    self?.onError(errorMsg)
                }

            default:
                break
            }
        }

        // MARK: - WKNavigationDelegate

        /// The web view only ever shows the bundled editor; links are handled
        /// through the bridge (`linkClicked`), never by navigating the editor away.
        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
        ) {
            let url = navigationAction.request.url
            if navigationAction.navigationType == .other, url?.isFileURL == true, url?.lastPathComponent == "editor.html" {
                decisionHandler(.allow)
                return
            }
            // An embed's sandbox frame loads the shell; links inside it reach
            // native through the bundle (`linkClicked`), never as navigations.
            if navigationAction.targetFrame?.isMainFrame == false,
               let scheme = url?.scheme?.lowercased(), scheme == HtmlEmbedShellSchemeHandler.scheme || scheme == "about" {
                decisionHandler(.allow)
                return
            }
            if navigationAction.navigationType == .linkActivated, let url {
                let href = url.absoluteString
                DispatchQueue.main.async { [weak self] in self?.onLinkTapped(href, nil) }
            }
            decisionHandler(.cancel)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            logger.info("Editor HTML loaded")
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            logger.error("Editor navigation failed: \(error.localizedDescription)")
            DispatchQueue.main.async { [weak self] in
                self?.onError("Failed to load editor: \(error.localizedDescription)")
            }
        }

        // MARK: - Content Loading

        /// An `.html` file shown on its own: one embed of itself, resolved beside itself.
        static func selfEmbedMarkdown(relativePath: String) -> String {
            let name = WikiFormat.basename(relativePath)
            let label = name.replacingOccurrences(of: "[", with: "").replacingOccurrences(of: "]", with: "")
            return "[\(label)](<\(name)>)"
        }

        /// The bundle call answering `readEmbedFile`; strings are JSON-encoded, never spliced.
        static func embedFileResultScript(requestId: Int, result: EmbedFileRead) -> String {
            func literal(_ value: String) -> String {
                guard let data = try? JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed),
                      let json = String(data: data, encoding: .utf8) else { return "null" }
                return json
            }
            switch result {
            case .content(let text):
                return "window.nimbalystEditor && window.nimbalystEditor.embedFileResult(\(requestId), \(literal(text)))"
            case .failure(let reason):
                return "window.nimbalystEditor && window.nimbalystEditor.embedFileResult(\(requestId), null, \(literal(reason)))"
            }
        }

        private func loadContent() {
            guard !hasLoadedContent else { return }
            hasLoadedContent = true

            let content = WikiDocuments.isEmbedOnlyFile(document.relativePath)
                ? Self.selfEmbedMarkdown(relativePath: document.relativePath)
                : document.contentDecrypted ?? ""
            ledger.loaded(content)
            answerOnly.loaded(content)
            // Escape for JS string
            let escaped = content
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\"", with: "\\\"")
                .replacingOccurrences(of: "\n", with: "\\n")
                .replacingOccurrences(of: "\r", with: "\\r")
                .replacingOccurrences(of: "\t", with: "\\t")

            var js = "window.nimbalystEditor.loadMarkdown(\"\(escaped)\")"
            if mode != .editable { js += "; " + Self.modeScript(mode) }
            webView?.evaluateJavaScript(js) { [weak self] _, error in
                if let error = error {
                    self?.logger.error("Failed to load markdown: \(error.localizedDescription)")
                }
            }
        }
    }
}

#endif
