import SwiftUI

/// Model picker sheet that displays available AI models grouped by provider type,
/// matching the Electron ModelSelector.tsx visual structure. Grouping and
/// provider headings come from the desktop's synced providers.
struct ModelPickerView: View {
    let catalog: ModelCatalog
    /// Shows a checkmark; the picker does not change it.
    let selectedModelId: String?
    let onSelect: (String) -> Void
    let onCancel: () -> Void

    private var groups: (agents: [ModelCatalog.ProviderGroup], chat: [ModelCatalog.ProviderGroup]) {
        catalog.pickerGroups()
    }

    var body: some View {
        NavigationStack {
            List {
                let groups = self.groups
                if !groups.agents.isEmpty {
                    Section {
                        ForEach(groups.agents, id: \.providerId) { group in
                            providerSection(group)
                        }
                    } header: {
                        Text("Agents")
                    }
                }

                if !groups.chat.isEmpty {
                    Section {
                        ForEach(groups.chat, id: \.providerId) { group in
                            providerSection(group)
                        }
                    } header: {
                        Text("Chat")
                    }
                }
            }
            #if os(iOS)
            .listStyle(.insetGrouped)
            #endif
            .navigationTitle("Select Model")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { onCancel() }
                }
            }
        }
    }

    @ViewBuilder
    private func providerSection(_ group: ModelCatalog.ProviderGroup) -> some View {
        ForEach(group.models) { model in
            Button {
                onSelect(model.id)
            } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(model.name)
                            .font(.body)
                            .foregroundStyle(.primary)
                        Text(group.label)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if selectedModelId == model.id {
                        Image(systemName: "checkmark")
                            .font(.body)
                            .fontWeight(.semibold)
                            .foregroundStyle(NimbalystColors.primary)
                    }
                }
            }
        }
    }
}
