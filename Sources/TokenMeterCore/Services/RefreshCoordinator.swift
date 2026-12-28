// Deterministic refresh scheduling, caching and backoff (plan criterion 4).
//
// Pinned decisions (plan: "Cache/scheduler decisions"):
//   - default refresh 900s with injected ±15% jitter:
//       interval = 900s * (0.85 + 0.3 * u), u ∈ [0, 1); with 10% timer
//       tolerance the next fetch still comes within 20 minutes
//   - 24h last-good retention measured from the ORIGINAL fetch time
//     (`UsageReport.fetchedAtMs`); failures never extend it
//   - transient backoff 10s growing by half, capped at 800s, jittered with the
//     same factor formula, so four failures are over within two minutes; a
//     success resets the sequence
//   - 401/ordinary 403 (authRequired-class): purge cached last-good and
//     suspend until a new login
//   - 429/rate-limit 403: preserve last-good and obey `retryAfterMs` exactly
//     (backoff cap when absent), with no jitter applied
//   - manual refresh joins the in-flight single-flight and never bypasses
//     auth suspension or retry deadlines; it may only bypass the ordinary
//     success interval, because forcing a refresh of good credentials is the
//     entire point of a manual refresh
//
// Determinism: wall clock, jitter randomness and the fetcher are injected.
// The single-flight task runs detached so user fetch closures never occupy
// the actor, and state is committed back on the actor.
import Foundation

public protocol WallClock: Sendable {
    func nowMs() -> Int64
    /// Goes on during sleep and does not follow changes of the wall clock.
    func monotonicMs() -> Int64
}

extension WallClock {
    public func monotonicMs() -> Int64 { nowMs() }
}

public protocol JitterSource: Sendable {
    /// Next draw from the unit interval [0, 1).
    func nextUnitInterval() -> Double
}

public struct AccountKey: Equatable, Hashable, Sendable {
    public let providerId: String
    public let accountRef: String

    public init(providerId: String, accountRef: String) {
        self.providerId = providerId
        self.accountRef = accountRef
    }
}

/// One fetch the coordinator wants performed on its behalf.
public struct FetchJob: Equatable, Sendable {
    public let accountKey: AccountKey
    public let connectorId: String
    public let credentialRevision: Int

    public init(accountKey: AccountKey, connectorId: String, credentialRevision: Int) {
        self.accountKey = accountKey
        self.connectorId = connectorId
        self.credentialRevision = credentialRevision
    }
}

public enum FetchOutcome: Equatable, Sendable {
    case report(UsageReport)
    /// A complete report arrived but persisting its rotated credential failed.
    case reportWithError(UsageReport, BridgeServiceError)
    case failed(BridgeServiceError)
}

public actor RefreshCoordinator {
    /// Default refresh interval for supported connectors.
    public static let defaultRefreshIntervalMs: Int64 = 900_000
    /// ±15% jitter ratio.
    public static let jitterRatio: Double = 0.15
    /// First transient backoff delay.
    public static let transientBackoffBaseMs: Int64 = 10_000
    /// Backoff (and Retry-After-less rate-limit) cap.
    public static let transientBackoffCapMs: Int64 = 800_000
    /// Delay after a reset time, and how soon after a request the one comes at
    /// the latest that a wake-up or a returned network asks for.
    public static let resetDelayMs: Int64 = 30_000
    public static let eventDelayMs: Int64 = 10_000

    private enum DueKind {
        /// Next scheduled refresh after a success; manual refresh may force.
        case scheduled
        /// Transient failure backoff; manual refresh must not bypass.
        case retry
        /// Rate-limit deadline; manual refresh must not bypass.
        case rateLimit
    }

    private struct AccountState {
        var lastGood: UsageReport?
        /// Monotonic, like `dueAtMs` and `endedAtMs`. Outlives `lastGood`.
        var lastSuccessAtMs: Int64?
        var pendingError: BridgeServiceError?
        /// Wall clock, to compare with reset times.
        var requestedAtMs: Int64 = 0
        var endedAtMs: Int64?
        var dueAtMs: Int64?
        var dueKind: DueKind?
        var consecutiveTransientFailures = 0
        /// The login was refused; only a new login ends this.
        var isSuspended = false
        /// The network or the Mac came back while a request was running.
        var eventDuringFlight = false
        /// The reset the next request waits for, and the last one that had
        /// its request. Each reset gets one.
        var plannedResetAtMs: Int64?
        var countedResetAtMs: Int64?
    }

    private let clock: WallClock
    private let jitter: JitterSource
    private let fetcher: @Sendable (FetchJob) async -> FetchOutcome
    private let onFlightJoin: @Sendable (AccountKey) -> Void
    private let projector = QuotaProjector()
    private var states: [AccountKey: AccountState] = [:]
    private var flights: [AccountKey: Task<AccountSnapshot, Never>] = [:]
    private var flightIDs: [AccountKey: UUID] = [:]

    public init(
        clock: WallClock,
        jitter: JitterSource,
        fetcher: @escaping @Sendable (FetchJob) async -> FetchOutcome,
        onFlightJoin: @escaping @Sendable (AccountKey) -> Void = { _ in }
    ) {
        self.clock = clock
        self.jitter = jitter
        self.fetcher = fetcher
        self.onFlightJoin = onFlightJoin
    }

    // MARK: - Public surface

    /// Manual refresh. Joins any in-flight fetch for the account (single
    /// flight), never bypasses auth suspension or retry/rate-limit
    /// deadlines, and otherwise forces a fetch now.
    public func refreshNow(
        key: AccountKey,
        connectorId: String,
        credentialRevision: Int
    ) async -> AccountSnapshot {
        if let flight = flights[key] {
            onFlightJoin(key)
            return await flight.value
        }
        if let state = states[key] {
            let mustWait = state.dueKind != .scheduled && clock.monotonicMs() < state.dueAtMs ?? 0
            if state.isSuspended || mustWait { return snapshot(of: state, key: key) }
        }
        let flight = startFlight(key: key, connectorId: connectorId, credentialRevision: credentialRevision)
        return await flight.value
    }

    /// The Mac woke up or the network returned: the next request comes now,
    /// or right after the running one. A refused login and the time named by
    /// a 429 still hold.
    public func noteEvent(key: AccountKey) {
        guard var state = states[key] else { return }
        if flights[key] != nil {
            state.eventDuringFlight = true
        } else if state.dueAtMs != nil, state.dueKind != .rateLimit {
            Self.bringForward(&state, nowMs: clock.monotonicMs())
        }
        states[key] = state
    }

    /// A lost network may be the cause of the failures: count from the start.
    private static func bringForward(_ state: inout AccountState, nowMs: Int64) {
        state.consecutiveTransientFailures = 0
        let soonest = max(nowMs, (state.endedAtMs ?? 0) + eventDelayMs)
        state.dueAtMs = min(state.dueAtMs ?? soonest, soonest)
    }

    /// Scheduled refresh. Returns nil (and performs no fetch) when the
    /// account is unknown, suspended, or not yet due.
    public func refreshIfDue(
        key: AccountKey,
        connectorId: String,
        credentialRevision: Int
    ) async -> AccountSnapshot? {
        if let flight = flights[key] {
            onFlightJoin(key)
            return await flight.value
        }
        guard let state = states[key],
              let due = state.dueAtMs,
              clock.monotonicMs() >= due else {
            return nil
        }
        let flight = startFlight(key: key, connectorId: connectorId, credentialRevision: credentialRevision)
        return await flight.value
    }

    /// Next scheduled refresh deadline on the monotonic clock. An account with
    /// a fetch in flight has its deadline handled by it and does not count.
    public func nextDueMs(for key: AccountKey) -> Int64? {
        guard flights[key] == nil else { return nil }
        return states[key]?.dueAtMs
    }

    /// Earliest refresh deadline across every live account that is not
    /// already being fetched.
    public func nextDueMs() -> Int64? {
        states.compactMap { key, state in
            flights[key] == nil ? state.dueAtMs : nil
        }.min()
    }

    /// Time of the last success on the monotonic clock.
    public func lastSuccessAtMs(for key: AccountKey) -> Int64? {
        states[key]?.lastSuccessAtMs
    }

    /// Puts back what must hold after a restart: a refused login, or the
    /// time left before which a provider wants no request.
    public func restore(key: AccountKey, error: BridgeServiceError) {
        guard states[key] == nil else { return }
        var state = AccountState()
        fail(&state, with: error, nowMs: clock.monotonicMs())
        states[key] = state
    }

    /// Current projected state for the account at the injected clock time,
    /// or nil for an account the coordinator has never touched.
    public func snapshot(for key: AccountKey) -> AccountSnapshot? {
        guard let state = states[key] else { return nil }
        return snapshot(of: state, key: key)
    }

    /// Forgets an account and cancels any fetch it has in flight. The
    /// cancelled fetch cannot commit its answer back into a new state.
    public func remove(key: AccountKey) {
        dropFlight(key)
        states.removeValue(forKey: key)
    }

    private func dropFlight(_ key: AccountKey) {
        flightIDs.removeValue(forKey: key)
        flights.removeValue(forKey: key)?.cancel()
    }

    /// A new login may be another account: nothing of the old one stays, and
    /// its running fetch no longer counts. Only a provider's waiting time holds.
    public func noteNewLogin(key: AccountKey) {
        dropFlight(key)
        guard let old = states[key] else { return }
        var state = AccountState()
        if old.dueKind == .rateLimit {
            state.pendingError = old.pendingError
            state.dueAtMs = old.dueAtMs
            state.dueKind = .rateLimit
        }
        states[key] = state
    }

    /// Cancels every in-flight fetch, for app termination.
    public func cancelAllFlights() {
        flights.values.forEach { $0.cancel() }
    }

    // MARK: - Flights

    private func startFlight(
        key: AccountKey,
        connectorId: String,
        credentialRevision: Int
    ) -> Task<AccountSnapshot, Never> {
        let job = FetchJob(accountKey: key, connectorId: connectorId, credentialRevision: credentialRevision)
        let fetcher = self.fetcher
        let flightID = UUID()
        states[key, default: AccountState()].requestedAtMs = clock.nowMs()
        let task = Task.detached(priority: .utility) { [weak self] () -> AccountSnapshot in
            let outcome = await fetcher(job)
            guard let self else {
                return AccountSnapshot(
                    providerId: key.providerId,
                    accountRef: key.accountRef,
                    rows: [],
                    freshness: nil,
                    error: nil
                )
            }
            return await self.commit(
                outcome: outcome,
                key: key,
                flightID: flightID
            )
        }
        flightIDs[key] = flightID
        flights[key] = task
        return task
    }

    private func commit(
        outcome: FetchOutcome,
        key: AccountKey,
        flightID: UUID
    ) -> AccountSnapshot {
        let now = clock.monotonicMs()
        guard flightIDs[key] == flightID, var state = states[key] else {
            return AccountSnapshot(
                providerId: key.providerId,
                accountRef: key.accountRef,
                rows: [],
                freshness: nil,
                error: nil
            )
        }
        defer {
            if flightIDs[key] == flightID {
                states[key] = state
                flights[key] = nil
                flightIDs[key] = nil
            }
        }
        state.endedAtMs = now
        switch outcome {
        case .report(let report):
            succeed(&state, with: report, error: nil, nowMs: now)
        case .reportWithError(let report, let error):
            succeed(&state, with: report, error: error, nowMs: now)
        case .failed(let error):
            fail(&state, with: error, nowMs: now)
        }
        if state.eventDuringFlight, state.dueAtMs != nil, state.dueKind != .rateLimit {
            Self.bringForward(&state, nowMs: now)
        }
        state.eventDuringFlight = false
        return snapshot(of: state, key: key)
    }

    private func succeed(
        _ state: inout AccountState, with report: UsageReport, error: BridgeServiceError?, nowMs: Int64
    ) {
        state.lastGood = report
        state.lastSuccessAtMs = nowMs
        state.pendingError = error
        state.consecutiveTransientFailures = 0
        state.dueAtMs = nowMs + delayAfterSuccess(&state, resets: report.limits.compactMap(\.resetsAtMs))
        state.dueKind = .scheduled
    }

    private func fail(_ state: inout AccountState, with error: BridgeServiceError, nowMs: Int64) {
        state.pendingError = error
        if error.suspendsUntilCredentialChange {
            // 401/ordinary 403: purge the cache and suspend scheduling.
            state.lastGood = nil
            state.dueAtMs = nil
            state.dueKind = nil
            state.consecutiveTransientFailures = 0
            state.isSuspended = true
        } else if error.isRateLimited, error.retryAfterMs ?? 1 > 0 {
            // Preserve last-good and obey Retry-After exactly (cap when
            // absent); no jitter is applied to a rate-limit deadline.
            state.dueAtMs = nowMs + (error.retryAfterMs ?? Self.transientBackoffCapMs)
            state.dueKind = .rateLimit
        } else {
            state.consecutiveTransientFailures += 1
            state.dueAtMs = nowMs + Self.transientBackoffMs(
                consecutiveFailures: state.consecutiveTransientFailures, jitter: jitter)
            state.dueKind = .retry
        }
    }

    // MARK: - Projection

    private func snapshot(of state: AccountState, key: AccountKey) -> AccountSnapshot {
        let nowMs = clock.nowMs()
        return projector.project(
            AccountSnapshotInput(
                providerId: key.providerId,
                accountRef: key.accountRef,
                current: state.lastGood,
                // The age comes from the monotonic clock.
                currentFetchedAtMs: state.lastSuccessAtMs.map { nowMs - (clock.monotonicMs() - $0) },
                pendingError: state.pendingError
            ),
            nowMs: nowMs
        )
    }

    // MARK: - Interval math

    /// The jittered default interval, or 30 s after the next reset when that
    /// is earlier. A reset gets one request: when it comes back unchanged, or
    /// moves on by less than an interval, the default interval holds.
    private func delayAfterSuccess(_ state: inout AccountState, resets: [Int64]) -> Int64 {
        let nowMs = clock.nowMs()
        // An answer asked for before the reset does not count as its request.
        if let planned = state.plannedResetAtMs, planned <= state.requestedAtMs { state.countedResetAtMs = planned }
        let counted = state.countedResetAtMs
        state.plannedResetAtMs = resets.filter { reset in
            counted.map { reset >= $0 + Self.defaultRefreshIntervalMs } ?? true
        }.min()
        let ordinary = Self.jitteredIntervalMs(jitter: jitter)
        guard let planned = state.plannedResetAtMs else { return ordinary }
        return min(ordinary, max(0, planned - nowMs) + Self.resetDelayMs)
    }

    /// interval = base * (0.85 + 0.3 * u) for ±15% jitter around the base.
    private static func jitteredIntervalMs(jitter: JitterSource) -> Int64 {
        let factor = 1 - jitterRatio + (2 * jitterRatio * jitter.nextUnitInterval())
        return Int64((Double(defaultRefreshIntervalMs) * factor).rounded())
    }

    /// 10s, 15s, 22s ... per consecutive transient failure, with the same
    /// jitter factor and the cap enforced after it, so that with the timer
    /// tolerance no wait is longer than 15 minutes.
    private static func transientBackoffMs(consecutiveFailures: Int, jitter: JitterSource) -> Int64 {
        var base = transientBackoffBaseMs
        for _ in 1..<max(1, consecutiveFailures) {
            guard base < transientBackoffCapMs else { break }
            base = min(base * 3 / 2, transientBackoffCapMs)
        }
        let factor = 1 - jitterRatio + (2 * jitterRatio * jitter.nextUnitInterval())
        return min(Int64((Double(base) * factor).rounded()), transientBackoffCapMs)
    }
}
