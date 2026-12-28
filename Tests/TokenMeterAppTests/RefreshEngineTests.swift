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

    // MARK: - Rule 4 + D11: 5xx backoff 10, 20, 40 ... capped at 15 min

    func testServerFailuresBackOffTenTwiceAndCapAtFifteenMinutes() async throws {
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
            10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 900_000, 900_000,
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
