import AppKit
import SwiftUI
import TokenMeterCore
import XCTest
@testable import TokenMeterApp

@MainActor
final class QuitTests: XCTestCase {
    /// Answers only when its task is cancelled, like a helper that hangs.
    private struct HangingBridge: BridgeServing {
        let started: XCTestExpectation
        let renewed: BridgeCredential

        func fetchUsage(
            _ request: UsageRequest,
            onRotation: @escaping @Sendable (BridgeCredential) async -> Void
        ) async -> UsageResponse {
            started.fulfill()
            try? await Task.sleep(nanoseconds: 60_000_000_000)
            return .failure(.credentialUpdated(renewed, underlying: .timeout))
        }

        func login(request: LoginRequest) -> BridgeLoginSession {
            AppTestLoginSession { _ in
                .success(LoginSuccess(
                    providerId: request.providerId, completedAtMs: 1,
                    credential: .oauth(access: "old", refresh: "old")))
            }
        }
    }

    func testThePanelShowsTheVersionAndQuitsWithCommandQ() {
        let model = TokenMeterViewModel(
            credentialStore: AppTestCredentialStore(), bridge: AppTestBridge())
        let panel = MenuPanelView(model: model, openManagement: {}, version: "9.8.7")

        XCTAssertTrue(renderedParts(of: panel.footer, as: String.self).contains("9.8.7"))
        XCTAssertFalse(renderedParts(of: panel.footer, as: QuitButton.self).isEmpty)
        XCTAssertTrue(renderedParts(of: QuitButton().body, as: String.self).contains("종료"))
        XCTAssertTrue(
            renderedParts(of: QuitButton().body, as: KeyboardShortcut.self).contains(KeyboardShortcut("q")))
    }

    func testTheWindowsAreGoneAtOnceWhileTheAppStillEndsAFetch() async throws {
        let started = expectation(description: "fetch started")
        let model = TokenMeterViewModel(
            credentialStore: AppTestCredentialStore(),
            bridge: HangingBridge(started: started, renewed: .oauth(access: "new", refresh: "new")))
        let finished = expectation(description: "quit finished")
        let delegate = TokenMeterAppDelegate()
        delegate.model = model
        delegate.finishQuitting = { _ in finished.fulfill() }
        let window = NSWindow(
            contentRect: NSRect(x: -10_000, y: -10_000, width: 200, height: 100),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.orderFrontRegardless()
        let login = Task { await model.register(providerId: "anthropic", method: .browser) }
        await fulfillment(of: [started], timeout: 10)
        XCTAssertTrue(window.isVisible)

        XCTAssertEqual(delegate.applicationShouldTerminate(NSApplication.shared), .terminateLater)

        XCTAssertFalse(window.isVisible)
        XCTAssertTrue(model.hasOpenOperations, "the windows go first, the helpers after")
        await fulfillment(of: [finished], timeout: 10)
        XCTAssertFalse(model.hasOpenOperations)
        await login.value
    }

    func testQuittingDuringABrowserLoginDoesNotBringTheWindowBack() async {
        let bridge = AppTestBridge()
        bridge.initialLoginEvents = { _ in [.openUrl(url: "https://login.example")] }
        bridge.loginOutcome = { _, control in
            while !control.wasCancelled { try? await Task.sleep(nanoseconds: 5_000_000) }
            return .failure(.timeout)
        }
        let opened = expectation(description: "browser opened")
        let model = TokenMeterViewModel(
            credentialStore: AppTestCredentialStore(), bridge: bridge,
            openURL: { _ in opened.fulfill() })
        var returns = 0
        model.onBrowserLoginEnded = { returns += 1 }
        let finished = expectation(description: "quit finished")
        let delegate = TokenMeterAppDelegate()
        delegate.model = model
        delegate.finishQuitting = { _ in finished.fulfill() }
        let login = Task { await model.register(providerId: "anthropic", method: .browser) }
        await fulfillment(of: [opened], timeout: 10)

        XCTAssertEqual(delegate.applicationShouldTerminate(NSApplication.shared), .terminateLater)

        XCTAssertTrue(model.isQuitting, "from this moment nothing new starts")
        await fulfillment(of: [finished], timeout: 10)
        await login.value
        XCTAssertEqual(returns, 0)
    }

    func testALoginTheUserStoppedIsNotRegisteredWhenItsAnswerStillComes() async {
        let bridge = AppTestBridge()
        let model = TokenMeterViewModel(credentialStore: AppTestCredentialStore(), bridge: bridge)
        bridge.loginOutcome = { [weak model] request, _ in
            await model?.cancelLogin(providerId: request.providerId)
            return .success(LoginSuccess(
                providerId: request.providerId, completedAtMs: 1,
                credential: .oauth(access: "old", refresh: "old")))
        }

        await model.register(providerId: "anthropic", method: .browser)

        XCTAssertFalse(model.isRegistered("anthropic"))
        XCTAssertEqual(model.progress(for: "anthropic")?.statusText, "취소됨")
    }

    func testQuittingEndsAFetchAndStoresTheTokenThatHadArrived() async throws {
        let credentials = AppTestCredentialStore()
        let renewed = BridgeCredential.oauth(access: "new", refresh: "new")
        let started = expectation(description: "fetch started")
        let model = TokenMeterViewModel(
            credentialStore: credentials,
            bridge: HangingBridge(started: started, renewed: renewed))
        let delegate = TokenMeterAppDelegate()
        delegate.model = model
        XCTAssertEqual(delegate.applicationShouldTerminate(NSApplication.shared), .terminateNow)
        let login = Task { await model.register(providerId: "anthropic", method: .browser) }
        await fulfillment(of: [started], timeout: 10)
        XCTAssertTrue(model.hasOpenOperations)

        await model.endOpenOperations()

        XCTAssertFalse(model.hasOpenOperations)
        let account = try XCTUnwrap(model.accountRef(for: "anthropic"))
        XCTAssertTrue(credentials.stored(for: account)?.credential == renewed)
        await model.refresh(providerId: "anthropic")
        XCTAssertFalse(model.hasOpenOperations, "nothing new starts while the app quits")
        await login.value
    }
}
