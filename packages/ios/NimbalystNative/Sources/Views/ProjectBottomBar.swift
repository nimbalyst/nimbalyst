import SwiftUI

/// The floating bar under a project's lists: its tabs, and search for the tab
/// that is showing. Searching turns the whole bar into the search field, which
/// the keyboard then pushes up.
struct ProjectBottomBar: View {
    let tabs: [ProjectTab]
    let selectedTab: ProjectTab
    let hasWaitingSession: Bool
    let isWide: Bool
    let onSelect: (ProjectTab) -> Void
    @Binding var searchText: String
    @Binding var isSearching: Bool

    @FocusState private var fieldFocused: Bool

    static let controlHeight: CGFloat = 52
    static let verticalPadding: CGFloat = 6
    /// What the voice controls keep clear above the safe area.
    static let height = controlHeight + verticalPadding * 2
    private static let spacing: CGFloat = 9
    private static let tabInset: CGFloat = 4

    /// Always a quarter of the room beside search, whatever the project has, so
    /// Sessions and Files do not move between a project with two tabs and one with four.
    static func tabWidth(barWidth: CGFloat) -> CGFloat {
        let room = barWidth - controlHeight - spacing - tabInset * 2
        return max(0, min(84, room / CGFloat(ProjectTab.allCases.count)))
    }

    var body: some View {
        GeometryReader { geometry in
            HStack(spacing: Self.spacing) {
                if isSearching {
                    searchField
                    closeSearchButton
                } else {
                    tabRow(tabWidth: Self.tabWidth(barWidth: geometry.size.width))
                    Spacer(minLength: 0)
                    if selectedTab.isSearchable { searchButton }
                }
            }
        }
        .frame(height: Self.controlHeight)
        .padding(.horizontal, 12)
        .padding(.vertical, Self.verticalPadding)
        .background(alignment: .top) {
            // Rows fade out behind the controls. The wide sidebar has its own
            // surface, which black would stain.
            if !isWide {
                LinearGradient(colors: [.black.opacity(0), .black.opacity(0.9)], startPoint: .top, endPoint: .bottom)
                    .padding(.top, -16)
                    .ignoresSafeArea(edges: .bottom)
                    .allowsHitTesting(false)
            }
        }
    }

    // MARK: Tabs

    private func tabRow(tabWidth: CGFloat) -> some View {
        HStack(spacing: 0) {
            ForEach(tabs, id: \.self) { tab in
                tabButton(tab).frame(width: tabWidth)
            }
        }
        .padding(Self.tabInset)
        .floatingGlass(in: Capsule())
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Project sections")
    }

    private func tabButton(_ tab: ProjectTab) -> some View {
        let isSelected = tab == selectedTab
        let showsDot = tab == .sessions && hasWaitingSession
        return Button { onSelect(tab) } label: {
            VStack(spacing: 2) {
                Image(systemName: tab.symbol)
                    .font(.system(size: 17))
                    .frame(height: 22)
                    .foregroundStyle(isSelected ? NimbalystColors.primary : NimbalystColors.textMuted)
                    .overlay(alignment: .topTrailing) {
                        if showsDot { AttentionDot().offset(x: 6, y: -1) }
                    }
                Text(tab.rawValue)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(isSelected ? .white : NimbalystColors.textMuted)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background { if isSelected { Capsule().fill(.white.opacity(0.15)) } }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(tab.rawValue)
        .accessibilityValue(showsDot ? "A session is waiting for you" : "")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("project-tab-\(tab.rawValue.lowercased())")
        .accessibilityShowsLargeContentViewer {
            Label(tab.rawValue, systemImage: tab.symbol)
        }
    }

    // MARK: Search

    private var searchButton: some View {
        roundButton("magnifyingglass", label: "Search", identifier: "sidebar-search-button") {
            withAnimation(.easeOut(duration: 0.15)) { isSearching = true }
        }
    }

    private var closeSearchButton: some View {
        roundButton("xmark", label: "Close search", identifier: "sidebar-search-close") {
            fieldFocused = false
            searchText = ""
            withAnimation(.easeOut(duration: 0.15)) { isSearching = false }
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
            TextField(selectedTab.searchPrompt, text: $searchText)
                .focused($fieldFocused)
                .submitLabel(.search)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .accessibilityIdentifier("sidebar-search-field")
            if !searchText.isEmpty {
                Button { searchText = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(.secondary)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, searchText.isEmpty ? 16 : 4)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .floatingGlass(in: Capsule())
        .onAppear { fieldFocused = true }
    }

    private func roundButton(
        _ symbol: String, label: String, identifier: String, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 19))
                .foregroundStyle(.white)
                .frame(width: Self.controlHeight, height: Self.controlHeight)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .floatingGlass(in: Circle())
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
        .accessibilityShowsLargeContentViewer { Label(label, systemImage: symbol) }
    }
}

/// Something is waiting on the user. Orange, as in the session rows.
struct AttentionDot: View {
    var body: some View {
        Circle().fill(.orange).frame(width: 8, height: 8)
    }
}
