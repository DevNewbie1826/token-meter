import AppKit
import Foundation
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

// T21 Swift lifecycle counterexample (AppLifecycle.tla, SecondQuit = TRUE,
// NoDoubleReply violated). Uses Tests/TokenMeterAppTests/AppTestSupport.swift
// helpers (AppTestBridge, AppTestCredentialStore, AppTestLoginSession).
//
// To run on a Mac: copy this file into Tests/TokenMeterAppTests/ and run
//   swift test --filter T21QuitLifecycleTests
// The test fails on bd820a6: pressing/handling Quit a second time while
// helpers are ending starts a second endOpenOperations task, and both call
// finishQuitting (reply(toApplicationShouldTerminate:)) so the delegate
// replies twice.

private final class T21Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0

    func next() -> Int {
        lock.lock()
        defer { lock.unlock() }
        value += 1
        return value
    }

    var current: Int {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

private final class T21Signal: @unchecked Sendable {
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
final class T21QuitLifecycleTests: XCTestCase {
    func testSecondQuitWhileEndingRepliesOnce() async throws {
        let bridge = AppTestBridge()
        let model = TokenMeterViewModel(
            credentialStore: AppTestCredentialStore(),
            bridge: bridge,
            openURL: { _ in }
        )
        let started = T21Signal()
        bridge.loginOutcome = { _, session in
            started.signal()
            _ = await session.awaitResponse()
            return .failure(.timeout)
        }
        let registration = Task {
            await model.register(
                providerId: "minimax-code",
                method: .apiKey,
                inputs: LoginInputs(apiKey: "t21-test-input")
            )
        }
        let didStart = await started.wait(timeoutMs: 2_000)
        XCTAssertTrue(didStart, "the login session started")

        let delegate = TokenMeterAppDelegate()
        delegate.model = model
        let finishes = T21Counter()
        let secondFinish = T21Signal()
        delegate.finishQuitting = { _ in
            if finishes.next() >= 2 {
                secondFinish.signal()
            }
        }

        XCTAssertEqual(
            delegate.applicationShouldTerminate(NSApplication.shared),
            .terminateLater
        )
        // A second quit request arrives before the first one can finish
        // (for example Cmd+Q pressed again while the renewal grace is running).
        XCTAssertEqual(
            delegate.applicationShouldTerminate(NSApplication.shared),
            .terminateLater
        )

        _ = await secondFinish.wait(timeoutMs: 2_000)
        await registration.value

        XCTAssertEqual(
            finishes.current,
            1,
            "T21: a second Quit while helpers are ending must lead to one termination reply, not two"
        )
    }
}
