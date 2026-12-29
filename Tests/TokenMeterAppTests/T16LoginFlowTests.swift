import Combine
import Foundation
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

// T16 login-flow model counterexamples as XCTests.
// Uses Tests/TokenMeterAppTests/AppTestSupport.swift helpers
// (AppTestBridge, AppTestLoginSession, AppTestCredentialStore,
// LoginSessionHolder). Copy this file into Tests/TokenMeterAppTests/ on a
// Mac and run:
//   swift test --filter T16LoginFlowTests
// Both tests fail on the current code (bd820a6) and describe the two
// counterexamples from the SwiftLogin.tla model.

private final class T16Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0

    func next() -> Int {
        lock.lock()
        defer { lock.unlock() }
        value += 1
        return value
    }
}

/// One-shot event signal that can be awaited (with an optional bounded wait)
/// without polling. The bounded wait is only used by the fixed-code path; the
/// buggy path is reached through the signal itself, not a sleep.
private final class T16Signal: @unchecked Sendable {
    private let lock = NSLock()
    private var signaled = false
    private var waiter: CheckedContinuation<Bool, Never>?

    func signal() {
        lock.lock()
        signaled = true
        let pending = waiter
        waiter = nil
        lock.unlock()
        pending?.resume(returning: true)
    }

    func wait() async -> Bool {
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                lock.lock()
                if signaled {
                    lock.unlock()
                    continuation.resume(returning: true)
                    return
                }
                if Task.isCancelled {
                    lock.unlock()
                    continuation.resume(returning: false)
                    return
                }
                waiter = continuation
                lock.unlock()
            }
        } onCancel: {
            lock.lock()
            let pending = waiter
            waiter = nil
            lock.unlock()
            pending?.resume(returning: false)
        }
    }

    func wait(timeoutMs: Int) async -> Bool {
        await withTaskGroup(of: Bool.self) { group in
            group.addTask { await self.wait() }
            group.addTask {
                try? await Task.sleep(nanoseconds: UInt64(timeoutMs) * 1_000_000)
                return false
            }
            let first = await group.next() ?? false
            group.cancelAll()
            return first
        }
    }
}

@MainActor
final class T16LoginFlowTests: XCTestCase {
    /// Counterexample 1 (NoOrphanLiveSession): a second login for the same
    /// provider overwrites activeLogins[provider] without cancelling the
    /// first session; the first helper keeps running, its events are ignored
    /// and cancelLogin can no longer reach it.
    func testSecondLoginDoesNotOrphanFirstSession() async throws {
        let bridge = AppTestBridge()
        let credentials = AppTestCredentialStore()
        let model = TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            openURL: { _ in }
        )
        let counter = T16Counter()
        let firstSession = LoginSessionHolder()
        let secondSession = LoginSessionHolder()
        let releaseFirst = T16Signal()
        bridge.loginOutcome = { _, session in
            let index = counter.next()
            if index == 1 {
                session.emit(.prompt(
                    requestId: "t16-first",
                    prompt: "First login prompt",
                    inputKind: .text,
                    sensitive: false
                ))
                firstSession.value = session
                _ = await releaseFirst.wait()
                return .failure(.timeout)
            }
            session.emit(.prompt(
                requestId: "t16-second",
                prompt: "Second login prompt",
                inputKind: .text,
                sensitive: false
            ))
            secondSession.value = session
            guard await session.awaitResponse() != nil else {
                return .failure(.timeout)
            }
            return .failure(.internalError("t16: a cancelled second login must end from cancel"))
        }
        let firstPrompt = expectation(description: "first prompt visible")
        let secondPrompt = expectation(description: "second prompt visible")
        var cancellables: Set<AnyCancellable> = []
        model.$authenticationProgress.sink { progress in
            let entry = progress["minimax-code"]
            if entry?.prompt?.id == "t16-first" { firstPrompt.fulfill() }
            if entry?.prompt?.id == "t16-second" { secondPrompt.fulfill() }
        }.store(in: &cancellables)

        let first = Task {
            await model.register(
                providerId: "minimax-code",
                method: .apiKey,
                inputs: LoginInputs(apiKey: "t16-test-input")
            )
        }
        await fulfillment(of: [firstPrompt], timeout: 2)

        // The login sheet/window was closed and reopened (ProviderLoginSheet
        // has no onDisappear cancel, run()'s isRunning is local state), and a
        // second login starts for the same provider.
        let second = Task {
            await model.register(
                providerId: "minimax-code",
                method: .apiKey,
                inputs: LoginInputs(apiKey: "t16-test-input")
            )
        }
        await fulfillment(of: [secondPrompt], timeout: 2)

        let firstControl = try XCTUnwrap(firstSession.value)
        let secondControl = try XCTUnwrap(secondSession.value)
        XCTAssertTrue(
            firstControl.wasCancelled,
            "T16: starting a second login must cancel the first live session instead of orphaning it"
        )

        model.cancelLogin(providerId: "minimax-code")
        await second.value
        XCTAssertTrue(secondControl.wasCancelled, "the current session was cancelled")

        // After the second login ends, activeLogins has no entry for the
        // provider; the first session is still live and unreachable.
        model.cancelLogin(providerId: "minimax-code")
        XCTAssertTrue(
            firstControl.wasCancelled,
            "T16: the first session stays live and cancelLogin cannot reach it"
        )

        model.beginQuitting()
        XCTAssertTrue(
            firstControl.wasCancelled,
            "T16: beginQuitting cancels only activeLogins values; the orphan session keeps running"
        )

        releaseFirst.signal()
        await first.value
        XCTAssertFalse(model.isRegistered("minimax-code"))
    }

    /// Counterexample 2 (CancelledNeverActive + LateAnswerNeverAccepted):
    /// after cancelLogin, an already buffered prompt event from the helper is
    /// still handled by the event task, which has no cancelled check. Progress
    /// becomes active with the late prompt again, and respondToPrompt accepts
    /// and delivers an answer to the cancelled session.
    func testCancelledLoginIgnoresInFlightPromptAndLateAnswer() async throws {
        let bridge = AppTestBridge()
        let model = TokenMeterViewModel(
            credentialStore: AppTestCredentialStore(),
            bridge: bridge,
            openURL: { _ in }
        )
        let sessionHolder = LoginSessionHolder()
        let latePromptEmitted = T16Signal()
        let latePromptShown = T16Signal()
        let releaseOutcome = T16Signal()
        bridge.loginOutcome = { _, session in
            session.emit(.prompt(
                requestId: "t16-early",
                prompt: "First prompt",
                inputKind: .text,
                sensitive: false
            ))
            sessionHolder.value = session
            _ = await session.awaitResponse() // cancelLogin resumes this with nil
            // The helper had already written this prompt event before cancel.
            session.emit(.prompt(
                requestId: "t16-late",
                prompt: "Late prompt after cancel",
                inputKind: .text,
                sensitive: false
            ))
            latePromptEmitted.signal()
            _ = await releaseOutcome.wait()
            return .failure(.timeout)
        }
        let earlyPrompt = expectation(description: "early prompt visible")
        var cancellables: Set<AnyCancellable> = []
        model.$authenticationProgress.sink { progress in
            let entry = progress["minimax-code"]
            if entry?.prompt?.id == "t16-early" { earlyPrompt.fulfill() }
            if entry?.prompt?.id == "t16-late" { latePromptShown.signal() }
        }.store(in: &cancellables)

        let registration = Task {
            await model.register(
                providerId: "minimax-code",
                method: .apiKey,
                inputs: LoginInputs(apiKey: "t16-test-input")
            )
        }
        await fulfillment(of: [earlyPrompt], timeout: 2)
        XCTAssertTrue(model.canCancelLogin(providerId: "minimax-code"))
        model.cancelLogin(providerId: "minimax-code")
        XCTAssertFalse(model.canCancelLogin(providerId: "minimax-code"))

        let emitted = await latePromptEmitted.wait(timeoutMs: 2_000)
        XCTAssertTrue(emitted, "the helper emitted the in-flight prompt event")
        let shown = await latePromptShown.wait(timeoutMs: 1_000)
        XCTAssertFalse(
            shown,
            "T16: an in-flight prompt event must not reactivate the cancelled progress"
        )
        if shown {
            XCTAssertEqual(model.progress(for: "minimax-code")?.statusText, "취소됨")
            XCTAssertNil(model.progress(for: "minimax-code")?.prompt)
            XCTAssertEqual(model.progress(for: "minimax-code")?.isActive, false)
            let control = try XCTUnwrap(sessionHolder.value)
            model.respondToPrompt(providerId: "minimax-code", value: "t16-late-answer")
            XCTAssertTrue(
                control.recordedPromptResponses.isEmpty,
                "T16: a late answer after cancel must not be delivered to the cancelled session"
            )
        }

        releaseOutcome.signal()
        await registration.value
        XCTAssertEqual(model.progress(for: "minimax-code")?.statusText, "취소됨")
        XCTAssertEqual(model.progress(for: "minimax-code")?.isActive, false)
        XCTAssertNil(model.progress(for: "minimax-code")?.prompt)
        XCTAssertEqual(model.authenticationErrors.count, 0)
        XCTAssertFalse(model.isRegistered("minimax-code"))
    }

    /// F7: while the bridge login is live the sheet can cancel; once the
    /// login is being stored or its first fetch runs, no cancel button is
    /// offered because cancellation can no longer stop it.
    func testCancelIsAvailableOnlyWhileTheLoginCanStillBeCancelled() async throws {
        let bridge = AppTestBridge()
        let credentials = AppTestCredentialStore()
        let model = TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            openURL: { _ in }
        )
        let loginStarted = expectation(description: "login started")
        let (loginGate, releaseLogin) = AsyncStream<Void>.makeStream()
        bridge.loginOutcome = { request, _ in
            loginStarted.fulfill()
            var iterator = loginGate.makeAsyncIterator()
            _ = await iterator.next()
            return .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 1,
                credential: .staticCredential(kind: .apiKey, secret: "invented-stored-key")
            ))
        }
        let usageStarted = expectation(description: "first fetch started")
        bridge.onUsageStarted = { usageStarted.fulfill() }
        let (usageGate, releaseUsage) = AsyncStream<Void>.makeStream()
        bridge.usageGate = { [usageGate] in
            var iterator = usageGate.makeAsyncIterator()
            _ = await iterator.next()
        }
        let registration = Task {
            await model.register(
                providerId: "synthetic",
                method: .apiKey,
                inputs: LoginInputs(apiKey: "invented-typed-key")
            )
        }
        await fulfillment(of: [loginStarted], timeout: 2)
        XCTAssertTrue(model.canCancelLogin(providerId: "synthetic"))

        releaseLogin.yield(())
        await fulfillment(of: [usageStarted], timeout: 2)
        XCTAssertFalse(
            model.canCancelLogin(providerId: "synthetic"),
            "once login succeeded and storage/fetch is running, cancel cannot stop it"
        )
        XCTAssertEqual(model.progress(for: "synthetic")?.statusText, "로그인 완료")
        XCTAssertNotNil(model.storedLoginNotice)

        releaseUsage.yield(())
        let stored = await registration.value
        XCTAssertTrue(stored)
        XCTAssertFalse(model.canCancelLogin(providerId: "synthetic"))
    }
}
