import SwiftUI
import Combine
import GRDB

/// Displays the list of projects (workspace paths) synced from the desktop app.
/// Uses GRDB ValueObservation for reactive updates when the database changes.
///
/// The same list is the whole screen when no project is chosen, the sidebar
/// column in the wide layout, and the drawer over a project in the compact one.
struct ProjectListView: View {
    enum Placement { case screen, sidebar, drawer }

    @EnvironmentObject var appState: AppState
    @ObservedObject var navigation: WorkspaceNavigationState
    let placement: Placement
    let activity: [String: ProjectActivity]
    let onSelectProject: (Project) -> Void

    @State private var projects: [Project] = []
    @State private var cancellable: AnyDatabaseCancellable?
    @State private var observationState: IndexLoadState = .loading
    @State private var searchText = ""
    @State private var isSearching = false
    @FocusState private var searchFocused: Bool

    private var listedProjects: [Project] {
        let query = searchText.trimmingCharacters(in: .whitespaces)
        let matches = query.isEmpty ? projects : projects.filter { $0.name.localizedCaseInsensitiveContains(query) }
        return ProjectDrawerOrder.sorted(matches, activity: activity)
    }

    var body: some View {
        VStack(spacing: 0) {
            if placement == .drawer { drawerHeader }
            projectList
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ProjectListFooter(navigation: navigation)
                .background {
                    if placement == .drawer { NimbalystColors.backgroundSecondary.ignoresSafeArea() }
                }
        }
        .onAppear { startObserving() }
        .onChange(of: appState.databaseManager.map(ObjectIdentifier.init)) {
            projects = []
            startObserving()
        }
        .onDisappear {
            cancellable?.cancel()
        }
    }

    @ViewBuilder
    private var projectList: some View {
        let list = List {
            Section {
                ForEach(listedProjects) { project in
                    Button {
                        onSelectProject(project)
                    } label: {
                        ProjectRow(
                            project: project,
                            isCurrent: project.id == navigation.project?.id,
                            lastTab: navigation.lastTab(for: project.id),
                            activity: activity[project.id]
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("project-row-\(project.name)")
                    .listRowSeparator(placement == .drawer ? .hidden : .automatic)
                    .listRowInsets(placement == .drawer ? EdgeInsets(top: 8, leading: 20, bottom: 8, trailing: 20) : nil)
                    .listRowBackground(rowBackground(for: project))
                }
            } header: {
                if placement != .drawer {
                    brandingHeader
                        .textCase(nil)
                        .listRowInsets(EdgeInsets())
                }
            }
        }
        .refreshable {
            startObserving()
            appState.requestSync()
            // Give a moment for the sync response to arrive and update SQLite
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
        .overlay {
            if projects.isEmpty {
                IndexListPlaceholder(
                    noun: "Projects", symbol: "folder",
                    emptyDescription: "Projects will appear here once synced from the desktop app.",
                    observationState: observationState
                )
            }
        }
        if placement == .drawer {
            list
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
        } else {
            list
                #if os(iOS)
                .listStyle(.insetGrouped)
                #endif
                .navigationTitle("Nimbalyst")
                #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
                #endif
                .toolbar {
                    if placement == .sidebar {
                        ToolbarItem(placement: .primaryAction) {
                            Button { navigation.isProjectListPresented = false } label: {
                                Image(systemName: "xmark")
                            }
                            .accessibilityLabel("Close projects")
                            .accessibilityIdentifier("project-list-close")
                        }
                    }
                }
        }
    }

    @ViewBuilder
    private func rowBackground(for project: Project) -> some View {
        if project.id == navigation.project?.id {
            if placement == .drawer {
                RoundedRectangle(cornerRadius: 12)
                    .fill(NimbalystColors.primary.opacity(0.16))
                    .padding(.horizontal, 8)
            } else {
                NimbalystColors.primary.opacity(0.16)
            }
        } else if placement == .drawer {
            Color.clear
        } else {
            #if os(iOS)
            Color(uiColor: .secondarySystemGroupedBackground)
            #endif
        }
    }

    private var drawerHeader: some View {
        HStack(spacing: 8) {
            if isSearching {
                TextField("Search projects", text: $searchText)
                    .focused($searchFocused)
                    .submitLabel(.search)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                    .onAppear { searchFocused = true }
            } else {
                Text("Projects")
                    .font(.title3.bold())
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
            }
            Button {
                isSearching.toggle()
                searchText = ""
            } label: {
                Image(systemName: isSearching ? "xmark" : "magnifyingglass")
                    .font(.system(size: 17))
                    .foregroundStyle(.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isSearching ? "Close project search" : "Search projects")
        }
        .padding(.leading, 20)
        .padding(.trailing, 6)
    }

    private var brandingHeader: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                #if os(iOS)
                if let icon = appIcon {
                    Image(uiImage: icon)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(width: 36, height: 36)
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                }
                #endif
                Text("Nimbalyst")
                    .font(.title.bold())
                    .foregroundStyle(.primary)
            }
            Text("Projects")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .textCase(.uppercase)
                .tracking(0.5)
        }
        .padding(.top, 8)
        .padding(.bottom, 4)
    }

    #if os(iOS)
    private var appIcon: UIImage? {
        guard let iconName = Bundle.main.object(forInfoDictionaryKey: "CFBundleIcons") as? [String: Any],
              let primaryIcon = iconName["CFBundlePrimaryIcon"] as? [String: Any],
              let iconFiles = primaryIcon["CFBundleIconFiles"] as? [String],
              let lastIcon = iconFiles.last else {
            return nil
        }
        return UIImage(named: lastIcon)
    }
    #endif

    private func startObserving() {
        cancellable?.cancel()
        observationState = .loading
        guard let db = appState.databaseManager else { return }

        let observation = ValueObservation.tracking { db in
            try Project
                .order(Project.Columns.lastUpdatedAt.desc, Project.Columns.name)
                .fetchAll(db)
        }

        // Immediate, so the drawer slides in with its rows already there.
        cancellable = observation.start(
            in: db.writer,
            scheduling: .immediate,
            onError: { error in
                observationState = .failed
                print("Project observation error: \(error)")
            },
            onChange: { newProjects in
                withAnimation(projects.isEmpty ? nil : .default) {
                    projects = newProjects
                    observationState = .loaded
                }
            }
        )
    }
}

struct ProjectRow: View {
    let project: Project
    var isCurrent = false
    /// Where the project was left, or nil when it has not been opened yet.
    var lastTab: ProjectTab?
    var activity: ProjectActivity?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var subtitle: String {
        var parts: [String] = []
        if let lastTab {
            parts.append((lastTab == .wiki && project.localWikiFolder == nil ? .files : lastTab).rawValue)
        }
        if project.sessionCount > 0 {
            parts.append("\(project.sessionCount) session\(project.sessionCount == 1 ? "" : "s")")
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        // The largest text sizes need the full width for the name, so the state moves below it.
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 8))
        layout {
            title
                .frame(maxWidth: .infinity, alignment: .leading)
            state.fixedSize()
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isCurrent ? .isSelected : [])
    }

    private var title: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(project.name)
                .font(.body.weight(.medium))
                .foregroundStyle(.primary)
            if !subtitle.isEmpty {
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    /// Waiting and running replace the time: they say more about now than it does.
    @ViewBuilder
    private var state: some View {
        let waiting = activity?.waiting ?? 0
        let running = activity?.running ?? 0
        VStack(alignment: dynamicTypeSize.isAccessibilitySize ? .leading : .trailing, spacing: 4) {
            if waiting > 0 {
                HStack(spacing: 5) {
                    AttentionDot()
                    Text("\(waiting) waiting")
                }
                .foregroundStyle(.orange)
            }
            if running > 0 {
                HStack(spacing: 5) {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(NimbalystColors.success)
                        .accessibilityHidden(true)
                    Text("\(running)")
                        .accessibilityLabel("\(running) running")
                }
                .foregroundStyle(NimbalystColors.success)
            }
            if waiting == 0 && running == 0 {
                if let lastUpdated = project.lastUpdatedAt {
                    Text(RelativeTimestamp.format(epochMs: lastUpdated))
                        .fontWeight(.regular)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .font(.caption.weight(.semibold))
    }
}
