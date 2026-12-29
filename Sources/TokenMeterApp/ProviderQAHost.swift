#if TOKEN_METER_QA
import Foundation
import SwiftUI
import TokenMeterCore

/// A QA-only host of the production management and quota views. No accounts,
/// credentials, reports, or rows are seeded. Registration uses BridgeClient,
/// auth.json, the real adapter/parser, and the real Swift decoder/projector.
struct ProviderQAHost: View {
    @ObservedObject var model: TokenMeterViewModel
    let openManagement: () -> Void
    @State private var refreshWasActive = false
    @State private var completedRefreshes = 0

    static func bridge(environment: [String: String]) -> BridgeClient? {
        guard environment["TOKEN_METER_QA_FIXTURE"] == "1",
              environment["TOKEN_METER_QA_SCENARIO"] != nil else { return nil }
        return BridgeClient(executableURL: Bundle.main.bundleURL
            .appendingPathComponent("Contents/Resources/token-meter-qa-bridge"))
    }

    static func announceReady(environment: [String: String]) {
        guard let session = environment["TOKEN_METER_QA_SESSION"] else { return }
        DistributedNotificationCenter.default().postNotificationName(
            Notification.Name("dev.herdr.token-meter.qa.ready.\(session)"), object: nil,
            userInfo: ["pid": ProcessInfo.processInfo.processIdentifier], deliverImmediately: true
        )
    }

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            ProviderManagementView(model: model)
            Divider()
            VStack {
                Text("Offline provider QA - not live upstream; management progress is simulated")
                MenuPanelView(model: model, openManagement: openManagement)
                Text(String(completedRefreshes))
                    .accessibilityIdentifier("qa-refresh-count")
            }
        }
        .onReceive(model.$refreshingProviderIDs) { providers in
            let active = !providers.isEmpty
            if refreshWasActive && !active { completedRefreshes += 1 }
            refreshWasActive = active
        }
    }
}
#endif
