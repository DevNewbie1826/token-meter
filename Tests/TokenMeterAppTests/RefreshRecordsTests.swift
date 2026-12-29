import Foundation
import SwiftUI
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

/// P09 rule 7 and the card presentation rules: records are never removed at
/// startup, a damaged account file is visible once, and each card shows the
/// last success time and a refresh button.
@MainActor
final class RefreshRecordsTests: XCTestCase {
    private let t0: Int64 = 1_787_011_200_000

    private func makeModel(
        credentials: CredentialStoreProtocol = AppTestCredentialStore(),
        bridge: AppTestBridge = AppTestBridge(),
        metadata: ProviderManagementStore? = nil,
        clock: MutableAppTestClock? = nil
    ) -> TokenMeterViewModel {
        TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            providerManagementStore: metadata,
            clock: clock ?? MutableAppTestClock(nowMs: t0),
            jitter: FixedAppTestJitter(value: 0.5),
            openURL: { _ in }
        )
    }

    private func stubLogins(_ bridge: AppTestBridge) {
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 1,
                credential: .staticCredential(kind: .apiKey, secret: "minted-\(request.providerId)")
            ))
        }
    }

    // MARK: - D1: last success time on the card

    func testCardShowsLastSuccessTimeAndKeepsItAcrossFailures() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(recordsReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))

        let card = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(card.lastSuccessAtMs, t0)
        let stamp = "마지막 성공 \(model.clockText(t0))"
        let rendered = MenuPanelView(model: model, openManagement: {}, version: "1.0")
            .providerCard(card)
        XCTAssertTrue(renderedParts(of: rendered, as: String.self).contains(stamp))

        bridge.usageHandler = { _ in .failure(.upstream("HTTP 500")) }
        clock.advance(byMilliseconds: 900_000)
        await model.refreshDueAccounts()
        let failed = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(failed.error, .upstream("HTTP 500"))
        XCTAssertEqual(failed.lastSuccessAtMs, t0)
        let failedView = MenuPanelView(model: model, openManagement: {}, version: "1.0")
            .providerCard(failed)
        XCTAssertTrue(renderedParts(of: failedView, as: String.self).contains(stamp))

        bridge.usageHandler = { _ in .failure(.authRequired) }
        clock.advance(byMilliseconds: 10_000)
        await model.refreshDueAccounts()
        let refused = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(refused.rows, [])
        XCTAssertNil(model.displayedFreshness(for: refused), "nothing is shown as current after 401")
        XCTAssertEqual(refused.lastSuccessAtMs, t0)
    }

    // MARK: - D8 + D9: a refused login and a waiting time outlive the app

    func testARefusedLoginAndAWaitingTimeHoldAfterARestart() async throws {
        let cases: [(BridgeServiceError, Int64)] = [(.authRequired, .max), (.rateLimited(retryAfterMs: 3_600_000), 3_600_000)]
        for (error, waitMs) in cases {
            let directory = temporaryStoreDirectory()
            defer { try? FileManager.default.removeItem(at: directory) }
            let credentials = AppTestCredentialStore()
            let clock = MutableAppTestClock(nowMs: t0)
            let first = AppTestBridge()
            stubLogins(first)
            first.usageHandler = { _ in .failure(error) }
            let before = makeModel(
                credentials: credentials, bridge: first,
                metadata: try ProviderManagementStore(storageDirectory: directory), clock: clock)
            await before.register(
                providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
            XCTAssertEqual(first.usageRequests.count, 1)

            clock.advance(byMilliseconds: 60_000)
            let second = AppTestBridge()
            stubLogins(second)
            second.usageHandler = { request in .report(recordsReport(request)) }
            let after = makeModel(
                credentials: credentials, bridge: second,
                metadata: try ProviderManagementStore(storageDirectory: directory), clock: clock)
            for _ in 0..<200 where after.card(for: "github-copilot")?.error == nil {
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            await after.refresh(providerId: "github-copilot")
            XCTAssertEqual(second.usageRequests.count, 0, "\(error)")
            let card = try XCTUnwrap(after.card(for: "github-copilot"))
            if waitMs == .max {
                XCTAssertEqual(card.error, .authRequired)
                await after.register(
                    providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "new"),
                    replacingAccountRef: card.accountRef)
            } else {
                XCTAssertEqual(card.rateLimitUntilMs, t0 + waitMs)
                clock.advance(byMilliseconds: waitMs - 60_000)
                await after.refreshDueAccounts()
            }
            XCTAssertEqual(second.usageRequests.count, 1, "\(error)")
            XCTAssertNil(after.card(for: "github-copilot")?.error)
        }
    }

    func testAMissingPermissionIsAskedAgainAfterARestart() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let credentials = AppTestCredentialStore()
        for _ in 0..<2 {
            let bridge = AppTestBridge()
            stubLogins(bridge)
            bridge.usageHandler = { _ in .failure(.permissionDenied) }
            let model = makeModel(
                credentials: credentials, bridge: bridge,
                metadata: try ProviderManagementStore(storageDirectory: directory))
            if !model.isRegistered("opencode-go") {
                await model.register(
                    providerId: "opencode-go", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
            }
            for _ in 0..<200 where model.card(for: "opencode-go")?.error == nil {
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            XCTAssertEqual(model.card(for: "opencode-go")?.error, .permissionDenied)
            XCTAssertEqual(bridge.usageRequests.count, 1)
        }
    }

    func testAWaitingTimeHoldsAfterARestartAlsoWhenTheAccountWasRegisteredAgain() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let credentials = AppTestCredentialStore()
        let clock = MutableAppTestClock(nowMs: t0)
        let first = AppTestBridge()
        stubLogins(first)
        first.usageHandler = { _ in .failure(.rateLimited(retryAfterMs: 3_600_000)) }
        let before = makeModel(
            credentials: credentials, bridge: first,
            metadata: try ProviderManagementStore(storageDirectory: directory), clock: clock)
        await before.register(
            providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        let beforeRef = try XCTUnwrap(before.accountRef(for: "synthetic"))
        await before.register(
            providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "key"),
            replacingAccountRef: beforeRef)
        XCTAssertEqual(first.usageRequests.count, 1)

        let second = AppTestBridge()
        let after = makeModel(
            credentials: credentials, bridge: second,
            metadata: try ProviderManagementStore(storageDirectory: directory), clock: clock)
        for _ in 0..<200 where after.card(for: "synthetic")?.error == nil {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertEqual(after.card(for: "synthetic")?.rateLimitUntilMs, t0 + 3_600_000)
        XCTAssertEqual(second.usageRequests.count, 0)
    }

    func testAClockThatWasSetBackDoesNotMakeOldValuesFresh() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(recordsReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        clock.changeWallClock(byMilliseconds: -3_600_000)
        clock.advance(byMilliseconds: 960_000)
        let card = try XCTUnwrap(model.card(for: "github-copilot"))
        guard case .stale = model.displayedFreshness(for: card) else {
            return XCTFail("16 minutes old, but shown as fresh")
        }
    }

    // MARK: - D3: every card has a refresh button, Copilot included

    func testEveryCardHasARefreshButtonIncludingCopilot() {
        let model = makeModel()
        for provider in ProviderCatalog.locked.providers {
            let card = ProviderQuotaCard(
                provider: provider,
                accountRef: "account",
                accountName: provider.displayName,
                rows: [],
                freshness: nil,
                error: nil
            )
            let view = MenuPanelView(model: model, openManagement: {}).providerCard(card)
            XCTAssertTrue(
                renderedParts(of: view, as: String.self).contains("수동 새로고침"),
                "\(provider.id) card needs a refresh button"
            )
        }
    }

    // MARK: - Rule 7 + E7 (app side): damaged auth.json keeps other records

    func testDamagedAuthFileKeepsRecordsAndReregistrationBacksUpOriginal() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let recordsDirectory = directory.appendingPathComponent("ProviderAccounts")
        let authURL = directory.appendingPathComponent("auth.json")
        let metadata = try ProviderManagementStore(storageDirectory: recordsDirectory)
        let minimaxRef = "minimax-code:team"
        let syntheticRef = "synthetic:other"
        try metadata.upsert(account: AccountRecord(
            providerId: "minimax-code",
            accountRef: minimaxRef,
            displayName: "Team",
            credentialRevision: 1
        ))
        try metadata.upsert(account: AccountRecord(
            providerId: "synthetic",
            accountRef: syntheticRef,
            displayName: "Other",
            credentialRevision: 1
        ))
        let seeded = AuthFileCredentialStore(fileURL: authURL)
        _ = try seeded.save(
            credential: .staticCredential(kind: .apiKey, secret: "invented-minimax"),
            for: minimaxRef
        )
        _ = try seeded.save(
            credential: .staticCredential(kind: .apiKey, secret: "invented-synthetic"),
            for: syntheticRef
        )
        let damaged = Data("{not-json".utf8)
        try damaged.write(to: authURL)

        let credentials = AuthFileCredentialStore(fileURL: authURL)
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(recordsReport(request)) }
        let model = makeModel(
            credentials: credentials,
            bridge: bridge,
            metadata: try ProviderManagementStore(storageDirectory: recordsDirectory)
        )

        XCTAssertTrue(model.isRegistered("minimax-code"))
        XCTAssertTrue(model.isRegistered("synthetic"))
        XCTAssertEqual(model.card(for: "minimax-code")?.error, .dependency("로그인 파일을 못 읽었어요"))
        XCTAssertEqual(model.card(for: "synthetic")?.error, .dependency("로그인 파일을 못 읽었어요"))

        await model.register(
            providerId: "minimax-code",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "new-minimax-key"),
            replacingAccountRef: minimaxRef
        )

        let reloaded = try ProviderManagementStore(storageDirectory: recordsDirectory)
        XCTAssertEqual(try reloaded.accounts(forProvider: "minimax-code").count, 1)
        XCTAssertEqual(try reloaded.accounts(forProvider: "synthetic").count, 1)
        XCTAssertEqual(try Data(contentsOf: credentials.backupFileURL), damaged)
        // The new login has a place of its own, and the kept record names it.
        let newRef = try XCTUnwrap(reloaded.accounts(forProvider: "minimax-code").first?.accountRef)
        XCTAssertNotEqual(newRef, minimaxRef)
        XCTAssertNotNil(try credentials.load(for: newRef))
        XCTAssertNil(try credentials.load(for: minimaxRef))
        XCTAssertNil(try credentials.load(for: syntheticRef))
        XCTAssertEqual(model.card(for: "minimax-code")?.error, nil)
        XCTAssertEqual(model.card(for: "minimax-code")?.rows.count, 1)
        XCTAssertTrue(model.isRegistered("synthetic"))
        XCTAssertNotNil(model.card(for: "synthetic")?.error)

        // The next start still keeps the record whose login is missing.
        let restarted = makeModel(
            credentials: credentials,
            bridge: bridge,
            metadata: try ProviderManagementStore(storageDirectory: recordsDirectory)
        )
        XCTAssertTrue(restarted.isRegistered("synthetic"))
        XCTAssertEqual(restarted.card(for: "synthetic")?.error, .missingCredential)
        XCTAssertEqual(try reloaded.accounts(forProvider: "synthetic").count, 1)
    }

    // MARK: - E8 (app side): one damaged account file, healthy accounts shown

    func testOneDamagedAccountFileLeavesHealthyAccountsAndOneError() throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let seed = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let providerIDs = [
            "anthropic", "cursor", "github-copilot", "kimi-code",
            "minimax-code", "synthetic", "zai",
        ]
        for providerID in providerIDs {
            let ref = "\(providerID):account"
            try seed.upsert(account: AccountRecord(
                providerId: providerID,
                accountRef: ref,
                displayName: providerID,
                credentialRevision: 1
            ))
            try credentials.save(
                credential: .oauth(access: "invented-\(providerID)"),
                for: ref
            )
        }
        try Data("{broken".utf8).write(to: directory.appendingPathComponent("cursor.json"))

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(reloaded.loadErrors.count, 1)
        let model = makeModel(credentials: credentials, metadata: reloaded)

        XCTAssertEqual(model.managementError, UserFacingText.Management.unreadableAccountFiles(count: 1))
        XCTAssertEqual(model.cards.count, 6)
        XCTAssertTrue(model.isRegistered("anthropic"))
        XCTAssertFalse(model.isRegistered("cursor"))
    }
}

private func recordsReport(_ request: UsageRequest) -> UsageReport {
    testReport(for: request, limits: [
        QuotaLimit(
            limitId: "\(request.providerId):5h",
            productKind: .quota,
            unit: .percent,
            utilization: Utilization(fraction: 0.25),
            windowSeconds: 18_000
        ),
    ])
}
