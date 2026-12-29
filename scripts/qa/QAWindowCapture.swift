import AppKit
import Foundation

@discardableResult
func captureQAWindow(for pid: Int32, at path: String, state: String,
                     target: String? = nil, windowNumber: Int? = nil) async throws -> QACaptureReceipt {
    let done = LaunchEventBox()
    let requestID = UUID().uuidString
    let temporary = FileManager.default.temporaryDirectory
        .appendingPathComponent("TokenMeter-QA-\(pid)-settings")
        .appendingPathComponent("window-\(requestID).png").path
    let receiptPath = temporary + ".json"
    try FileManager.default.createDirectory(at: URL(fileURLWithPath: temporary).deletingLastPathComponent(),
        withIntermediateDirectories: true)
    let notifications = DistributedNotificationCenter.default()
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    let observer = notifications.addObserver(
        forName: Notification.Name("dev.herdr.token-meter.qa.capture-done"), object: nil, queue: queue
    ) { notification in
        guard notification.userInfo?["requestID"] as? String == requestID else { return }
        do {
            if let error = notification.userInfo?["error"] as? String {
                throw DriverFailure.captureFailed(error)
            }
            guard let json = notification.userInfo?["receipt"] as? String else {
                throw DriverFailure.captureFailed("missing capture identity")
            }
            let encoded = Data(json.utf8)
            let receipt = try JSONDecoder().decode(QACaptureReceipt.self, from: encoded)
            try receipt.validate(data: Data(contentsOf: URL(fileURLWithPath: temporary)),
                requestID: requestID, pid: pid, state: state, path: temporary, target: target)
            guard windowNumber == nil || receipt.parentWindowID == windowNumber else {
                throw DriverFailure.captureFailed("requested window identity mismatch")
            }
            try encoded.write(to: URL(fileURLWithPath: receiptPath), options: .atomic)
            done.resolve(.success(pid))
        } catch { done.resolve(.failure(error)) }
    }
    defer { notifications.removeObserver(observer) }
    for output in [path, path + ".json"] where FileManager.default.fileExists(atPath: output) {
        try FileManager.default.removeItem(atPath: output)
    }
    var request: [String: Any] = ["path": temporary, "targetPID": pid,
        "requestID": requestID, "state": state]
    request["target"] = target
    request["windowNumber"] = windowNumber
    notifications.postNotificationName(Notification.Name("dev.herdr.token-meter.qa.capture-window"),
        object: nil, userInfo: request, deliverImmediately: true)
    _ = try await done.wait(timeout: 10, label: "native hosted window capture")
    try verifyScreenshot(at: temporary)
    let receipt = try JSONDecoder().decode(QACaptureReceipt.self,
        from: Data(contentsOf: URL(fileURLWithPath: receiptPath)))
    try FileManager.default.moveItem(atPath: temporary, toPath: path)
    try FileManager.default.moveItem(atPath: receiptPath, toPath: path + ".json")
    print("CAPTURE: native hosted NSWindow pid=\(pid) request=\(requestID) state=\(state) target=\(receipt.target) window=\(receipt.windowID) sha256=\(receipt.sha256) path=\(path)")
    return receipt
}
