import Foundation
import XCTest
@testable import TokenMeterApp

@MainActor
final class RefreshAutomationTests: XCTestCase {
    private let t0: Int64 = 1_787_011_200_000

    private func makeAutomation(
        clock: MutableAppTestClock,
        onTick: @escaping @MainActor () -> Void = {},
        onWake: @escaping @MainActor () -> Void = {},
        onNetworkAvailable: @escaping @MainActor () -> Void = {},
        onNetworkStatusChanged: @escaping @MainActor (Bool) -> Void = { _ in }
    ) -> RefreshAutomation {
        RefreshAutomation(
            clock: clock,
            monitorsNetwork: false,
            onTick: onTick,
            onWake: onWake,
            onNetworkAvailable: onNetworkAvailable,
            onNetworkStatusChanged: onNetworkStatusChanged
        )
    }

    func testOneTimerForNextDueWithAtLeastTenPercentTolerance() {
        let clock = MutableAppTestClock(nowMs: t0)
        let automation = makeAutomation(clock: clock)
        automation.start()
        defer { automation.stop() }

        automation.schedule(nextDueAtMs: t0 + 900_000)

        XCTAssertTrue(automation.hasScheduledTimer)
        XCTAssertEqual(automation.scheduledFireAtMs, t0 + 900_000)
        XCTAssertEqual(automation.scheduledDelayMs, 900_000)
        XCTAssertGreaterThanOrEqual(automation.scheduledToleranceMs ?? 0, 90_000)

        // A second schedule keeps exactly one timer, for the next due time.
        automation.schedule(nextDueAtMs: t0 + 10_000)
        XCTAssertTrue(automation.hasScheduledTimer)
        XCTAssertEqual(automation.scheduledDelayMs, 10_000)
        XCTAssertGreaterThanOrEqual(automation.scheduledToleranceMs ?? 0, 1_000)
    }

    func testScheduleNilRemovesTheTimerAndFireCallsOnTickOnce() {
        let clock = MutableAppTestClock(nowMs: t0)
        var ticks = 0
        let automation = makeAutomation(clock: clock, onTick: { ticks += 1 })
        automation.start()
        defer { automation.stop() }

        automation.schedule(nextDueAtMs: t0 + 900_000)
        automation.fire()
        XCTAssertEqual(ticks, 1)
        XCTAssertFalse(automation.hasScheduledTimer)

        automation.schedule(nextDueAtMs: nil)
        XCTAssertFalse(automation.hasScheduledTimer)
        automation.fire()
        XCTAssertEqual(ticks, 2)
    }

    func testSleepingRemovesTheTimerAndWakeAsksForAFetch() {
        let clock = MutableAppTestClock(nowMs: t0)
        var ticks = 0
        var wakes = 0
        let automation = makeAutomation(
            clock: clock,
            onTick: { ticks += 1 },
            onWake: { wakes += 1 }
        )
        automation.start()
        defer { automation.stop() }
        automation.schedule(nextDueAtMs: t0 + 900_000)

        automation.handleWillSleep()
        XCTAssertFalse(automation.hasScheduledTimer, "no timer while the Mac sleeps")
        automation.schedule(nextDueAtMs: t0 + 1_000)
        XCTAssertFalse(automation.hasScheduledTimer)
        automation.fire()
        XCTAssertEqual(ticks, 0)

        automation.handleDidWake()
        XCTAssertEqual(wakes, 1)
        automation.schedule(nextDueAtMs: t0 + 10_000)
        XCTAssertTrue(automation.hasScheduledTimer)
    }

    func testNetworkReturnEventFiresOnlyWhenThePathBecomesUsable() {
        let clock = MutableAppTestClock(nowMs: t0)
        var networkEvents = 0
        let automation = makeAutomation(clock: clock, onNetworkAvailable: { networkEvents += 1 })
        automation.start()
        defer { automation.stop() }

        automation.handlePath(satisfied: true)
        XCTAssertEqual(networkEvents, 0, "the first satisfied path is not a return")
        automation.handlePath(satisfied: false)
        automation.handlePath(satisfied: true)
        XCTAssertEqual(networkEvents, 1)
        automation.handlePath(satisfied: true)
        XCTAssertEqual(networkEvents, 1)
    }

    func testStartStopStartIsIdempotentAndDoesNotFireAfterStop() {
        let clock = MutableAppTestClock(nowMs: t0)
        var ticks = 0
        let automation = makeAutomation(clock: clock, onTick: { ticks += 1 })

        XCTAssertFalse(automation.isRunning)
        automation.start()
        XCTAssertTrue(automation.isRunning)
        automation.start()
        XCTAssertTrue(automation.isRunning)
        automation.schedule(nextDueAtMs: t0 + 10_000)
        XCTAssertTrue(automation.hasScheduledTimer)

        automation.stop()
        XCTAssertFalse(automation.isRunning)
        XCTAssertFalse(automation.hasScheduledTimer)
        automation.stop()
        XCTAssertFalse(automation.isRunning)
        // The timer had handed its call over just before the stop.
        automation.fire()
        XCTAssertEqual(ticks, 0)

        automation.start()
        XCTAssertTrue(automation.isRunning)
        automation.fire()
        XCTAssertEqual(ticks, 1)
        automation.stop()
    }

    func testStoppedAutomationIgnoresPathSleepAndWakeCallbacks() {
        let clock = MutableAppTestClock(nowMs: t0)
        var statuses: [Bool] = []
        var returns = 0
        var wakes = 0
        var ticks = 0
        let automation = makeAutomation(
            clock: clock,
            onTick: { ticks += 1 },
            onWake: { wakes += 1 },
            onNetworkAvailable: { returns += 1 },
            onNetworkStatusChanged: { statuses.append($0) }
        )
        automation.start()
        automation.handlePath(satisfied: true)
        automation.handlePath(satisfied: false)
        XCTAssertEqual(statuses, [true, false])

        automation.stop()
        // Callbacks handed to the main actor just before stop can arrive after it.
        automation.handlePath(satisfied: true)
        automation.handlePath(satisfied: false)
        automation.networkBecameAvailable()
        automation.handleWillSleep()
        automation.handleDidWake()
        automation.fire()
        XCTAssertEqual(
            statuses, [true, false],
            "a stopped automation publishes no path status"
        )
        XCTAssertEqual(
            returns, 0,
            "a stopped automation asks for no network-return refresh"
        )
        XCTAssertEqual(wakes, 0, "a stopped automation does not wake the refresh")
        XCTAssertEqual(ticks, 0)

        automation.start()
        defer { automation.stop() }
        automation.handlePath(satisfied: true)
        automation.handlePath(satisfied: false)
        automation.handlePath(satisfied: true)
        XCTAssertEqual(statuses, [true, false, true, false, true])
        XCTAssertEqual(returns, 1)
    }
}
