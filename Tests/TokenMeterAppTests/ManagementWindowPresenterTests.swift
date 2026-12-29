import AppKit
import SwiftUI
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

@MainActor
final class ManagementWindowPresenterTests: XCTestCase {
    private final class Desk {
        var calls: [String] = []
        var policy = NSApplication.ActivationPolicy.accessory
        var windowsMade = 0
        var area = NSRect(x: 0, y: 0, width: 1_600, height: 1_000)
    }

    private final class FakeApp: ManagementWindowApp {
        let desk: Desk
        init(_ desk: Desk) { self.desk = desk }
        func setActivationPolicy(_ policy: NSApplication.ActivationPolicy) -> Bool {
            desk.policy = policy
            let name = policy == .regular ? "regular" : policy == .accessory ? "accessory" : "other"
            desk.calls.append("policy:\(name)")
            return true
        }
        func unhideWithoutActivation() { desk.calls.append("unhide") }
        func activate() { desk.calls.append("activate") }
    }

    private final class FakeWindow: ManagementWindow {
        let desk: Desk
        var frame = NSRect(x: 0, y: 0, width: 640, height: 600)
        var isMiniaturized = false
        init(_ desk: Desk) { self.desk = desk }
        func setFrameOrigin(_ point: NSPoint) { frame.origin = point }
        func deminiaturize(_ sender: Any?) { isMiniaturized = false }
        func orderFrontRegardless() { desk.calls.append("front") }
        func takeKeyboardFocus() { desk.calls.append("key") }
    }

    private let desk = Desk()
    private lazy var window = FakeWindow(desk)
    private lazy var presenter = ManagementWindowPresenter(
        app: FakeApp(desk),
        makeWindow: { [desk, window] _ in
            desk.windowsMade += 1
            return window
        },
        pressedScreenArea: { [desk] in desk.area }
    )

    private func makeModel(_ bridge: AppTestBridge = AppTestBridge()) -> TokenMeterViewModel {
        TokenMeterViewModel(
            credentialStore: AppTestCredentialStore(), bridge: bridge, openURL: { _ in })
    }

    private func close() {
        presenter.windowWillClose(Notification(name: NSWindow.willCloseNotification))
    }

    func testOpeningPutsTheWindowInFrontBeforeActivatingAndGivesItTheKeyboard() {
        presenter.show(model: makeModel())

        XCTAssertEqual(
            desk.calls,
            ["unhide", "front", "policy:regular", "activate", "front", "key"])
        XCTAssertEqual(desk.policy, .regular)
    }

    func testKeyboardFocusIsTakenAgainOnceWhenActivationCompletes() {
        presenter.show(model: makeModel())
        desk.calls = []

        presenter.applicationDidBecomeActive()
        presenter.applicationDidBecomeActive()

        XCTAssertEqual(desk.calls, ["front", "key"])
    }

    func testASecondPressRaisesTheSameWindowAlsoWhenItIsMinimised() {
        let model = makeModel()
        presenter.show(model: model)
        window.isMiniaturized = true
        desk.calls = []

        presenter.show(model: model)

        XCTAssertEqual(desk.windowsMade, 1)
        XCTAssertFalse(window.isMiniaturized)
        XCTAssertTrue(desk.calls.contains("front"))
    }

    func testReturningToTheFrontWhileOpenRaisesAndFocusesTheSameWindow() {
        let model = makeModel()
        presenter.show(model: model)
        desk.calls = []

        let raised = presenter.returnToFront()

        XCTAssertTrue(raised)
        XCTAssertEqual(desk.windowsMade, 1)
        XCTAssertEqual(
            desk.calls,
            ["unhide", "front", "policy:regular", "activate", "front", "key"])
        XCTAssertEqual(desk.policy, .regular)
    }

    func testReturningToTheFrontWhenClosedReportsThatItDidNotRaise() {
        let model = makeModel()
        presenter.show(model: model)
        close()
        desk.calls = []

        let raised = presenter.returnToFront()

        XCTAssertFalse(raised)
        XCTAssertEqual(desk.calls, [])
        XCTAssertEqual(desk.policy, .accessory)
    }

    func testClosingMakesItAnAccessoryAppAgainAndReopeningReusesTheWindow() {
        let model = makeModel()
        presenter.show(model: model)
        desk.calls = []

        close()
        XCTAssertEqual(desk.calls, ["policy:accessory"])
        XCTAssertEqual(desk.policy, .accessory)

        desk.calls = []
        presenter.show(model: model)
        XCTAssertEqual(
            desk.calls,
            ["unhide", "front", "policy:regular", "activate", "front", "key"])
        XCTAssertEqual(desk.policy, .regular)
        XCTAssertEqual(desk.windowsMade, 1)
    }

    func testTheWindowFollowsThePressedDisplayButKeepsItsPlaceOnTheSameOne() {
        let model = makeModel()
        presenter.show(model: model)
        XCTAssertEqual(window.frame.origin, NSPoint(x: 480, y: 200))

        window.frame.origin = NSPoint(x: 10, y: 20)
        presenter.show(model: model)
        XCTAssertEqual(window.frame.origin, NSPoint(x: 10, y: 20))

        desk.area = NSRect(x: 1_600, y: 0, width: 1_600, height: 1_000)
        presenter.show(model: model)
        XCTAssertEqual(window.frame.origin, NSPoint(x: 2_080, y: 200))
    }

    func testTheRealWindowHasTheSizeOfItsContentBeforeItIsPlaced() throws {
        let content = AnyView(Color.clear.frame(width: 640, height: 600))

        let window = try XCTUnwrap(
            ManagementWindowPresenter.makeAppKitWindow(content: content) as? NSWindow)

        XCTAssertEqual(
            window.contentRect(forFrameRect: window.frame).size, NSSize(width: 640, height: 600))
    }

    func testTheTitleBarStaysReachableOnALowDisplay() {
        XCTAssertEqual(
            ManagementWindowPresenter.origin(
                for: NSRect(x: 0, y: 0, width: 640, height: 600),
                isOpen: false,
                in: NSRect(x: 0, y: 0, width: 800, height: 500)
            ),
            NSPoint(x: 80, y: -100)
        )
    }

    func testTheWindowReturnsBeforeTheFirstUsageFetchAfterABrowserLogin() async {
        for succeeds in [true, false] {
            let bridge = AppTestBridge()
            bridge.initialLoginEvents = { _ in [.openUrl(url: "https://login.example")] }
            bridge.stubLoginOutcome { request in
                succeeds
                    ? .success(LoginSuccess(
                        providerId: request.providerId,
                        completedAtMs: 1,
                        credential: .oauth(access: "minted")))
                    : .failure(.timeout)
            }
            let model = makeModel(bridge)
            var fetchesAtReturn: [Int] = []
            model.onBrowserLoginEnded = { fetchesAtReturn.append(bridge.usageRequests.count) }

            await model.register(providerId: "anthropic", method: .browser)

            XCTAssertEqual(fetchesAtReturn, [0], "succeeds: \(succeeds)")
        }
    }

    func testACancelledOrBrowserlessLoginDoesNotRaiseTheWindow() async {
        let bridge = AppTestBridge()
        let model = makeModel(bridge)
        var returns = 0
        model.onBrowserLoginEnded = { returns += 1 }

        bridge.stubLoginOutcome { _ in .failure(.authRequired) }
        await model.register(
            providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "typed"))

        bridge.initialLoginEvents = { _ in [.openUrl(url: "https://login.example")] }
        bridge.loginOutcome = { [weak model] _, _ in
            await model?.cancelLogin(providerId: "anthropic")
            return .failure(.timeout)
        }
        await model.register(providerId: "anthropic", method: .browser)

        XCTAssertEqual(returns, 0)
    }

    func testAWindowTheUserClosedStaysClosedWhenALoginEnds() {
        let model = makeModel()
        presenter.show(model: model)
        close()
        desk.calls = []

        model.onBrowserLoginEnded?()

        XCTAssertEqual(desk.calls, [])
        XCTAssertEqual(desk.policy, .accessory)
    }
}
