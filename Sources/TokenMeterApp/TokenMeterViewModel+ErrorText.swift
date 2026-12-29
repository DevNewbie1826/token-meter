import Foundation
import TokenMeterCore

/// The app's Korean error sentences. `errorText` in the view model delegates
/// here so the sentence comes from `UserFacingText`, never from the bridge's
/// diagnostic message.
extension TokenMeterViewModel {
    /// Sentence for an error shown on a usage card or in the management
    /// window.
    func usageErrorText(
        _ error: BridgeServiceError,
        rateLimitUntilMs: Int64? = nil
    ) -> String {
        UserFacingText.error(
            error,
            place: .usage,
            context: errorTextContext(rateLimitUntilMs: rateLimitUntilMs)
        )
    }

    /// Sentence for the error on one card, including that account's damaged
    /// login file reason when the store knows it.
    func errorText(for card: ProviderQuotaCard) -> String {
        guard let error = card.error else { return "" }
        return UserFacingText.error(
            error,
            place: .usage,
            context: errorTextContext(
                rateLimitUntilMs: card.rateLimitUntilMs,
                accountRef: card.accountRef
            )
        )
    }

    /// Facts from the screen that change the sentence besides the error
    /// itself. Login sentences share this context so they see the same
    /// network state; `accountRef` is the account whose card is shown.
    func errorTextContext(
        rateLimitUntilMs: Int64? = nil,
        accountRef: String? = nil
    ) -> TextContext {
        TextContext(
            rateLimitUntilText: rateLimitUntilMs.map { clockText($0) },
            networkAvailable: isNetworkAvailable,
            damagedLoginFile: accountRef.flatMap { damagedLoginFile(for: $0) }
        )
    }
}
