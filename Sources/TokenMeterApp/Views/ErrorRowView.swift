import SwiftUI

/// Shared error row across the menu panel, management window, and login sheet
/// so icon, severity color, typography, wrapping, and VoiceOver prefix stay
/// consistent everywhere.
struct ErrorRowView: View {
    let message: String

    var body: some View {
        Label {
            Text(message)
                .foregroundStyle(Color.primary)
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(Color.red)
        }
        .font(.callout)
        .accessibilityLabel("오류. \(message)")
    }
}
