import AppKit
import Foundation
import Network
import TokenMeterCore

/// Owns the one timer for the coordinator's next due moment, the sleep
/// boundary and the wake/network return events. It has no provider
/// knowledge and never fetches by itself.
@MainActor
final class RefreshAutomation {
    private let clock: WallClock
    private let monitorsNetwork: Bool
    private let onTick: @MainActor () -> Void
    private let onWake: @MainActor () -> Void
    private let onNetworkAvailable: @MainActor () -> Void
    private let onNetworkStatusChanged: @MainActor (Bool) -> Void
    private var started = false
    private var isSleeping = false
    private var lastPathSatisfied: Bool?
    private(set) var scheduledFireAtMs: Int64?
    private(set) var scheduledDelayMs: Int64?
    private(set) var scheduledToleranceMs: Int64?
    private nonisolated(unsafe) var timer: Timer?
    private nonisolated(unsafe) var sleepObserver: NSObjectProtocol?
    private nonisolated(unsafe) var wakeObserver: NSObjectProtocol?
    private nonisolated(unsafe) var pathMonitor: NWPathMonitor?

    /// Whether the driver was started (it may still have no timer due).
    var isRunning: Bool { started }
    var hasScheduledTimer: Bool { timer != nil }

    init(
        clock: WallClock = SystemWallClock(),
        monitorsNetwork: Bool = true,
        onTick: @escaping @MainActor () -> Void,
        onWake: @escaping @MainActor () -> Void,
        onNetworkAvailable: @escaping @MainActor () -> Void,
        onNetworkStatusChanged: @escaping @MainActor (Bool) -> Void = { _ in }
    ) {
        self.clock = clock
        self.monitorsNetwork = monitorsNetwork
        self.onTick = onTick
        self.onWake = onWake
        self.onNetworkAvailable = onNetworkAvailable
        self.onNetworkStatusChanged = onNetworkStatusChanged
    }

    deinit {
        timer?.invalidate()
        timer = nil
        if let sleepObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(sleepObserver)
        }
        if let wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver)
        }
        pathMonitor?.cancel()
    }

    /// Starts sleep/wake and network observation. Idempotent; the model
    /// schedules the first due time after this returns.
    func start() {
        guard !started else { return }
        started = true
        isSleeping = false
        lastPathSatisfied = nil
        let center = NSWorkspace.shared.notificationCenter
        sleepObserver = center.addObserver(
            forName: NSWorkspace.willSleepNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.handleWillSleep() }
        }
        wakeObserver = center.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.handleDidWake() }
        }
        if monitorsNetwork {
            let monitor = NWPathMonitor()
            pathMonitor = monitor
            monitor.pathUpdateHandler = { [weak self] path in
                let satisfied = path.status == .satisfied
                Task { @MainActor in self?.handlePath(satisfied: satisfied) }
            }
            monitor.start(queue: DispatchQueue(label: "TokenMeter.RefreshAutomation.path"))
        }
    }

    /// Removes the timer and every observer. Idempotent.
    func stop() {
        started = false
        isSleeping = false
        lastPathSatisfied = nil
        cancelTimer()
        scheduledFireAtMs = nil
        let center = NSWorkspace.shared.notificationCenter
        if let sleepObserver {
            center.removeObserver(sleepObserver)
            self.sleepObserver = nil
        }
        if let wakeObserver {
            center.removeObserver(wakeObserver)
            self.wakeObserver = nil
        }
        pathMonitor?.cancel()
        pathMonitor = nil
    }

    /// Installs the single timer for the next due moment, which is on the
    /// monotonic clock. A nil due time
    /// removes the timer; while the Mac sleeps nothing is scheduled.
    func schedule(nextDueAtMs: Int64?) {
        cancelTimer()
        scheduledFireAtMs = nil
        guard started, !isSleeping, let nextDueAtMs else { return }
        let delayMs = max(0, nextDueAtMs - clock.monotonicMs())
        let interval = max(TimeInterval(delayMs) / 1_000, 0.001)
        let tolerance = max(interval * 0.1, 0.001)
        let scheduled = Timer(timeInterval: interval, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.fire() }
        }
        scheduled.tolerance = tolerance
        RunLoop.main.add(scheduled, forMode: .common)
        timer = scheduled
        scheduledFireAtMs = nextDueAtMs
        scheduledDelayMs = delayMs
        scheduledToleranceMs = Int64((tolerance * 1_000).rounded())
    }

    func handleWillSleep() {
        guard started else { return }
        isSleeping = true
        cancelTimer()
        scheduledFireAtMs = nil
    }

    func handleDidWake() {
        guard started else { return }
        isSleeping = false
        lastPathSatisfied = false
        cancelTimer()
        scheduledFireAtMs = nil
        onWake()
    }

    /// Tracks path transitions while the driver is running. Every report
    /// tells the caller the current path state; a report delivered after
    /// `stop()` is ignored so a stopped refresh cannot publish or wake the
    /// UI. A path that becomes usable after the app saw it unusable (or
    /// after wake) is an event; the first callback on a fresh start and
    /// repeated satisfied paths are not.
    func handlePath(satisfied: Bool) {
        guard started else { return }
        onNetworkStatusChanged(satisfied)
        let wasSatisfied = lastPathSatisfied
        lastPathSatisfied = satisfied
        guard satisfied, wasSatisfied == false, !isSleeping else { return }
        onNetworkAvailable()
    }

    /// Test entry point mirroring NWPathMonitor reporting a usable path.
    func networkBecameAvailable() {
        handlePath(satisfied: true)
    }

    /// One scheduled tick. Timer callbacks route through here so every
    /// tick is the same event.
    func fire() {
        guard started, !isSleeping else { return }
        cancelTimer()
        scheduledFireAtMs = nil
        onTick()
    }

    private func cancelTimer() {
        timer?.invalidate()
        timer = nil
        scheduledDelayMs = nil
        scheduledToleranceMs = nil
    }
}
