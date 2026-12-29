import Foundation
import SwiftUI
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

/// Several accounts for one provider: separate cards, re-login in place,
/// per-account refresh and removal, and every stored account restored.
@MainActor
final class MultiAccountTests: XCTestCase {
    private let t0: Int64 = 1_787_011_200_000

    private func makeModel(
        credentials: AppTestCredentialStore = AppTestCredentialStore(),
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
            monitorsNetwork: false,
            openURL: { _ in }
        )
    }

    private func stubLogin(
        _ bridge: AppTestBridge,
        credential: BridgeCredential,
        accountLabel: String? = nil
    ) {
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 1,
                credential: credential,
                accountLabel: accountLabel
            ))
        }
    }

    func testSecondAccountForSameProviderGetsOwnCardNameAndCredential() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)

        stubLogin(bridge, credential: .oauth(access: "first-login"))
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "첫 계정")
        stubLogin(bridge, credential: .oauth(access: "second-login"))
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "둘째 계정")

        let cards = model.cards.filter { $0.provider.id == "openai-codex" }
        XCTAssertEqual(cards.count, 2)
        XCTAssertEqual(cards.map(\.accountName), ["첫 계정", "둘째 계정"])
        XCTAssertEqual(Set(cards.map(\.id)).count, 2)
        let refs = model.accountRefs(forProvider: "openai-codex")
        XCTAssertEqual(refs.count, 2)
        XCTAssertEqual(model.accountRef(for: "openai-codex"), refs[0])
        XCTAssertTrue(
            credentials.stored(for: refs[0])?.credential == .oauth(access: "first-login"),
            "first account keeps its own login"
        )
        XCTAssertTrue(
            credentials.stored(for: refs[1])?.credential == .oauth(access: "second-login"),
            "second account has its own login"
        )
        XCTAssertEqual(
            bridge.usageRequests.filter { $0.providerId == "openai-codex" }.map(\.accountRef),
            refs
        )

        let restoredBridge = AppTestBridge()
        restoredBridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let fetched = expectation(description: "both restored accounts fetch")
        fetched.expectedFulfillmentCount = 2
        restoredBridge.onUsage = { fetched.fulfill() }
        let restored = makeModel(
            credentials: credentials,
            bridge: restoredBridge,
            metadata: try ProviderManagementStore(storageDirectory: directory)
        )
        XCTAssertEqual(
            restored.cards.filter { $0.provider.id == "openai-codex" }.map(\.accountName),
            ["첫 계정", "둘째 계정"]
        )
        XCTAssertEqual(restored.accountRefs(forProvider: "openai-codex"), refs)
        XCTAssertTrue(restored.isRegistered("openai-codex"))
        await fulfillment(of: [fetched], timeout: 2)
        XCTAssertEqual(
            Set(restoredBridge.usageRequests.map(\.accountRef)),
            Set(refs)
        )
    }

    func testReloginKeepsPositionNameAndOtherAccount() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)

        stubLogin(bridge, credential: .oauth(access: "first-login"))
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "A")
        stubLogin(bridge, credential: .oauth(access: "second-login"))
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "B")
        let refs = model.accountRefs(forProvider: "openai-codex")
        XCTAssertEqual(refs.count, 2)
        let beforeA = credentials.stored(for: refs[0])?.credential

        stubLogin(bridge, credential: .oauth(access: "relogged-b"))
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "",
            replacingAccountRef: refs[1])

        let afterRefs = model.accountRefs(forProvider: "openai-codex")
        XCTAssertEqual(afterRefs.count, 2)
        XCTAssertEqual(afterRefs[0], refs[0])
        XCTAssertNotEqual(afterRefs[1], refs[1], "every new login has its own ref")
        XCTAssertEqual(
            model.accounts(forProvider: "openai-codex").map(\.accountLabel), ["A", "B"])
        XCTAssertTrue(
            credentials.stored(for: refs[0])?.credential == beforeA,
            "account A is untouched"
        )
        XCTAssertTrue(
            credentials.stored(for: afterRefs[1])?.credential == .oauth(access: "relogged-b"),
            "the new login is stored under its own ref"
        )
        XCTAssertNil(credentials.stored(for: refs[1]), "the replaced login is gone")
        let cards = model.cards.filter { $0.provider.id == "openai-codex" }
        XCTAssertEqual(cards.map(\.accountRef), afterRefs, "the replacement keeps the place")
        XCTAssertEqual(cards.map(\.accountName), ["A", "B"])
        let stored = try ProviderManagementStore(storageDirectory: directory)
            .accounts(forProvider: "openai-codex")
        XCTAssertEqual(stored.map(\.accountRef), afterRefs)
        XCTAssertEqual(stored.map(\.displayName), ["A", "B"])
        XCTAssertNil(stored[1].unusedRefs)

        stubLogin(bridge, credential: .oauth(access: "relogged-b-again"))
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "B 새 이름",
            replacingAccountRef: afterRefs[1])
        let finalRefs = model.accountRefs(forProvider: "openai-codex")
        XCTAssertEqual(finalRefs.count, 2)
        XCTAssertEqual(finalRefs[0], refs[0])
        XCTAssertNotEqual(finalRefs[1], afterRefs[1])
        XCTAssertEqual(
            model.accounts(forProvider: "openai-codex").map(\.accountLabel),
            ["A", "B 새 이름"]
        )
    }

    func testReloginTargetRemovedDuringLoginDoesNotResurrect() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)
        stubLogin(bridge, credential: .staticCredential(kind: .apiKey, secret: "first-key"))
        await model.register(
            providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "a"),
            accountLabel: "A")
        let targetRef = try XCTUnwrap(model.accountRef(for: "synthetic"))

        let started = expectation(description: "relogin started")
        let (gate, release) = AsyncStream<Void>.makeStream()
        bridge.loginOutcome = { request, _ in
            started.fulfill()
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
            return .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 2,
                credential: .staticCredential(kind: .apiKey, secret: "late-key")
            ))
        }
        let relogin = Task {
            await model.register(
                providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "b"),
                replacingAccountRef: targetRef)
        }
        await fulfillment(of: [started], timeout: 2)
        model.remove(providerId: "synthetic", accountRef: targetRef)
        release.yield(())
        let ok = await relogin.value

        XCTAssertFalse(ok)
        XCTAssertFalse(model.isRegistered("synthetic"))
        XCTAssertTrue(model.cards.isEmpty)
        XCTAssertTrue(credentials.storedRefs.isEmpty)
        XCTAssertTrue(
            try ProviderManagementStore(storageDirectory: directory)
                .accounts(forProvider: "synthetic").isEmpty
        )

        let loginsBefore = bridge.loginRequests.count
        let unknown = await model.register(
            providerId: "synthetic", method: .apiKey, inputs: LoginInputs(apiKey: "c"),
            replacingAccountRef: "missing-ref")
        XCTAssertFalse(unknown)
        XCTAssertEqual(bridge.loginRequests.count, loginsBefore)
        XCTAssertEqual(model.managementError, UserFacingText.Management.reloginAccountNotFound)
    }

    func testRefreshTargetsOnlyOneAccount() async throws {
        let bridge = AppTestBridge()
        let credentials = AppTestCredentialStore()
        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(credentials: credentials, bridge: bridge, clock: clock)
        stubLogin(bridge, credential: .oauth(access: "first-login"))
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "A")
        stubLogin(bridge, credential: .oauth(access: "second-login"))
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "B")
        let refs = model.accountRefs(forProvider: "openai-codex")
        XCTAssertEqual(refs.count, 2)

        bridge.usageHandler = { request in
            .report(multiAccountReport(
                request, fraction: request.accountRef == refs[1] ? 0.9 : 0.1))
        }
        clock.advance(byMilliseconds: 900_000)
        let requestsBefore = bridge.usageRequests.count

        await model.refresh(providerId: "openai-codex", accountRef: refs[1])

        XCTAssertEqual(bridge.usageRequests.count, requestsBefore + 1)
        XCTAssertEqual(bridge.usageRequests.last?.accountRef, refs[1])
        let first = try XCTUnwrap(
            model.card(for: "openai-codex", accountRef: refs[0]))
        let second = try XCTUnwrap(
            model.card(for: "openai-codex", accountRef: refs[1]))
        XCTAssertEqual(first.rows.first?.fraction, 0.25)
        XCTAssertEqual(second.rows.first?.fraction, 0.9)
        XCTAssertEqual(first.lastSuccessAtMs, t0)
        XCTAssertEqual(second.lastSuccessAtMs, t0 + 900_000)
    }

    func testRemovingOneAccountKeepsTheOtherAccountCardAndCredential() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)
        stubLogin(bridge, credential: .oauth(access: "first-login"))
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "A")
        stubLogin(bridge, credential: .oauth(access: "second-login"))
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "B")
        let refs = model.accountRefs(forProvider: "openai-codex")
        XCTAssertEqual(refs.count, 2)

        model.remove(providerId: "openai-codex", accountRef: refs[0])

        XCTAssertEqual(model.accountRefs(forProvider: "openai-codex"), [refs[1]])
        XCTAssertTrue(model.isRegistered("openai-codex"))
        XCTAssertEqual(
            model.cards.filter { $0.provider.id == "openai-codex" }.map(\.accountRef),
            [refs[1]]
        )
        XCTAssertNil(credentials.stored(for: refs[0]))
        XCTAssertNotNil(credentials.stored(for: refs[1]))
        let stored = try ProviderManagementStore(storageDirectory: directory)
            .accounts(forProvider: "openai-codex")
        XCTAssertEqual(stored.map(\.accountRef), [refs[1]])
        XCTAssertEqual(stored.first?.displayName, "B")
    }

    func testRestoreLoadsEveryStoredAccountInOrderAndFetchesEach() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        var refs: [String] = []
        for index in 0..<20 {
            let ref = "account-\(String(format: "%02d", 20 - index))"
            refs.append(ref)
            try metadata.upsert(account: AccountRecord(
                providerId: "openai-codex",
                accountRef: ref,
                displayName: "계정 \(index + 1)",
                credentialRevision: 1
            ))
            _ = try credentials.save(
                credential: .oauth(access: "invented-login-\(index)"), for: ref)
        }
        let bridge = AppTestBridge()
        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let fetched = expectation(description: "every restored account is fetched")
        fetched.expectedFulfillmentCount = 20
        bridge.onUsage = { fetched.fulfill() }

        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)

        XCTAssertEqual(model.accountRefs(forProvider: "openai-codex"), refs)
        XCTAssertEqual(
            model.cards.filter { $0.provider.id == "openai-codex" }.map(\.accountName),
            (0..<20).map { "계정 \($0 + 1)" }
        )
        await fulfillment(of: [fetched], timeout: 5)
        XCTAssertEqual(bridge.usageRequests.count, 20)
        XCTAssertEqual(Set(bridge.usageRequests.map(\.accountRef)), Set(refs))
    }

    func testAuthRequiredEndsSuspensionAfterReloginAndRequestReloginTargetsAccount() async throws {
        let bridge = AppTestBridge()
        let credentials = AppTestCredentialStore()
        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(credentials: credentials, bridge: bridge, clock: clock)
        stubLogin(bridge, credential: .staticCredential(kind: .apiKey, secret: "first-key"))
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        let oldRef = try XCTUnwrap(model.accountRef(for: "github-copilot"))

        bridge.usageHandler = { _ in .failure(.authRequired) }
        clock.advance(byMilliseconds: RefreshCoordinator.defaultRefreshIntervalMs)
        await model.refreshDueAccounts()
        let refused = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(refused.error, .authRequired)
        XCTAssertEqual(refused.rows, [], "old values are not shown as current")
        XCTAssertNil(refused.freshness)
        let requestsAfterRefusal = bridge.usageRequests.count

        clock.advance(byMilliseconds: 10 * RefreshCoordinator.defaultRefreshIntervalMs)
        await model.refreshDueAccounts()
        XCTAssertEqual(bridge.usageRequests.count, requestsAfterRefusal, "no automatic retry")

        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        stubLogin(bridge, credential: .staticCredential(kind: .apiKey, secret: "new-key"))
        let ok = await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "new"),
            replacingAccountRef: oldRef)
        XCTAssertTrue(ok)
        XCTAssertNil(model.card(for: "github-copilot")?.error)
        XCTAssertEqual(model.card(for: "github-copilot")?.rows.count, 1)
        let afterRelogin = bridge.usageRequests.count
        XCTAssertEqual(afterRelogin, requestsAfterRefusal + 1)

        clock.advance(byMilliseconds: RefreshCoordinator.defaultRefreshIntervalMs)
        await model.refreshDueAccounts()
        XCTAssertEqual(bridge.usageRequests.count, afterRelogin + 1, "automatic refresh resumes")

        let currentRef = try XCTUnwrap(model.accountRef(for: "github-copilot"))
        model.requestRelogin(providerId: "github-copilot", accountRef: currentRef)
        XCTAssertEqual(model.reloginRequest?.providerId, "github-copilot")
        XCTAssertEqual(model.reloginRequest?.accountRef, currentRef)
        if let id = model.reloginRequest?.id {
            model.consumeReloginRequest(id)
        }
        XCTAssertNil(model.reloginRequest)
        model.requestRelogin(providerId: "github-copilot", accountRef: "missing-ref")
        XCTAssertNil(model.reloginRequest)
    }

    func testReloginWithDifferentBridgeIdentityFollowsTheNewAccountLabel() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)

        stubLogin(
            bridge,
            credential: .oauth(access: "invented-alice-login"),
            accountLabel: "alice@example.test"
        )
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "업무용")
        let aliceRef = try XCTUnwrap(model.accountRef(for: "openai-codex"))
        XCTAssertEqual(model.accounts(forProvider: "openai-codex").map(\.accountLabel), ["업무용"])

        stubLogin(
            bridge,
            credential: .oauth(access: "invented-bob-login"),
            accountLabel: "bob@example.test"
        )
        let ok = await model.register(
            providerId: "openai-codex",
            method: .browser,
            accountLabel: "",
            replacingAccountRef: aliceRef
        )

        XCTAssertTrue(ok)
        let newRef = try XCTUnwrap(model.accountRef(for: "openai-codex"))
        XCTAssertNotEqual(newRef, aliceRef)
        XCTAssertEqual(
            model.accounts(forProvider: "openai-codex").map(\.accountLabel),
            ["bob@example.test"],
            "a relogin of a different account must not keep the old account's label"
        )
        XCTAssertEqual(model.card(for: "openai-codex")?.accountName, "bob@example.test")
        XCTAssertNil(credentials.stored(for: aliceRef))
        let stored = try ProviderManagementStore(storageDirectory: directory)
            .accounts(forProvider: "openai-codex")
        XCTAssertEqual(stored.map(\.accountRef), [newRef])
        XCTAssertEqual(stored.map(\.displayName), ["bob@example.test"])
        XCTAssertEqual(stored.first?.accountIdentity, "bob@example.test")
    }

    func testSameAccountReloginKeepsCustomLabelAndTypedLabelWins() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)

        stubLogin(
            bridge,
            credential: .oauth(access: "invented-alice-login"),
            accountLabel: "alice@example.test"
        )
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "업무용")
        stubLogin(
            bridge,
            credential: .oauth(access: "invented-bob-login"),
            accountLabel: "bob@example.test"
        )
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "개인용")
        let refs = model.accountRefs(forProvider: "openai-codex")
        XCTAssertEqual(refs.count, 2)

        stubLogin(
            bridge,
            credential: .oauth(access: "invented-bob-relogin"),
            accountLabel: "bob@example.test"
        )
        await model.register(
            providerId: "openai-codex",
            method: .browser,
            accountLabel: "",
            replacingAccountRef: refs[1]
        )
        let sameAccountRefs = model.accountRefs(forProvider: "openai-codex")
        XCTAssertEqual(sameAccountRefs[0], refs[0])
        XCTAssertNotEqual(sameAccountRefs[1], refs[1])
        XCTAssertEqual(
            model.accounts(forProvider: "openai-codex").map(\.accountLabel),
            ["업무용", "개인용"],
            "the same account keeps its own label and place"
        )

        stubLogin(
            bridge,
            credential: .oauth(access: "invented-carol-login"),
            accountLabel: "carol@example.test"
        )
        await model.register(
            providerId: "openai-codex",
            method: .browser,
            accountLabel: "출장용",
            replacingAccountRef: sameAccountRefs[1]
        )
        XCTAssertEqual(
            model.accounts(forProvider: "openai-codex").map(\.accountLabel),
            ["업무용", "출장용"],
            "a typed name is the person's choice even when the bridge reports another identity"
        )
        let stored = try ProviderManagementStore(storageDirectory: directory)
            .accounts(forProvider: "openai-codex")
        XCTAssertEqual(stored.map(\.displayName), ["업무용", "출장용"])
        XCTAssertEqual(
            stored.compactMap(\.accountIdentity),
            ["alice@example.test", "carol@example.test"]
        )
    }

    func testNewAccountLabelHonorsTypedNameBeforeBridgeLabelAndFallback() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)

        stubLogin(
            bridge,
            credential: .staticCredential(kind: .apiKey, secret: "invented-kimi-key"),
            accountLabel: "Kimi Code API key"
        )
        await model.register(
            providerId: "kimi-code",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "invented-typed-kimi-key"),
            accountLabel: "업무용"
        )
        XCTAssertEqual(
            model.accounts(forProvider: "kimi-code").map(\.accountLabel),
            ["업무용"],
            "the typed label wins over a bridge-provided label"
        )

        stubLogin(
            bridge,
            credential: .oauth(access: "invented-codex-login"),
            accountLabel: "dev@example.test"
        )
        await model.register(
            providerId: "openai-codex", method: .browser, accountLabel: "")
        XCTAssertEqual(
            model.accounts(forProvider: "openai-codex").map(\.accountLabel),
            ["dev@example.test"],
            "the bridge label fills a blank typed label"
        )

        stubLogin(bridge, credential: .oauth(access: "invented-anthropic-login"))
        await model.register(
            providerId: "anthropic", method: .browser, accountLabel: "   ")
        XCTAssertEqual(
            model.accounts(forProvider: "anthropic").map(\.accountLabel),
            ["Anthropic"],
            "the provider name is the last fallback"
        )

        let stored = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(
            try stored.accounts(forProvider: "kimi-code").map(\.displayName),
            ["업무용"]
        )
        XCTAssertEqual(
            try stored.accounts(forProvider: "openai-codex").map(\.displayName),
            ["dev@example.test"]
        )
        XCTAssertEqual(
            try stored.accounts(forProvider: "anthropic").map(\.displayName),
            ["Anthropic"]
        )
    }

    func testAuthRequiredCardShowsOneReloginButtonAndCleanCardShowsNone() async throws {
        let bridge = AppTestBridge()
        let credentials = AppTestCredentialStore()
        bridge.usageHandler = { request in .report(multiAccountReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(credentials: credentials, bridge: bridge, clock: clock)
        stubLogin(bridge, credential: .staticCredential(kind: .apiKey, secret: "first-key"))
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        let healthy = try XCTUnwrap(model.card(for: "github-copilot"))
        let healthyView = MenuPanelView(model: model, openManagement: {})
            .providerCard(healthy)
        XCTAssertFalse(
            renderedParts(of: healthyView, as: String.self).contains("다시 로그인"))

        bridge.usageHandler = { _ in .failure(.authRequired) }
        clock.advance(byMilliseconds: RefreshCoordinator.defaultRefreshIntervalMs)
        await model.refreshDueAccounts()
        let refused = try XCTUnwrap(model.card(for: "github-copilot"))
        let refusedView = MenuPanelView(model: model, openManagement: {})
            .providerCard(refused)
        let labels = renderedParts(of: refusedView, as: String.self)
        XCTAssertEqual(
            labels.filter { $0 == "다시 로그인" }.count, 1,
            "a refused login offers one relogin button"
        )
    }
}

private func multiAccountReport(_ request: UsageRequest, fraction: Double = 0.25) -> UsageReport {
    testReport(for: request, limits: [
        QuotaLimit(
            limitId: "\(request.providerId):5h",
            productKind: .quota,
            unit: .percent,
            utilization: Utilization(fraction: fraction),
            windowSeconds: 18_000
        ),
    ])
}
