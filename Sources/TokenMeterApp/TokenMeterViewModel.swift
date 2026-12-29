import AppKit
import Foundation
import SwiftUI
import TokenMeterCore

/// One stored account of a provider, as the management views show it.
struct ProviderAccountSummary: Identifiable, Equatable, Sendable {
    let accountRef: String
    let accountLabel: String

    var id: String { accountRef }
}

/// A request from a menu card to open the login sheet for one account.
struct ReloginRequest: Equatable, Identifiable, Sendable {
    let id: UUID
    let providerId: String
    let accountRef: String

    init(providerId: String, accountRef: String) {
        self.id = UUID()
        self.providerId = providerId
        self.accountRef = accountRef
    }
}

/// Tells the login sheet that its new login is stored, before the first
/// usage fetch runs.
struct StoredLoginNotice: Equatable, Identifiable, Sendable {
    let id: UUID
    let providerId: String
    let accountRef: String

    init(providerId: String, accountRef: String) {
        self.id = UUID()
        self.providerId = providerId
        self.accountRef = accountRef
    }
}

/// Stored logins of a provider that is no longer in the catalog.
struct UnlistedProviderLogins: Identifiable, Equatable, Sendable {
    let providerId: String
    let accountLabels: [String]

    var id: String { providerId }
}

@MainActor
final class TokenMeterViewModel: ObservableObject {
    @Published private(set) var catalog = ProviderCatalog.locked
    @Published private(set) var registeredProviderIDs: Set<String> = []
    @Published private(set) var cards: [ProviderQuotaCard] = []
    @Published private(set) var authenticationProgress: [String: ProviderAuthenticationProgress] = [:]
    @Published private(set) var authenticationErrors: [String: BridgeServiceError] = [:]
    @Published private(set) var refreshingAccountKeys: Set<AccountKey> = []
    @Published private(set) var refreshingProviderIDs: Set<String> = []
    @Published var managementError: String?
    /// Asks the management window to open the login sheet for one account.
    @Published var reloginRequest: ReloginRequest?
    /// Set when a login has been stored, before its first fetch finishes.
    @Published private(set) var storedLoginNotice: StoredLoginNotice?
    /// Stored logins of providers outside the catalog, removed only when asked.
    @Published private(set) var unlistedProviderLogins: [UnlistedProviderLogins] = []
    /// Called when a login that sent the user to the browser has ended, unless
    /// the user cancelled it.
    var onBrowserLoginEnded: (@MainActor () -> Void)?

    private struct RegisteredProviderAccount: Sendable {
        let accountRef: String
        let accountLabel: String
        let accountIdentity: String?
        var credentialRevision: Int
        var notBeforeMs: Int64?
        var refusedRevision: Int?
        /// Changes on every login; an answer to a fetch started before a new
        /// login must not overwrite it or remember its error.
        let loginNonce: UUID
        /// Logins this record names as unused (replaced or not yet stored).
        var unusedRefs: [String]? = nil
    }

    private struct ActiveLogin {
        let token: UUID
        let session: BridgeLoginSession
        let targetAccountRef: String?
        var userAccountLabel: String?
        var cancelled = false
        var openedBrowser = false
    }

    private struct BridgeLoginAttempt {
        let success: LoginSuccess
        let userAccountLabel: String?
    }

    private static let requestTimeoutMs: Int64 = 30_000
    private static let loginTimeoutMs: Int64 = 300_000

    private let credentialStore: CredentialStoreProtocol
    private let bridge: BridgeServing
    private let providerManagementStore: ProviderManagementStore?
    private let clock: WallClock
    private let jitter: JitterSource
    private let monitorsNetwork: Bool
    private let openURL: (URL) -> Void
    private var accountsByProvider: [String: [RegisteredProviderAccount]] = [:]
    /// A login that has just been made, for its first request.
    private var newCredentials: [AccountKey: BridgeCredential] = [:]
    /// Renewed logins that could not be written; the old ones no longer work.
    private var unsavedCredentials: [AccountKey: BridgeCredential] = [:]
    private var refreshCallCounts: [AccountKey: Int] = [:]
    private var activeLogins: [String: ActiveLogin] = [:]
    private var openOperations = 0
    private(set) var isQuitting = false
    @Published private(set) var isNetworkAvailable = true

    /// The single owner of due times, single-flight and backoff.
    private lazy var refreshCoordinator = RefreshCoordinator(
        clock: clock,
        jitter: jitter,
        fetcher: { [weak self] job in
            guard let self else { return .failed(.internalError("model unavailable")) }
            return await self.performFetch(job)
        }
    )

    init(
        credentialStore: CredentialStoreProtocol? = nil,
        bridge: BridgeServing? = nil,
        providerManagementStore: ProviderManagementStore? = nil,
        clock: WallClock = SystemWallClock(),
        jitter: JitterSource = SystemJitterSource(),
        monitorsNetwork: Bool = true,
        openURL: @escaping (URL) -> Void = { NSWorkspace.shared.open($0) }
    ) {
        self.credentialStore = credentialStore
            ?? TokenMeterApp.credentialStoreForCurrentEnvironment()
            ?? AuthFileCredentialStore()
        self.providerManagementStore = providerManagementStore
        self.clock = clock
        self.jitter = jitter
        self.monitorsNetwork = monitorsNetwork
        self.openURL = openURL
        if let bridge {
            self.bridge = bridge
        } else {
            // Every path — including a missing helper — goes through the
            // real bridge transport; a launch failure surfaces as the
            // helper's own typed dependency error.
            let executableURL = BridgeClient.bundledExecutableURL()
                ?? Bundle.main.bundleURL
                    .appendingPathComponent("Contents/Resources/token-meter-bridge")
            self.bridge = BridgeClient(executableURL: executableURL, clock: clock)
        }

        if let providerManagementStore {
            restoreRegisteredAccounts(from: providerManagementStore)
        }
    }

    func isRegistered(_ providerID: String) -> Bool {
        registeredProviderIDs.contains(providerID)
    }

    /// The registration buttons for one provider, projected from the
    /// manifest. Dual-method providers (Cursor, GitHub, Codex, Z.ai) get
    /// one button per declared method, so registry updates surface
    /// automatically.
    func registrationActions(for providerID: String) -> [RegistrationAction] {
        guard let provider = catalog.providers.first(where: { $0.id == providerID }) else {
            return []
        }
        return provider.registrationMethods.enumerated().map { index, method in
            RegistrationAction(
                method: method,
                title: Self.actionTitle(method),
                accessibilityID: index == 0
                    ? "provider-action-\(provider.id)"
                    : "provider-action-\(provider.id)-\(method.id)"
            )
        }
    }

    func card(for providerID: String) -> ProviderQuotaCard? {
        cards.first(where: { $0.provider.id == providerID })
    }

    func card(for providerID: String, accountRef: String) -> ProviderQuotaCard? {
        cards.first(where: { $0.provider.id == providerID && $0.accountRef == accountRef })
    }

    func progress(for providerID: String) -> ProviderAuthenticationProgress? {
        authenticationProgress[providerID]
    }

    func accountRef(for providerID: String) -> String? {
        accountsByProvider[providerID]?.first?.accountRef
    }

    func accountRefs(forProvider providerID: String) -> [String] {
        accountsByProvider[providerID]?.map(\.accountRef) ?? []
    }

    func accounts(forProvider providerID: String) -> [ProviderAccountSummary] {
        accountsByProvider[providerID]?.map {
            ProviderAccountSummary(accountRef: $0.accountRef, accountLabel: $0.accountLabel)
        } ?? []
    }

    func isPrimaryAccount(providerId: String, accountRef: String) -> Bool {
        accountsByProvider[providerId]?.first?.accountRef == accountRef
    }

    func isRefreshing(providerId: String, accountRef: String) -> Bool {
        refreshingAccountKeys.contains(AccountKey(providerId: providerId, accountRef: accountRef))
    }

    func credentialRevision(for providerID: String) -> Int? {
        accountsByProvider[providerID]?.first?.credentialRevision
    }

    /// Asks the management window to open the login sheet for one account.
    func requestRelogin(providerId: String, accountRef: String) {
        guard catalog.providers.contains(where: { $0.id == providerId }),
              accountEntry(providerId: providerId, accountRef: accountRef) != nil
        else { return }
        reloginRequest = ReloginRequest(providerId: providerId, accountRef: accountRef)
    }

    func consumeReloginRequest(_ id: UUID) {
        if reloginRequest?.id == id { reloginRequest = nil }
    }

    /// Registers one provider through one declared auth method. Every
    /// method — API key included — starts a bridge LoginSession carrying the
    /// structured inputs; only the credential the helper returns is ever
    /// stored. Without `replacingAccountRef` the login becomes another
    /// account of the provider; with it, that existing account is logged in
    /// again in its own place and keeps its name unless a new one is typed.
    @discardableResult
    func register(
        providerId: String,
        method: AuthMethod,
        inputs: LoginInputs = LoginInputs(),
        accountLabel: String? = nil,
        replacingAccountRef: String? = nil
    ) async -> Bool {
        guard !isQuitting else { return false }
        openOperations += 1
        defer { openOperations -= 1 }
        guard let provider = catalog.providers.first(where: { $0.id == providerId }),
              provider.registrationMethod(for: method) != nil
        else {
            failAuthentication(providerId: providerId, error: .invalidProvider(providerId))
            return false
        }
        if let replacingAccountRef,
           accountEntry(providerId: provider.id, accountRef: replacingAccountRef) == nil {
            managementError = UserFacingText.Management.reloginAccountNotFound
            return false
        }

        managementError = nil
        authenticationErrors.removeValue(forKey: providerId)

        guard let attempt = await performBridgeLogin(
            provider: provider,
            method: method,
            inputs: inputs,
            targetAccountRef: replacingAccountRef,
            userAccountLabel: accountLabel
        ) else {
            return false
        }
        let success = attempt.success
        guard success.providerId == provider.id else {
            failAuthentication(
                providerId: provider.id,
                error: .invalidProtocol("login providerId mismatch")
            )
            return false
        }
        guard provider.accepts(success.credential, for: method) else {
            failAuthentication(
                providerId: provider.id,
                error: .invalidProtocol("login returned an undeclared credential kind")
            )
            return false
        }
        return await completeRegistration(
            provider: provider,
            credential: success.credential,
            bridgeAccountLabel: success.accountLabel,
            userAccountLabel: attempt.userAccountLabel,
            replacingAccountRef: replacingAccountRef
        )
    }

    /// Delivers one duplex prompt response to the live helper session. The
    /// value travels only through the session's stdin pipe.
    func respondToPrompt(providerId: String, value: String) {
        guard let active = activeLogins[providerId],
              !active.cancelled,
              let prompt = authenticationProgress[providerId]?.prompt
        else { return }
        active.session.sendPromptResponse(id: prompt.id, value: value)
        let previous = authenticationProgress[providerId]
        authenticationProgress[providerId] = ProviderAuthenticationProgress(
            method: previous?.method ?? .apiKey,
            statusText: "응답을 전송했습니다. 잠시만 기다려 주세요.",
            code: previous?.code,
            verificationURL: previous?.verificationURL,
            isActive: true,
            prompt: nil
        )
    }

    /// Cancels the live login; the helper process is reaped before the
    /// pending result completes.
    func cancelLogin(providerId: String) {
        guard var active = activeLogins[providerId] else { return }
        active.cancelled = true
        activeLogins[providerId] = active
        active.session.cancel()
        let previous = authenticationProgress[providerId]
        authenticationProgress[providerId] = ProviderAuthenticationProgress(
            method: previous?.method ?? .browser,
            statusText: "취소됨",
            code: previous?.code,
            verificationURL: previous?.verificationURL,
            isActive: false,
            prompt: nil
        )
    }

    /// Updates the name typed for the login in flight, so a login that
    /// started before the person finished typing uses the latest name.
    func updatePendingAccountLabel(providerId: String, accountLabel: String?) {
        guard var active = activeLogins[providerId], !active.cancelled else { return }
        active.userAccountLabel = accountLabel
        activeLogins[providerId] = active
    }

    /// The sheet offers its cancel button only while a live login can still
    /// be stopped; a login being stored can no longer be cancelled.
    func canCancelLogin(providerId: String) -> Bool {
        guard let active = activeLogins[providerId] else { return false }
        return !active.cancelled
    }

    /// Refreshes every account of one provider.
    func refresh(providerId: String) async {
        guard !isQuitting,
              catalog.providers.contains(where: { $0.id == providerId })
        else { return }
        for accountRef in accountRefs(forProvider: providerId) {
            await refresh(providerId: providerId, accountRef: accountRef)
        }
    }

    /// Refreshes one account of a provider.
    func refresh(providerId: String, accountRef: String) async {
        guard !isQuitting,
              let provider = catalog.providers.first(where: { $0.id == providerId }),
              let account = accountEntry(providerId: providerId, accountRef: accountRef)
        else { return }
        let key = AccountKey(providerId: provider.id, accountRef: account.accountRef)
        openOperations += 1
        defer { openOperations -= 1 }
        _ = await refreshCoordinator.refreshNow(
            key: key,
            connectorId: provider.id,
            credentialRevision: account.credentialRevision
        )
        await updateCard(for: key)
        await rescheduleAutomation()
    }

    /// One actual fetch, run only through the coordinator's fetcher.
    private func performFetch(_ job: FetchJob) async -> FetchOutcome {
        // The timer has fired for this account; the others keep their time.
        await rescheduleAutomation()
        let key = job.accountKey
        guard !isQuitting,
              let provider = catalog.providers.first(where: { $0.id == key.providerId }),
              let account = accountEntry(providerId: key.providerId, accountRef: key.accountRef)
        else { return .failed(.missingCredential) }

        openOperations += 1
        defer { openOperations -= 1 }

        let credential: BridgeCredential
        if let new = newCredentials.removeValue(forKey: key) {
            credential = new
        } else if let unsaved = unsavedCredentials[key] {
            persistRefreshedCredential(unsaved, provider: provider, account: account)
            credential = unsaved
        } else {
            do {
                if let loaded = try credentialStore.load(for: account.accountRef) {
                    credential = loaded.credential
                } else {
                    return .failed(.missingCredential)
                }
            } catch {
                return .failed(.dependency(UserFacingText.loginFileUnreadable))
            }
        }

        let requestedAtMs = clock.nowMs()
        let request = UsageRequest(
            requestId: UUID().uuidString,
            operation: .fetchUsage,
            providerId: provider.id,
            connectorId: provider.id,
            accountRef: account.accountRef,
            requestedAtMs: requestedAtMs,
            deadlineAtMs: requestedAtMs + Self.requestTimeoutMs,
            credential: credential
        )
        beginRefreshing(key)
        defer { endRefreshing(key) }
        let storeRotation: @Sendable (BridgeCredential) async -> Void = { [weak self] credential in
            await self?.persistRefreshedCredential(credential, provider: provider, account: account)
        }
        let response = await bridge.fetchUsage(request, onRotation: storeRotation)
        guard let current = accountEntry(providerId: key.providerId, accountRef: account.accountRef),
              current.loginNonce == account.loginNonce
        else {
            // An account removed or logged in again while its fetch was
            // running stays so; the old answer is not used.
            return .failed(.missingCredential)
        }
        switch response {
        case .failure(let error):
            // A rotated credential is persisted before the error is shown,
            // exactly like the success path.
            persistRefreshedCredential(error.refreshedCredential, provider: provider, account: account)
            rememberHold(error, provider: provider, account: account)
            return .failed(error.underlyingError)
        case .report(let report):
            guard report.providerId == provider.id,
                  report.connectorId == provider.id,
                  report.accountRef == account.accountRef
            else {
                return .failed(.invalidProtocol("usage response correlation mismatch"))
            }
            let writebackError = persistRefreshedCredential(
                report.refreshedCredential,
                provider: provider,
                account: account
            )
            if let writebackError {
                return .reportWithError(report, writebackError)
            }
            return .report(report)
        }
    }

    /// Removes every account of a provider.
    func remove(providerId: String) {
        cancelLogin(providerId: providerId)
        let refs = accountsByProvider[providerId]?.map(\.accountRef) ?? []
        if refs.isEmpty {
            registeredProviderIDs.remove(providerId)
            cards.removeAll { $0.provider.id == providerId }
            managementError = nil
            return
        }
        var keptRecord = false
        var keptLogin = false
        for ref in refs {
            switch removeAccount(providerId: providerId, accountRef: ref) {
            case .removed: break
            case .recordKept: keptRecord = true
            case .loginKept: keptLogin = true
            }
        }
        if keptRecord {
            managementError = UserFacingText.Management.removalFailed
        } else if keptLogin {
            managementError = UserFacingText.Management.previousLoginDeleteFailed
        } else {
            managementError = nil
        }
    }

    /// Removes one account; the provider's other accounts stay.
    func remove(providerId: String, accountRef: String) {
        switch removeAccount(providerId: providerId, accountRef: accountRef) {
        case .removed:
            managementError = nil
        case .recordKept:
            managementError = UserFacingText.Management.removalFailed
        case .loginKept:
            managementError = UserFacingText.Management.previousLoginDeleteFailed
        }
    }

    private enum AccountRemovalOutcome {
        case removed
        case recordKept
        case loginKept
    }

    /// The record leaves before its logins: a metadata failure never leaves
    /// a listed account without its login, and a login deletion failure
    /// leaves only an unlisted credential behind.
    @discardableResult
    private func removeAccount(providerId: String, accountRef: String) -> AccountRemovalOutcome {
        if activeLogins[providerId]?.targetAccountRef == accountRef {
            cancelLogin(providerId: providerId)
        }
        guard let account = accountEntry(providerId: providerId, accountRef: accountRef) else {
            cards.removeAll { $0.provider.id == providerId && $0.accountRef == accountRef }
            return .removed
        }
        let key = AccountKey(providerId: providerId, accountRef: accountRef)
        let activeRefs = Set(accountsByProvider.values.flatMap { accounts in
            accounts.map(\.accountRef)
        })
        var loginRefs: [String] = []
        for ref in (account.unusedRefs ?? []) + [accountRef] {
            guard ref == accountRef || !activeRefs.contains(ref) else { continue }
            if !loginRefs.contains(ref) { loginRefs.append(ref) }
        }
        do {
            try providerManagementStore?.removeAccount(
                providerId: providerId,
                accountRef: accountRef
            )
        } catch {
            return .recordKept
        }

        var loginKept = false
        for ref in loginRefs {
            do {
                try credentialStore.delete(for: ref)
            } catch {
                loginKept = true
            }
        }

        if var remaining = accountsByProvider[providerId] {
            remaining.removeAll { $0.accountRef == accountRef }
            if remaining.isEmpty {
                accountsByProvider.removeValue(forKey: providerId)
            } else {
                accountsByProvider[providerId] = remaining
            }
        }
        if accountsByProvider[providerId] == nil {
            registeredProviderIDs.remove(providerId)
            authenticationErrors.removeValue(forKey: providerId)
            authenticationProgress.removeValue(forKey: providerId)
        }
        cards.removeAll { $0.provider.id == providerId && $0.accountRef == accountRef }
        newCredentials.removeValue(forKey: key)
        unsavedCredentials.removeValue(forKey: key)
        refreshCallCounts.removeValue(forKey: key)
        refreshingAccountKeys.remove(key)
        refreshingProviderIDs = Set(refreshingAccountKeys.map(\.providerId))
        Task { [weak self] in
            await self?.forgetCoordinatorAccount(key)
        }
        return loginKept ? .loginKept : .removed
    }

    private func forgetCoordinatorAccount(_ key: AccountKey) async {
        await refreshCoordinator.remove(key: key)
        await rescheduleAutomation()
    }

    // MARK: - Quit

    var hasOpenOperations: Bool { openOperations > 0 }

    /// From here on nothing new starts, and every helper is asked to end.
    func beginQuitting() {
        isQuitting = true
        stopAutomaticRefresh()
        stopPanelClock()
        activeLogins.values.forEach { $0.session.cancel() }
    }

    /// The last chance for a renewed login that could not be written before.
    func saveUnsavedLogins() {
        for (key, credential) in unsavedCredentials {
            guard let provider = catalog.providers.first(where: { $0.id == key.providerId }),
                  let account = accountEntry(
                    providerId: key.providerId, accountRef: key.accountRef)
            else { continue }
            persistRefreshedCredential(credential, provider: provider, account: account)
        }
    }

    /// Waits until the answers the helpers had already given are stored. A
    /// helper ends at once, or after the login it is just renewing, and by
    /// force after four seconds.
    func endOpenOperations() async {
        beginQuitting()
        await refreshCoordinator.cancelAllFlights()
        for _ in 0..<250 where hasOpenOperations {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        saveUnsavedLogins()
    }

    // MARK: - Automatic refresh

    /// The installed timer-and-event refresh driver, if any. Read-only
    /// outside the model so tests can drive `fire()` without a live timer.
    private(set) var refreshAutomation: RefreshAutomation?

    /// Installs the refresh driver: one timer for the coordinator's next
    /// due moment, plus wake and network-return events. Idempotent, so any
    /// lifecycle hook may call it. The driver is deliberately NOT created
    /// in `init` — unit tests instantiate the model without live timers.
    func startAutomaticRefresh() {
        if refreshAutomation == nil {
            refreshAutomation = RefreshAutomation(
                clock: clock,
                monitorsNetwork: monitorsNetwork,
                onTick: { [weak self] in self?.refreshDueProviders() },
                onWake: { [weak self] in self?.refreshAfterEvent() },
                onNetworkAvailable: { [weak self] in self?.refreshAfterEvent() },
                onNetworkStatusChanged: { [weak self] available in
                    self?.isNetworkAvailable = available
                }
            )
        }
        refreshAutomation?.start()
        Task { [weak self] in
            await self?.rescheduleAutomation()
        }
    }

    /// Stops the driver and removes its timer and every observer. The
    /// automation object is kept so a later start reuses it.
    func stopAutomaticRefresh() {
        refreshAutomation?.stop()
    }

    /// Points the single timer at the coordinator's earliest due account.
    func rescheduleAutomation() async {
        guard let automation = refreshAutomation, !isQuitting else { return }
        let due = await refreshCoordinator.nextDueMs()
        automation.schedule(nextDueAtMs: due)
    }

    private func refreshDueProviders() {
        Task { [weak self] in
            await self?.refreshDueAccounts()
        }
    }

    /// Scheduled refresh: only accounts the coordinator says are due. Each
    /// account fetches independently and updates its own card when done;
    /// this returns once every due account has finished.
    func refreshDueAccounts() async {
        guard !isQuitting else { return }
        var tasks: [Task<Void, Never>] = []
        for provider in catalog.providers {
            for account in accountsByProvider[provider.id] ?? [] {
                let key = AccountKey(providerId: provider.id, accountRef: account.accountRef)
                tasks.append(Task { [weak self] in
                    guard let self else { return }
                    await self.refreshDueAccount(key)
                })
            }
        }
        for task in tasks {
            await task.value
        }
    }

    private func refreshDueAccount(_ key: AccountKey) async {
        guard !isQuitting,
              let account = accountEntry(providerId: key.providerId, accountRef: key.accountRef)
        else { return }
        _ = await refreshCoordinator.refreshIfDue(
            key: key,
            connectorId: key.providerId,
            credentialRevision: account.credentialRevision
        )
        await updateCard(for: key)
        await rescheduleAutomation()
    }

    /// Wake and network return: the coordinator says when each account may be
    /// asked, and the timer does it.
    private func refreshAfterEvent() {
        Task { [weak self] in
            guard let self else { return }
            let keys = self.accountsByProvider.flatMap { providerId, accounts in
                accounts.map {
                    AccountKey(providerId: providerId, accountRef: $0.accountRef)
                }
            }
            for key in keys {
                await self.refreshCoordinator.noteEvent(key: key)
            }
            await self.rescheduleAutomation()
        }
    }

    // MARK: - Panel clock

    private var panelClockTimer: Timer?

    /// The panel shows freshness and reset times against the clock while it
    /// is open; opening it re-projects at once.
    func panelDidAppear() {
        startPanelClock()
        Task { [weak self] in
            await self?.updateDisplayedCards()
        }
    }

    func panelDidDisappear() {
        stopPanelClock()
    }

    private func startPanelClock() {
        guard panelClockTimer == nil else { return }
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.updateDisplayedCards() }
        }
        timer.tolerance = 0.2
        RunLoop.main.add(timer, forMode: .common)
        panelClockTimer = timer
    }

    private func stopPanelClock() {
        panelClockTimer?.invalidate()
        panelClockTimer = nil
    }

    /// Re-projects every card from the coordinator at the current clock.
    func updateDisplayedCards() async {
        for provider in catalog.providers {
            for account in accountsByProvider[provider.id] ?? [] {
                let key = AccountKey(providerId: provider.id, accountRef: account.accountRef)
                await updateCard(for: key)
            }
        }
    }

    func errorText(
        _ error: BridgeServiceError,
        rateLimitUntilMs: Int64? = nil
    ) -> String {
        usageErrorText(error, rateLimitUntilMs: rateLimitUntilMs)
    }

    /// The store's damaged-login reason for one account, if the store knows
    /// that account's login was in a damaged file.
    func damagedLoginFile(for accountRef: String) -> DamagedLoginFile? {
        credentialStore.damagedLoginFile(for: accountRef)
    }

    /// Short local clock text for a moment on the monotonic clock, such as a
    /// 429 retry time.
    func clockText(_ milliseconds: Int64) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "ko_KR")
        formatter.dateFormat = "HH:mm"
        let date = Date(timeIntervalSince1970: Double(clock.nowMs() - clock.monotonicMs() + milliseconds) / 1_000)
        return formatter.string(from: date)
    }

    /// Time elapsed since a card's rows were projected.
    func elapsedMs(since projectedAtMs: Int64?) -> Int64 {
        guard let projectedAtMs else { return 0 }
        return max(0, clock.monotonicMs() - projectedAtMs)
    }

    /// Freshness at the current clock, so opening the panel never shows an
    /// old value as fresh before the async re-projection finishes.
    func displayedFreshness(for card: ProviderQuotaCard) -> QuotaFreshness? {
        // The last success outlives the values it brought.
        guard card.freshness != nil, let fetchedAt = card.lastSuccessAtMs else { return card.freshness }
        let base = QuotaProjector().freshness(fetchedAtMs: fetchedAt, nowMs: clock.monotonicMs())
        if case .expired = base { return .expired }
        if card.error != nil, case .fresh(let lastGoodAtMs) = base {
            return .stale(lastGoodAtMs: lastGoodAtMs)
        }
        return base
    }

    // MARK: - Bridge login

    private func performBridgeLogin(
        provider: ProviderCapability,
        method: AuthMethod,
        inputs: LoginInputs,
        targetAccountRef: String?,
        userAccountLabel: String?
    ) async -> BridgeLoginAttempt? {
        let requestedAtMs = clock.nowMs()
        let session = bridge.login(request: LoginRequest(
            providerId: provider.id,
            method: method,
            requestedAtMs: requestedAtMs,
            deadlineAtMs: requestedAtMs + Self.loginTimeoutMs,
            inputs: inputs
        ))
        let token = UUID()
        if let earlier = activeLogins[provider.id] {
            // Only one login per provider is kept; a login that takes its
            // place ends the earlier helper instead of leaving it orphaned.
            earlier.session.cancel()
        }
        activeLogins[provider.id] = ActiveLogin(
            token: token,
            session: session,
            targetAccountRef: targetAccountRef,
            userAccountLabel: userAccountLabel
        )
        authenticationProgress[provider.id] = ProviderAuthenticationProgress(
            method: method,
            statusText: method == .device
                ? "기기 인증을 시작하는 중…"
                : method == .browser
                    ? "브라우저 로그인을 시작하는 중…"
                    : "브리지에서 자격 증명을 확인하는 중…",
            code: nil,
            verificationURL: nil,
            isActive: true,
            prompt: nil
        )

        let eventTask = Task { [weak self] in
            for await event in session.events {
                guard let self, !self.isQuitting,
                      let active = self.activeLogins[provider.id],
                      active.token == token,
                      !active.cancelled else { return }
                self.handle(event: event, providerId: provider.id, method: method)
            }
        }
        let result = await session.result.value
        await eventTask.value

        guard let active = activeLogins[provider.id], active.token == token else { return nil }
        activeLogins.removeValue(forKey: provider.id)
        // Before the first usage fetch, which may take much longer.
        if active.openedBrowser, !active.cancelled, !isQuitting { onBrowserLoginEnded?() }

        let previous = authenticationProgress[provider.id]
        if active.cancelled {
            // The user asked to stop: an answer that still came is not used,
            // and a reaped helper's timeout is not an authentication failure.
            authenticationProgress[provider.id] = ProviderAuthenticationProgress(
                method: method,
                statusText: "취소됨",
                code: previous?.code,
                verificationURL: previous?.verificationURL,
                isActive: false,
                prompt: nil
            )
            return nil
        }
        switch result {
        case .failure(let error):
            authenticationProgress[provider.id] = ProviderAuthenticationProgress(
                method: method,
                statusText: errorText(error),
                code: previous?.code,
                verificationURL: previous?.verificationURL,
                isActive: false,
                prompt: nil
            )
            failAuthentication(providerId: provider.id, error: error)
            return nil
        case .success(let success):
            authenticationProgress[provider.id] = ProviderAuthenticationProgress(
                method: method,
                statusText: "로그인 완료",
                code: previous?.code,
                verificationURL: previous?.verificationURL,
                isActive: false,
                prompt: nil
            )
            return BridgeLoginAttempt(
                success: success,
                userAccountLabel: active.userAccountLabel
            )
        }
    }

    private func handle(event: AuthEvent, providerId: String, method: AuthMethod) {
        let previous = authenticationProgress[providerId]
        var status = previous?.statusText ?? "인증 중…"
        var code = previous?.code
        var verificationURL = previous?.verificationURL
        var prompt = previous?.prompt

        switch event {
        case .openUrl(let rawURL):
            verificationURL = rawURL
            status = "브라우저에서 로그인을 완료해 주세요."
            if let url = URL(string: rawURL) {
                activeLogins[providerId]?.openedBrowser = true
                openURL(url)
            }
        case .code(let value, let rawURL):
            code = value
            verificationURL = rawURL
            status = "아래 코드를 입력해 주세요."
        case .waiting(_, let step):
            status = UserFacingText.waitingText(
                step: step,
                method: method,
                codeShown: code != nil
            )
        case .pasteHint(let detail):
            status = UserFacingText.pasteHintText(detail, method: method)
        case .prompt(let requestId, let promptText, let inputKind, let sensitive):
            status = promptText
            prompt = ProviderLoginPrompt(
                id: requestId,
                prompt: promptText,
                inputKind: inputKind,
                sensitive: sensitive
            )
        }

        authenticationProgress[providerId] = ProviderAuthenticationProgress(
            method: method,
            statusText: status,
            code: code,
            verificationURL: verificationURL,
            isActive: true,
            prompt: prompt
        )
    }

    // MARK: - Registration completion

    private func completeRegistration(
        provider: ProviderCapability,
        credential: BridgeCredential,
        bridgeAccountLabel: String?,
        userAccountLabel: String?,
        replacingAccountRef: String?
    ) async -> Bool {
        if let replacingAccountRef {
            return await completeReplacement(
                provider: provider,
                credential: credential,
                bridgeAccountLabel: bridgeAccountLabel,
                userAccountLabel: userAccountLabel,
                replacingAccountRef: replacingAccountRef
            )
        }
        return await completeNewAccount(
            provider: provider,
            credential: credential,
            bridgeAccountLabel: bridgeAccountLabel,
            userAccountLabel: userAccountLabel
        )
    }

    /// First login of another account: the record is written before the
    /// login, so a stop between the two writes leaves an account asking for
    /// a login instead of a login no record names.
    private func completeNewAccount(
        provider: ProviderCapability,
        credential: BridgeCredential,
        bridgeAccountLabel: String?,
        userAccountLabel: String?
    ) async -> Bool {
        let accountRef = UUID().uuidString
        let name = resolvedAccountName(
            userAccountLabel: userAccountLabel,
            bridgeAccountLabel: bridgeAccountLabel,
            existing: nil,
            provider: provider
        )
        var account = RegisteredProviderAccount(
            accountRef: accountRef,
            accountLabel: name.label,
            accountIdentity: name.identity,
            credentialRevision: 1,
            notBeforeMs: nil,
            refusedRevision: nil,
            loginNonce: UUID()
        )
        do {
            try persistAccount(providerID: provider.id, account: account)
        } catch {
            managementError = UserFacingText.Management.accountSaveFailed
            return false
        }
        let savedRevision: Int
        do {
            savedRevision = try credentialStore.save(credential: credential, for: accountRef)
        } catch {
            do {
                try providerManagementStore?.removeAccount(
                    providerId: provider.id,
                    accountRef: accountRef
                )
                managementError = UserFacingText.Management.credentialSaveFailed
            } catch {
                // The record could not be taken back; keep it visible so the
                // person can log in again or remove it.
                managementError = UserFacingText.Management.credentialSaveFailed
                appendAccount(account, provider: provider, error: .missingCredential)
            }
            return false
        }
        if savedRevision != account.credentialRevision {
            account.credentialRevision = savedRevision
            do {
                try persistAccount(providerID: provider.id, account: account)
            } catch {
                managementError = UserFacingText.Management.credentialMetadataSaveFailed
            }
        }
        appendAccount(account, provider: provider, error: nil)
        authenticationErrors.removeValue(forKey: provider.id)
        let key = AccountKey(providerId: provider.id, accountRef: accountRef)
        newCredentials[key] = credential
        unsavedCredentials.removeValue(forKey: key)
        storedLoginNotice = StoredLoginNotice(providerId: provider.id, accountRef: accountRef)
        await restoreHold(account, providerId: provider.id)
        await updateCard(for: key)
        await refresh(providerId: provider.id, accountRef: accountRef)
        return true
    }

    /// Login again of an existing account: its record first names the new
    /// ref as unused, then the login is saved, then the record moves to the
    /// new ref in the old account's place and names the old login unused, then
    /// the named logins are deleted and the field cleared.
    private func completeReplacement(
        provider: ProviderCapability,
        credential: BridgeCredential,
        bridgeAccountLabel: String?,
        userAccountLabel: String?,
        replacingAccountRef: String
    ) async -> Bool {
        guard let accounts = accountsByProvider[provider.id],
              let existingIndex = accounts.firstIndex(where: {
                  $0.accountRef == replacingAccountRef
              })
        else {
            managementError = UserFacingText.Management.reloginAccountNotFound
            return false
        }
        let existing = accounts[existingIndex]
        let newRef = UUID().uuidString
        let name = resolvedAccountName(
            userAccountLabel: userAccountLabel,
            bridgeAccountLabel: bridgeAccountLabel,
            existing: existing,
            provider: provider
        )
        let label = name.label
        let pendingBefore = deduplicated(
            existing.unusedRefs ?? [], excluding: existing.accountRef)
        let markedPending = deduplicated(
            pendingBefore + [newRef], excluding: existing.accountRef)

        // Write 1: name the new ref as unused before its login exists.
        var markedExisting = existing
        markedExisting.unusedRefs = markedPending.isEmpty ? nil : markedPending
        do {
            try persistAccount(providerID: provider.id, account: markedExisting)
        } catch {
            managementError = UserFacingText.Management.accountSaveFailed
            return false
        }
        setAccount(markedExisting, providerId: provider.id)

        // Write 2: save the new login under the new ref.
        let savedRevision: Int
        do {
            savedRevision = try credentialStore.save(credential: credential, for: newRef)
        } catch {
            var rolledBack = existing
            rolledBack.unusedRefs = existing.unusedRefs
            do {
                try persistAccount(providerID: provider.id, account: rolledBack)
                setAccount(rolledBack, providerId: provider.id)
            } catch {
                // The record keeps naming newRef; the start sweep clears it.
                setAccount(markedExisting, providerId: provider.id)
            }
            managementError = UserFacingText.Management.credentialSaveFailed
            return false
        }

        // Write 3: move the record to the new ref and name the old login
        // (and any earlier named login) unused, in one write.
        let movedPending = deduplicated(
            pendingBefore + [existing.accountRef], excluding: newRef)
        var account = RegisteredProviderAccount(
            accountRef: newRef,
            accountLabel: label,
            accountIdentity: name.identity,
            credentialRevision: savedRevision,
            notBeforeMs: existing.notBeforeMs,
            refusedRevision: nil,
            loginNonce: UUID(),
            unusedRefs: movedPending.isEmpty ? nil : movedPending
        )
        do {
            try persistAccount(
                providerID: provider.id, account: account, replacing: existing.accountRef)
        } catch {
            var deletedNew = false
            do {
                try credentialStore.delete(for: newRef)
                deletedNew = true
            } catch {
                deletedNew = false
            }
            var restored = existing
            restored.unusedRefs = deletedNew
                ? existing.unusedRefs
                : (markedPending.isEmpty ? nil : markedPending)
            do {
                try persistAccount(providerID: provider.id, account: restored)
                setAccount(restored, providerId: provider.id)
            } catch {
                // Keep the memory in step with the record still naming newRef.
                setAccount(markedExisting, providerId: provider.id)
            }
            managementError = UserFacingText.Management.accountSaveFailed
            return false
        }

        var updatedAccounts = accounts
        updatedAccounts[existingIndex] = account
        accountsByProvider[provider.id] = updatedAccounts
        registeredProviderIDs.insert(provider.id)
        managementError = nil
        authenticationErrors.removeValue(forKey: provider.id)
        let oldKey = AccountKey(providerId: provider.id, accountRef: existing.accountRef)
        let newKey = AccountKey(providerId: provider.id, accountRef: newRef)
        newCredentials.removeValue(forKey: oldKey)
        newCredentials[newKey] = credential
        unsavedCredentials.removeValue(forKey: oldKey)
        unsavedCredentials.removeValue(forKey: newKey)
        cards.removeAll { $0.provider.id == provider.id && $0.accountRef == existing.accountRef }
        cards.removeAll { $0.provider.id == provider.id && $0.accountRef == newRef }
        cards.append(emptyCard(for: account, provider: provider, error: nil))
        sortCards()

        // Delete exactly the logins the record names, then clear their names.
        var remaining: [String] = []
        var deleteFailed = false
        for ref in movedPending where ref != newRef && ref != account.accountRef {
            do {
                try credentialStore.delete(for: ref)
            } catch {
                remaining.append(ref)
                deleteFailed = true
            }
        }
        let finalPending = remaining.isEmpty ? nil : remaining
        if finalPending != account.unusedRefs {
            account.unusedRefs = finalPending
            setAccount(account, providerId: provider.id)
            do {
                try persistAccount(providerID: provider.id, account: account)
            } catch {
                if !deleteFailed {
                    managementError = UserFacingText.Management.accountUpdateSaveFailed
                }
            }
        }
        if deleteFailed {
            managementError = UserFacingText.Management.previousLoginDeleteFailed
        }
        storedLoginNotice = StoredLoginNotice(providerId: provider.id, accountRef: newRef)
        await refreshCoordinator.remove(key: oldKey)
        await restoreHold(account, providerId: provider.id)
        await updateCard(for: newKey)
        await refresh(providerId: provider.id, accountRef: newRef)
        return true
    }

    /// Removes the stored login records and their auth.json entries of one
    /// provider that is no longer in the catalog. Other logins stay. The
    /// records leave first; when the login deletion cannot start, the
    /// records are put back so a listed login keeps its credential pair.
    func removeStoredLogins(providerId: String) {
        guard let store = providerManagementStore,
              !catalog.providers.contains(where: { $0.id == providerId }),
              let records = try? store.accounts(forProvider: providerId),
              !records.isEmpty
        else { return }
        let activeRefs = Set(records.map(\.accountRef))
        var loginRefs = records.map(\.accountRef)
        var unused: [String] = []
        for record in records {
            unused.append(contentsOf: record.unusedRefs ?? [])
        }
        for ref in unused where !activeRefs.contains(ref) && !loginRefs.contains(ref) {
            loginRefs.append(ref)
        }
        var removedRecords: [AccountRecord] = []
        do {
            for record in records {
                try store.removeAccount(providerId: providerId, accountRef: record.accountRef)
                removedRecords.append(record)
            }
        } catch {
            restoreRemovedRecords(removedRecords, in: store)
            managementError = UserFacingText.Management.storedLoginDeleteFailed
            reloadUnlistedProviderLogins()
            return
        }
        var credentialFailure = false
        var deletedAny = false
        for ref in loginRefs {
            do {
                try credentialStore.delete(for: ref)
                deletedAny = true
            } catch {
                credentialFailure = true
                break
            }
        }
        if credentialFailure {
            if !deletedAny {
                restoreRemovedRecords(removedRecords, in: store)
            }
            managementError = UserFacingText.Management.storedLoginDeleteFailed
        } else {
            managementError = nil
        }
        reloadUnlistedProviderLogins()
    }

    private func restoreRemovedRecords(
        _ records: [AccountRecord],
        in store: ProviderManagementStore
    ) {
        for record in records {
            try? store.upsert(account: record)
        }
    }

    private func reloadUnlistedProviderLogins() {
        guard let store = providerManagementStore else {
            unlistedProviderLogins = []
            return
        }
        let catalogIDs = Set(catalog.providers.map(\.id))
        var found: [UnlistedProviderLogins] = []
        for providerId in store.storedProviderIDs() where !catalogIDs.contains(providerId) {
            let records = (try? store.accounts(forProvider: providerId)) ?? []
            guard !records.isEmpty else { continue }
            found.append(UnlistedProviderLogins(
                providerId: providerId,
                accountLabels: records.map(\.displayName)
            ))
        }
        unlistedProviderLogins = found
    }

    private func appendAccount(
        _ account: RegisteredProviderAccount,
        provider: ProviderCapability,
        error: BridgeServiceError?
    ) {
        var accounts = accountsByProvider[provider.id] ?? []
        accounts.append(account)
        accountsByProvider[provider.id] = accounts
        registeredProviderIDs.insert(provider.id)
        cards.removeAll { $0.provider.id == provider.id && $0.accountRef == account.accountRef }
        cards.append(emptyCard(for: account, provider: provider, error: error))
        sortCards()
    }

    private func deduplicated(_ refs: [String], excluding excluded: String) -> [String] {
        var seen = Set<String>()
        var result: [String] = []
        for ref in refs where ref != excluded {
            if seen.insert(ref).inserted { result.append(ref) }
        }
        return result
    }

    private func emptyCard(
        for account: RegisteredProviderAccount,
        provider: ProviderCapability,
        error: BridgeServiceError?
    ) -> ProviderQuotaCard {
        ProviderQuotaCard(
            provider: provider,
            accountRef: account.accountRef,
            accountName: account.accountLabel,
            rows: [],
            freshness: nil,
            error: error,
            projectedAtMs: clock.monotonicMs()
        )
    }

    private func failAuthentication(providerId: String, error: BridgeServiceError) {
        authenticationErrors[providerId] = error
        managementError = errorText(error)
    }

    /// Persists a credential the bridge rotated during this fetch. Returns
    /// the error to surface when the writeback itself fails, nil otherwise.
    @discardableResult
    private func persistRefreshedCredential(
        _ refreshedCredential: BridgeCredential?,
        provider: ProviderCapability,
        account: RegisteredProviderAccount
    ) -> BridgeServiceError? {
        // An account removed or logged in again during its fetch stays so.
        guard let refreshedCredential,
              let current = accountEntry(providerId: provider.id, accountRef: account.accountRef),
              current.loginNonce == account.loginNonce
        else { return nil }
        let key = AccountKey(providerId: provider.id, accountRef: account.accountRef)
        // The answer repeats a credential that was stored when it was renewed.
        if let stored = try? credentialStore.load(for: account.accountRef),
           stored.credential == refreshedCredential { return nil }
        do {
            let revision = try credentialStore.save(
                credential: refreshedCredential,
                for: account.accountRef
            )
            guard let latest = accountEntry(
                providerId: provider.id, accountRef: account.accountRef),
                latest.loginNonce == account.loginNonce
            else { return nil }
            let updated = RegisteredProviderAccount(
                accountRef: latest.accountRef,
                accountLabel: latest.accountLabel,
                accountIdentity: latest.accountIdentity,
                credentialRevision: revision,
                notBeforeMs: latest.notBeforeMs,
                refusedRevision: latest.refusedRevision == latest.credentialRevision ? revision : nil,
                loginNonce: latest.loginNonce,
                unusedRefs: latest.unusedRefs
            )
            unsavedCredentials.removeValue(forKey: key)
            setAccount(updated, providerId: provider.id)
            do {
                try persistAccount(providerID: provider.id, account: updated)
            } catch {
                managementError = UserFacingText.Management.credentialMetadataSaveFailed
            }
            return nil
        } catch {
            unsavedCredentials[key] = refreshedCredential
            managementError = UserFacingText.Management.refreshedLoginSaveFailed
            return .dependency("Credential file refresh writeback failed")
        }
    }

    /// Keeps with the record what must hold after a restart too: a refused
    /// login, and the time a provider named.
    private func rememberHold(
        _ error: BridgeServiceError,
        provider: ProviderCapability,
        account: RegisteredProviderAccount
    ) {
        guard let current = accountEntry(providerId: provider.id, accountRef: account.accountRef),
              current.loginNonce == account.loginNonce
        else { return }
        var updated = current
        // A missing permission may come back without a new login: ask once
        // more at the next start, so that the card gives the right reason.
        if error.underlyingError == .authRequired {
            updated.refusedRevision = current.credentialRevision
        } else if let wait = error.retryAfterMs, wait > 0 {
            updated.notBeforeMs = clock.nowMs() + wait
        } else {
            return
        }
        setAccount(updated, providerId: provider.id)
        try? persistAccount(providerID: provider.id, account: updated)
    }

    private func restoreHold(_ account: RegisteredProviderAccount, providerId: String) async {
        // The account may have been removed or logged in again while the caller waited.
        guard let current = accountEntry(providerId: providerId, accountRef: account.accountRef),
              current.loginNonce == account.loginNonce
        else { return }
        let error: BridgeServiceError
        if current.refusedRevision == current.credentialRevision {
            error = .authRequired
        } else if let notBefore = current.notBeforeMs, notBefore > clock.nowMs() {
            error = .rateLimited(retryAfterMs: Int(notBefore - clock.nowMs()))
        } else {
            return
        }
        await refreshCoordinator.restore(
            key: AccountKey(providerId: providerId, accountRef: current.accountRef), error: error)
    }

    private struct ResolvedAccountName {
        let label: String
        let identity: String?
    }

    /// One owner for what a stored account's label and identity are. A typed
    /// name wins; otherwise a login that reports a new account follows that
    /// identity, while a same-identity login keeps the account's own name.
    private func resolvedAccountName(
        userAccountLabel: String?,
        bridgeAccountLabel: String?,
        existing: RegisteredProviderAccount?,
        provider: ProviderCapability
    ) -> ResolvedAccountName {
        let typed = trimmedAccountText(userAccountLabel)
        let bridgeIdentity = trimmedAccountText(bridgeAccountLabel)
        let identity = bridgeIdentity ?? existing?.accountIdentity
        let label: String
        if let typed {
            label = typed
        } else if let bridgeIdentity {
            if let existing, existing.accountIdentity == bridgeIdentity {
                label = existing.accountLabel
            } else {
                label = bridgeIdentity
            }
        } else if let existing {
            label = existing.accountLabel
        } else {
            label = provider.displayName
        }
        return ResolvedAccountName(label: label, identity: identity)
    }

    private func trimmedAccountText(_ value: String?) -> String? {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty == false ? trimmed : nil)
    }

    private func restoreRegisteredAccounts(from store: ProviderManagementStore) {
        let loadErrors = store.loadErrors
        if !loadErrors.isEmpty {
            managementError = UserFacingText.Management.unreadableAccountFiles(
                count: loadErrors.count
            )
        }
        sweepUnusedLogins(from: store)
        for provider in catalog.providers {
            let records = (try? store.accounts(forProvider: provider.id)) ?? []
            for record in records {
                let account = RegisteredProviderAccount(
                    accountRef: record.accountRef,
                    accountLabel: record.displayName,
                    accountIdentity: record.accountIdentity,
                    credentialRevision: record.credentialRevision,
                    notBeforeMs: record.notBeforeMs,
                    refusedRevision: record.refusedRevision,
                    loginNonce: UUID(),
                    unusedRefs: record.unusedRefs
                )
                var accounts = accountsByProvider[provider.id] ?? []
                accounts.append(account)
                accountsByProvider[provider.id] = accounts
                registeredProviderIDs.insert(provider.id)

                // A missing or unreadable login never removes the account: it
                // stays and asks for a new login until one arrives.
                let loginError = credentialStore.restoreLoginError(for: record.accountRef)
                cards.append(emptyCard(for: account, provider: provider, error: loginError))
                Task { [weak self] in
                    await self?.restoreHold(account, providerId: provider.id)
                    await self?.refresh(providerId: provider.id, accountRef: account.accountRef)
                }
            }
        }
        sortCards()
        reloadUnlistedProviderLogins()
    }

    /// Deletes exactly the logins that a catalog record names as unused
    /// (replaced or never stored) and clears their names. A ref an account
    /// uses and refs of removed providers are never touched.
    private func sweepUnusedLogins(from store: ProviderManagementStore) {
        let catalogIDs = Set(catalog.providers.map(\.id))
        var usedRefs = Set<String>()
        for providerId in store.storedProviderIDs() {
            let records = (try? store.accounts(forProvider: providerId)) ?? []
            for record in records { usedRefs.insert(record.accountRef) }
        }
        for providerId in store.storedProviderIDs() where catalogIDs.contains(providerId) {
            let records = (try? store.accounts(forProvider: providerId)) ?? []
            for record in records {
                guard let named = record.unusedRefs, !named.isEmpty else { continue }
                var remaining: [String] = []
                for ref in named {
                    if ref == record.accountRef || usedRefs.contains(ref) { continue }
                    do {
                        try credentialStore.delete(for: ref)
                    } catch {
                        remaining.append(ref)
                    }
                }
                let newUnused = remaining.isEmpty
                    ? nil
                    : deduplicated(remaining, excluding: record.accountRef)
                if newUnused != record.unusedRefs {
                    let updated = AccountRecord(
                        providerId: record.providerId,
                        accountRef: record.accountRef,
                        displayName: record.displayName,
                        credentialRevision: record.credentialRevision,
                        notBeforeMs: record.notBeforeMs,
                        refusedRevision: record.refusedRevision,
                        unusedRefs: newUnused,
                        accountIdentity: record.accountIdentity
                    )
                    try? store.upsert(account: updated)
                }
            }
        }
    }

    private func persistAccount(
        providerID: String,
        account: RegisteredProviderAccount,
        replacing oldRef: String? = nil
    ) throws {
        guard let providerManagementStore else { return }
        try providerManagementStore.upsert(account: AccountRecord(
            providerId: providerID,
            accountRef: account.accountRef,
            displayName: account.accountLabel,
            credentialRevision: account.credentialRevision,
            notBeforeMs: account.notBeforeMs,
            refusedRevision: account.refusedRevision,
            unusedRefs: account.unusedRefs,
            accountIdentity: account.accountIdentity
        ), replacing: oldRef)
    }

    private func accountEntry(
        providerId: String,
        accountRef: String
    ) -> RegisteredProviderAccount? {
        accountsByProvider[providerId]?.first { $0.accountRef == accountRef }
    }

    private func setAccount(_ account: RegisteredProviderAccount, providerId: String) {
        guard var accounts = accountsByProvider[providerId],
              let index = accounts.firstIndex(where: { $0.accountRef == account.accountRef })
        else { return }
        accounts[index] = account
        accountsByProvider[providerId] = accounts
    }

    private func accountIndex(providerId: String, accountRef: String) -> Int? {
        accountsByProvider[providerId]?.firstIndex { $0.accountRef == accountRef }
    }

    /// Providers in the catalog order by display name; accounts of one
    /// provider keep their registration order.
    private func sortCards() {
        cards.sort { lhs, rhs in
            if lhs.provider.displayName != rhs.provider.displayName {
                return lhs.provider.displayName < rhs.provider.displayName
            }
            if lhs.provider.id != rhs.provider.id {
                return lhs.provider.id < rhs.provider.id
            }
            let lhsIndex = accountIndex(providerId: lhs.provider.id, accountRef: lhs.accountRef)
            let rhsIndex = accountIndex(providerId: rhs.provider.id, accountRef: rhs.accountRef)
            if lhsIndex != rhsIndex {
                return (lhsIndex ?? Int.max) < (rhsIndex ?? Int.max)
            }
            return lhs.accountRef < rhs.accountRef
        }
    }

    private func beginRefreshing(_ key: AccountKey) {
        refreshCallCounts[key, default: 0] += 1
        refreshingAccountKeys.insert(key)
        refreshingProviderIDs = Set(refreshingAccountKeys.map(\.providerId))
    }

    private func endRefreshing(_ key: AccountKey) {
        let remaining = (refreshCallCounts[key] ?? 1) - 1
        if remaining <= 0 {
            refreshCallCounts.removeValue(forKey: key)
            refreshingAccountKeys.remove(key)
        } else {
            refreshCallCounts[key] = remaining
        }
        refreshingProviderIDs = Set(refreshingAccountKeys.map(\.providerId))
    }

    /// Re-reads the coordinator's projected state for one account at the
    /// current clock time and publishes its card.
    private func updateCard(for key: AccountKey) async {
        guard accountsByProvider[key.providerId]?.contains(where: {
                  $0.accountRef == key.accountRef
              }) == true,
              let provider = catalog.providers.first(where: { $0.id == key.providerId })
        else { return }
        guard let snapshot = await refreshCoordinator.snapshot(for: key) else { return }
        let lastSuccess = await refreshCoordinator.lastSuccessAtMs(for: key)
        let nextDue = await refreshCoordinator.nextDueMs(for: key)
        guard let account = accountEntry(providerId: key.providerId, accountRef: key.accountRef) else {
            return
        }
        let card = ProviderQuotaCard(
            provider: provider,
            accountRef: key.accountRef,
            accountName: account.accountLabel,
            rows: snapshot.rows,
            skippedLimits: snapshot.skippedLimits,
            freshness: snapshot.freshness,
            error: snapshot.error,
            lastSuccessAtMs: lastSuccess,
            nextRefreshAtMs: nextDue,
            rateLimitUntilMs: snapshot.error?.isRateLimited == true ? nextDue : nil,
            projectedAtMs: clock.monotonicMs(),
            hasUsageReport: snapshot.freshness != nil
        )
        cards.removeAll { $0.provider.id == provider.id && $0.accountRef == key.accountRef }
        cards.append(card)
        sortCards()
    }

    private static func actionTitle(_ method: ProviderRegistrationMethod) -> String {
        switch method {
        case .apiKey: "API 키로 등록"
        case .browser: "브라우저로 로그인"
        case .device: "기기 인증"
        }
    }
}
