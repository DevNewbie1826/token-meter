import Combine
import Foundation
import SwiftUI
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

/// P09 rules 3 and 5: timer with the app, wake/network return, and live
/// freshness/reset projection while the panel is open.
@MainActor
final class RefreshSchedulingTests: XCTestCase {
    private let t0: Int64 = 1_787_011_200_000

    private func makeModel(
        credentials: AppTestCredentialStore = AppTestCredentialStore(),
        bridge: AppTestBridge = AppTestBridge(),
        clock: MutableAppTestClock
    ) -> TokenMeterViewModel {
        TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            providerManagementStore: nil,
            clock: clock,
            jitter: FixedAppTestJitter(value: 0.5),
            monitorsNetwork: false,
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

    private func register(_ model: TokenMeterViewModel) async {
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
    }

    private func waitForCard(
        _ model: TokenMeterViewModel,
        until predicate: @escaping (ProviderQuotaCard?) -> Bool
    ) async {
        if predicate(model.card(for: "github-copilot")) { return }
        let changed = expectation(description: "card projected")
        var fired = false
        var cancellable: AnyCancellable?
        cancellable = model.$cards.sink { cards in
            guard !fired,
                  predicate(cards.first(where: { $0.provider.id == "github-copilot" }))
            else { return }
            fired = true
            changed.fulfill()
        }
        await fulfillment(of: [changed], timeout: 2)
        cancellable?.cancel()
    }

    // MARK: - Rule 2: in-flight account is not the next due time

    func testInFlightDueAccountDoesNotArmOneMillisecondTimer() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(schedulingReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(providerId: "anthropic", method: .browser)
        await register(model)

        let (gate, release) = AsyncStream<Void>.makeStream()
        bridge.usageGateByProvider = ["anthropic": { [gate] in
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
        }]
        let slowStarted = expectation(description: "held provider fetch started")
        bridge.onUsageStartedByProvider = { provider in
            if provider == "anthropic" { slowStarted.fulfill() }
        }
        let dueTime = t0 + 900_000
        clock.advance(byMilliseconds: 900_000)
        let held = Task { await model.refresh(providerId: "anthropic") }
        await fulfillment(of: [slowStarted], timeout: 2)

        // github-copilot finishes and reschedules while anthropic, whose
        // dueAtMs is in the past, is still in flight.
        await model.refresh(providerId: "github-copilot")
        model.startAutomaticRefresh()
        defer { model.stopAutomaticRefresh() }
        let automation = try XCTUnwrap(model.refreshAutomation)
        await model.rescheduleAutomation()

        XCTAssertEqual(automation.scheduledDelayMs, 900_000)
        XCTAssertEqual(automation.scheduledFireAtMs, dueTime + 900_000)

        release.yield(())
        await held.value
    }

    // MARK: - Rule 3 + D4: timer starts with the app, not the panel

    func testAppLaunchStartsTheTimerWithoutOpeningThePanel() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(schedulingReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await register(model)

        let delegate = TokenMeterAppDelegate()
        delegate.model = model
        delegate.applicationDidFinishLaunching(
            Notification(name: NSApplication.didFinishLaunchingNotification))
        defer { model.stopAutomaticRefresh() }
        await model.rescheduleAutomation()

        let automation = try XCTUnwrap(model.refreshAutomation)
        XCTAssertTrue(automation.isRunning)
        XCTAssertEqual(automation.scheduledFireAtMs, t0 + 900_000)
        XCTAssertGreaterThanOrEqual(automation.scheduledToleranceMs ?? 0, 90_000)

        // Twenty minutes after launch, with no panel ever opened, the timer
        // performs the second fetch.
        let second = expectation(description: "second fetch from timer")
        bridge.onUsage = { second.fulfill() }
        clock.advance(byMilliseconds: 20 * 60_000)
        automation.fire()
        await fulfillment(of: [second], timeout: 2)
        XCTAssertEqual(bridge.usageRequests.count, 2)
    }

    // MARK: - Rule 3 + F5: no timer while asleep, wake fetches within 60 s

    func testWakeFetchesWithinSixtySecondsEvenWhenNetworkComesTenSecondsLate() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(schedulingReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await register(model)
        model.startAutomaticRefresh()
        defer { model.stopAutomaticRefresh() }
        let automation = try XCTUnwrap(model.refreshAutomation)
        await model.rescheduleAutomation()
        XCTAssertTrue(automation.hasScheduledTimer)

        automation.handleWillSleep()
        XCTAssertFalse(automation.hasScheduledTimer, "no timer while the Mac sleeps")
        clock.advance(byMilliseconds: 8 * 3_600_000)
        automation.handleWillSleep()
        XCTAssertFalse(automation.hasScheduledTimer)

        // Wake while the network is not back yet: the attempt fails and the
        // coordinator schedules a short retry.
        bridge.usageHandler = { _ in .failure(.transport("offline")) }
        let wakeTime = clock.nowMs()
        automation.handleDidWake()
        await waitForCard(model) { $0?.error == .transport("offline") }
        let failed = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(failed.error, .transport("offline"))
        XCTAssertEqual(bridge.usageRequests.count, 2)
        XCTAssertLessThanOrEqual(
            try XCTUnwrap(failed.nextRefreshAtMs) - wakeTime,
            60_000
        )

        // The network arrives 10 s later. The network-return event retries
        // now, inside the 60 s window.
        clock.advance(byMilliseconds: 10_000)
        bridge.usageHandler = { request in .report(schedulingReport(request)) }
        automation.networkBecameAvailable()
        await waitForCard(model) { $0?.error == nil && $0?.rows.count == 1 }
        let card = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertNil(card.error)
        XCTAssertEqual(card.rows.count, 1)
        XCTAssertEqual(bridge.usageRequests.count, 3)
        XCTAssertLessThanOrEqual(clock.nowMs() - wakeTime, 60_000)
    }

    // MARK: - Rule 3 + D7: network return fetches without waiting for backoff

    func testNetworkReturnFetchesOnItsOwnAfterFiveMinutesOffline() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(schedulingReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await register(model)
        model.startAutomaticRefresh()
        defer { model.stopAutomaticRefresh() }
        let automation = try XCTUnwrap(model.refreshAutomation)

        automation.handlePath(satisfied: false)
        bridge.usageHandler = { _ in .failure(.transport("offline")) }
        let offline = expectation(description: "offline fetch")
        bridge.onUsageStarted = { offline.fulfill() }
        let button = Task { await model.refresh(providerId: "github-copilot") }
        await fulfillment(of: [offline], timeout: 2)
        bridge.onUsageStarted = nil
        await button.value
        XCTAssertEqual(model.card(for: "github-copilot")?.error, .transport("offline"))
        XCTAssertEqual(bridge.usageRequests.count, 2)

        clock.advance(byMilliseconds: 5 * 60_000)
        bridge.usageHandler = { request in .report(schedulingReport(request)) }
        let beforeReturn = clock.nowMs()
        automation.handlePath(satisfied: true)
        await waitForCard(model) { $0?.error == nil && $0?.rows.count == 1 }
        let card = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertNil(card.error)
        XCTAssertEqual(card.rows.count, 1)
        XCTAssertEqual(bridge.usageRequests.count, 3)
        XCTAssertLessThanOrEqual(clock.nowMs() - beforeReturn, 60_000)
    }

    // MARK: - Rule 5 + D2: 16 minutes old is not fresh when the panel opens

    func testSixteenMinuteOldReportIsStaleWhenThePanelOpens() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(schedulingReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await register(model)
        XCTAssertEqual(model.card(for: "github-copilot")?.freshness, .fresh(fetchedAtMs: t0))

        clock.advance(byMilliseconds: 16 * 60_000)
        let beforeReprojection = try XCTUnwrap(model.card(for: "github-copilot"))
        let immediate = MenuPanelView(model: model, openManagement: {}, version: "1.0")
            .providerCard(beforeReprojection)
        let immediateTexts = renderedParts(of: immediate, as: String.self)
        XCTAssertFalse(immediateTexts.contains("최신"))
        XCTAssertTrue(immediateTexts.contains("오래됨"))

        model.panelDidAppear()
        await model.updateDisplayedCards()
        model.panelDidDisappear()

        let card = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(card.freshness, .stale(lastGoodAtMs: t0))
        let rendered = MenuPanelView(model: model, openManagement: {}, version: "1.0")
            .providerCard(card)
        let texts = renderedParts(of: rendered, as: String.self)
        XCTAssertFalse(texts.contains("최신"))
        XCTAssertTrue(texts.contains("오래됨"))
    }

    // MARK: - Rule 5 + C11: reset passed shows pending text and fetches soon

    func testPassedResetShowsCheckingAndFetchesWithinSixtySeconds() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let resetAt = t0 + 60_000
        bridge.usageHandler = { request in
            .report(schedulingReport(request, resetsAtMs: resetAt))
        }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await register(model)
        let initialCard = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(initialCard.rows.first?.resetsInMs, 60_000)
        XCTAssertEqual(initialCard.nextRefreshAtMs, resetAt + 30_000)

        clock.advance(byMilliseconds: 60_000)
        let beforeReprojection = try XCTUnwrap(model.card(for: "github-copilot"))
        let immediateCard = MenuPanelView(model: model, openManagement: {}, version: "1.0")
            .providerCard(beforeReprojection)
        // A list keeps its rows in a closure, so the row is built from it.
        let rowList = try XCTUnwrap(
            renderedParts(of: immediateCard, as: ForEach<[QuotaRow], String, QuotaRowView>.self).first)
        let shownRow = rowList.content(try XCTUnwrap(beforeReprojection.rows.first))
        XCTAssertTrue(renderedParts(of: shownRow.body, as: String.self).contains("리셋됨, 확인 중"))
        await model.updateDisplayedCards()
        let dueCard = try XCTUnwrap(model.card(for: "github-copilot"))
        let row = try XCTUnwrap(dueCard.rows.first)
        let rowText = renderedParts(of: QuotaRowView(row: row).body, as: String.self)
        XCTAssertTrue(rowText.contains("리셋됨, 확인 중"))
        XCTAssertLessThanOrEqual(
            try XCTUnwrap(dueCard.nextRefreshAtMs) - resetAt, 60_000)
        XCTAssertEqual(bridge.usageRequests.count, 1)

        bridge.usageHandler = { request in
            .report(schedulingReport(request, resetsAtMs: clock.nowMs() + 3_600_000))
        }
        clock.advance(byMilliseconds: 30_000)
        await model.refreshDueAccounts()
        XCTAssertEqual(bridge.usageRequests.count, 2)
        let refreshed = try XCTUnwrap(model.card(for: "github-copilot")?.rows.first)
        XCTAssertGreaterThan(refreshed.resetsInMs ?? 0, 0)
        let refreshedText = renderedParts(of: QuotaRowView(row: refreshed).body, as: String.self)
        XCTAssertFalse(refreshedText.contains("리셋됨, 확인 중"))
    }

    func testReportWithAlreadyPassedResetSchedulesACheckWithinSixtySeconds() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        let passedReset = t0 - 1
        bridge.usageHandler = { request in
            .report(schedulingReport(request, resetsAtMs: passedReset))
        }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await register(model)
        let due = try XCTUnwrap(model.card(for: "github-copilot")?.nextRefreshAtMs)
        XCTAssertLessThanOrEqual(due - t0, 60_000)

        bridge.usageHandler = { request in .report(schedulingReport(request)) }
        clock.advance(byMilliseconds: due - t0)
        await model.refreshDueAccounts()
        XCTAssertEqual(bridge.usageRequests.count, 2)
    }
}

private func schedulingReport(
    _ request: UsageRequest,
    resetsAtMs: Int64? = nil
) -> UsageReport {
    testReport(for: request, limits: [
        QuotaLimit(
            limitId: "\(request.providerId):5h",
            productKind: .quota,
            unit: .percent,
            utilization: Utilization(fraction: 0.25),
            windowSeconds: 18_000,
            resetsAtMs: resetsAtMs
        ),
    ])
}
