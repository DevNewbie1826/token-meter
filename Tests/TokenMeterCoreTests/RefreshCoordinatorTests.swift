// RED contract: refresh scheduling, caching and backoff (plan criterion 4).
//
// Deterministic by construction: wall clock, jitter randomness and the
// fetcher are all injected; concurrency is observed through continuation-gated
// events, never through sleeps or polling.
//
// Pinned decisions from the plan:
//   - default refresh 900s with injected ±15% jitter:
//       interval = 900 * (0.85 + 0.3 * u), u ∈ [0, 1)
//   - 24h last-good retention measured from the ORIGINAL fetch time;
//     failures never extend it
//   - transient backoff 10s growing by half, capped at 800s, jittered
//   - 401/ordinary 403 (authRequired): purge cache and suspend until a
//     new login
//   - 429/rate-limit 403: preserve last-good and obey retryAfterMs exactly
//     (maxBackoffSeconds when absent)
//   - manual refresh joins the in-flight single-flight and never bypasses
//     retry deadlines or auth suspension
import XCTest
import Foundation
@testable import TokenMeterCore

final class RefreshCoordinatorTests: XCTestCase {

    private let key = AccountKey(providerId: "fixture", accountRef: testAccountRef)

    private func makeCoordinator(
        clock: ManualClock,
        jitter: ManualJitter,
        script: FetchScript,
        onFlightJoin: @escaping @Sendable (AccountKey) -> Void = { _ in }
    ) -> RefreshCoordinator {
        RefreshCoordinator(
            clock: clock,
            jitter: jitter,
            fetcher: { job in await script.fetch(job) },
            onFlightJoin: onFlightJoin
        )
    }

    // MARK: - Single-flight

    func testConcurrentManualRefreshesJoinASingleFlight() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let (joins, joinContinuation) = AsyncStream<AccountKey>.makeStream()
        var joinIterator = joins.makeAsyncIterator()
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(fallback: 0.5),
            script: script,
            onFlightJoin: { joinContinuation.yield($0) }
        )
        let report = makeReport(limits: [
            makeLimit(limitId: "fixture:5h", unit: .requests, fraction: 0.125),
        ])
        // Two identical outcomes so a broken (non-single-flight) implementation
        // is discriminated purely by the call count, not by divergent results.
        await script.enqueue(.report(report))
        await script.enqueue(.report(report))
        await script.holdSubsequentCalls()

        async let first = coordinator.refreshNow(
            key: key, connectorId: "fixture", credentialRevision: 1
        )
        let firstCallArrived = await script.waitForCallCount(1)
        XCTAssertTrue(firstCallArrived, "refreshNow must invoke the injected fetcher")

        async let second = coordinator.refreshNow(
            key: key, connectorId: "fixture", credentialRevision: 1
        )
        let joinedKey = await joinIterator.next()
        XCTAssertEqual(joinedKey, key)
        await script.releaseHeldCalls()
        joinContinuation.finish()

        let (stateA, stateB) = await (first, second)
        let callCount = await script.callCount()
        XCTAssertEqual(callCount, 1, "concurrent manual refreshes must share one fetch")
        XCTAssertEqual(stateA, stateB)
        XCTAssertEqual(stateA.rows.count, 1)
        XCTAssertEqual(stateA.error, nil)
        let calls = await script.receivedCalls
        XCTAssertEqual(calls.map(\.accountKey), [key])
        XCTAssertEqual(calls.map(\.credentialRevision), [1])
    }

    // MARK: - Scheduling with jitter

    func testSuccessSchedulesJitteredDefaultIntervalAndSkipsBeforeDeadline() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(values: [0.0, 0.25, 0.5, 0.75, 1.0]),
            script: script
        )
        let report = makeReport(limits: [
            makeLimit(limitId: "fixture:5h", unit: .requests, fraction: 0.1),
        ])
        // 900s * (0.85 + 0.3*u) for u = 0, 0.25, 0.5, 0.75, 1.0
        let deltas: [Int64] = [765_000, 832_500, 900_000, 967_500, 1_035_000]
        for _ in deltas { await script.enqueue(.report(report)) }

        let state = await coordinator.refreshNow(
            key: key, connectorId: "fixture", credentialRevision: 1
        )
        XCTAssertEqual(state.rows.count, 1)

        var due = testNowMs + deltas[0]
        let firstDue = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(firstDue, due)

        // Not due yet at the same instant: no fetch, no state change.
        let skipped = await coordinator.refreshIfDue(
            key: key, connectorId: "fixture", credentialRevision: 1
        )
        XCTAssertNil(skipped)
        let idleCallCount = await script.callCount()
        XCTAssertEqual(idleCallCount, 1)

        for delta in deltas.dropFirst() {
            clock.advance(byMilliseconds: due - clock.nowMs())
            let advanced = await coordinator.refreshIfDue(
                key: key, connectorId: "fixture", credentialRevision: 1
            )
            XCTAssertNotNil(advanced)
            due += delta
            let nextDue = await coordinator.nextDueMs(for: key)
            XCTAssertEqual(nextDue, due)
        }
    }

    // MARK: - Transient backoff

    func testTransientFailuresBackOffExponentiallyAndCapAtMaxBackoff() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        // fallback jitter 0.5 -> factor exactly 1.0, so delays are the pure
        // 10s, 15s, 22.5s ... sequence capped at 800s.
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(fallback: 0.5),
            script: script
        )
        let expectedDelays: [Int64] = [
            10_000, 15_000, 22_500, 33_750, 50_625, 75_937, 113_905, 170_857,
            256_285, 384_427, 576_640, 800_000, 800_000,
        ]
        for _ in expectedDelays { await script.enqueue(.failed(.transport("boom"))) }

        let first = await coordinator.refreshNow(
            key: key, connectorId: "fixture", credentialRevision: 1
        )
        XCTAssertEqual(first.error, .transport("boom"))
        XCTAssertEqual(first.rows, [])

        var due = testNowMs + expectedDelays[0]
        let afterFirst = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(afterFirst, due)

        for delay in expectedDelays.dropFirst() {
            clock.advance(byMilliseconds: due - clock.nowMs())
            let state = await coordinator.refreshIfDue(
                key: key, connectorId: "fixture", credentialRevision: 1
            )
            XCTAssertEqual(state?.error, .transport("boom"))
            due += delay
            let nextDue = await coordinator.nextDueMs(for: key)
            XCTAssertEqual(nextDue, due)
        }

        // A success resets the backoff sequence and returns to the default
        // (jitter factor 1.0) refresh interval.
        let report = makeReport(fetchedAtMs: due, limits: [
            makeLimit(limitId: "fixture:5h", unit: .requests, fraction: 0.1),
        ])
        await script.enqueue(.report(report))
        clock.advance(byMilliseconds: due - clock.nowMs())
        let recovered = await coordinator.refreshIfDue(
            key: key, connectorId: "fixture", credentialRevision: 1
        )
        XCTAssertNil(recovered?.error)
        XCTAssertEqual(recovered?.rows.isEmpty, false)
        let nextDue = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(nextDue, due + 900_000)
    }

    // MARK: - Last-good retention

    func testLastGoodIsRetainedForTwentyFourHoursFromOriginalFetchOnly() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(values: [0.0]),
            script: script
        )
        let report = makeReport(limits: [
            makeLimit(limitId: "fixture:5h", unit: .requests, fraction: 0.3),
        ])
        await script.enqueue(.report(report))
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
        let dueAfterSuccess = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(dueAfterSuccess, testNowMs + 765_000)

        // A failure at the next due time must not extend the retention window.
        await script.enqueue(.failed(.transport("boom")))
        clock.advance(byMilliseconds: 765_000)
        _ = await coordinator.refreshIfDue(key: key, connectorId: "fixture", credentialRevision: 1)

        let failedState = await coordinator.snapshot(for: key)
        XCTAssertEqual(failedState?.rows.count, 1, "failures keep showing last-good values")
        XCTAssertEqual(failedState?.freshness, .stale(lastGoodAtMs: testNowMs))
        XCTAssertEqual(failedState?.error, .transport("boom"))

        // 23h after the ORIGINAL fetch: still retained, still measured from T0.
        clock.advance(byMilliseconds: 23 * 3_600_000 - 765_000)
        let at23h = await coordinator.snapshot(for: key)
        XCTAssertEqual(at23h?.rows.count, 1)
        XCTAssertEqual(at23h?.freshness, .stale(lastGoodAtMs: testNowMs))

        // Exactly 24h: last day of retention.
        clock.advance(byMilliseconds: 3_600_000)
        let at24h = await coordinator.snapshot(for: key)
        XCTAssertEqual(at24h?.freshness, .stale(lastGoodAtMs: testNowMs))

        // One millisecond past 24h from the original fetch: expired.
        clock.advance(byMilliseconds: 1)
        let expired = await coordinator.snapshot(for: key)
        XCTAssertEqual(expired?.freshness, .expired)
        XCTAssertEqual(expired?.rows, [])
    }

    // MARK: - Rate limiting

    func testRateLimitPreservesLastGoodAndObeysRetryAfterExactly() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(values: [0.0]),
            script: script
        )
        let report = makeReport(limits: [
            makeLimit(limitId: "fixture:5h", unit: .requests, fraction: 0.3),
        ])
        await script.enqueue(.report(report))
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)

        let failureTime = testNowMs + 765_000
        await script.enqueue(.failed(.rateLimited(retryAfterMs: 30_000)))
        clock.advance(byMilliseconds: 765_000)
        _ = await coordinator.refreshIfDue(key: key, connectorId: "fixture", credentialRevision: 1)

        // Retry-After is honored exactly, with no jitter applied.
        let due = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(due, failureTime + 30_000)

        let state = await coordinator.snapshot(for: key)
        XCTAssertEqual(state?.rows.count, 1, "429 must preserve last-good")
        XCTAssertEqual(state?.freshness, .stale(lastGoodAtMs: testNowMs))
        XCTAssertEqual(state?.error, .rateLimited(retryAfterMs: 30_000))

        // A manual refresh before the deadline must not bypass the deadline.
        let manual = await coordinator.refreshNow(
            key: key, connectorId: "fixture", credentialRevision: 1
        )
        let callsBeforeDeadline = await script.callCount()
        XCTAssertEqual(callsBeforeDeadline, 2)
        XCTAssertEqual(manual.rows.count, 1)
        XCTAssertEqual(manual.error, .rateLimited(retryAfterMs: 30_000))

        // At the deadline the scheduled refresh proceeds.
        let recovered = makeReport(fetchedAtMs: failureTime + 30_000, limits: [
            makeLimit(limitId: "fixture:5h", unit: .requests, fraction: 0.2),
        ])
        await script.enqueue(.report(recovered))
        clock.advance(byMilliseconds: 30_000)
        let refreshed = await coordinator.refreshIfDue(
            key: key, connectorId: "fixture", credentialRevision: 1
        )
        let callsAfterDeadline = await script.callCount()
        XCTAssertEqual(callsAfterDeadline, 3)
        XCTAssertEqual(refreshed?.error, nil)
        XCTAssertEqual(refreshed?.freshness, .fresh(fetchedAtMs: failureTime + 30_000))
    }

    func testRateLimitWithoutRetryAfterFallsBackToMaxBackoff() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(values: [0.0]),
            script: script
        )
        let report = makeReport(limits: [
            makeLimit(limitId: "fixture:5h", unit: .requests, fraction: 0.3),
        ])
        await script.enqueue(.report(report))
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)

        let failureTime = testNowMs + 765_000
        await script.enqueue(.failed(.rateLimited(retryAfterMs: nil)))
        clock.advance(byMilliseconds: 765_000)
        _ = await coordinator.refreshIfDue(key: key, connectorId: "fixture", credentialRevision: 1)

        let due = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(due, failureTime + 800_000)
    }

    // MARK: - Auth suspension

    func testAuthRequiredPurgesCacheAndSuspendsUntilANewLogin() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(values: [0.0]),
            script: script
        )
        let report = makeReport(limits: [
            makeLimit(limitId: "fixture:5h", unit: .requests, fraction: 0.3),
        ])
        await script.enqueue(.report(report))
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)

        let failureTime = testNowMs + 765_000
        await script.enqueue(.failed(.authRequired))
        clock.advance(byMilliseconds: 765_000)
        _ = await coordinator.refreshIfDue(key: key, connectorId: "fixture", credentialRevision: 1)

        // 401 purges the cache entirely and suspends scheduling.
        let purged = await coordinator.snapshot(for: key)
        XCTAssertEqual(purged?.rows, [])
        XCTAssertNil(purged?.freshness)
        XCTAssertEqual(purged?.error, .authRequired)
        let suspendedDue = await coordinator.nextDueMs(for: key)
        XCTAssertNil(suspendedDue)

        // Manual refresh with the SAME credential revision is suspended too.
        let blocked = await coordinator.refreshNow(
            key: key, connectorId: "fixture", credentialRevision: 1
        )
        let callsWhileSuspended = await script.callCount()
        XCTAssertEqual(callsWhileSuspended, 2)
        XCTAssertEqual(blocked.rows, [])
        XCTAssertEqual(blocked.error, .authRequired)

        // A new login lifts the suspension.
        let recovered = makeReport(fetchedAtMs: failureTime, limits: [
            makeLimit(limitId: "fixture:5h", unit: .requests, fraction: 0.1),
        ])
        await script.enqueue(.report(recovered))
        await coordinator.noteNewLogin(key: key)
        let state = await coordinator.refreshNow(
            key: key, connectorId: "fixture", credentialRevision: 2
        )
        let callsAfterNewLogin = await script.callCount()
        XCTAssertEqual(callsAfterNewLogin, 3)
        XCTAssertEqual(state.rows.count, 1)
        XCTAssertEqual(state.freshness, .fresh(fetchedAtMs: failureTime))
        XCTAssertNil(state.error)
    }

    // MARK: - Removal during a fetch

    func testRemovedAccountNeverCommitsItsInFlightAnswer() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(fallback: 0.5),
            script: script
        )
        let report = makeReport(limits: [
            makeLimit(limitId: "fixture:5h", unit: .requests, fraction: 0.2),
        ])
        await script.enqueue(.report(report))
        await script.holdSubsequentCalls()

        async let refresh = coordinator.refreshNow(
            key: key, connectorId: "fixture", credentialRevision: 1
        )
        let started = await script.waitForCallCount(1)
        XCTAssertTrue(started)

        await coordinator.remove(key: key)
        await script.releaseHeldCalls()
        let snapshot = await refresh

        XCTAssertEqual(snapshot.rows, [])
        XCTAssertNil(snapshot.freshness)
        XCTAssertNil(snapshot.error)
        let state = await coordinator.snapshot(for: key)
        XCTAssertNil(state, "a removed account leaves no state behind")
        let due = await coordinator.nextDueMs(for: key)
        XCTAssertNil(due)
    }

    func testGlobalNextDueIsTheEarliestLiveAccountDeadline() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(fallback: 0.5),
            script: script
        )
        let other = AccountKey(providerId: "other", accountRef: testAccountRef)
        await script.enqueue(.report(makeReport(limits: [])))
        await script.enqueue(.report(makeReport(providerId: "other", connectorId: "other", limits: [])))
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
        clock.advance(byMilliseconds: 1_000)
        _ = await coordinator.refreshNow(key: other, connectorId: "other", credentialRevision: 1)

        let firstDue = await coordinator.nextDueMs(for: key)
        let secondDue = await coordinator.nextDueMs(for: other)
        XCTAssertEqual(firstDue, testNowMs + 900_000)
        XCTAssertEqual(secondDue, testNowMs + 1_000 + 900_000)
        let earliest = await coordinator.nextDueMs()
        XCTAssertEqual(earliest, firstDue)
    }

    // MARK: - Reset deadlines and wake/network events
    func testAResetGetsOneRequestThirtySecondsLaterAndNoMore() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock, jitter: ManualJitter(fallback: 0.5), script: script)
        let resetAt = testNowMs + 60_000
        // The server keeps the old reset, moves it a little, then names the next one.
        let resets = [resetAt, resetAt, resetAt + 5_000, resetAt + 18_000_000]
        let expectedDelays: [Int64] = [90_000, 900_000, 900_000, 900_000]
        for (index, (reset, delay)) in zip(resets, expectedDelays).enumerated() {
            await script.enqueue(.report(makeReport(limits: [
                makeLimit(limitId: "fixture:5h", unit: .percent, fraction: 0.2, resetsAtMs: reset),
            ])))
            if index == 0 {
                _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
            } else {
                _ = await coordinator.refreshIfDue(key: key, connectorId: "fixture", credentialRevision: 1)
            }
            let calls = await script.callCount()
            XCTAssertEqual(calls, index + 1)
            let due = await coordinator.nextDueMs(for: key)
            XCTAssertEqual(due, clock.monotonicMs() + delay, "answer \(index)")
            clock.advance(byMilliseconds: delay)
        }
    }

    func testAnAnswerAskedForBeforeTheResetDoesNotCountAsItsRequest() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock, jitter: ManualJitter(fallback: 0.5), script: script)
        let report = makeReport(limits: [
            makeLimit(limitId: "fixture:5h", unit: .percent, fraction: 0.2, resetsAtMs: testNowMs + 60_000),
        ])
        for _ in 0..<3 { await script.enqueue(.report(report)) }
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
        clock.advance(byMilliseconds: 59_000)
        await script.holdSubsequentCalls()
        async let straddling = coordinator.refreshNow(
            key: key, connectorId: "fixture", credentialRevision: 1)
        let started = await script.waitForCallCount(2)
        XCTAssertTrue(started)
        clock.advance(byMilliseconds: 2_000)
        await script.releaseHeldCalls()
        _ = await straddling
        let check = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(check, clock.monotonicMs() + 30_000)

        clock.advance(byMilliseconds: 30_000)
        _ = await coordinator.refreshIfDue(key: key, connectorId: "fixture", credentialRevision: 1)
        let ordinary = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(ordinary, clock.monotonicMs() + 900_000)
    }

    func testANewLoginKeepsNothingButAWaitingTime() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock, jitter: ManualJitter(fallback: 0.5), script: script)
        await script.enqueue(.report(makeReport(limits: [
            makeLimit(limitId: "fixture:5h", unit: .percent, fraction: 0.2),
        ])))
        await script.enqueue(.failed(.rateLimited(retryAfterMs: 60_000)))
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)

        await coordinator.noteNewLogin(key: key)

        let snapshot = await coordinator.snapshot(for: key)
        XCTAssertEqual(snapshot?.rows, [])
        XCTAssertNil(snapshot?.freshness)
        XCTAssertEqual(snapshot?.error, .rateLimited(retryAfterMs: 60_000))
        let lastSuccess = await coordinator.lastSuccessAtMs(for: key)
        XCTAssertNil(lastSuccess)
        let due = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(due, testNowMs + 60_000)
    }

    func testAWaitingTimeOfZeroIsAnOrdinaryRetry() async {
        for retryAfterMs in [0, -5] {
            let clock = ManualClock(nowMs: testNowMs)
            let script = FetchScript()
            let coordinator = makeCoordinator(
                clock: clock, jitter: ManualJitter(fallback: 0.5), script: script)
            await script.enqueue(.failed(.rateLimited(retryAfterMs: retryAfterMs)))
            _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
            let due = await coordinator.nextDueMs(for: key)
            XCTAssertEqual(due, testNowMs + 10_000)
        }
    }

    func testTheLongestWaitsStayInsideTheAllowedTimes() async {
        // Highest jitter, and a timer that uses its whole tolerance of 10 %.
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock, jitter: ManualJitter(fallback: 1), script: script)
        var latest = testNowMs
        for _ in 0..<4 { await script.enqueue(.failed(.upstream("HTTP 500"))) }
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
        for _ in 0..<4 {
            let due = await coordinator.nextDueMs(for: key) ?? .max
            latest = clock.monotonicMs() + (due - clock.monotonicMs()) * 11 / 10
            clock.advance(byMilliseconds: latest - clock.monotonicMs())
            if clock.monotonicMs() - testNowMs > 120_000 { break }
            _ = await coordinator.refreshIfDue(key: key, connectorId: "fixture", credentialRevision: 1)
        }
        XCTAssertLessThan(latest - testNowMs, 120_000, "the fifth request after four failures")
        XCTAssertLessThan(Double(RefreshCoordinator.defaultRefreshIntervalMs) * 1.15 * 1.1, 1_200_000)
        XCTAssertLessThan(Double(RefreshCoordinator.transientBackoffCapMs) * 1.1, 900_000)
    }

    func testAWakeUpDuringARequestStartsOneMoreAfterIt() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock, jitter: ManualJitter(fallback: 0.5), script: script)
        for _ in 0..<6 { await script.enqueue(.failed(.transport("offline"))) }
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
        for _ in 0..<4 {
            let due = await coordinator.nextDueMs(for: key) ?? 0
            clock.advance(byMilliseconds: due - clock.monotonicMs())
            _ = await coordinator.refreshIfDue(key: key, connectorId: "fixture", credentialRevision: 1)
        }
        let due = await coordinator.nextDueMs(for: key) ?? 0
        clock.advance(byMilliseconds: due - clock.monotonicMs())
        await script.holdSubsequentCalls()
        async let running = coordinator.refreshIfDue(
            key: key, connectorId: "fixture", credentialRevision: 1)
        let started = await script.waitForCallCount(6)
        XCTAssertTrue(started)
        await coordinator.noteEvent(key: key)
        await script.releaseHeldCalls()
        _ = await running
        let next = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(next, clock.monotonicMs() + 10_000)
    }

    func testAnEventShortensABackoffButNotAWaitingTimeOrARefusedLogin() async {
        let cases: [(BridgeServiceError, Int64?)] = [
            (.transport("offline"), 11_000), (.rateLimited(retryAfterMs: 60_000), 60_000), (.authRequired, nil),
        ]
        for (error, expected) in cases {
            let clock = ManualClock(nowMs: testNowMs)
            let script = FetchScript()
            let coordinator = makeCoordinator(
                clock: clock, jitter: ManualJitter(fallback: 0.5), script: script)
            for _ in 0..<2 { await script.enqueue(.failed(error)) }
            _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
            if case .transport = error {
                clock.advance(byMilliseconds: 10_000)
                _ = await coordinator.refreshIfDue(key: key, connectorId: "fixture", credentialRevision: 1)
                clock.advance(byMilliseconds: 11_000)
                await coordinator.noteEvent(key: key)
                let due = await coordinator.nextDueMs(for: key)
                XCTAssertEqual(due, clock.monotonicMs(), "now, instead of 15 s after the second failure")
            } else {
                await coordinator.noteEvent(key: key)
                let due = await coordinator.nextDueMs(for: key)
                XCTAssertEqual(due, expected.map { testNowMs + $0 }, "\(error)")
            }
        }
    }

    func testAChangedWallClockNeitherShortensAWaitNorMakesOldValuesFresh() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock, jitter: ManualJitter(fallback: 0.5), script: script)
        await script.enqueue(.report(makeReport(limits: [
            makeLimit(limitId: "fixture:5h", unit: .percent, fraction: 0.2),
        ])))
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
        clock.changeWallClock(byMilliseconds: -3_600_000)
        clock.advance(byMilliseconds: 960_000)
        let old = await coordinator.snapshot(for: key)
        guard case .stale = old?.freshness else {
            return XCTFail("16 minutes old, but \(String(describing: old?.freshness))")
        }

        await script.enqueue(.failed(.rateLimited(retryAfterMs: 3_600_000)))
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
        clock.advance(byMilliseconds: 60_000)
        clock.changeWallClock(byMilliseconds: 7_200_000)
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
        let calls = await script.callCount()
        XCTAssertEqual(calls, 2)
    }

    func testOtherDependencyFailuresStayTransient() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(fallback: 0.5),
            script: script
        )
        await script.enqueue(.failed(.dependency("failed to launch bridge helper")))
        _ = await coordinator.refreshNow(key: key, connectorId: "fixture", credentialRevision: 1)
        let due = await coordinator.nextDueMs(for: key)
        XCTAssertEqual(due, testNowMs + 10_000)
    }

    func testTimeoutAndTransportUseTheSameTenSecondBackoff() async {
        let errors: [BridgeServiceError] = [.timeout, .transport("offline")]
        for error in errors {
            let clock = ManualClock(nowMs: testNowMs)
            let script = FetchScript()
            let coordinator = makeCoordinator(
                clock: clock,
                jitter: ManualJitter(fallback: 0.5),
                script: script
            )
            await script.enqueue(.failed(error))
            _ = await coordinator.refreshNow(
                key: key, connectorId: "fixture", credentialRevision: 1
            )
            let due = await coordinator.nextDueMs(for: key)
            XCTAssertEqual(due, testNowMs + 10_000, "\(error)")
        }
    }

    // MARK: - Unknown accounts

    func testSnapshotForUntouchedAccountIsNil() async {
        let clock = ManualClock(nowMs: testNowMs)
        let script = FetchScript()
        let coordinator = makeCoordinator(
            clock: clock,
            jitter: ManualJitter(fallback: 0.5),
            script: script
        )
        let unknown = AccountKey(providerId: "anthropic", accountRef: testAccountRef)
        let snapshot = await coordinator.snapshot(for: unknown)
        XCTAssertNil(snapshot)
        let due = await coordinator.nextDueMs(for: unknown)
        XCTAssertNil(due)
    }
}
