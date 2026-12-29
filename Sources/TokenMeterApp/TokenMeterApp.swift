import AppKit
import Foundation
import SwiftUI
import TokenMeterCore

@main
struct TokenMeterApp: App {
    @NSApplicationDelegateAdaptor(TokenMeterAppDelegate.self) private var appDelegate
#if TOKEN_METER_QA
    @StateObject private var model = TokenMeterApp.makeModel(scope: "menu")
#else
    @StateObject private var model = TokenMeterViewModel(
        providerManagementStore: TokenMeterApp.providerManagementStoreForCurrentEnvironment()
    )
#endif

    var body: some Scene {
        let _ = appDelegate.model = model
        MenuBarExtra("Token Meter", systemImage: "gauge.medium") {
            MenuPanelView(model: model, openManagement: openManagement)
                .onAppear { model.panelDidAppear() }
                .onDisappear { model.panelDidDisappear() }
        }
        .menuBarExtraStyle(.window)
        .commands {
            CommandGroup(replacing: .appSettings) {
                Button("프로바이더 등록/관리…", action: openManagement)
                    .keyboardShortcut(",")
            }
            // Only visible while the management window is open.
            CommandGroup(replacing: .appTermination) { QuitButton() }
        }
    }

    private func openManagement() {
        appDelegate.managementWindow.show(model: model)
    }
}

extension TokenMeterApp {
#if TOKEN_METER_QA
    static func makeModel(scope: String) -> TokenMeterViewModel {
        let environment = ProcessInfo.processInfo.environment
        if environment["TOKEN_METER_QA_FIXTURE"] == "1" {
            let fixtureBridge = ProviderQAHost.bridge(environment: environment)
            return TokenMeterViewModel(
                bridge: fixtureBridge,
                providerManagementStore: qaProviderManagementStore(scope: scope),
                openURL: { url in
                    // Only offline fixtures suppress opening. Opt-in live QA
                    // retains its real browser entry point.
                    if fixtureBridge == nil { NSWorkspace.shared.open(url) }
                }
            )
        }
        return TokenMeterViewModel(providerManagementStore: scope == "settings"
            ? qaProviderManagementStore(scope: scope) : defaultProviderManagementStore())
    }
#endif

    static func providerManagementStoreForCurrentEnvironment() -> ProviderManagementStore? {
#if TOKEN_METER_QA
        if ProcessInfo.processInfo.environment["TOKEN_METER_QA_FIXTURE"] == "1" {
            return qaProviderManagementStore(scope: "menu")
        }
#endif
        return defaultProviderManagementStore()
    }

    static func defaultProviderManagementStore() -> ProviderManagementStore? {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let directory = base
            .appendingPathComponent("TokenMeter", isDirectory: true)
            .appendingPathComponent("ProviderAccounts", isDirectory: true)
        return try? ProviderManagementStore(storageDirectory: directory)
    }

#if TOKEN_METER_QA
    static func qaProviderManagementStore(scope: String) -> ProviderManagementStore? {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(
                "TokenMeter-QA-\(ProcessInfo.processInfo.processIdentifier)-\(scope)",
                isDirectory: true
            )
        // The fresh process ID isolates a run. Only paired lifecycle cleanup
        // removes this store; a later SwiftUI model must not erase it.
        return try? ProviderManagementStore(storageDirectory: directory)
    }
#endif

    static func credentialStoreForCurrentEnvironment() -> CredentialStoreProtocol? {
#if TOKEN_METER_QA
        if ProcessInfo.processInfo.environment["TOKEN_METER_QA_FIXTURE"] == "1" {
            return qaCredentialStore()
        }
#endif
        return defaultCredentialStore()
    }

    static func defaultCredentialStore() -> CredentialStoreProtocol? {
        AuthFileCredentialStore()
    }

#if TOKEN_METER_QA
    static func qaCredentialStore() -> CredentialStoreProtocol? {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(
                "TokenMeter-QA-\(ProcessInfo.processInfo.processIdentifier)-credentials",
                isDirectory: true
            )
        return AuthFileCredentialStore(
            fileURL: directory.appendingPathComponent("auth.json", isDirectory: false)
        )
    }
#endif
}

#if TOKEN_METER_QA
private struct KimiLiveAcceptanceHostView: View {
    @ObservedObject var model: TokenMeterViewModel
    let openManagement: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            ProviderManagementView(model: model)
            Divider()
            VStack(spacing: 0) {
                MenuPanelView(model: model, openManagement: openManagement)
                Text(status)
                    .font(.caption.monospaced())
                    .accessibilityIdentifier("kimi-live-status")
            }
        }
    }

    private var status: String {
        guard let card = model.card(for: "kimi-code") else {
            return "unregistered"
        }
        if let error = card.error {
            return "error:\(model.errorText(error))"
        }
        if card.rows.isEmpty {
            return "loading"
        }
        return "rows:\(card.rows.map(\.limitId).joined(separator: ","))"
    }
}
#endif

@MainActor
final class TokenMeterAppDelegate: NSObject, NSApplicationDelegate {
    private(set) lazy var managementWindow = ManagementWindowPresenter()
    weak var model: TokenMeterViewModel?
    private var isEndingQuit = false

    /// Quits only after every helper has ended and every token that has
    /// arrived is stored.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let model else { return .terminateNow }
        if isEndingQuit { return .terminateLater }
        guard model.hasOpenOperations else {
            model.saveUnsavedLogins()
            return .terminateNow
        }
        isEndingQuit = true
        // Ending the helpers can take seconds; the user must see at once that
        // the app is going.
        sender.windows.forEach { $0.orderOut(nil) }
        model.beginQuitting()
        Task {
            await model.endOpenOperations()
            finishQuitting(sender)
        }
        return .terminateLater
    }

    /// Replaced in tests, where the answer would end the test process.
    var finishQuitting: @MainActor (NSApplication) -> Void = {
        $0.reply(toApplicationShouldTerminate: true)
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        managementWindow.applicationDidBecomeActive()
    }

    /// The refresh timer starts with the app, not with the panel or window.
    func applicationDidFinishLaunching(_ notification: Notification) {
        model?.startAutomaticRefresh()
#if TOKEN_METER_QA
        qaApplicationDidFinishLaunching()
#endif
    }

#if TOKEN_METER_QA
    private var qaBringFrontObserver: NSObjectProtocol?
    private var qaPressQuitObserver: NSObjectProtocol?
    private var qaCaptureObserver: NSObjectProtocol?

    private func qaApplicationDidFinishLaunching() {
        let environment = ProcessInfo.processInfo.environment
        // QA harness entry points stay machine-readable. The hosted window
        // renders the real app; there is no fixture data anymore.
        let qaHarnessRequested = environment["TOKEN_METER_QA_FIXTURE"] == "1"
            || environment["TOKEN_METER_QA_OPEN_SETTINGS"] == "1"
        if environment["TOKEN_METER_QA_OPEN_SETTINGS"] == "1" {
            let fixtureBridge = ProviderQAHost.bridge(environment: environment)
            let model = TokenMeterApp.makeModel(scope: "settings")
            let showsLiveUsage = environment["TOKEN_METER_QA_LIVE_USAGE"] == "1"
            let presenter = managementWindow
            let openManagement = { [weak presenter] in _ = presenter?.show(model: model) }
            // Only the content differs from the shipped app; the window opens
            // and comes to the front through the production presenter.
            presenter.show(model: model) {
                if fixtureBridge != nil {
                    AnyView(ProviderQAHost(model: model, openManagement: openManagement))
                } else if showsLiveUsage {
                    AnyView(KimiLiveAcceptanceHostView(model: model, openManagement: openManagement))
                } else {
                    AnyView(ProviderManagementView(model: model))
                }
            }
            let distributed = DistributedNotificationCenter.default()
            // Presses Cmd+Q in the real menu of this process and no other.
            qaPressQuitObserver = distributed.addObserver(
                forName: Notification.Name("dev.herdr.token-meter.qa.press-quit"),
                object: String(ProcessInfo.processInfo.processIdentifier),
                queue: .main
            ) { _ in
                MainActor.assumeIsolated {
                    let key = NSEvent.keyEvent(
                        with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
                        windowNumber: 0, context: nil, characters: "q",
                        charactersIgnoringModifiers: "q", isARepeat: false, keyCode: 12)
                    if let key, NSApp.mainMenu?.performKeyEquivalent(with: key) == true { return }
                    FileHandle.standardOutput.write(Data("TOKEN_METER_QA_NO_QUIT_KEY\n".utf8))
                }
            }
            qaBringFrontObserver = distributed.addObserver(
                forName: Notification.Name("dev.herdr.token-meter.qa.bring-front"),
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self else { return }
                let raised = MainActor.assumeIsolated { self.managementWindow.returnToFront() }
                guard raised else { return }
                distributed.postNotificationName(
                    Notification.Name("dev.herdr.token-meter.qa.front-ready"),
                    object: nil,
                    userInfo: ["pid": ProcessInfo.processInfo.processIdentifier],
                    deliverImmediately: true
                )
            }
        }
        if qaHarnessRequested {
            let distributed = DistributedNotificationCenter.default()
            qaCaptureObserver = distributed.addObserver(
                forName: Notification.Name("dev.herdr.token-meter.qa.capture-window"),
                object: nil,
                queue: .main
            ) { [weak self] notification in
                if let target = notification.userInfo?["targetPID"] as? NSNumber,
                   target.int32Value != ProcessInfo.processInfo.processIdentifier { return }
                guard let path = notification.userInfo?["path"] as? String else { return }
                let requestID = notification.userInfo?["requestID"] as? String ?? UUID().uuidString
                let state = notification.userInfo?["state"] as? String ?? "legacy-hosted-window"
                var response: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier,
                    "requestID": requestID, "path": path, "state": state]
                do {
                    // The notification observer is explicitly on OperationQueue.main.
                    let receipt = try MainActor.assumeIsolated {
                        let window = try QAWindowCapture.parentWindow(
                            windowNumber: notification.userInfo?["windowNumber"] as? Int,
                            hosted: self?.managementWindow.window as? NSWindow, windows: NSApp.windows)
                        return try QAWindowCapture.capture(parent: window, requestID: requestID,
                            state: state, path: path, target: notification.userInfo?["target"] as? String)
                    }
                    response["receipt"] = String(decoding: try JSONEncoder().encode(receipt), as: UTF8.self)
                } catch {
                    response["error"] = String(describing: error)
                }
                distributed.postNotificationName(
                    Notification.Name("dev.herdr.token-meter.qa.capture-done"),
                    object: nil,
                    userInfo: response,
                    deliverImmediately: true
                )
            }
        }
        if qaHarnessRequested {
            ProviderQAHost.announceReady(environment: environment)
            FileHandle.standardOutput.write(Data("TOKEN_METER_QA_READY\n".utf8))
        }
    }
#endif
}

struct ProviderQuotaCard: Identifiable {
    let provider: ProviderCapability
    let accountRef: String
    let accountName: String
    let rows: [QuotaRow]
    let skippedLimits: Int
    let freshness: QuotaFreshness?
    let error: BridgeServiceError?
    /// When the last successful report was fetched, kept across failures.
    let lastSuccessAtMs: Int64?
    /// When the coordinator will next fetch (a 429 deadline for rate limits).
    let nextRefreshAtMs: Int64?
    /// Absolute clock time named by a 429, when the account is rate limited.
    let rateLimitUntilMs: Int64?
    /// Clock time the row reset deltas were projected at.
    let projectedAtMs: Int64?
    /// Distinguishes an actual zero-window report from an account that has
    /// not been manually fetched yet.
    let hasUsageReport: Bool

    var id: String { "\(provider.id):\(accountRef)" }

    init(
        provider: ProviderCapability,
        accountRef: String,
        accountName: String,
        rows: [QuotaRow],
        skippedLimits: Int = 0,
        freshness: QuotaFreshness?,
        error: BridgeServiceError?,
        lastSuccessAtMs: Int64? = nil,
        nextRefreshAtMs: Int64? = nil,
        rateLimitUntilMs: Int64? = nil,
        projectedAtMs: Int64? = nil,
        hasUsageReport: Bool = false
    ) {
        self.provider = provider
        self.accountRef = accountRef
        self.accountName = accountName
        self.rows = rows
        self.skippedLimits = skippedLimits
        self.freshness = freshness
        self.error = error
        self.lastSuccessAtMs = lastSuccessAtMs
        self.nextRefreshAtMs = nextRefreshAtMs
        self.rateLimitUntilMs = rateLimitUntilMs
        self.projectedAtMs = projectedAtMs
        self.hasUsageReport = hasUsageReport
    }
}

protocol CredentialStoreProtocol: Sendable {
    func save(credential: BridgeCredential, for accountRef: String) throws -> Int
    func load(for accountRef: String) throws -> StoredCredential?
    func delete(for accountRef: String) throws
    func damagedLoginFile(for accountRef: String) -> DamagedLoginFile?
}

extension AuthFileCredentialStore: CredentialStoreProtocol {}

/// The live duplex login session the bridge client returns: advisory events,
/// the final result, correlated prompt responses and cancellation that
/// reaps the helper process.
protocol BridgeLoginSession: Sendable {
    var events: AsyncStream<AuthEvent> { get }
    var result: Task<LoginResult, Never> { get }
    func sendPromptResponse(id: String, value: String)
    func cancel()
}

extension LoginSession: BridgeLoginSession {}

protocol BridgeServing: Sendable {
    /// `onRotation` receives a renewed credential before the answer arrives.
    func fetchUsage(
        _ request: UsageRequest,
        onRotation: @escaping @Sendable (BridgeCredential) async -> Void
    ) async -> UsageResponse
    func login(request: LoginRequest) -> BridgeLoginSession
}

extension BridgeClient: BridgeServing {
    func login(request: LoginRequest) -> BridgeLoginSession {
        let session: LoginSession = login(request: request)
        return session
    }
}

/// One duplex prompt the helper is waiting on.
struct ProviderLoginPrompt: Equatable, Sendable, Identifiable {
    let id: String
    let prompt: String
    let inputKind: AuthInputKind
    let sensitive: Bool
}

struct ProviderAuthenticationProgress: Equatable, Sendable {
    let method: AuthMethod
    let statusText: String
    let code: String?
    let verificationURL: String?
    let isActive: Bool
    let prompt: ProviderLoginPrompt?
}

/// One registration button projected from the manifest.
struct RegistrationAction: Equatable, Identifiable, Sendable {
    let method: ProviderRegistrationMethod
    let title: String
    let accessibilityID: String

    var id: String { accessibilityID }
}
