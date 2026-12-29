import Combine
import Foundation
import SwiftUI
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

/// P09: one owner for when and which account is fetched, plus the rules
/// around it. Time and jitter are injected; nothing sleeps for minutes.
@MainActor
final class RefreshEngineTests: XCTestCase {
    private let t0: Int64 = 1_787_011_200_000

    private func makeModel(
        credentials: AppTestCredentialStore = AppTestCredentialStore(),
        bridge: AppTestBridge = AppTestBridge(),
        metadata: ProviderManagementStore? = nil,
        clock: MutableAppTestClock
    ) -> TokenMeterViewModel {
        TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            providerManagementStore: metadata,
            clock: clock,
            jitter: FixedAppTestJitter(value: 0.5),
            openURL: { _ in }
        )
    }

    private func stubLogins(_ bridge: AppTestBridge) {
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 1,
                credential: request.method == .browser
                    ? .oauth(access: "minted-\(request.providerId)")
                    : .staticCredential(kind: .apiKey, secret: "minted-\(request.providerId)")
            ))
        }
    }

    private func waitForCard(
        _ model: TokenMeterViewModel,
        providerId: String,
        until predicate: @escaping (ProviderQuotaCard?) -> Bool
    ) async {
        if predicate(model.card(for: providerId)) { return }
        let changed = expectation(description: "card projected")
        var fired = false
        var cancellable: AnyCancellable?
        cancellable = model.$cards.sink { cards in
            guard !fired,
                  predicate(cards.first(where: { $0.provider.id == providerId }))
            else { return }
            fired = true
            changed.fulfill()
        }
        await fulfillment(of: [changed], timeout: 2)
        cancellable?.cancel()
    }

    // MARK: - Rule 2 + D15: every path shares one fetch per account

    func testConcurrentButtonAndTimerShareOneInFlightFetch() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        XCTAssertEqual(bridge.usageRequests.count, 1)

        let started = expectation(description: "second fetch started")
        bridge.onUsageStarted = { started.fulfill() }
        let (gate, release) = AsyncStream<Void>.makeStream()
        bridge.usageGate = { [gate] in
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
        }
        clock.advance(byMilliseconds: RefreshCoordinator.defaultRefreshIntervalMs)

        let first = Task { await model.refresh(providerId: "github-copilot") }
        await fulfillment(of: [started], timeout: 2)
        let due = Task { await model.refreshDueAccounts() }
        await Task.yield()
        await Task.yield()
        release.yield(())
        await first.value
        await due.value

        XCTAssertEqual(
            bridge.usageRequests.count, 2,
            "the button and the timer share one fetch per account"
        )
    }

    // MARK: - Rule 2: due accounts refresh independently

    func testHeldBackProviderDoesNotDelayAnotherDueAccount() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(engineReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(providerId: "anthropic", method: .browser)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        XCTAssertEqual(bridge.usageRequests.count, 2)

        let (gate, release) = AsyncStream<Void>.makeStream()
        bridge.usageGateByProvider = ["anthropic": { [gate] in
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
        }]
        let slowStarted = expectation(description: "slow provider fetch started")
        bridge.onUsageStartedByProvider = { provider in
            if provider == "anthropic" { slowStarted.fulfill() }
        }
        let dueTime = t0 + 900_000
        clock.advance(byMilliseconds: 900_000)
        let dueRefresh = Task { await model.refreshDueAccounts() }
        await fulfillment(of: [slowStarted], timeout: 2)

        // github-copilot finishes and updates its card while anthropic is held.
        await waitForCard(model, providerId: "github-copilot") {
            $0?.lastSuccessAtMs == dueTime
        }
        XCTAssertEqual(model.card(for: "github-copilot")?.lastSuccessAtMs, dueTime)
        XCTAssertEqual(model.card(for: "anthropic")?.lastSuccessAtMs, t0)
        XCTAssertEqual(
            bridge.usageRequests.filter { $0.providerId == "anthropic" }.count, 2)

        release.yield(())
        await dueRefresh.value
        XCTAssertEqual(model.card(for: "anthropic")?.lastSuccessAtMs, dueTime)
        XCTAssertEqual(bridge.usageRequests.count, 4)
    }

    func testARunningFetchDoesNotHoldBackALaterDeadline() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(engineReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(providerId: "anthropic", method: .browser)
        clock.advance(byMilliseconds: 10_000)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        clock.advance(byMilliseconds: 890_000)

        let (gate, release) = AsyncStream<Void>.makeStream()
        bridge.usageGate = { [gate] in
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
        }
        let started = expectation(description: "slow fetch started")
        bridge.onUsageStarted = { started.fulfill() }
        model.startAutomaticRefresh()
        defer { model.stopAutomaticRefresh() }
        await fulfillment(of: [started], timeout: 2)

        XCTAssertEqual(
            model.refreshAutomation?.scheduledFireAtMs, t0 + 910_000,
            "the timer already waits for the other account")
        release.yield(())
        await model.refreshDueAccounts()
    }

    func testANewLoginDuringAFetchIsNotTouchedByTheOldAnswer() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata, clock: clock)
        await model.register(providerId: "anthropic", method: .browser)
        let account = try XCTUnwrap(model.accountRef(for: "anthropic"))

        let (gate, release) = AsyncStream<Void>.makeStream()
        bridge.usageGate = { [gate] in
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
        }
        let started = expectation(description: "fetch with the old login started")
        bridge.onUsageStarted = { started.fulfill() }
        let late = BridgeCredential.oauth(access: "renewed-from-the-old-login")
        bridge.usageHandler = { _ in .failure(.credentialUpdated(late, underlying: .authRequired)) }
        let old = Task { await model.refresh(providerId: "anthropic") }
        await fulfillment(of: [started], timeout: 2)

        bridge.usageGate = nil
        bridge.onUsageStarted = nil
        bridge.usageHandler = { request in .report(engineReport(request)) }
        let again = BridgeCredential.oauth(access: "second-login")
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(providerId: request.providerId, completedAtMs: 2, credential: again))
        }
        await model.register(
            providerId: "anthropic", method: .browser, replacingAccountRef: account)
        XCTAssertNil(model.card(for: "anthropic")?.error)
        bridge.usageHandler = { _ in .failure(.credentialUpdated(late, underlying: .authRequired)) }
        release.yield(())
        await old.value

        let newRef = try XCTUnwrap(model.accountRef(for: "anthropic"))
        XCTAssertNotEqual(newRef, account, "every new login has its own ref")
        XCTAssertEqual(model.accountRefs(forProvider: "anthropic"), [newRef])
        XCTAssertTrue(credentials.stored(for: newRef)?.credential == again, "the new login stays")
        XCTAssertNil(credentials.stored(for: account), "the replaced login is gone")
        XCTAssertNil(model.card(for: "anthropic")?.error)
        XCTAssertEqual(model.card(for: "anthropic")?.rows.count, 1)
        let record = try ProviderManagementStore(storageDirectory: directory)
            .accounts(forProvider: "anthropic").first
        XCTAssertEqual(record?.accountRef, newRef)
        XCTAssertNil(
            record?.refusedRevision,
            "the old fetch's refused login is not remembered on the new login"
        )
        XCTAssertNil(record?.unusedRefs, "the replaced login was deleted and its name cleared")
    }

    func testTheCardOfANewLoginShowsNothingOfTheAccountBefore() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(engineReport(request)) }
        let model = makeModel(bridge: bridge, clock: MutableAppTestClock(nowMs: t0))
        await model.register(
            providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "a"), accountLabel: "A")
        XCTAssertEqual(model.card(for: "synthetic")?.rows.count, 1)
        let oldRef = try XCTUnwrap(model.accountRef(for: "synthetic"))

        let (gate, release) = AsyncStream<Void>.makeStream()
        bridge.usageGate = { [gate] in
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
        }
        let started = expectation(description: "first fetch of the new login started")
        bridge.onUsageStarted = { started.fulfill() }
        bridge.usageHandler = { _ in .failure(.transport("offline")) }
        let again = Task {
            await model.register(
                providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "b"),
                accountLabel: "B", replacingAccountRef: oldRef)
        }
        await fulfillment(of: [started], timeout: 2)
        let waiting = try XCTUnwrap(model.card(for: "synthetic"))
        XCTAssertEqual(waiting.accountName, "B")
        XCTAssertEqual(waiting.rows, [])
        XCTAssertNil(waiting.lastSuccessAtMs)

        release.yield(())
        await again.value
        let newRef = try XCTUnwrap(model.accountRef(for: "synthetic"))
        XCTAssertNotEqual(newRef, oldRef)
        XCTAssertEqual(model.accountRefs(forProvider: "synthetic"), [newRef])
        let failed = try XCTUnwrap(model.card(for: "synthetic"))
        XCTAssertEqual(failed.rows, [])
        XCTAssertNil(failed.lastSuccessAtMs)
        XCTAssertEqual(failed.error, .transport("offline"))
    }

    func testAWaitingTimeHoldsForAReloginToo() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { _ in .failure(.rateLimited(retryAfterMs: 60_000)) }
        let model = makeModel(
            bridge: bridge, metadata: try ProviderManagementStore(storageDirectory: directory),
            clock: MutableAppTestClock(nowMs: t0))
        await model.register(providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "a"))
        let old = try XCTUnwrap(model.accountRef(for: "synthetic"))

        await model.register(
            providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "b"),
            replacingAccountRef: old)

        XCTAssertEqual(bridge.usageRequests.count, 1)
        XCTAssertEqual(model.card(for: "synthetic")?.rateLimitUntilMs, t0 + 60_000)
        let records = try ProviderManagementStore(storageDirectory: directory).accounts(forProvider: "synthetic")
        XCTAssertEqual(records.count, 1)
        XCTAssertNotEqual(records.first?.accountRef, old)
        XCTAssertEqual(records.first?.notBeforeMs, t0 + 60_000)
    }

    func testTheOldLoginStaysWhenTheRecordOfANewOneCannotBeWritten() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let model = makeModel(
            credentials: credentials, bridge: bridge,
            metadata: try ProviderManagementStore(storageDirectory: directory),
            clock: MutableAppTestClock(nowMs: t0))
        await model.register(providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "a"))
        let account = try XCTUnwrap(model.accountRef(for: "synthetic"))
        let before = try XCTUnwrap(credentials.stored(for: account)?.credential)

        // A file where the folder was: no record can be written.
        try FileManager.default.removeItem(at: directory)
        try Data().write(to: directory)
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId, completedAtMs: 2,
                credential: .staticCredential(kind: .apiKey, secret: "another-account")))
        }
        await model.register(providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "b"))

        XCTAssertEqual(model.accountRef(for: "synthetic"), account)
        XCTAssertTrue(credentials.stored(for: account)?.credential == before)
        XCTAssertEqual(credentials.storedRefs, [account], "the new login is taken away again")
        XCTAssertEqual(model.managementError, UserFacingText.Management.accountSaveFailed)
    }

    func testNoLoginStaysWhenThereWasNoneAndTheRecordCannotBeWritten() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let model = makeModel(
            credentials: credentials, bridge: bridge,
            metadata: try ProviderManagementStore(storageDirectory: directory),
            clock: MutableAppTestClock(nowMs: t0))
        await model.register(providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "a"))
        let account = try XCTUnwrap(model.accountRef(for: "synthetic"))
        try credentials.delete(for: account)
        try FileManager.default.removeItem(at: directory)
        try Data().write(to: directory)

        await model.register(providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "b"))

        XCTAssertEqual(credentials.storedRefs, [])
        XCTAssertEqual(
            model.managementError, UserFacingText.Management.accountSaveFailed)

        // Even when clean-up would fail, the record goes first: no login is
        // saved when the record cannot be written.
        credentials.failsDeleting = true
        await model.register(providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "b"))
        XCTAssertEqual(credentials.storedRefs, [])
        XCTAssertEqual(
            model.managementError, UserFacingText.Management.accountSaveFailed)
        XCTAssertEqual(model.accountRef(for: "synthetic"), account)
    }

    func testFirstLoginRecordIsTakenBackWhenSavingTheLoginFails() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let model = makeModel(
            credentials: credentials, bridge: bridge, metadata: metadata,
            clock: MutableAppTestClock(nowMs: t0))
        credentials.failsSaving = true

        let stored = await model.register(
            providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "a"))

        XCTAssertFalse(stored)
        XCTAssertFalse(model.isRegistered("synthetic"))
        XCTAssertTrue(model.cards.isEmpty)
        XCTAssertEqual(credentials.storedRefs, [])
        XCTAssertEqual(
            model.managementError, UserFacingText.Management.credentialSaveFailed)
        XCTAssertTrue(
            try ProviderManagementStore(storageDirectory: directory)
                .accounts(forProvider: "synthetic").isEmpty,
            "the record written first is taken back"
        )
    }

    func testQuittingWritesARenewedLoginThatCouldNotBeWrittenBefore() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let model = makeModel(
            credentials: credentials, bridge: bridge, metadata: metadata,
            clock: MutableAppTestClock(nowMs: t0))
        await model.register(providerId: "anthropic", method: .browser)
        let account = try XCTUnwrap(model.accountRef(for: "anthropic"))
        let renewed = BridgeCredential.oauth(access: "renewed-access")
        credentials.failsSaving = true
        bridge.usageHandler = { _ in
            .failure(.credentialUpdated(renewed, underlying: .rateLimited(retryAfterMs: 17_000)))
        }
        await model.refresh(providerId: "anthropic")
        XCTAssertFalse(credentials.stored(for: account)?.credential == renewed)

        credentials.failsSaving = false
        let delegate = TokenMeterAppDelegate()
        delegate.model = model
        XCTAssertEqual(delegate.applicationShouldTerminate(.shared), .terminateNow)
        XCTAssertTrue(credentials.stored(for: account)?.credential == renewed)
        let record = try ProviderManagementStore(storageDirectory: directory).accounts(forProvider: "anthropic").first
        XCTAssertEqual(record?.notBeforeMs, t0 + 17_000, "the waiting time stays with the account")
    }

    func testAWaitingTimeStaysWhenTheRenewedLoginCannotBeSaved() async throws {
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(credentials: credentials, bridge: bridge, clock: clock)
        await model.register(providerId: "anthropic", method: .browser)
        let account = try XCTUnwrap(model.accountRef(for: "anthropic"))
        let renewed = BridgeCredential.oauth(access: "renewed-access")

        credentials.failsSaving = true
        bridge.usageHandler = { _ in
            .failure(.credentialUpdated(renewed, underlying: .rateLimited(retryAfterMs: 17_000)))
        }
        await model.refresh(providerId: "anthropic")
        XCTAssertEqual(model.card(for: "anthropic")?.error, .rateLimited(retryAfterMs: 17_000))
        XCTAssertEqual(model.card(for: "anthropic")?.rateLimitUntilMs, t0 + 17_000)
        XCTAssertEqual(model.managementError, UserFacingText.Management.refreshedLoginSaveFailed)

        credentials.failsSaving = false
        bridge.usageHandler = { request in .report(engineReport(request)) }
        clock.advance(byMilliseconds: 17_000)
        await model.refreshDueAccounts()
        XCTAssertTrue(bridge.usageRequests.last?.credential == renewed, "the old login no longer works")
        XCTAssertTrue(credentials.stored(for: account)?.credential == renewed)
        XCTAssertNil(model.card(for: "anthropic")?.error)
    }

    func testRegistrationSchedulesTheNextFetchThroughTheCoordinator() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)

        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))

        XCTAssertEqual(
            model.card(for: "github-copilot")?.nextRefreshAtMs,
            t0 + RefreshCoordinator.defaultRefreshIntervalMs
        )
    }

    func testTheModelAnnouncesTheStoredLoginBeforeTheFirstFetchFinishes() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let model = makeModel(bridge: bridge, clock: MutableAppTestClock(nowMs: t0))
        let (gate, release) = AsyncStream<Void>.makeStream()
        bridge.usageGate = { [gate] in
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
        }
        let fetchStarted = expectation(description: "first fetch started")
        bridge.onUsageStarted = { fetchStarted.fulfill() }
        let stored = expectation(description: "stored login announced while the fetch waits")
        var fired = false
        var cancellable: AnyCancellable?
        cancellable = model.$storedLoginNotice.sink { notice in
            guard !fired, notice?.providerId == "synthetic" else { return }
            fired = true
            stored.fulfill()
        }
        let registration = Task {
            await model.register(
                providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "a"))
        }
        await fulfillment(of: [fetchStarted], timeout: 2)
        await fulfillment(of: [stored], timeout: 2)
        XCTAssertNotNil(
            model.accountRef(for: "synthetic"),
            "the login is stored while its first fetch is still running"
        )
        release.yield(())
        await registration.value
        cancellable?.cancel()
    }

    // MARK: - Rule 4 + D8: 401 suspends and removes old values as current

    func testAuthRequiredPurgesRowsAndStopsAutomaticRetries() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(engineReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        XCTAssertEqual(model.card(for: "github-copilot")?.rows.count, 1)

        bridge.usageHandler = { _ in .failure(.authRequired) }
        clock.advance(byMilliseconds: RefreshCoordinator.defaultRefreshIntervalMs)
        await model.refreshDueAccounts()

        let card = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(bridge.usageRequests.count, 2)
        XCTAssertEqual(card.error, .authRequired)
        XCTAssertEqual(card.rows, [], "old values are not shown as current")
        XCTAssertNil(card.freshness)
        XCTAssertNil(card.nextRefreshAtMs)
        XCTAssertTrue(model.errorText(.authRequired).contains("다시 로그인"))

        let requests = bridge.usageRequests.count
        clock.advance(byMilliseconds: 10 * RefreshCoordinator.defaultRefreshIntervalMs)
        await model.refreshDueAccounts()
        await model.refresh(providerId: "github-copilot")
        XCTAssertEqual(bridge.usageRequests.count, requests, "no automatic retry while suspended")
    }

    // MARK: - Rule 4 + D9 + D10: 429 waits for the named time and shows it

    func testRateLimitWaitsForRetryAfterAndCardShowsThatTime() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let retryAfterMs = 3_600_000
        bridge.usageHandler = { _ in .failure(.rateLimited(retryAfterMs: retryAfterMs)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)

        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))

        let card = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(card.error, .rateLimited(retryAfterMs: retryAfterMs))
        XCTAssertEqual(card.rateLimitUntilMs, t0 + Int64(retryAfterMs))
        let untilText = model.clockText(t0 + Int64(retryAfterMs))
        let rendered = MenuPanelView(model: model, openManagement: {}, version: "1.0")
            .providerCard(card)
        XCTAssertTrue(renderedParts(of: rendered, as: String.self).contains { $0.contains(untilText) })

        clock.advance(byMilliseconds: Int64(retryAfterMs) - 1)
        await model.refreshDueAccounts()
        await model.refresh(providerId: "github-copilot")
        XCTAssertEqual(bridge.usageRequests.count, 1, "no request before the named time")

        bridge.usageHandler = { request in .report(engineReport(request)) }
        clock.advance(byMilliseconds: 1)
        await model.refreshDueAccounts()
        XCTAssertEqual(bridge.usageRequests.count, 2)
        XCTAssertNil(model.card(for: "github-copilot")?.error)
    }

    func testRateLimitFromADateValueObeysTheSameDeadline() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let dateWaitMs = 12 * 60_000
        bridge.usageHandler = { _ in .failure(.rateLimited(retryAfterMs: dateWaitMs)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))

        clock.advance(byMilliseconds: Int64(dateWaitMs) - 1)
        await model.refreshDueAccounts()
        XCTAssertEqual(bridge.usageRequests.count, 1)
        XCTAssertEqual(
            model.card(for: "github-copilot")?.rateLimitUntilMs,
            t0 + Int64(dateWaitMs)
        )
    }

    // MARK: - Rule 4 + D11: 5xx backoff 10, 15, 22.5 ... never above 15 min

    func testServerFailuresBackOffFromTenSecondsAndStayBelowFifteenMinutes() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { _ in .failure(.upstream("HTTP 500")) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        XCTAssertEqual(bridge.usageRequests.count, 1)
        XCTAssertEqual(model.card(for: "github-copilot")?.error, .upstream("HTTP 500"))

        let expectedDelays: [Int64] = [
            10_000, 15_000, 22_500, 33_750, 50_625, 75_937, 113_905, 170_857,
            256_285, 384_427, 576_640, 800_000, 800_000,
        ]
        for (index, delay) in expectedDelays.enumerated() {
            let due = clock.nowMs() + delay
            XCTAssertEqual(model.card(for: "github-copilot")?.nextRefreshAtMs, due)
            clock.advance(byMilliseconds: delay - 1)
            await model.refreshDueAccounts()
            XCTAssertEqual(bridge.usageRequests.count, 1 + index, "not before the backoff ends")
            clock.advance(byMilliseconds: 1)
            await model.refreshDueAccounts()
            XCTAssertEqual(bridge.usageRequests.count, 2 + index)
            let nextDelay = expectedDelays[min(index + 1, expectedDelays.count - 1)]
            XCTAssertEqual(model.card(for: "github-copilot")?.nextRefreshAtMs, due + nextDelay)
            XCTAssertLessThanOrEqual(nextDelay, 900_000)
        }
    }

    // MARK: - B9: registration stays when the first fetch fails

    func testFirstFetchFailureKeepsTheAccountAndShowsTheReason() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { _ in .failure(.upstream("HTTP 500")) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, metadata: metadata, clock: clock)

        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))

        XCTAssertTrue(model.isRegistered("github-copilot"))
        XCTAssertEqual(model.card(for: "github-copilot")?.error, .upstream("HTTP 500"))
        XCTAssertEqual(try metadata.accounts(forProvider: "github-copilot").count, 1)
    }

    // MARK: - D14: one failing provider leaves the other card unchanged

    func testOneFailingProviderKeepsTheOtherCardsValues() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(engineReport(request, fraction: 0.4)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        await model.register(providerId: "anthropic", method: .browser)
        XCTAssertEqual(model.card(for: "anthropic")?.rows.first?.fraction, 0.4)
        XCTAssertEqual(model.card(for: "github-copilot")?.rows.first?.fraction, 0.4)

        bridge.usageHandler = { request in
            if request.providerId == "github-copilot" {
                return .failure(.upstream("HTTP 500"))
            }
            return .report(engineReport(request, fraction: 0.6))
        }
        clock.advance(byMilliseconds: RefreshCoordinator.defaultRefreshIntervalMs)
        await model.refreshDueAccounts()

        let anthropic = try XCTUnwrap(model.card(for: "anthropic"))
        XCTAssertNil(anthropic.error)
        XCTAssertEqual(anthropic.rows.first?.fraction, 0.6)
        let github = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(github.error, .upstream("HTTP 500"))
        XCTAssertEqual(github.rows.first?.fraction, 0.4, "the last good value stays")
        XCTAssertEqual(github.freshness, .stale(lastGoodAtMs: t0))
    }

    // MARK: - Rule 6 + E4: removed during a fetch never comes back

    func testRemovedAccountDuringFetchLeavesNoCardSecretOrRecord() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(
            credentials: credentials, bridge: bridge, metadata: metadata, clock: clock)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        let accountRef = try XCTUnwrap(model.accountRef(for: "github-copilot"))

        let started = expectation(description: "second fetch started")
        bridge.onUsageStarted = { started.fulfill() }
        let (gate, release) = AsyncStream<Void>.makeStream()
        bridge.usageGate = { [gate] in
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
        }
        let renewed = BridgeCredential.oauth(access: "renewed-access")
        bridge.usageHandler = { request in
            .report(testReport(for: request, limits: [], refreshedCredential: renewed))
        }
        let fetch = Task { await model.refresh(providerId: "github-copilot") }
        await fulfillment(of: [started], timeout: 2)

        model.remove(providerId: "github-copilot")
        release.yield(())
        await fetch.value
        await Task.yield()

        XCTAssertNil(model.card(for: "github-copilot"))
        XCTAssertFalse(model.isRegistered("github-copilot"))
        XCTAssertNil(credentials.stored(for: accountRef))
        XCTAssertTrue(try metadata.accounts(forProvider: "github-copilot").isEmpty)
        XCTAssertNil(model.accountRef(for: "github-copilot"))
    }
}

private func engineReport(_ request: UsageRequest, fraction: Double = 0.25) -> UsageReport {
    testReport(for: request, limits: [
        QuotaLimit(
            limitId: "\(request.providerId):5h",
            productKind: .quota,
            unit: .percent,
            utilization: Utilization(fraction: fraction),
            windowSeconds: 18_000
        ),
    ])
}
