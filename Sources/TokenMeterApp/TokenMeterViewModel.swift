import AppKit
import Foundation
import SwiftUI
import TokenMeterCore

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
    /// Called when a login that sent the user to the browser has ended, unless
    /// the user cancelled it.
    var onBrowserLoginEnded: (@MainActor () -> Void)?

    private struct RegisteredProviderAccount: Sendable {
        let accountRef: String
        let accountLabel: String
        let credentialRevision: Int
        var notBeforeMs: Int64?
        var refusedRevision: Int?
    }

    private struct ActiveLogin {
        let token: UUID
        let session: BridgeLoginSession
        var cancelled = false
        var openedBrowser = false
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
    private var accountsByProvider: [String: RegisteredProviderAccount] = [:]
    /// A login that has just been made, for its first request.
    private var newCredentials: [AccountKey: BridgeCredential] = [:]
    /// Renewed logins that could not be written; the old ones no longer work.
    private var unsavedCredentials: [AccountKey: BridgeCredential] = [:]
    private var refreshCallCounts: [AccountKey: Int] = [:]
    private var activeLogins: [String: ActiveLogin] = [:]
    private var openOperations = 0
    private(set) var isQuitting = false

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

    func progress(for providerID: String) -> ProviderAuthenticationProgress? {
        authenticationProgress[providerID]
    }

    func accountRef(for providerID: String) -> String? {
        accountsByProvider[providerID]?.accountRef
    }

    func credentialRevision(for providerID: String) -> Int? {
        accountsByProvider[providerID]?.credentialRevision
    }

    /// Registers one provider through one declared auth method. Every
    /// method — API key included — starts a bridge LoginSession carrying the
    /// structured inputs; only the credential the helper returns is ever
    /// stored.
    func register(
        providerId: String,
        method: AuthMethod,
        inputs: LoginInputs = LoginInputs(),
        accountLabel: String? = nil
    ) async {
        guard !isQuitting else { return }
        openOperations += 1
        defer { openOperations -= 1 }
        guard let provider = catalog.providers.first(where: { $0.id == providerId }),
              provider.registrationMethod(for: method) != nil
        else {
            failAuthentication(providerId: providerId, error: .invalidProvider(providerId))
            return
        }

        managementError = nil
        authenticationErrors.removeValue(forKey: providerId)

        guard let success = await performBridgeLogin(
            provider: provider,
            method: method,
            inputs: inputs
        ) else {
            return
        }
        guard success.providerId == provider.id else {
            failAuthentication(
                providerId: provider.id,
                error: .invalidProtocol("login providerId mismatch")
            )
            return
        }
        guard provider.accepts(success.credential, for: method) else {
            failAuthentication(
                providerId: provider.id,
                error: .invalidProtocol("login returned an undeclared credential kind")
            )
            return
        }
        await completeRegistration(
            provider: provider,
            credential: success.credential,
            accountLabel: success.accountLabel ?? accountLabel
        )
    }

    /// Delivers one duplex prompt response to the live helper session. The
    /// value travels only through the session's stdin pipe.
    func respondToPrompt(providerId: String, value: String) {
        guard let active = activeLogins[providerId],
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

    func refresh(providerId: String) async {
        guard !isQuitting,
              let provider = catalog.providers.first(where: { $0.id == providerId }),
              let account = accountsByProvider[providerId]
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
              let account = accountsByProvider[key.providerId],
              account.accountRef == key.accountRef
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
                return .failed(.dependency("로그인 파일을 못 읽었어요"))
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
        guard accountsByProvider[key.providerId]?.accountRef == account.accountRef else {
            // An account removed while its fetch was running stays removed.
            return .failed(.missingCredential)
        }
        switch response {
        case .failure(let error):
            // A rotated credential is persisted before the error is shown,
            // exactly like the success path.
            persistRefreshedCredential(error.refreshedCredential, provider: provider, account: account)
            rememberHold(error, provider: provider)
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

    func remove(providerId: String) {
        cancelLogin(providerId: providerId)
        guard let account = accountsByProvider[providerId] else {
            registeredProviderIDs.remove(providerId)
            cards.removeAll { $0.provider.id == providerId }
            managementError = nil
            return
        }
        let key = AccountKey(providerId: providerId, accountRef: account.accountRef)

        do {
            try credentialStore.delete(for: account.accountRef)
            try providerManagementStore?.removeAccount(
                providerId: providerId,
                accountRef: account.accountRef
            )
            accountsByProvider.removeValue(forKey: providerId)
            registeredProviderIDs.remove(providerId)
            cards.removeAll { $0.provider.id == providerId }
            authenticationErrors.removeValue(forKey: providerId)
            authenticationProgress.removeValue(forKey: providerId)
            newCredentials.removeValue(forKey: key)
            unsavedCredentials.removeValue(forKey: key)
            refreshCallCounts.removeValue(forKey: key)
            refreshingAccountKeys.remove(key)
            refreshingProviderIDs = Set(refreshingAccountKeys.map(\.providerId))
            managementError = nil
            Task { [weak self] in
                await self?.forgetCoordinatorAccount(key)
            }
        } catch {
            managementError = "등록 정보와 자격 증명을 삭제하지 못했습니다."
        }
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
                  let account = accountsByProvider[key.providerId] else { continue }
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
                onNetworkAvailable: { [weak self] in self?.refreshAfterEvent() }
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
            guard let account = accountsByProvider[provider.id] else { continue }
            let key = AccountKey(providerId: provider.id, accountRef: account.accountRef)
            tasks.append(Task { [weak self] in
                guard let self else { return }
                await self.refreshDueAccount(key)
            })
        }
        for task in tasks {
            await task.value
        }
    }

    private func refreshDueAccount(_ key: AccountKey) async {
        guard !isQuitting,
              let account = accountsByProvider[key.providerId],
              account.accountRef == key.accountRef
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
            for (providerId, account) in self.accountsByProvider {
                await self.refreshCoordinator.noteEvent(
                    key: AccountKey(providerId: providerId, accountRef: account.accountRef))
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
            guard let account = accountsByProvider[provider.id] else { continue }
            let key = AccountKey(providerId: provider.id, accountRef: account.accountRef)
            await updateCard(for: key)
        }
    }

    func errorText(
        _ error: BridgeServiceError,
        rateLimitUntilMs: Int64? = nil
    ) -> String {
        switch error {
        case .missingCredential, .authRequired:
            return "인증이 필요합니다. 다시 로그인해 주세요."
        case .permissionDenied:
            return "사용량 조회 권한이 없습니다."
        case let .rateLimited(retryAfterMs):
            if let rateLimitUntilMs {
                return "요청 한도에 도달했습니다. \(clockText(rateLimitUntilMs))까지 요청하지 않습니다."
            }
            return retryAfterMs == nil
                ? "요청 한도에 도달했습니다."
                : "요청 한도에 도달했습니다. 잠시 후 다시 시도합니다."
        case .noData:
            return "표시할 사용량이 없습니다."
        case .timeout:
            return "요청 시간이 초과되었습니다."
        default:
            return error.wireMessage ?? "요청을 완료하지 못했습니다."
        }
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
        inputs: LoginInputs
    ) async -> LoginSuccess? {
        let requestedAtMs = clock.nowMs()
        let session = bridge.login(request: LoginRequest(
            providerId: provider.id,
            method: method,
            requestedAtMs: requestedAtMs,
            deadlineAtMs: requestedAtMs + Self.loginTimeoutMs,
            inputs: inputs
        ))
        let token = UUID()
        activeLogins[provider.id] = ActiveLogin(token: token, session: session)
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
                      self.activeLogins[provider.id]?.token == token else { return }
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
            return success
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
        case .waiting(let detail):
            status = detail
        case .pasteHint(let detail):
            status = detail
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
        accountLabel: String?
    ) async {
        let existing = accountsByProvider[provider.id]
        // Every login gets a place of its own. The record moves to it in one
        // step, so an old name never stands beside a new login.
        let accountRef = UUID().uuidString
        let label = normalizedAccountLabel(accountLabel, provider: provider)

        let account: RegisteredProviderAccount
        do {
            account = RegisteredProviderAccount(
                accountRef: accountRef,
                accountLabel: label,
                credentialRevision: try credentialStore.save(credential: credential, for: accountRef),
                notBeforeMs: existing?.notBeforeMs
            )
        } catch {
            managementError = "auth.json에 자격 증명을 저장하지 못했습니다."
            return
        }
        do {
            try persistAccount(providerID: provider.id, account: account, replacing: existing?.accountRef)
        } catch {
            try? credentialStore.delete(for: accountRef)
            managementError = "계정 정보를 저장하지 못해 새 로그인을 쓰지 않았습니다."
            return
        }

        accountsByProvider[provider.id] = account
        registeredProviderIDs.insert(provider.id)
        managementError = nil
        authenticationErrors.removeValue(forKey: provider.id)
        let key = AccountKey(providerId: provider.id, accountRef: accountRef)
        newCredentials[key] = credential
        if let existing {
            let oldKey = AccountKey(providerId: provider.id, accountRef: existing.accountRef)
            newCredentials.removeValue(forKey: oldKey)
            unsavedCredentials.removeValue(forKey: oldKey)
            cards.removeAll { $0.provider.id == provider.id && $0.accountRef == existing.accountRef }
            cards.append(emptyCard(for: account, provider: provider, error: nil))
            cards.sort { $0.provider.displayName < $1.provider.displayName }
            do {
                try credentialStore.delete(for: existing.accountRef)
            } catch {
                managementError = "이전 로그인을 auth.json에서 지우지 못했습니다."
            }
            await refreshCoordinator.remove(key: oldKey)
        }
        await restoreHold(account, providerId: provider.id)
        await updateCard(for: key)
        await refresh(providerId: provider.id)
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
              accountsByProvider[provider.id]?.accountRef == account.accountRef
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
            let current = accountsByProvider[provider.id] ?? account
            let updated = RegisteredProviderAccount(
                accountRef: account.accountRef,
                accountLabel: account.accountLabel,
                credentialRevision: revision,
                notBeforeMs: current.notBeforeMs,
                refusedRevision: current.refusedRevision == current.credentialRevision ? revision : nil
            )
            unsavedCredentials.removeValue(forKey: key)
            accountsByProvider[provider.id] = updated
            do {
                try persistAccount(providerID: provider.id, account: updated)
            } catch {
                managementError = "갱신된 자격 증명 메타데이터를 저장하지 못했습니다."
            }
            return nil
        } catch {
            unsavedCredentials[key] = refreshedCredential
            managementError = "갱신된 로그인을 저장하지 못했습니다."
            return .dependency("Credential file refresh writeback failed")
        }
    }

    /// Keeps with the record what must hold after a restart too: a refused
    /// login, and the time a provider named.
    private func rememberHold(_ error: BridgeServiceError, provider: ProviderCapability) {
        guard var account = accountsByProvider[provider.id] else { return }
        // A missing permission may come back without a new login: ask once
        // more at the next start, so that the card gives the right reason.
        if error.underlyingError == .authRequired {
            account.refusedRevision = account.credentialRevision
        } else if let wait = error.retryAfterMs, wait > 0 {
            account.notBeforeMs = clock.nowMs() + wait
        } else {
            return
        }
        accountsByProvider[provider.id] = account
        try? persistAccount(providerID: provider.id, account: account)
    }

    private func restoreHold(_ account: RegisteredProviderAccount, providerId: String) async {
        // The account may have been removed or replaced while the caller waited.
        guard accountsByProvider[providerId]?.accountRef == account.accountRef else { return }
        let error: BridgeServiceError
        if account.refusedRevision == account.credentialRevision {
            error = .authRequired
        } else if let notBefore = account.notBeforeMs, notBefore > clock.nowMs() {
            error = .rateLimited(retryAfterMs: Int(notBefore - clock.nowMs()))
        } else {
            return
        }
        await refreshCoordinator.restore(
            key: AccountKey(providerId: providerId, accountRef: account.accountRef), error: error)
    }

    private func normalizedAccountLabel(
        _ accountLabel: String?,
        provider: ProviderCapability
    ) -> String {
        let trimmed = accountLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty == false ? trimmed : nil) ?? provider.displayName
    }

    private func restoreRegisteredAccounts(from store: ProviderManagementStore) {
        let loadErrors = store.loadErrors
        if !loadErrors.isEmpty {
            managementError = "계정 정보 파일 \(loadErrors.count)개를 읽지 못했습니다."
        }
        for provider in catalog.providers {
            guard let record = (try? store.accounts(forProvider: provider.id))?.first else {
                continue
            }
            let account = RegisteredProviderAccount(
                accountRef: record.accountRef,
                accountLabel: record.displayName,
                credentialRevision: record.credentialRevision,
                notBeforeMs: record.notBeforeMs,
                refusedRevision: record.refusedRevision
            )
            accountsByProvider[provider.id] = account
            registeredProviderIDs.insert(provider.id)

            // A missing or unreadable login never removes the account: it
            // stays and asks for a new login until one arrives.
            var loginError: BridgeServiceError?
            do {
                if try credentialStore.load(for: record.accountRef) == nil {
                    loginError = .missingCredential
                }
            } catch {
                loginError = .dependency("로그인 파일을 못 읽었어요")
            }
            cards.append(emptyCard(for: account, provider: provider, error: loginError))
            Task { [weak self] in
                await self?.restoreHold(account, providerId: provider.id)
                await self?.refresh(providerId: provider.id)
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
            refusedRevision: account.refusedRevision
        ), replacing: oldRef)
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
        guard let account = accountsByProvider[key.providerId],
              account.accountRef == key.accountRef,
              let provider = catalog.providers.first(where: { $0.id == key.providerId })
        else { return }
        guard let snapshot = await refreshCoordinator.snapshot(for: key) else { return }
        let lastSuccess = await refreshCoordinator.lastSuccessAtMs(for: key)
        let nextDue = await refreshCoordinator.nextDueMs(for: key)
        guard accountsByProvider[key.providerId]?.accountRef == key.accountRef else { return }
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
        cards.sort { $0.provider.displayName < $1.provider.displayName }
    }

    private static func actionTitle(_ method: ProviderRegistrationMethod) -> String {
        switch method {
        case .apiKey: "API 키로 등록"
        case .browser: "브라우저로 로그인"
        case .device: "기기 인증"
        }
    }
}
