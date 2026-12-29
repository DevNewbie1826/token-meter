import TokenMeterCore

/// Login-sheet error text: every error shown in the sheet reads in the
/// login place of the Korean error table, with the method that was tried.
@MainActor
extension TokenMeterViewModel {
    func loginErrorText(_ error: BridgeServiceError, method: AuthMethod) -> String {
        UserFacingText.error(error, place: .login(method), context: errorTextContext())
    }
}
