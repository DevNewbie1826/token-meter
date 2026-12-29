import TokenMeterCore

extension CredentialStoreProtocol {
    /// Stores without a damaged-login note (including test doubles) never
    /// claim a login file was damaged.
    func damagedLoginFile(for accountRef: String) -> DamagedLoginFile? { nil }

    /// The card's login error for an account restored at startup. A damaged
    /// file is named only when the store is certain this account's login was
    /// in it; every uncertain failure asks plainly for a new login.
    func restoreLoginError(for accountRef: String) -> BridgeServiceError? {
        do {
            return try load(for: accountRef) == nil ? .missingCredential : nil
        } catch {
            return damagedLoginFile(for: accountRef) == nil
                ? .missingCredential
                : .dependency("로그인 파일을 못 읽었어요")
        }
    }
}
