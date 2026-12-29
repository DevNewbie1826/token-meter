import SwiftUI
import TokenMeterCore

struct MenuPanelView: View {
    @ObservedObject var model: TokenMeterViewModel
    let openManagement: () -> Void
    var version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String

    var body: some View {
        VStack(spacing: 0) {
            Button {
                openManagement()
            } label: {
                Label("프로바이더 등록/관리", systemImage: "plus.circle.fill")
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .font(.headline)
                    .padding(.vertical, 4)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("provider-management-button")
            .padding(16)

            Divider()

            if model.cards.isEmpty {
                ContentUnavailableView(
                    "등록된 프로바이더가 없습니다",
                    systemImage: "gauge.open.with.lines.needle.33percent",
                    description: Text("프로바이더를 등록하면 쿼터가 여기에 표시됩니다.")
                )
                .frame(minHeight: 260)
                .padding()
            } else {
                ScrollView {
                    LazyVStack(spacing: 12) {
                        ForEach(model.cards) { card in
                            providerCard(card)
                        }
                    }
                    .padding(16)
                }
            }

            Spacer(minLength: 0)
            Divider()
            footer
        }
        .frame(width: 420, height: 520, alignment: .top)
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("token-meter-menu-panel")
    }

    var footer: some View {
        HStack {
            QuitButton()
                .buttonStyle(.plain)
            Spacer()
            if let version {
                Text(verbatim: version)
                    .foregroundStyle(Color.primary)
                    .accessibilityLabel("버전 \(version)")
            }
        }
        .font(.caption)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }

    func providerCard(_ card: ProviderQuotaCard) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline) {
                Text(card.provider.displayName)
                    .font(.headline)
                Spacer()
                Button {
                    Task {
                        await model.refresh(
                            providerId: card.provider.id, accountRef: card.accountRef)
                    }
                } label: {
                    if model.isRefreshing(
                        providerId: card.provider.id, accountRef: card.accountRef
                    ) {
                        ProgressView()
                            .controlSize(.small)
                            .accessibilityLabel("새로고침 중")
                    } else {
                        Label("수동 새로고침", systemImage: "arrow.clockwise")
                    }
                }
                .buttonStyle(.borderless)
                .disabled(model.isRefreshing(
                    providerId: card.provider.id, accountRef: card.accountRef))
                .accessibilityIdentifier(refreshIdentifier(for: card))
                freshnessLabel(card)
            }

            cardDetail(for: card)

            ForEach(card.rows, id: \.limitId) { row in
                QuotaRowView(
                    row: row,
                    elapsedMs: model.elapsedMs(since: card.projectedAtMs)
                )
            }

            if card.skippedLimits > 0 {
                let skipped = "읽지 못한 한도 \(card.skippedLimits)개"
                Label {
                    Text(skipped)
                        .foregroundStyle(Color.primary)
                } icon: {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(Color.orange)
                }
                .font(.caption)
            }

            if let error = card.error {
                let errorMessage = model.errorText(error, rateLimitUntilMs: card.rateLimitUntilMs)
                Label {
                    Text(errorMessage)
                        .foregroundStyle(Color.primary)
                } icon: {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(Color.orange)
                }
                .font(.caption)
                .accessibilityLabel("오류. \(errorMessage)")
            }

            if card.error?.suspendsUntilCredentialChange == true {
                Button("다시 로그인") {
                    model.requestRelogin(
                        providerId: card.provider.id, accountRef: card.accountRef)
                    openManagement()
                }
                .accessibilityIdentifier(reloginIdentifier(for: card))
            }
        }
        .padding(14)
        .background(.background.secondary)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(Color.primary.opacity(0.08))
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(card.provider.displayName), \(card.accountName)")
    }

    private func refreshIdentifier(for card: ProviderQuotaCard) -> String {
        model.isPrimaryAccount(providerId: card.provider.id, accountRef: card.accountRef)
            ? "provider-refresh-\(card.provider.id)"
            : "provider-refresh-\(card.provider.id)-\(card.accountRef)"
    }

    private func reloginIdentifier(for card: ProviderQuotaCard) -> String {
        model.isPrimaryAccount(providerId: card.provider.id, accountRef: card.accountRef)
            ? "provider-relogin-\(card.provider.id)"
            : "provider-relogin-\(card.provider.id)-\(card.accountRef)"
    }

    @ViewBuilder
    private func freshnessLabel(_ card: ProviderQuotaCard) -> some View {
        switch model.displayedFreshness(for: card) {
        case .fresh:
            // The limit that could not be read may be the one that is used up.
            let isComplete = card.skippedLimits == 0
            Label {
                Text("최신").foregroundStyle(Color.primary)
            } icon: {
                Image(systemName: isComplete ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .foregroundStyle(isComplete ? Color.green : Color.orange)
            }
            .font(.caption.weight(.semibold))
        case .stale:
            Label {
                Text("오래됨").foregroundStyle(Color.primary)
            } icon: {
                Image(systemName: "arrow.clockwise.circle.fill")
                    .foregroundStyle(Color.orange)
            }
            .font(.caption.weight(.semibold))
        case .expired:
            Label {
                Text("만료됨").foregroundStyle(Color.primary)
            } icon: {
                Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(Color.red)
            }
            .font(.caption.weight(.semibold))
        case nil:
            Label {
                Text("알 수 없음").foregroundStyle(Color.primary)
            } icon: {
                Image(systemName: "questionmark.circle")
                    .foregroundStyle(.secondary)
            }
            .font(.caption.weight(.semibold))
        }
    }
}

/// In the panel and in the app menu, so that Cmd+Q works in both.
struct QuitButton: View {
    var body: some View {
        Button("종료") {
            // Not from inside a block of the main queue: there the app would
            // wait for its helpers while nothing on the main actor can run.
            RunLoop.main.perform(inModes: [.common]) {
                MainActor.assumeIsolated { NSApp.terminate(nil) }
            }
        }
            .keyboardShortcut("q")
            .accessibilityIdentifier("quit-button")
    }
}
