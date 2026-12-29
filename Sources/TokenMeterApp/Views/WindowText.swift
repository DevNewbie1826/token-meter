import SwiftUI
import TokenMeterCore

extension ProviderCapability {
    /// VoiceOver label of a provider row in the management window: the
    /// provider name only, since the window has no model list to announce.
    var managementRowAccessibilityLabel: String {
        displayName
    }
}

extension MenuPanelView {
    /// Account name and last-success line below the card's title row, across
    /// the full card width, so a long Korean account name wraps to its end.
    @MainActor
    @ViewBuilder
    func cardDetail(for card: ProviderQuotaCard) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(card.accountName)
                .font(.caption)
                .foregroundStyle(Color.primary)
                .fixedSize(horizontal: false, vertical: true)
            if let lastSuccess = card.lastSuccessAtMs {
                Text(verbatim: "마지막 성공 \(model.clockText(lastSuccess))")
                    .font(.caption2)
                    .foregroundStyle(Color.primary)
            }
        }
    }
}
