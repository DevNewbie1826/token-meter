import Foundation
import XCTest
@testable import TokenMeterCore

final class BridgeClientIntegrationTests: XCTestCase {
    func testTransportDiagnosticsRedactRequestCredential() async throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let helper = directory.appendingPathComponent("usage-helper")
        try """
            #!/bin/sh
            cat > /dev/null
            printf '%s' 'helper echoed usage-unit-secret' >&2
            exit 3
            """.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o755))],
            ofItemAtPath: helper.path
        )
        let client = BridgeClient(
            executableURL: helper,
            clock: ManualClock(nowMs: testNowMs)
        )
        let request = UsageRequest(
            requestId: testRequestId,
            operation: .fetchUsage,
            providerId: "synthetic",
            connectorId: "synthetic",
            accountRef: testAccountRef,
            requestedAtMs: testNowMs,
            deadlineAtMs: testNowMs + 10_000,
            credential: .staticCredential(
                kind: .apiKey,
                secret: "usage-unit-secret"
            )
        )

        let response = await client.fetchUsage(request)
        XCTAssertEqual(
            response,
            .failure(.transport("bridge helper produced no output: helper echoed [redacted]"))
        )
    }

    func testCompiledBridgeFixtureDecodesThroughSwiftClient() async throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let executable = root.appendingPathComponent(
            "bridge/build/token-meter-bridge"
        )
        let fixture = root.appendingPathComponent("bridge/fixtures/quota.json")
        XCTAssertTrue(
            FileManager.default.isExecutableFile(atPath: executable.path),
            "build the compiled bridge before running Swift integration tests"
        )

        let clock = ManualClock(nowMs: testNowMs)
        let client = BridgeClient(
            executableURL: executable,
            arguments: [
                "usage",
                "--stdin",
                "--fixture",
                fixture.path,
            ],
            clock: clock
        )
        let request = UsageRequest(
            requestId: testRequestId,
            operation: .fetchUsage,
            providerId: "fixture",
            connectorId: "fixture",
            accountRef: testAccountRef,
            requestedAtMs: testNowMs,
            deadlineAtMs: testNowMs + 30_000,
            credential: .staticCredential(kind: .bearer, secret: "demo")
        )

        guard case let .report(report) = await client.fetchUsage(request) else {
            return XCTFail("expected compiled bridge report")
        }
        XCTAssertEqual(report.providerId, "fixture")
        XCTAssertEqual(report.connectorId, "fixture")
        XCTAssertEqual(report.limits.count, 7)
        XCTAssertEqual(report.limits.first?.limitId, "premium-requests-5h")
        XCTAssertEqual(report.limits.last?.unit, .unknown)
    }
}


extension BridgeClientIntegrationTests {
    func testMalformedReportRotationPersistsThroughProcessAndStore() async throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let original = BridgeCredential.oauth(access: "synthetic-old-access", refresh: "synthetic-old-refresh")
        let rotation = BridgeCredential.oauth(access: "synthetic-new-access", refresh: "synthetic-new-refresh")
        let file = directory.appendingPathComponent("auth.json")
        let store = AuthFileCredentialStore(fileURL: file)
        XCTAssertEqual(try store.save(credential: original, for: testAccountRef), 1)
        let payload = try rawUsageResponseData(windows: [[
            "id": "a", "unit": "synthetic-old-access synthetic-new-access synthetic-new-refresh",
            "used": 1, "severity": "unknown",
        ]], rotation: rotation)
        let responseFile = directory.appendingPathComponent("response.json")
        try payload.write(to: responseFile)
        let helper = directory.appendingPathComponent("usage-helper")
        try """
            #!/bin/sh
            test "$1" = usage && test "$2" = --stdin || exit 2
            cat > /dev/null
            cat '\(responseFile.path)'
            """.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let request = UsageRequest(
            requestId: testRequestId, operation: .fetchUsage, providerId: "fixture", connectorId: "fixture",
            accountRef: testAccountRef, requestedAtMs: testNowMs, deadlineAtMs: testNowMs + 10_000,
            credential: original
        )
        let response = await BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs)).fetchUsage(request)
        guard case .failure(let error) = response else { return XCTFail("malformed report accepted") }
        XCTAssertEqual(error.wireCode, "malformedPayload")
        XCTAssertTrue(error.refreshedCredential == rotation, "validated rotation was lost")
        XCTAssertTrue(error.wireMessage?.contains("[redacted]") == true)
        for secret in original.redactionSecrets + rotation.redactionSecrets {
            XCTAssertFalse(error.wireMessage?.contains(secret) == true, "diagnostic leaked a known secret")
        }
        guard let refreshed = error.refreshedCredential else { return }
        XCTAssertEqual(try store.save(credential: refreshed, for: testAccountRef), 2)
        let reloaded = try AuthFileCredentialStore(fileURL: file).load(for: testAccountRef)
        XCTAssertTrue(reloaded?.credential == rotation, "persisted rotation did not survive a new store instance")
        XCTAssertEqual(reloaded?.revision, 2)
        let permissions = try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? NSNumber
        XCTAssertEqual(permissions?.intValue, 0o600)
    }
}


extension BridgeClientIntegrationTests {
    func testMismatchedEnvelopeIdentitiesNeverReturnRotationThroughProcess() async throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let rotation = BridgeCredential.oauth(access: "synthetic-rotation")
        let responseFile = directory.appendingPathComponent("response.json")
        let helper = directory.appendingPathComponent("usage-helper")
        try """
            #!/bin/sh
            cat > /dev/null
            cat '\(responseFile.path)'
            """.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let client = BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs))
        let request = UsageRequest(
            requestId: testRequestId, operation: .fetchUsage, providerId: "fixture", connectorId: "fixture",
            accountRef: testAccountRef, requestedAtMs: testNowMs, deadlineAtMs: testNowMs + 10_000,
            credential: BridgeCredential.none
        )
        for key in ["providerId", "connectorId", "accountRef"] {
            // A valid report must also reject the mismatch before returning a rotation.
            let data = try rawUsageResponseData(windows: [[
                "id": "a", "unit": "requests", "used": 1, "severity": "unknown",
            ]], overrides: [key: "different"], rotation: rotation)
            try data.write(to: responseFile)
            let response = await client.fetchUsage(request)
            XCTAssertTrue(response.refreshedCredential == nil, "mismatched identity authorized rotation")
            guard case .failure(let error) = response else { XCTFail("mismatched identity accepted"); continue }
            XCTAssertEqual(error.wireCode, "invalidProtocol")
        }
    }
}


extension BridgeClientIntegrationTests {
    func testCompiledBridgeRemainingCreditsFixturePreservesRawAmounts() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let executable = root.appendingPathComponent("bridge/build/token-meter-bridge")
        let fixture = root.appendingPathComponent("bridge/fixtures/remaining-credits.json")
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: executable.path))
        let client = BridgeClient(
            executableURL: executable,
            arguments: ["usage", "--stdin", "--fixture", fixture.path],
            clock: ManualClock(nowMs: testNowMs)
        )
        let request = UsageRequest(
            requestId: testRequestId, operation: .fetchUsage, providerId: "fixture", connectorId: "fixture",
            accountRef: testAccountRef, requestedAtMs: testNowMs, deadlineAtMs: testNowMs + 30_000,
            credential: BridgeCredential.none
        )
        guard case .report(let report) = await client.fetchUsage(request) else {
            return XCTFail("expected compiled credits/remaining report")
        }
        XCTAssertEqual(report.schemaVersion, "1.3.0")
        XCTAssertEqual(report.limits.map(\.unit), [.credits, .credits, .credits])
        XCTAssertEqual(report.limits.map(\.utilization.remaining), [250, 125, 0])
        XCTAssertEqual(report.limits.map(\.utilization.remainingFraction), [nil, 0.125, 0])
        XCTAssertEqual(report.limits.map(\.utilization.fraction), [nil, 0.875, 1])
        XCTAssertEqual(report.limits.map(\.utilization.used), [nil, nil, nil])
        XCTAssertEqual(report.limits.map(\.utilization.limit), [nil, 1000, nil])
        XCTAssertEqual(QuotaProjector().rows(for: report, nowMs: testNowMs).map(\.severity),
                       [.unknown, .warning, .exhausted])
    }
}

extension BridgeClientIntegrationTests {
    func testDecoderBoundarySubprocessRejectionsPreserveStorageAndMatchedControlRotates() async throws {
        let directory = makeTempDirectory()
        defer {
            do { try FileManager.default.removeItem(at: directory) }
            catch { XCTFail("failed to clean decoder boundary process fixtures") }
        }
        let original = BridgeCredential.oauth(access: UUID().uuidString, refresh: UUID().uuidString)
        let rotation = BridgeCredential.oauth(access: UUID().uuidString, refresh: UUID().uuidString)
        let responseFile = directory.appendingPathComponent("response.json")
        let inputFile = directory.appendingPathComponent("stdin.json")
        let helper = directory.appendingPathComponent("usage-helper")
        try """
            #!/bin/sh
            test "$#" = 2 && test "$1" = usage && test "$2" = --stdin || exit 2
            cat > '\(inputFile.path)' || exit 3
            cat '\(responseFile.path)'
            """.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let client = BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs))
        let request = UsageRequest(
            requestId: testRequestId, operation: .fetchUsage, providerId: "fixture", connectorId: "fixture",
            accountRef: testAccountRef, requestedAtMs: testNowMs, deadlineAtMs: testNowMs + 10_000,
            credential: original
        )
        var cases = try decoderBoundaryRejections(rotation: rotation)
        cases.append(("matched-control", try usageErrorData(
            code: "upstreamError",
            message: (original.redactionSecrets + rotation.redactionSecrets).joined(separator: " "),
            refreshedCredential: rotation
        ), "upstreamError"))
        for (index, scenario) in cases.enumerated() {
            let (name, data, code) = scenario
            let matched = name == "matched-control"
            let file = directory.appendingPathComponent("auth-\(index).json")
            let store = AuthFileCredentialStore(fileURL: file)
            XCTAssertEqual(try store.save(credential: original, for: testAccountRef), 1)
            let before = try Data(contentsOf: file)
            try data.write(to: responseFile)

            // Actual stdin -> child stdout -> strict decoder; return awaits child exit/EOF.
            let response = await client.fetchUsage(request)
            assertBoundaryFailure({ response }, code: code,
                                  secrets: original.redactionSecrets + rotation.redactionSecrets,
                                  rotation: matched ? rotation : nil, scenario: name)
            let sent = try jsonObject(from: Data(contentsOf: inputFile))
            XCTAssertEqual(sent["requestId"] as? String, testRequestId)
            let sentCredential = try JSONDecoder().decode(
                BridgeCredential.self, from: JSONSerialization.data(withJSONObject: XCTUnwrap(sent["credential"]))
            )
            XCTAssertTrue(sentCredential == original, "stdin credential transport")

            // Mirror the app's persist-before-error consumer using real durable storage.
            if let refreshed = response.refreshedCredential {
                _ = try store.save(credential: refreshed, for: testAccountRef)
            }
            let reloaded = try AuthFileCredentialStore(fileURL: file).load(for: testAccountRef)
            XCTAssertEqual(reloaded?.revision, matched ? 2 : 1, name)
            XCTAssertTrue(reloaded?.credential == (matched ? rotation : original), "stored credential: \(name)")
            if !matched {
                XCTAssertTrue(try Data(contentsOf: file) == before, "rejected envelope changed storage: \(name)")
            }
            let permissions = try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? NSNumber
            XCTAssertEqual(permissions?.intValue, 0o600)
        }
    }

    func testTypedErrorPayloadSubprocessRejectionsPreserveStorageAndValidControlsRotate() async throws {
        let directory = makeTempDirectory()
        defer {
            do {
                try FileManager.default.removeItem(at: directory)
                print("typed-error-process cleanup=removed")
            }
            catch { XCTFail("failed to clean typed-error process fixtures") }
        }
        let original = BridgeCredential.oauth(access: UUID().uuidString, refresh: UUID().uuidString)
        let rotation = BridgeCredential.oauth(access: UUID().uuidString, refresh: UUID().uuidString)
        let secrets = original.redactionSecrets + rotation.redactionSecrets
        let responseFile = directory.appendingPathComponent("response.json")
        let inputFile = directory.appendingPathComponent("stdin.json")
        let helper = directory.appendingPathComponent("usage-helper")
        try """
            #!/bin/sh
            test "$#" = 2 && test "$1" = usage && test "$2" = --stdin || exit 2
            cat > '\(inputFile.path)' || exit 3
            cat '\(responseFile.path)' || exit 4
            exit 1
            """.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let client = BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs))
        let request = UsageRequest(
            requestId: testRequestId, operation: .fetchUsage, providerId: "fixture", connectorId: "fixture",
            accountRef: testAccountRef, requestedAtMs: testNowMs, deadlineAtMs: testNowMs + 10_000,
            credential: original
        )
        var cases = try invalidTypedErrorPayloads(message: secrets.joined(separator: " ")).map {
            (name: $0.name, payload: $0.payload, code: $0.code, valid: false, retry: nil as Int?)
        }
        cases += validTypedErrorPayloads().map { ($0.name, $0.payload, $0.code, true, $0.retry) }
        for (index, scenario) in cases.enumerated() {
            let file = directory.appendingPathComponent("auth-\(index).json")
            let store = AuthFileCredentialStore(fileURL: file)
            XCTAssertEqual(try store.save(credential: original, for: testAccountRef), 1)
            let before = try Data(contentsOf: file)
            try rawTypedErrorResponseData(scenario.payload, rotation: rotation).write(to: responseFile)

            // Real process exit + pipe EOF, not a delay or mocked decoder/store.
            let response = await client.fetchUsage(request)
            assertBoundaryFailure({ response }, code: scenario.code, secrets: secrets,
                                  rotation: scenario.valid ? rotation : nil, scenario: scenario.name)
            if scenario.valid, scenario.code == "rateLimited", case .failure(let error) = response {
                XCTAssertEqual(error.underlyingError, .rateLimited(retryAfterMs: scenario.retry), scenario.name)
            }
            let sent = try jsonObject(from: Data(contentsOf: inputFile))
            XCTAssertEqual(sent["requestId"] as? String, testRequestId)
            let sentCredential = try JSONDecoder().decode(
                BridgeCredential.self, from: JSONSerialization.data(withJSONObject: XCTUnwrap(sent["credential"]))
            )
            XCTAssertTrue(sentCredential == original, "stdin credential transport")
            if let refreshed = response.refreshedCredential {
                _ = try store.save(credential: refreshed, for: testAccountRef)
            }
            let reloaded = try AuthFileCredentialStore(fileURL: file).load(for: testAccountRef)
            XCTAssertEqual(reloaded?.revision, scenario.valid ? 2 : 1, scenario.name)
            XCTAssertTrue(reloaded?.credential == (scenario.valid ? rotation : original), "stored credential: \(scenario.name)")
            let unchanged = try Data(contentsOf: file) == before
            if !scenario.valid {
                XCTAssertTrue(unchanged, "invalid payload changed storage: \(scenario.name)")
            }
            let permissions = try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? NSNumber
            XCTAssertEqual(permissions?.intValue, 0o600)
            if case .failure(let error) = response {
                print("typed-error-process \(scenario.name) code=\(error.wireCode) rotation=\(response.refreshedCredential != nil) revision=\(reloaded?.revision ?? -1) unchanged=\(unchanged) mode0600=\(permissions?.intValue == 0o600)")
            }
        }
    }
}

extension BridgeClientIntegrationTests {
    /// The helper renews the token, then hangs and ignores the polite stop.
    /// Many at once: the forced end must not come late.
    func testRenewedTokenIsStoredWhenTheHelperHangsUntilItIsKilled() async throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let renewed = BridgeCredential.oauth(access: "new-access", refresh: "new-refresh")
        let store = AuthFileCredentialStore(fileURL: directory.appendingPathComponent("auth.json"))
        let started = ContinuousClock.now

        try await withThrowingTaskGroup(of: Void.self) { group in
            for round in 0..<20 {
                let account = "account-\(round)"
                let pidFile = directory.appendingPathComponent("pid-\(round)")
                let helper = try hangingHelper(
                    in: directory, name: "helper-\(round)", pidFile: pidFile,
                    accountRef: account, credential: renewed
                )
                _ = try store.save(credential: .oauth(access: "old", refresh: "old"), for: account)
                group.addTask {
                    let client = BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs))
                    let response = await client.fetchUsage(hangingRequest(accountRef: account)) {
                        _ = try? store.save(credential: $0, for: account)
                    }
                    XCTAssertEqual(
                        response, .failure(.credentialUpdated(renewed, underlying: .timeout)), account)
                    XCTAssertTrue(try store.load(for: account)?.credential == renewed, account)
                    let pid = try XCTUnwrap(pid_t(String(contentsOf: pidFile, encoding: .utf8)))
                    XCTAssertEqual(kill(pid, 0), -1, "helper still runs: \(account)")
                }
            }
            try await group.waitForAll()
        }
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(20))
    }

    func testACancelledFetchEndsItsHelperAndKeepsTheRenewedToken() async throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let renewed = BridgeCredential.oauth(access: "new-access", refresh: "new-refresh")
        let pidFile = directory.appendingPathComponent("pid")
        let helper = try hangingHelper(
            in: directory, name: "helper", pidFile: pidFile, accountRef: "mine", credential: renewed)
        let client = BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs))
        let request = UsageRequest(
            requestId: testRequestId, operation: .fetchUsage, providerId: "fixture",
            connectorId: "fixture", accountRef: "mine", requestedAtMs: testNowMs,
            deadlineAtMs: testNowMs + 30_000, credential: .oauth(access: "old", refresh: "old")
        )
        let arrived = expectation(description: "token arrived")
        let started = ContinuousClock.now

        let fetch = Task { await client.fetchUsage(request) { _ in arrived.fulfill() } }
        await fulfillment(of: [arrived], timeout: 10)
        fetch.cancel()
        let response = await fetch.value

        XCTAssertTrue(response.refreshedCredential == renewed)
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(15))
        let pid = try XCTUnwrap(pid_t(String(contentsOf: pidFile, encoding: .utf8)))
        XCTAssertEqual(kill(pid, 0), -1, "helper still runs")
    }

    func testACancelledFetchWaitsForASlowRenewalAndKeepsTheNewToken() async throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let renewed = BridgeCredential.oauth(access: "new-access", refresh: "new-refresh")
        let noticeFile = directory.appendingPathComponent("notice.json")
        try tokenLine(accountRef: "mine", credential: renewed).write(to: noticeFile)
        let readyFile = directory.appendingPathComponent("exchanging")
        let pidFile = directory.appendingPathComponent("pid")
        let helper = directory.appendingPathComponent("slow-renewal-helper")
        try """
            #!/bin/sh
            cat > /dev/null
            printf '%s' $$ > '\(pidFile.path)'
            notice='\(noticeFile.path)'
            trap 'sleep 5; cat "$notice"; exit 143' TERM
            printf 'ready' > '\(readyFile.path)'
            while true; do sleep 0.1; done
            """.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let client = BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs))
        let request = UsageRequest(
            requestId: testRequestId, operation: .fetchUsage, providerId: "fixture",
            connectorId: "fixture", accountRef: "mine", requestedAtMs: testNowMs,
            deadlineAtMs: testNowMs + 30_000, credential: .oauth(access: "old", refresh: "old")
        )
        let stored = BridgeCredentialBox()
        let started = ContinuousClock.now
        let fetch = Task {
            await client.fetchUsage(request) { credential in stored.set(credential) }
        }

        let readyDeadline = ContinuousClock.now + .seconds(5)
        while !FileManager.default.fileExists(atPath: readyFile.path) && ContinuousClock.now < readyDeadline {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: readyFile.path), "helper never entered the exchange")
        fetch.cancel()
        let response = await fetch.value

        XCTAssertTrue(
            response.refreshedCredential == renewed,
            "cancelled fetch lost the renewed login when its exchange outlasted the four-second grace"
        )
        XCTAssertTrue(stored.get() == renewed, "onRotation never stored the renewed login")
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(15))
        let pid = try XCTUnwrap(pid_t(String(contentsOf: pidFile, encoding: .utf8)))
        XCTAssertEqual(kill(pid, 0), -1, "helper still runs")
    }

    func testACancelledFetchWithNoRenewalStillEndsItsHangingHelperByTheDeadline() async throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let readyFile = directory.appendingPathComponent("ready")
        let pidFile = directory.appendingPathComponent("pid")
        let helper = directory.appendingPathComponent("hanging-helper")
        try """
            #!/bin/sh
            trap '' TERM
            cat > /dev/null
            printf '%s' $$ > '\(pidFile.path)'
            printf 'ready' > '\(readyFile.path)'
            exec sleep 60
            """.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let client = BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs))
        let request = UsageRequest(
            requestId: testRequestId, operation: .fetchUsage, providerId: "fixture",
            connectorId: "fixture", accountRef: "mine", requestedAtMs: testNowMs,
            deadlineAtMs: testNowMs + 300, credential: .oauth(access: "old", refresh: "old")
        )
        let started = ContinuousClock.now
        let fetch = Task {
            await client.fetchUsage(request) { _ in XCTFail("no renewal expected") }
        }

        let readyDeadline = ContinuousClock.now + .seconds(5)
        while !FileManager.default.fileExists(atPath: readyFile.path) && ContinuousClock.now < readyDeadline {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: readyFile.path), "helper never started")
        fetch.cancel()
        let response = await fetch.value

        XCTAssertEqual(response, .failure(.timeout))
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(10))
        let pid = try XCTUnwrap(pid_t(String(contentsOf: pidFile, encoding: .utf8)))
        XCTAssertEqual(kill(pid, 0), -1, "helper still runs")
    }

    func testARenewedTokenOfAnotherAccountIsNotAccepted() async throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let helper = try hangingHelper(
            in: directory, name: "helper", pidFile: directory.appendingPathComponent("pid"),
            accountRef: "somebody-else", credential: .oauth(access: "foreign", refresh: "foreign")
        )
        let client = BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs))

        let response = await client.fetchUsage(hangingRequest(accountRef: "mine")) { _ in
            XCTFail("accepted a credential of another account")
        }

        XCTAssertNil(response.refreshedCredential)
    }

    func testTheSizeLimitIsForTheAnswerWithoutTheTokenLine() async throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let renewed = BridgeCredential.oauth(access: "new-access", refresh: "new-refresh")
        let output = directory.appendingPathComponent("output")
        let helper = directory.appendingPathComponent("helper")
        try """
            #!/bin/sh
            cat > /dev/null
            exec cat '\(output.path)'
            """.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let client = BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs))
        let request = UsageRequest(
            requestId: testRequestId, operation: .fetchUsage, providerId: "fixture",
            connectorId: "fixture", accountRef: testAccountRef, requestedAtMs: testNowMs,
            deadlineAtMs: testNowMs + 10_000, credential: .oauth(access: "old", refresh: "old")
        )
        let answer = try usageErrorData(code: "noData")
        let limit = UsageResponseDecoder.maximumResponseBytes

        for (size, code) in [(limit, "noData"), (limit + 1, "invalidProtocol")] {
            let padding = Data(repeating: 0x20, count: size - answer.count)
            try (tokenLine(accountRef: testAccountRef, credential: renewed) + answer + padding)
                .write(to: output)

            let response = await client.fetchUsage(request)

            guard case .failure(let error) = response else {
                XCTFail("expected a failure for \(size) bytes")
                continue
            }
            XCTAssertEqual(error.wireCode, code, "\(size) bytes")
            XCTAssertTrue(error.refreshedCredential == renewed, "\(size) bytes")
        }
    }

    /// The helper writes 512 MiB, not without end, so the test is harmless.
    func testAHelperThatWritesFarTooMuchDoesNotFillTheMemory() async throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let helper = directory.appendingPathComponent("helper")
        let client = BridgeClient(executableURL: helper, clock: ManualClock(nowMs: testNowMs))
        let before = peakMemoryBytes()

        // With and without a line break before the zeros.
        for start in ["echo", ":"] {
            try """
                #!/bin/sh
                cat > /dev/null
                \(start)
                head -c 536870912 /dev/zero
                exec sleep 60
                """.write(to: helper, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)

            let response = await client.fetchUsage(hangingRequest(accountRef: "mine"))

            guard case .failure(let error) = response else { return XCTFail("expected a failure") }
            XCTAssertEqual(error.wireCode, "invalidProtocol", start)
        }
        XCTAssertLessThan(peakMemoryBytes() - before, 100 * 1024 * 1024)
    }

    private func peakMemoryBytes() -> Int {
        var usage = rusage()
        getrusage(RUSAGE_SELF, &usage)
        return usage.ru_maxrss
    }

    /// The line a helper writes as soon as it renewed the token.
    private func tokenLine(accountRef: String, credential: BridgeCredential) throws -> Data {
        let notice: [String: Any] = [
            "schemaVersion": "1.3.0", "requestId": testRequestId, "providerId": "fixture",
            "connectorId": "fixture", "accountRef": accountRef, "status": "rotated",
            "completedAtMs": testNowMs,
            "refreshedCredential": try JSONSerialization.jsonObject(
                with: JSONEncoder().encode(credential)),
        ]
        return try JSONSerialization.data(withJSONObject: notice) + Data([0x0A])
    }

    private func hangingHelper(
        in directory: URL, name: String, pidFile: URL,
        accountRef: String, credential: BridgeCredential
    ) throws -> URL {
        let noticeFile = directory.appendingPathComponent("\(name).json")
        try tokenLine(accountRef: accountRef, credential: credential).write(to: noticeFile)
        let helper = directory.appendingPathComponent(name)
        try """
            #!/bin/sh
            trap '' TERM
            cat > /dev/null
            printf '%s' $$ > '\(pidFile.path)'
            cat '\(noticeFile.path)'
            exec sleep 60
            """.write(to: helper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        return helper
    }
}

private func hangingRequest(accountRef: String) -> UsageRequest {
    UsageRequest(
        requestId: testRequestId, operation: .fetchUsage, providerId: "fixture",
        connectorId: "fixture", accountRef: accountRef, requestedAtMs: testNowMs,
        deadlineAtMs: testNowMs + 1_000, credential: .oauth(access: "old", refresh: "old")
    )
}

private final class BridgeCredentialBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: BridgeCredential?

    func set(_ credential: BridgeCredential) {
        lock.lock()
        value = credential
        lock.unlock()
    }

    func get() -> BridgeCredential? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}
