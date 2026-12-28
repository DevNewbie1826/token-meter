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

    func testTheAppMenuQuitsWithCommandQWhileTheManagementWindowIsOpen() {
        XCTAssertFalse(renderedParts(of: TokenMeterApp().body, as: QuitButton.self).isEmpty)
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
