import SwiftUI
import Combine
import GRDB

/// Stable identities shared by sidebar links, notification taps, and the detail pane.
public enum WorkspaceSelection: Hashable {
    case session(String)
    case document(String)
    /// A team console page (Team Wiki / Team Trackers), shown in `PagesView`.
    case pages(ConsoleRoute)
}

@MainActor
final class WorkspaceNavigationState: ObservableObject {
    @Published var hostDeviceId: String?
    @Published private(set) var project: Project?
    @Published private(set) var selection: WorkspaceSelection?
    @Published var compactColumn: NavigationSplitViewColumn = .sidebar
    /// The tab the current project is on. Changed by `chooseTab`, and restored
    /// per project; what is shown also depends on the tabs the project has.
    @Published private(set) var tab: ProjectTab = .sessions
    /// The project list over the current project: a drawer in the compact
    /// layout, the sidebar column in the wide one.
    @Published var isProjectListPresented = false
    @Published var isSettingsPresented = false
    @Published private(set) var hosts: [DeviceInfo] = []
    /// Outlives `hosts`, which is empty from foreground until the socket reconnects.
    /// Changes only alongside a `hosts` write, so it needs no publisher of its own.
    private var knownDesktopIds: Set<String> = []
    /// Same lifetime as `knownDesktopIds`: an empty roster while reconnecting keeps the last answer.
    private(set) var hasMultipleHosts = false
    private var hostSubscription: AnyCancellable?
    private weak var hostSource: AnyObject?
    private var composeStates: [String: SessionComposeState] = [:]
    /// The sidebar choice made in the wide layout. Compact adaptation rewrites
    /// the split view's visibility, so rotating back restores this instead.
    /// Persisted so the choice also survives relaunch.
    private(set) var wideColumnVisibility: NavigationSplitViewVisibility
    private let defaults: UserDefaults
    private static let sidebarHiddenKey = "workspace.wideSidebarHidden"
    private static let lastTabsKey = "workspace.lastTabByProject"
    private static let lastProjectKey = "workspace.lastProject"
    /// `ProjectTab` raw values by account, then project id: the tab each project
    /// was left on. Two accounts can have a project at the same path.
    private var lastTabs: [String: [String: String]]
    /// The account the last project and tabs are stored under, so another account never restores them.
    private var accountId = ""
    /// The swipe on the drawer. Held, not published: only the drawer follows the finger.
    let drawerDrag = ProjectDrawerDrag()

    init(project: Project? = nil, defaults: UserDefaults = .standard) {
        self.project = project
        self.defaults = defaults
        wideColumnVisibility = defaults.bool(forKey: Self.sidebarHiddenKey) ? .detailOnly : .all
        lastTabs = defaults.dictionary(forKey: Self.lastTabsKey) as? [String: [String: String]] ?? [:]
        if let project { tab = lastTab(for: project.id) ?? .sessions }
    }

    // MARK: Projects and tabs

    /// Reopens the project the app was last in, once its account's database is
    /// open. A notification or link that already chose a destination wins.
    func restoreLastProject(database: DatabaseManager?, accountId: String?) {
        self.accountId = accountId ?? ""
        guard project == nil, selection == nil, let database,
              let stored = defaults.dictionary(forKey: Self.lastProjectKey) as? [String: String],
              stored["account"] == self.accountId, let id = stored["project"],
              let last = try? database.writer.read({ try Project.fetchOne($0, key: id) }) else { return }
        chooseProject(last)
    }

    private func rememberProject(_ project: Project?) {
        guard let project else { return }
        defaults.set(["account": accountId, "project": project.id], forKey: Self.lastProjectKey)
    }

    /// The tab a project was left on, or nil when it has not been left on one.
    func lastTab(for projectId: String) -> ProjectTab? {
        lastTabs[accountId]?[projectId].flatMap(ProjectTab.init(rawValue:))
    }

    /// The user's choice of tab. A fallback for a tab the project lost is not a
    /// choice and never comes through here, so the remembered tab survives it.
    func chooseTab(_ tab: ProjectTab) {
        selection = nil
        self.tab = tab
        rememberTab()
    }

    private func rememberTab() {
        guard let project else { return }
        lastTabs[accountId, default: [:]][project.id] = tab.rawValue
        defaults.set(lastTabs, forKey: Self.lastTabsKey)
    }

    /// A pick from the project list. The current project is already where it
    /// was left, so picking it only closes the list.
    func pickProject(_ project: Project) {
        guard project.id != self.project?.id else {
            dismissProjectList()
            return
        }
        chooseProject(project)
    }

    /// The list is a sidebar column when wide and an overlay when compact. An
    /// open session fills the compact screen, so the list does not follow it there.
    func layoutBecameCompact() {
        if selection != nil { dismissProjectList() }
    }

    // Own this subscription outside View.body: a fresh AnyPublisher replays
    // presence on every render, and writing hosts schedules the next render.
    func observeHosts(source: AnyObject, publisher: AnyPublisher<[DeviceInfo], Never>) {
        guard hostSource !== source else { return }
        hostSource = source
        hostSubscription?.cancel()
        hostSubscription = publisher.sink { [weak self] devices in
            guard let self else { return }
            let roster = DeviceRoster.recent(devices.filter { $0.type == "desktop" || $0.type == "headless" })
            for device in roster {
                if device.type == "desktop" { knownDesktopIds.insert(device.deviceId) }
                else { knownDesktopIds.remove(device.deviceId) }
            }
            if !roster.isEmpty { hasMultipleHosts = roster.count > 1 }
            hosts = roster
            adoptDefaultHost(from: hosts)
        }
    }

    /// Desktop-created sessions carry no hostDeviceId and are listed under a desktop.
    var includesUnattributedSessions: Bool {
        hostDeviceId.map(knownDesktopIds.contains) ?? false
    }

    /// With one computer there is nothing to choose, and filtering would hide
    /// sessions recorded under that computer's older device ids.
    var sessionListHostFilter: String? {
        hasMultipleHosts ? hostDeviceId : nil
    }

    var isSelectedHostConnected: Bool {
        hosts.contains { device in
            device.isOnline != false && (hostDeviceId.map { $0 == device.deviceId } ?? (device.type == "desktop"))
        }
    }

    func stopObservingHosts() {
        hostSubscription?.cancel()
        hostSubscription = nil
        hostSource = nil
        if !hosts.isEmpty { hosts = [] }
    }

    func adoptDefaultHost(from hosts: [DeviceInfo]) {
        // Re-subscribing during layout replays the current roster. Publishing
        // nil over nil here invalidates navigation and can prevent first paint.
        guard hostDeviceId == nil,
              let defaultHost = hosts.first(where: { $0.type == "desktop" && $0.isOnline != false }) else { return }
        hostDeviceId = defaultHost.deviceId
    }

    func chooseProject(_ project: Project?) {
        selection = nil
        self.project = project
        tab = project.flatMap { lastTab(for: $0.id) } ?? .sessions
        rememberProject(project)
        rememberTab()
        compactColumn = .sidebar
        dismissProjectList()
    }

    func select(_ selection: WorkspaceSelection?) {
        self.selection = selection
        guard selection != nil else { return }
        compactColumn = .detail
        // Notifications, voice and links land here too: nothing may cover the destination.
        dismissOverlays()
    }

    /// Writes only what changes: an equal write still publishes, and a render in
    /// the middle of the split view's own adaptation can leave a column hidden.
    private func dismissOverlays() {
        dismissProjectList()
        if isSettingsPresented { isSettingsPresented = false }
    }

    /// Also ends a swipe still under the finger, opening or closing: letting go
    /// of it must not bring the drawer back over what was navigated to.
    private func dismissProjectList() {
        drawerDrag.invalidate()
        if isProjectListPresented { isProjectListPresented = false }
    }

    /// The finger left the drawer. Does nothing when navigation ended the swipe first.
    func finishDrawerDrag(wasOpen: Bool, _ end: ProjectDrawerDrag.End) {
        guard drawerDrag.finish() else { return }
        switch end {
        case .released(let travel, let velocity):
            isProjectListPresented = DrawerSwipe.settlesOpen(wasOpen: wasOpen, travel: travel, velocity: velocity)
        case .cancelled:
            isProjectListPresented = wasOpen
        }
    }

    /// A detail's own Back (Pages hides the system one): clear it and show the sidebar.
    func leaveDetail() {
        selection = nil
        compactColumn = .sidebar
    }

    /// Only wide-layout writes are the user's; compact writes are SwiftUI collapsing columns.
    func recordColumnVisibility(_ visibility: NavigationSplitViewVisibility, isWide: Bool) {
        guard isWide, visibility != wideColumnVisibility else { return }
        wideColumnVisibility = visibility
        defaults.set(visibility == .detailOnly, forKey: Self.sidebarHiddenKey)
    }

    func composeState(for sessionId: String) -> SessionComposeState {
        if let existing = composeStates[sessionId] { return existing }
        let state = SessionComposeState()
        composeStates[sessionId] = state
        return state
    }

    func clearAccount() {
        hostDeviceId = nil
        knownDesktopIds = []
        hasMultipleHosts = false
        composeStates.removeAll()
        chooseProject(nil)
        dismissOverlays()
        // The next account starts at the project list, now and after a relaunch.
        defaults.removeObject(forKey: Self.lastProjectKey)
    }

    func openSession(_ sessionId: String, database: DatabaseManager?) {
        let plan = SessionNavigation.plan(for: sessionId, in: database)
        hostDeviceId = host(for: try? database?.session(byId: sessionId))
        adoptProject(plan.project)
        select(.session(sessionId))
    }

    /// The project of a session opened from outside the list. Back from it leads
    /// to that project's sessions, whichever tab the project was left on.
    private func adoptProject(_ project: Project?) {
        if project?.id != self.project?.id { tab = .sessions }
        self.project = project
        rememberProject(project)
    }

    /// A late sync response must not replace a newer sidebar choice.
    func adoptResolvedSession(_ session: Session, database: DatabaseManager?) {
        guard selection == .session(session.id) else { return }
        hostDeviceId = host(for: session)
        adoptProject(SessionNavigation.plan(for: session.id, in: database).project)
    }

    /// Desktop-created sessions carry no hostDeviceId and are listed under a desktop.
    /// Clearing the computer for them would unscope the list and end a voice conversation.
    private func host(for session: Session?) -> String? {
        if let owner = session?.hostDeviceId { return owner }
        if hosts.contains(where: { $0.deviceId == hostDeviceId && $0.type == "desktop" }) { return hostDeviceId }
        // The roster keeps offline installations; landing on one strands creation.
        let desktops = hosts.filter { $0.type == "desktop" }
        return (desktops.first(where: { $0.isOnline != false }) ?? desktops.first)?.deviceId ?? hostDeviceId
    }
}

extension AppState {
    /// Whether the chosen computer is there. Demo data has none, and shows as connected.
    func isComputerConnected(_ navigation: WorkspaceNavigationState) -> Bool {
        #if DEBUG
        if screenshotMode { return !screenshotComputerOffline }
        #endif
        // The roster can outlive the phone's own connection.
        return isConnected && navigation.isSelectedHostConnected
    }
}

/// The activity counts last shown and whose they are. They outlast a change of
/// computer, but another account's or database's are never shown: its projects
/// can have the same ids.
struct HeldProjectActivity {
    struct Owner: Equatable {
        var account: String?
        var database: ObjectIdentifier?
    }

    var owner = Owner()
    var counts: [String: ProjectActivity] = [:]

    func counts(for current: Owner) -> [String: ProjectActivity] {
        current == owner ? counts : [:]
    }
}

/// Keep the same split view and selection mounted as SwiftUI expands/collapses columns.
struct WorkspaceNavigationView: View {
    @EnvironmentObject private var appState: AppState
    @ObservedObject var navigation: WorkspaceNavigationState
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.layoutDirection) private var layoutDirection
    #endif
    @State private var columnVisibility: NavigationSplitViewVisibility = .all
    @ObservedObject private var consoleLinks = ConsoleLinkInbox.shared
    @StateObject private var projectActivity = ProjectActivityObserver()
    /// The observer's counts without its gaps.
    @State private var heldActivity = HeldProjectActivity()

    private var selection: Binding<WorkspaceSelection?> {
        Binding(get: { navigation.selection }, set: { navigation.select($0) })
    }

    var body: some View {
        #if os(iOS)
        GeometryReader { geometry in
            let isWide = geometry.size.width >= 700
            // Some iPhones remain compact in landscape despite having room
            // for both columns. Adapt the existing split view without replacing
            // its navigation tree or losing the selected session and draft.
            splitView(isWide: isWide)
                .accessibilityHidden(!isWide && navigation.isProjectListPresented)
                .environment(\.horizontalSizeClass, isWide ? .regular : horizontalSizeClass)
                .overlay(alignment: .bottom) { voiceControls(isWide: isWide) }
                .overlay {
                    // Above everything of the project's, voice controls included.
                    if !isWide, navigation.project != nil { drawer }
                }
                .task(id: isWide) {
                    guard isWide else {
                        navigation.layoutBecameCompact()
                        return
                    }
                    // Let compact adaptation finish writing its collapsed state
                    // before restoring the wide layout. A newer resize cancels this.
                    await Task.yield()
                    guard !Task.isCancelled else { return }
                    columnVisibility = navigation.wideColumnVisibility
                }
                .task(id: ColumnChoice(visibility: columnVisibility, isWide: isWide)) {
                    // Leaving the wide layout, SwiftUI hides the sidebar just before the
                    // width changes, which looks like the user hiding it. Theirs lasts.
                    try? await Task.sleep(for: .milliseconds(500))
                    guard !Task.isCancelled else { return }
                    navigation.recordColumnVisibility(columnVisibility, isWide: isWide)
                }
        }
        #else
        splitView(isWide: true)
        #endif
    }

    // MARK: Project list

    private func presentProjects(_ presented: Bool) {
        withAnimation(.snappy(duration: 0.28)) {
            navigation.drawerDrag.invalidate()
            navigation.isProjectListPresented = presented
        }
        if presented { hideKeyboard() }
    }

    private func finishDrawerDrag(wasOpen: Bool, _ end: ProjectDrawerDrag.End) {
        withAnimation(.snappy(duration: 0.28)) { navigation.finishDrawerDrag(wasOpen: wasOpen, end) }
        if navigation.isProjectListPresented { hideKeyboard() }
    }

    private func hideKeyboard() {
        #if os(iOS)
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        #endif
    }

    private func projectList(_ placement: ProjectListView.Placement) -> some View {
        ProjectListView(navigation: navigation, placement: placement, activity: shownActivity) { project in
            let isNew = project.id != navigation.project?.id
            withAnimation(.snappy(duration: 0.28)) { navigation.pickProject(project) }
            guard isNew else { return }
            appState.configureVoiceAgent(forProject: project.id)
            AnalyticsManager.shared.capture("mobile_project_selected")
        }
    }

    private var drawer: some View {
        ProjectDrawer(
            isOpen: navigation.isProjectListPresented, drag: navigation.drawerDrag,
            onClose: { presentProjects(false) }, onDragEnd: { finishDrawerDrag(wasOpen: true, $0) }
        ) {
            projectList(.drawer)
        }
    }

    private func capsuleStatus(for project: Project) -> ProjectCapsuleStatus {
        ProjectCapsuleStatus.derive(
            projectName: project.name, currentProjectId: project.id, activity: shownActivity,
            phoneConnected: appState.isConnected, desktopConnected: isDesktopConnected
        )
    }

    #if os(iOS)
    private func edgeHandlers(isWide: Bool) -> DrawerSwipeHandlers {
        DrawerSwipeHandlers(
            began: { navigation.drawerDrag.begin() },
            changed: { if !isWide { navigation.drawerDrag.move(to: max($0, 0)) } },
            ended: { finishDrawerDrag(wasOpen: false, $0) }
        )
    }

    /// Voice sits above the bar at the foot of the lists, and at the bottom of a
    /// detail that has no bar.
    @ViewBuilder
    private func voiceControls(isWide: Bool) -> some View {
        if let voice = appState.voiceAgent, voice.state != .disconnected || voice.connectionError != nil {
            let listShows = isWide ? columnVisibility != .detailOnly : navigation.compactColumn == .sidebar
            VoiceOverlay(voiceAgent: voice)
                .padding(.bottom, listShows ? ProjectBottomBar.height + 8 : 8)
        }
    }
    #endif

    private struct ColumnChoice: Equatable {
        let visibility: NavigationSplitViewVisibility
        let isWide: Bool
    }

    /// The counts read last and what they were read for.
    private struct ActivityRead: Equatable {
        let scope: ActivityScope
        let counts: [String: ProjectActivity]
    }

    private struct ActivityScope: Equatable {
        let owner: HeldProjectActivity.Owner
        let host: String?
        let includesUnattributed: Bool
    }

    private var activityOwner: HeldProjectActivity.Owner {
        .init(account: appState.activeAccountId, database: appState.databaseManager.map(ObjectIdentifier.init))
    }

    /// What the lists and the capsule draw.
    private var shownActivity: [String: ProjectActivity] { heldActivity.counts(for: activityOwner) }

    private var activityScope: ActivityScope {
        ActivityScope(owner: activityOwner,
                      host: navigation.sessionListHostFilter,
                      includesUnattributed: navigation.includesUnattributedSessions)
    }

    // MARK: Split view

    private func splitView(isWide: Bool) -> some View {
        NavigationSplitView(columnVisibility: $columnVisibility, preferredCompactColumn: $navigation.compactColumn) {
            Group {
                if let project = navigation.project, !(isWide && navigation.isProjectListPresented) {
                    SessionListView(
                        project: project, tab: navigation.tab, onChooseTab: { navigation.chooseTab($0) },
                        selection: selection, hostDeviceId: navigation.sessionListHostFilter,
                        includeUnattributedSessions: navigation.includesUnattributedSessions,
                        hasWaitingSession: (shownActivity[project.id]?.waiting ?? 0) > 0,
                        isWide: isWide, capsuleStatus: capsuleStatus(for: project), onShowProjects: { presentProjects(true) }
                    )
                        .id(project.id)
                        #if os(iOS)
                        .gesture(DrawerEdgeGesture(layoutDirection: layoutDirection, handlers: edgeHandlers(isWide: isWide)))
                        #endif
                } else {
                    projectList(navigation.project == nil ? .screen : .sidebar)
                }
            }
            .navigationSplitViewColumnWidth(min: 240, ideal: 340, max: 400)
        } detail: {
            // Keep the detail host stable across repeated programmatic selections.
            // Sidebar rows use List tags, not NavigationLinks: links also push
            // an implicit destination and can disappear the visible detail,
            // canceling its observers and session connection during navigation.
            NavigationStack {
                detail
            }
        }
        .navigationSplitViewStyle(.balanced)
        .task(id: appState.syncManager.map(ObjectIdentifier.init)) {
            if let manager = appState.syncManager {
                navigation.observeHosts(source: manager, publisher: manager.$connectedDevices.eraseToAnyPublisher())
            } else {
                navigation.stopObservingHosts()
            }
        }
        .onAppear {
            navigation.restoreLastProject(database: appState.databaseManager, accountId: appState.activeAccountId)
        }
        .onChange(of: appState.databaseManager.map(ObjectIdentifier.init)) { previous, _ in
            // Initial database hydration must retain a cold-launch notification intent.
            if previous != nil { navigation.clearAccount() }
            navigation.restoreLastProject(database: appState.databaseManager, accountId: appState.activeAccountId)
        }
        .task(id: ActivityRead(scope: activityScope, counts: projectActivity.activity)) {
            // Starting first drops counts read for another scope. Unchanged, it does nothing.
            let scope = activityScope
            projectActivity.start(database: appState.databaseManager, hostDeviceId: scope.host,
                                  includeUnattributedSessions: scope.includesUnattributed)
            // Changing computers empties the counts until the next read. Hold the
            // old ones that long, or waiting projects drop from the top and jump back.
            if projectActivity.activity.isEmpty {
                try? await Task.sleep(for: .milliseconds(150))
                if Task.isCancelled { return }
            }
            heldActivity = HeldProjectActivity(owner: scope.owner, counts: projectActivity.activity)
        }
        .sheet(isPresented: $navigation.isSettingsPresented) {
            NavigationStack {
                SettingsView()
                    .environmentObject(appState)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { navigation.isSettingsPresented = false }
                        }
                    }
            }
        }
        // Universal links, nimbalyst://console, transcript links: select the page like a row.
        .onReceive(consoleLinks.routes) { route in
            // Act on the emitted value: `pending` still holds the previous one here.
            navigation.select(.pages(route))
            consoleLinks.acknowledge(route)
        }
        .alert("Personal pages live on your desktop", isPresented: $consoleLinks.personalPageRequested) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("Open this page in Nimbalyst on your computer.")
        }
    }

    private var isDesktopConnected: Bool {
        appState.isComputerConnected(navigation)
    }

    @ViewBuilder
    private var detail: some View {
        if let database = appState.databaseManager {
            switch navigation.selection {
            case .session(let sessionId):
                PendingSessionView(sessionId: sessionId, database: database, composeState: navigation.composeState(for: sessionId)) { session in
                    navigation.adoptResolvedSession(session, database: database)
                }
                .id(sessionId)
            case .document(let documentId):
                #if canImport(UIKit)
                if let document = try? database.document(byId: documentId) {
                    // Wiki links select the target like a sidebar row, so the
                    // detail stack never pushes.
                    WikiAwareDocumentView(document: document) { navigation.select(.document($0)) }
                    .id(documentId)
                }
                #endif
            case .pages(let route):
                #if canImport(UIKit)
                PagesView(route: route, onLeave: { navigation.leaveDetail() }, onKeepRoute: { navigation.select(.pages($0)) })
                #endif
            case nil:
                ContentUnavailableView("Select a session or file", systemImage: "sidebar.left")
            }
        }
    }
}
