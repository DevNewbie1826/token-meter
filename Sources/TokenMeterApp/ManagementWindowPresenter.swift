import AppKit
import SwiftUI

/// The part of `NSWindow` the presenter needs.
@MainActor
protocol ManagementWindow: AnyObject {
    var frame: NSRect { get }
    var isMiniaturized: Bool { get }
    func setFrameOrigin(_ point: NSPoint)
    func deminiaturize(_ sender: Any?)
    func orderFrontRegardless()
    func takeKeyboardFocus()
}

extension NSWindow: ManagementWindow {
    /// An open login sheet, not the window below it, receives the typing.
    func takeKeyboardFocus() {
        (attachedSheet ?? self).makeKey()
    }
}

/// The part of `NSApplication` the presenter needs.
@MainActor
protocol ManagementWindowApp: AnyObject {
    @discardableResult
    func setActivationPolicy(_ policy: NSApplication.ActivationPolicy) -> Bool
    func unhideWithoutActivation()
    func activate()
}

extension NSApplication: ManagementWindowApp {}

/// Owns the one provider management window and keeps it findable.
///
/// The app is an accessory app: macOS neither lists it in Cmd+Tab nor raises
/// its windows above the active app. A SwiftUI `Settings` scene exposes no
/// window to place, raise or move between desktops, so the window is owned
/// here, and the app is a regular app exactly while the window is open.
@MainActor
final class ManagementWindowPresenter: NSObject, NSWindowDelegate {
    private let app: ManagementWindowApp
    private let makeWindow: @MainActor (AnyView) -> ManagementWindow
    private let pressedScreenArea: @MainActor () -> NSRect?
    private var isAwaitingActivation = false

    private(set) var window: ManagementWindow?
    private(set) var isOpen = false

    init(
        app: ManagementWindowApp,
        makeWindow: @escaping @MainActor (AnyView) -> ManagementWindow,
        pressedScreenArea: @escaping @MainActor () -> NSRect?
    ) {
        self.app = app
        self.makeWindow = makeWindow
        self.pressedScreenArea = pressedScreenArea
        super.init()
    }

    override convenience init() {
        self.init(
            app: NSApplication.shared,
            makeWindow: Self.makeAppKitWindow,
            pressedScreenArea: Self.currentPressedScreenArea
        )
    }

    /// Opens the window on the display where the user asked for it, or raises
    /// the one that already exists.
    func show(model: TokenMeterViewModel) {
        show(model: model) {
            AnyView(
                ProviderManagementView(model: model)
            )
        }
    }

    func show(model: TokenMeterViewModel, content: () -> AnyView) {
        // Read before anything is ordered: raising the window closes the panel.
        let area = pressedScreenArea()
        let window = self.window ?? makeWindow(content())
        if self.window == nil {
            self.window = window
            (window as? NSWindow)?.delegate = self
            model.onBrowserLoginEnded = { [weak self] in _ = self?.returnToFront() }
        }
        if let area,
           let origin = Self.origin(for: window.frame, isOpen: isOpen, in: area) {
            window.setFrameOrigin(origin)
        }
        isOpen = true
        raise(window)
    }

    /// Brings an open window back, for example after a login in the browser.
    /// A window the user closed stays closed and is not reported as raised.
    func returnToFront() -> Bool {
        guard isOpen, let window else { return false }
        raise(window)
        return true
    }

    /// Activation finishes later than the request, and only an active app can
    /// give a window the keyboard.
    func applicationDidBecomeActive() {
        guard isAwaitingActivation, isOpen, let window else { return }
        isAwaitingActivation = false
        window.orderFrontRegardless()
        window.takeKeyboardFocus()
    }

    func windowWillClose(_ notification: Notification) {
        isOpen = false
        isAwaitingActivation = false
        app.setActivationPolicy(.accessory)
    }

    private func raise(_ window: ManagementWindow) {
        isAwaitingActivation = true
        app.unhideWithoutActivation()
        if window.isMiniaturized { window.deminiaturize(nil) }
        // First on the current desktop, then activation: activating an app
        // whose window is elsewhere would switch the desktop.
        window.orderFrontRegardless()
        app.setActivationPolicy(.regular)
        app.activate()
        // macOS may refuse the activation; the window is in front regardless.
        window.orderFrontRegardless()
        window.takeKeyboardFocus()
    }

    /// Where to move the window, or nil to leave it where the user put it.
    static func origin(for frame: NSRect, isOpen: Bool, in area: NSRect) -> NSPoint? {
        if isOpen, area.contains(NSPoint(x: frame.midX, y: frame.midY)) { return nil }
        return NSPoint(
            x: area.midX - frame.width / 2,
            // The title bar stays reachable on a display lower than the window.
            y: min(area.midY - frame.height / 2, area.maxY - frame.height)
        )
    }

    static func makeAppKitWindow(content: AnyView) -> ManagementWindow {
        let controller = NSHostingController(rootView: content)
        let window = NSWindow(contentViewController: controller)
        window.title = "Token Meter 설정"
        window.styleMask = [.titled, .closable, .miniaturizable]
        // SwiftUI sizes the window only when it is shown; it is placed before.
        window.setContentSize(controller.view.fittingSize)
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        return window
    }

    static func currentPressedScreenArea() -> NSRect? {
        if let event = NSApp.currentEvent,
           event.type == .leftMouseUp || event.type == .leftMouseDown,
           let screen = event.window?.screen {
            return screen.visibleFrame
        }
        let mouse = NSEvent.mouseLocation
        let screen = NSApp.keyWindow?.screen
            ?? NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) }
            ?? NSScreen.main
        return screen?.visibleFrame
    }
}
