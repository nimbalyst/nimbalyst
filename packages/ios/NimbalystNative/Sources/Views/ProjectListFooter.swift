import SwiftUI

/// Under the project list: the computer, the account and Settings.
struct ProjectListFooter: View {
    @EnvironmentObject private var appState: AppState
    @ObservedObject var navigation: WorkspaceNavigationState
    @State private var accountSwitchError: String?

    var body: some View {
        HStack(spacing: 8) {
            computer
            Spacer(minLength: 0)
            accountSwitcher
            Button { navigation.isSettingsPresented = true } label: {
                roundLabel("gearshape")
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Settings")
            .accessibilityIdentifier("open-settings")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .alert("Could Not Switch Accounts", isPresented: Binding(
            get: { accountSwitchError != nil },
            set: { if !$0 { accountSwitchError = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(accountSwitchError ?? "")
        }
    }

    // MARK: Computer

    private var isDesktopConnected: Bool {
        appState.isComputerConnected(navigation)
    }

    /// The chosen computer, or the only one known while none has been chosen.
    private var computerName: String {
        let host = navigation.hosts.first { $0.deviceId == navigation.hostDeviceId }
            ?? (navigation.hostDeviceId == nil ? navigation.hosts.first : nil)
        return host?.name ?? "Computer"
    }

    @ViewBuilder
    private var computer: some View {
        if navigation.hasMultipleHosts {
            Menu {
                Picker("Machine", selection: Binding(
                    get: { navigation.hostDeviceId },
                    set: { navigation.hostDeviceId = $0; navigation.select(nil) }
                )) {
                    Text("Choose a machine").tag(String?.none)
                    ForEach(navigation.hosts, id: \.deviceId) { device in
                        Text(device.isOnline == false ? "\(device.name) · Offline" : device.name).tag(Optional(device.deviceId))
                    }
                    if let host = navigation.hostDeviceId, !navigation.hosts.contains(where: { $0.deviceId == host }) {
                        Text("Remote machine · Offline").tag(Optional(host))
                    }
                }
            } label: {
                computerLabel(showsPicker: true)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Switch computer")
            .accessibilityValue("\(computerName), \(isDesktopConnected ? "connected" : "offline")")
            .accessibilityIdentifier("Switch Computer")
        } else {
            computerLabel(showsPicker: false)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(isDesktopConnected ? "Computer connected" : "Computer offline")
        }
    }

    private func computerLabel(showsPicker: Bool) -> some View {
        HStack(spacing: 7) {
            Image(systemName: "desktopcomputer")
                .font(.system(size: 14))
                .foregroundStyle(appState.isConnected ? .primary : .secondary)
            Text(computerName)
                .font(.subheadline)
                .lineLimit(1)
            Circle()
                .fill(isDesktopConnected ? Color.green : (appState.isConnected ? Color.orange : Color.gray))
                .frame(width: 8, height: 8)
            if showsPicker {
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .padding(.horizontal, 12)
        .frame(minHeight: 44)
        .floatingGlass(in: Capsule())
        .contentShape(Capsule())
    }

    // MARK: Account

    private var accountSwitcher: some View {
        Menu {
            ForEach(appState.accounts) { account in
                Button {
                    do {
                        try appState.switchAccount(to: account.id)
                    } catch {
                        accountSwitchError = error.localizedDescription
                    }
                } label: {
                    if account.id == appState.activeAccountId {
                        Label(account.email, systemImage: "checkmark")
                    } else {
                        Text(account.email)
                    }
                }
                .disabled(account.id == appState.activeAccountId)
            }
        } label: {
            roundLabel("person.crop.circle")
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Switch account")
    }

    private func roundLabel(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .font(.system(size: 18))
            .frame(width: 44, height: 44)
            .floatingGlass(in: Circle())
            .contentShape(Circle())
    }
}
