import Combine
import Foundation
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

private final class SaveOnlyCredentialStore: CredentialStoreProtocol, @unchecked Sendable {
    func save(credential: BridgeCredential, for accountRef: String) throws -> Int {
        credential == .none ? 0 : 1
    }

    func load(for accountRef: String) throws -> StoredCredential? {
        throw NSError(domain: "SaveOnlyCredentialStore", code: 1)
    }

    func delete(for accountRef: String) throws {}
}

/// Every registration — API key included — must start a bridge LoginSession
/// with structured inputs, and only ever store the credential the bridge
/// returns. No UI path constructs or persists a credential locally.
@MainActor
final class BridgeRoutedRegistrationTests: XCTestCase {
    private func makeModel(
        credentials: CredentialStoreProtocol = AppTestCredentialStore(),
        bridge: AppTestBridge = AppTestBridge(),
        metadata: ProviderManagementStore? = nil
    ) -> TokenMeterViewModel {
        TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            providerManagementStore: metadata
        )
    }

    // MARK: - Method families

    func testAPIKeyFamilyRoutesThroughBridgeLoginAndStoresOnlyMintedCredential() async throws {
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 11,
                credential: .staticCredential(kind: .apiKey, secret: "bridge-minted-minimax")
            ))
        }
        let model = makeModel(credentials: credentials, bridge: bridge)

        await model.register(
            providerId: "minimax-code",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "user-typed-minimax-key"),
            accountLabel: "Team"
        )

        XCTAssertEqual(bridge.loginRequests.map(\.method), [.apiKey])
        XCTAssertEqual(bridge.loginRequests.map(\.providerId), ["minimax-code"])
        let input = try XCTUnwrap(bridge.loginRequests.first?.inputs)
        XCTAssertTrue(input.apiKey == "user-typed-minimax-key", "the typed key travels to the helper verbatim")

        let accountRef = try XCTUnwrap(model.accountRef(for: "minimax-code"))
        let stored = try XCTUnwrap(credentials.stored(for: accountRef))
        XCTAssertTrue(
            stored.credential == .staticCredential(kind: .apiKey, secret: "bridge-minted-minimax"),
            "stored credential is the bridge-minted one, never the typed key wrapped locally"
        )
        XCTAssertEqual(model.credentialRevision(for: "minimax-code"), stored.revision)
        XCTAssertEqual(bridge.usageRequests.count, 1, "registration completes with a real usage refresh")
        XCTAssertEqual(bridge.usageRequests.first?.providerId, "minimax-code")
    }

    func testInitialRefreshUsesMintedCredentialWithoutReloadingCredentialFile() async throws {
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 11,
                credential: .staticCredential(kind: .apiKey, secret: "bridge-minted-kimi")
            ))
        }
        bridge.usageHandler = { request in
            .report(testReport(
                for: request,
                limits: [
                    QuotaLimit(
                        limitId: "kimi:5h",
                        productKind: .quota,
                        unit: .unknown,
                        utilization: Utilization(fraction: 1),
                        windowSeconds: 18_000
                    ),
                ]
            ))
        }
        let model = TokenMeterViewModel(
            credentialStore: SaveOnlyCredentialStore(),
            bridge: bridge
        )

        await model.register(
            providerId: "kimi-code",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "typed-kimi-key")
        )

        XCTAssertEqual(
            bridge.usageRequests.count,
            1,
            "registration must refresh with the minted credential without a credential-file reload"
        )
        XCTAssertEqual(model.card(for: "kimi-code")?.rows.map(\.limitId), ["kimi:5h"])
        XCTAssertNil(model.card(for: "kimi-code")?.error)
    }

    func testBrowserFamilyRoutesThroughBridgeLoginAndOpensAuthorizationURL() async throws {
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.initialLoginEvents = { _ in
            [.openUrl(url: "https://login.example/authorize")]
        }
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 12,
                credential: .oauth(access: "bridge-minted-anthropic", refresh: "bridge-minted-refresh"),
                accountLabel: "Anthropic user"
            ))
        }
        var openedURLs: [URL] = []
        let model = TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            openURL: { openedURLs.append($0) }
        )

        await model.register(providerId: "anthropic", method: .browser)

        XCTAssertEqual(bridge.loginRequests.map(\.method), [.browser])
        XCTAssertEqual(openedURLs.map(\.absoluteString), ["https://login.example/authorize"])
        let accountRef = try XCTUnwrap(model.accountRef(for: "anthropic"))
        XCTAssertTrue(
            credentials.stored(for: accountRef)?.credential
                == .oauth(access: "bridge-minted-anthropic", refresh: "bridge-minted-refresh"),
            "browser credential minted by the bridge is stored verbatim"
        )
        XCTAssertEqual(bridge.usageRequests.count, 1)
    }

    func testDeviceFamilySurfacesCodeAndVerificationURL() async throws {
        let bridge = AppTestBridge()
        bridge.initialLoginEvents = { _ in
            [
                .openUrl(url: "https://device.example/verify?user_code=ABCD-EFGH"),
                .code(code: "ABCD-EFGH", verificationUrl: "https://device.example/verify"),
                .waiting(detail: "승인을 기다리는 중", step: "deviceAuthorization"),
            ]
        }
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 13,
                credential: .oauth(access: "bridge-minted-kimi")
            ))
        }
        var openedURLs: [URL] = []
        let model = TokenMeterViewModel(
            credentialStore: AppTestCredentialStore(),
            bridge: bridge,
            openURL: { openedURLs.append($0) }
        )

        await model.register(providerId: "kimi-code", method: .device)

        XCTAssertEqual(bridge.loginRequests.map(\.method), [.device])
        XCTAssertEqual(model.progress(for: "kimi-code")?.code, "ABCD-EFGH")
        XCTAssertEqual(model.progress(for: "kimi-code")?.verificationURL, "https://device.example/verify")
        XCTAssertEqual(model.progress(for: "kimi-code")?.isActive, false)
        XCTAssertEqual(
            openedURLs.map(\.absoluteString),
            ["https://device.example/verify?user_code=ABCD-EFGH"]
        )
        XCTAssertTrue(model.isRegistered("kimi-code"))
    }

    // MARK: - Provider-specific structured inputs

    func testAlibabaRegistrationSendsKeyCookieAndBaseURLInputs() async throws {
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 14,
                credential: .staticCredential(
                    kind: .apiKey,
                    secret: "{\"token\":\"sk-alibaba\",\"cookie\":\"a=b\",\"baseUrl\":\"https://cn.example\"}"
                )
            ))
        }
        let model = makeModel(bridge: bridge)

        await model.register(
            providerId: "alibaba-token-plan",
            method: .apiKey,
            inputs: LoginInputs(
                apiKey: "sk-alibaba",
                apiBaseUrl: "https://cn.example/compatible-mode/v1",
                cookieHeader: "login_aliyunid_csrf=abc; login_aliyunid_tt=xyz"
            )
        )

        let input = try XCTUnwrap(bridge.loginRequests.first?.inputs)
        XCTAssertTrue(input.apiKey == "sk-alibaba")
        XCTAssertTrue(input.cookieHeader == "login_aliyunid_csrf=abc; login_aliyunid_tt=xyz")
        XCTAssertTrue(input.apiBaseUrl == "https://cn.example/compatible-mode/v1")
        XCTAssertTrue(model.isRegistered("alibaba-token-plan"))
    }

    func testGitHubDeviceSendsEnterpriseHostInput() async throws {
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 15,
                credential: .oauth(access: "bridge-minted-enterprise-github")
            ))
        }
        let model = makeModel(bridge: bridge)

        await model.register(
            providerId: "github-copilot",
            method: .device,
            inputs: LoginInputs(enterpriseHost: "ghe.example.com")
        )

        XCTAssertEqual(bridge.loginRequests.map(\.method), [.device])
        XCTAssertTrue(bridge.loginRequests.first?.inputs?.enterpriseHost == "ghe.example.com")
        XCTAssertTrue(model.isRegistered("github-copilot"))
    }

    // MARK: - Bridge validation

    func testBridgeAPIKeyValidationFailureSurfacesTypedErrorAndPersistsNothing() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { _ in
            .failure(.invalidRequest("QwenCloud Token Plan login requires an API key"))
        }
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)

        await model.register(providerId: "alibaba-token-plan", method: .apiKey, inputs: LoginInputs(apiKey: " "))

        XCTAssertEqual(
            model.authenticationErrors["alibaba-token-plan"],
            .invalidRequest("QwenCloud Token Plan login requires an API key")
        )
        XCTAssertFalse(model.isRegistered("alibaba-token-plan"))
        XCTAssertNil(model.accountRef(for: "alibaba-token-plan"))
        XCTAssertTrue(credentials.deleted.isEmpty)
        XCTAssertTrue(try metadata.accounts(forProvider: "alibaba-token-plan").isEmpty)
        XCTAssertTrue(bridge.usageRequests.isEmpty)
    }

    func testUndeclaredMethodFailsWithoutStartingALoginSession() async {
        let bridge = AppTestBridge()
        let model = makeModel(bridge: bridge)

        await model.register(providerId: "anthropic", method: .apiKey)

        XCTAssertEqual(model.authenticationErrors["anthropic"], .invalidProvider("anthropic"))
        XCTAssertTrue(bridge.loginRequests.isEmpty)
    }

    func testLoginCredentialOfUndeclaredKindIsRejected() async {
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 17,
                credential: .staticCredential(kind: .bearer, secret: "undeclared-kind")
            ))
        }
        let model = makeModel(bridge: bridge)

        await model.register(providerId: "minimax-code", method: .apiKey, inputs: LoginInputs(apiKey: "k"))

        XCTAssertFalse(model.isRegistered("minimax-code"))
        XCTAssertEqual(model.authenticationErrors["minimax-code"], .invalidProtocol("login returned an undeclared credential kind"))
    }

    // MARK: - Duplex prompt response

    func testPromptEventIsRenderedAndResponseReachesHelperThenMintedCredentialStores() async throws {
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.loginOutcome = { _, session in
            session.emit(.prompt(
                requestId: "prompt-1",
                prompt: "QwenCloud Token Plan API 키를 붙여넣어 주세요.",
                inputKind: .text,
                sensitive: true
            ))
            guard let response = await session.awaitResponse() else {
                return .failure(.timeout)
            }
            guard response.id == "prompt-1" else {
                return .failure(.invalidProtocol("prompt correlation mismatch"))
            }
            return .success(LoginSuccess(
                providerId: "alibaba-token-plan",
                completedAtMs: 18,
                credential: .staticCredential(kind: .apiKey, secret: "bridge-minted-after-prompt")
            ))
        }
        let model = makeModel(credentials: credentials, bridge: bridge)

        let promptVisible = expectation(description: "prompt becomes visible")
        let promptCleared = expectation(description: "prompt cleared after completion")
        var cancellables: Set<AnyCancellable> = []
        model.$authenticationProgress.sink { progress in
            if progress["alibaba-token-plan"]?.prompt != nil {
                promptVisible.fulfill()
            }
            if progress["alibaba-token-plan"] != nil,
               progress["alibaba-token-plan"]?.prompt == nil,
               progress["alibaba-token-plan"]?.isActive == false {
                promptCleared.fulfill()
            }
        }.store(in: &cancellables)

        let registration = Task {
            await model.register(providerId: "alibaba-token-plan", method: .apiKey, inputs: LoginInputs())
        }
        await fulfillment(of: [promptVisible], timeout: 2)

        let prompt = try XCTUnwrap(model.progress(for: "alibaba-token-plan")?.prompt)
        XCTAssertEqual(prompt.id, "prompt-1")
        XCTAssertEqual(prompt.prompt, "QwenCloud Token Plan API 키를 붙여넣어 주세요.")
        XCTAssertEqual(prompt.inputKind, .text)
        XCTAssertEqual(prompt.sensitive, true)

        model.respondToPrompt(providerId: "alibaba-token-plan", value: "  pasted-duplex-key  ")

        await registration.value
        await fulfillment(of: [promptCleared], timeout: 2)

        XCTAssertEqual(bridge.loginRequests.count, 1)
        let accountRef = try XCTUnwrap(model.accountRef(for: "alibaba-token-plan"))
        XCTAssertTrue(
            credentials.stored(for: accountRef)?.credential
                == .staticCredential(kind: .apiKey, secret: "bridge-minted-after-prompt"),
            "stored credential is minted by the bridge after the duplex round-trip"
        )
        XCTAssertEqual(model.progress(for: "alibaba-token-plan")?.prompt, nil)
    }

    func testCookieHeaderPromptCarriesItsInputKindToTheSheet() async throws {
        let bridge = AppTestBridge()
        bridge.loginOutcome = { _, session in
            session.emit(.prompt(
                requestId: "prompt-cookie",
                prompt: "Paste the complete Cookie request header",
                inputKind: .cookieHeader,
                sensitive: true
            ))
            _ = await session.awaitResponse()
            return .failure(.authRequired)
        }
        let model = makeModel(bridge: bridge)

        let promptVisible = expectation(description: "cookie prompt visible")
        var cancellables: Set<AnyCancellable> = []
        model.$authenticationProgress.sink { progress in
            if progress["alibaba-token-plan"]?.prompt?.inputKind == .cookieHeader {
                promptVisible.fulfill()
            }
        }.store(in: &cancellables)

        let registration = Task {
            await model.register(providerId: "alibaba-token-plan", method: .apiKey, inputs: LoginInputs(apiKey: "sk-x"))
        }
        await fulfillment(of: [promptVisible], timeout: 2)

        let prompt = try XCTUnwrap(model.progress(for: "alibaba-token-plan")?.prompt)
        XCTAssertEqual(prompt.inputKind, .cookieHeader)
        XCTAssertEqual(prompt.sensitive, true)

        model.respondToPrompt(providerId: "alibaba-token-plan", value: "a=b; c=d")
        await registration.value

        XCTAssertEqual(model.authenticationErrors["alibaba-token-plan"], .authRequired)
    }

    // MARK: - Cancellation reaps the helper session

    func testCancellationReapsHelperSessionWithoutRecordingAnError() async throws {
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        let sessionHolder = LoginSessionHolder()
        bridge.loginOutcome = { _, session in
            session.emit(.prompt(
                requestId: "prompt-1",
                prompt: "Paste your key",
                inputKind: .text,
                sensitive: true
            ))
            sessionHolder.value = session
            guard await session.awaitResponse() != nil else {
                return .failure(.timeout)
            }
            return .failure(.internalError("should not complete after cancel"))
        }
        let model = makeModel(credentials: credentials, bridge: bridge)

        let promptVisible = expectation(description: "prompt visible before cancel")
        var cancellables: Set<AnyCancellable> = []
        model.$authenticationProgress.sink { progress in
            if progress["minimax-code"]?.prompt != nil {
                promptVisible.fulfill()
            }
        }.store(in: &cancellables)

        let registration = Task {
            await model.register(providerId: "minimax-code", method: .apiKey, inputs: LoginInputs())
        }
        await fulfillment(of: [promptVisible], timeout: 2)

        model.cancelLogin(providerId: "minimax-code")
        await registration.value

        let session = try XCTUnwrap(sessionHolder.value)
        XCTAssertEqual(session.wasCancelled, true, "the live session's cancel() (process reap) ran")
        XCTAssertTrue(session.recordedPromptResponses.isEmpty)

        XCTAssertFalse(model.isRegistered("minimax-code"))
        XCTAssertEqual(model.authenticationErrors.count, 0, "user cancellation is not an authentication error")
        XCTAssertEqual(model.progress(for: "minimax-code")?.isActive, false)
        XCTAssertEqual(model.progress(for: "minimax-code")?.statusText, "취소됨")
        XCTAssertTrue(credentials.deleted.isEmpty)
        XCTAssertTrue(bridge.usageRequests.isEmpty)

        // A second cancel or a late prompt response must be inert.
        model.cancelLogin(providerId: "minimax-code")
        model.respondToPrompt(providerId: "minimax-code", value: "late")
        XCTAssertEqual(session.recordedPromptResponses.count, 0, "no response is delivered to a cancelled session")
    }

    // MARK: - Removal

    func testRemovalClearsCredentialAndProviderMetadata() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 19,
                credential: .staticCredential(kind: .apiKey, secret: "bridge-minted-synthetic")
            ))
        }
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)

        await model.register(
            providerId: "synthetic",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "synthetic-key")
        )
        let accountRef = try XCTUnwrap(model.accountRef(for: "synthetic"))

        model.remove(providerId: "synthetic")

        XCTAssertNil(credentials.stored(for: accountRef))
        XCTAssertEqual(credentials.deleted, [accountRef])
        XCTAssertTrue(try metadata.accounts(forProvider: "synthetic").isEmpty)
        XCTAssertFalse(model.isRegistered("synthetic"))
        XCTAssertNil(model.card(for: "synthetic"))
    }

    func testRegisteredAccountRestoresWithoutPersistingSecret() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 20,
                credential: .staticCredential(kind: .apiKey, secret: "never-write-this-secret")
            ))
        }
        let model = makeModel(
            credentials: credentials,
            bridge: bridge,
            metadata: try ProviderManagementStore(storageDirectory: directory)
        )
        await model.register(
            providerId: "minimax-code",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "typed-but-not-persisted"),
            accountLabel: "Team"
        )
        let accountRef = try XCTUnwrap(model.accountRef(for: "minimax-code"))

        let restored = makeModel(
            credentials: credentials,
            bridge: bridge,
            metadata: try ProviderManagementStore(storageDirectory: directory)
        )

        XCTAssertEqual(restored.isRegistered("minimax-code"), true)
        XCTAssertEqual(restored.accountRef(for: "minimax-code"), accountRef)
        let files = try FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: nil
        )
        let persisted = try files.reduce(into: "") { result, file in
            result += String(decoding: try Data(contentsOf: file), as: UTF8.self)
        }
        XCTAssertFalse(persisted.contains("never-write-this-secret"))
    }

    func testStaleMetadataWithoutCredentialFileEntryIsKeptWaitingForLogin() throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        try metadata.upsert(account: AccountRecord(
            providerId: "minimax-code",
            accountRef: "minimax-code:stale",
            displayName: "Stale",
            credentialRevision: 7
        ))

        let restored = makeModel(
            credentials: AppTestCredentialStore(),
            bridge: AppTestBridge(),
            metadata: metadata
        )

        XCTAssertTrue(restored.isRegistered("minimax-code"))
        let card = try XCTUnwrap(restored.card(for: "minimax-code"))
        XCTAssertEqual(card.error, .missingCredential)
        XCTAssertEqual(
            restored.errorText(.missingCredential),
            "인증이 필요합니다. 다시 로그인해 주세요."
        )
        XCTAssertEqual(try metadata.accounts(forProvider: "minimax-code").count, 1)
    }

    func testADamagedLoginFileKeepsTheAccountRecordAndIsShown() async throws {
        let result = try await restart { try Data("{not-json".utf8).write(to: $0) }

        XCTAssertEqual(result.after, result.before)
        XCTAssertEqual(
            result.shownError,
            "로그인 파일이 손상되었습니다. 다시 로그인해 주세요. 새로 로그인하면 원본을 auth.json.backup에 보관합니다."
        )
    }

    func testALoginFileWithoutReadPermissionKeepsTheAccountRecordAndIsShown() async throws {
        try XCTSkipIf(geteuid() == 0, "root can read every file")
        let result = try await restart {
            try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: $0.path)
        }

        XCTAssertEqual(result.after, result.before)
        XCTAssertEqual(
            result.shownError,
            "로그인 파일이 손상되었습니다. 다시 로그인해 주세요. 새로 로그인하면 원본을 auth.json.backup에 보관합니다."
        )
    }

    func testAnAbsentLoginFileKeepsTheAccountRecordWaitingForLogin() async throws {
        let result = try await restart { try FileManager.default.removeItem(at: $0) }

        XCTAssertEqual(result.before.count, 1)
        XCTAssertEqual(result.after, result.before)
        XCTAssertEqual(result.shownError, "인증이 필요합니다. 다시 로그인해 주세요.")
    }

    /// Starts the app with one account whose login file was changed before.
    private func restart(
        afterChanging changeLoginFile: (URL) throws -> Void
    ) async throws -> (before: [AccountRecord], after: [AccountRecord], shownError: String?) {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let records = directory.appendingPathComponent("ProviderAccounts")
        let loginFile = directory.appendingPathComponent("auth.json")
        let metadata = try ProviderManagementStore(storageDirectory: records)
        try metadata.upsert(account: AccountRecord(
            providerId: "minimax-code",
            accountRef: "minimax-code:team",
            displayName: "Team",
            credentialRevision: 1
        ))
        let credentials = AuthFileCredentialStore(fileURL: loginFile)
        _ = try credentials.save(
            credential: .staticCredential(kind: .apiKey, secret: "invented"),
            for: "minimax-code:team"
        )
        let before = try metadata.accounts(forProvider: "minimax-code")
        try changeLoginFile(loginFile)

        let model = makeModel(credentials: credentials, metadata: metadata)
        await model.refresh(providerId: "minimax-code")

        return (
            before,
            try ProviderManagementStore(storageDirectory: records)
                .accounts(forProvider: "minimax-code"),
            model.card(for: "minimax-code").flatMap { card -> String? in
                guard card.error != nil else { return nil }
                return model.errorText(for: card)
            }
        )
    }

    func testAccountsOfRemovedProvidersStayStoredWhileOtherAccountsAreRefreshedAndSaved() async throws {
        // Accounts of providers that left the catalog may already be on disk.
        // Starting, refreshing and registering another account must show no
        // card for them and must keep their records and logins, so an older
        // version still finds them.
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let records = directory.appendingPathComponent("ProviderAccounts")
        let loginFile = directory.appendingPathComponent("auth.json")
        let metadata = try ProviderManagementStore(storageDirectory: records)
        let credentials = AuthFileCredentialStore(fileURL: loginFile)
        let googleLogin = BridgeCredential.oauth(
            access: "invented-access",
            refresh: "invented-refresh",
            expiresAtMs: 1_787_011_200_000,
            identity: ["email": "old@example.com", "projectId": "invented-project"]
        )
        let removed: [(providerId: String, login: BridgeCredential?)] = [
            ("google-gemini-cli", googleLogin),
            ("ollama", nil),
            ("ollama-cloud", .staticCredential(kind: .apiKey, secret: "invented-old-key")),
        ]
        for (providerId, login) in removed {
            let accountRef = "\(providerId):old"
            let revision = try login.map { try credentials.save(credential: $0, for: accountRef) } ?? 0
            try metadata.upsert(account: AccountRecord(
                providerId: providerId,
                accountRef: accountRef,
                displayName: "Old",
                credentialRevision: revision
            ))
        }
        let keptLogin = BridgeCredential.staticCredential(kind: .apiKey, secret: "invented-kept-key")
        let kept = AccountRecord(
            providerId: "minimax-code",
            accountRef: "minimax-code:kept",
            displayName: "Kept",
            credentialRevision: try credentials.save(credential: keptLogin, for: "minimax-code:kept")
        )
        try metadata.upsert(account: kept)
        func recordBytes() throws -> [Data] {
            try removed.map { try Data(contentsOf: records.appendingPathComponent("\($0.providerId).json")) }
        }
        func storedLogins() throws -> [String: NSDictionary] {
            let document = try JSONSerialization.jsonObject(with: Data(contentsOf: loginFile)) as? [String: Any]
            return try XCTUnwrap(document?["credentials"] as? [String: NSDictionary])
        }
        let recordsBefore = try recordBytes()
        let loginsBefore = try storedLogins()
        XCTAssertEqual(loginsBefore.count, 3)
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 11,
                credential: .staticCredential(kind: .apiKey, secret: "invented-new-key")
            ))
        }

        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)
        await model.refresh(providerId: "minimax-code")
        await model.register(
            providerId: "kimi-code",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "invented-typed-key")
        )

        XCTAssertEqual(Set(model.cards.map(\.provider.id)), ["kimi-code", "minimax-code"])
        XCTAssertEqual(Set(bridge.usageRequests.map(\.providerId)), ["kimi-code", "minimax-code"])
        XCTAssertEqual(try recordBytes(), recordsBefore)
        XCTAssertEqual(try metadata.accounts(forProvider: "minimax-code"), [kept])
        let newRef = try XCTUnwrap(model.accountRef(for: "kimi-code"))
        var loginsAfter = try storedLogins()
        XCTAssertNotNil(loginsAfter.removeValue(forKey: newRef), "the new login was saved in the same file")
        XCTAssertEqual(loginsAfter, loginsBefore)
    }

    // MARK: - Removed providers' stored accounts

    func testAccountsOfRemovedProvidersStayStoredAcrossReloadRenewalAndRemoval() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let records = directory.appendingPathComponent("ProviderAccounts")
        let loginFile = directory.appendingPathComponent("auth.json")
        let seed = try ProviderManagementStore(storageDirectory: records)
        let credentials = AuthFileCredentialStore(fileURL: loginFile)
        let googleLogin = BridgeCredential.oauth(
            access: "invented-access",
            refresh: "invented-refresh",
            expiresAtMs: 1_787_011_200_000,
            identity: ["email": "old@example.com", "projectId": "invented-project"]
        )
        let removed: [(providerId: String, login: BridgeCredential?)] = [
            ("google-gemini-cli", googleLogin),
            ("ollama", nil),
            ("ollama-cloud", .staticCredential(kind: .apiKey, secret: "invented-old-key")),
        ]
        let removedRefs = removed.map { "\($0.providerId):old" }
        for (providerId, login) in removed {
            let accountRef = "\(providerId):old"
            let revision = try login.map {
                try credentials.save(credential: $0, for: accountRef)
            } ?? 0
            try seed.upsert(account: AccountRecord(
                providerId: providerId,
                accountRef: accountRef,
                displayName: "Old",
                credentialRevision: revision
            ))
        }
        let keptLogin = BridgeCredential.staticCredential(kind: .apiKey, secret: "invented-kept-key")
        let kept = AccountRecord(
            providerId: "minimax-code",
            accountRef: "minimax-code:kept",
            displayName: "Kept",
            credentialRevision: try credentials.save(credential: keptLogin, for: "minimax-code:kept")
        )
        try seed.upsert(account: kept)
        let removedLogin = BridgeCredential.staticCredential(kind: .apiKey, secret: "invented-removed-key")
        let other = AccountRecord(
            providerId: "github-copilot",
            accountRef: "github-copilot:removed",
            displayName: "Removed",
            credentialRevision: try credentials.save(
                credential: removedLogin, for: "github-copilot:removed")
        )
        try seed.upsert(account: other)

        func recordBytes() throws -> [Data] {
            try removed.map {
                try Data(contentsOf: records.appendingPathComponent("\($0.providerId).json"))
            }
        }
        func storedLogins() throws -> [String: NSDictionary] {
            let document = try JSONSerialization.jsonObject(
                with: Data(contentsOf: loginFile)) as? [String: Any]
            let credentials = try XCTUnwrap(document?["credentials"] as? [String: Any])
            var result: [String: NSDictionary] = [:]
            for ref in removedRefs {
                if let value = credentials[ref] {
                    result[ref] = try XCTUnwrap(value as? NSDictionary)
                }
            }
            return result
        }
        let recordsBefore = try recordBytes()
        let loginsBefore = try storedLogins()
        XCTAssertEqual(loginsBefore.count, 2)

        // (a) Records written first, then loaded by a new store from disk.
        let disk = try ProviderManagementStore(storageDirectory: records)
        for (providerId, _) in removed {
            XCTAssertEqual(
                try disk.accounts(forProvider: providerId).map(\.accountRef),
                ["\(providerId):old"]
            )
        }
        XCTAssertEqual(try disk.accounts(forProvider: "minimax-code"), [kept])
        XCTAssertEqual(try disk.accounts(forProvider: "github-copilot"), [other])

        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 11,
                credential: .staticCredential(kind: .apiKey, secret: "invented-new-key")
            ))
        }
        let renewed = BridgeCredential.oauth(
            access: "invented-renewed-access", refresh: "invented-renewed-refresh")
        bridge.rotationByProvider = ["minimax-code": { renewed }]
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: disk)
        XCTAssertEqual(model.accountRef(for: "minimax-code"), kept.accountRef)
        XCTAssertEqual(model.accountRef(for: "github-copilot"), other.accountRef)

        // (b) Another account's token is renewed via onRotation and saved.
        await model.refresh(providerId: "minimax-code")
        let storedKept = try credentials.load(for: kept.accountRef)
        XCTAssertTrue(storedKept?.credential == renewed, "renewed token saved")
        XCTAssertEqual(storedKept?.revision, 2)
        XCTAssertEqual(try recordBytes(), recordsBefore)
        XCTAssertEqual(try storedLogins(), loginsBefore)

        // (c) Another account is removed; the three records and logins stay.
        model.remove(providerId: "github-copilot")
        XCTAssertNil(try credentials.load(for: other.accountRef))
        XCTAssertEqual(try recordBytes(), recordsBefore)
        XCTAssertEqual(try storedLogins(), loginsBefore)
        let reloaded = try ProviderManagementStore(storageDirectory: records)
        XCTAssertEqual(try reloaded.accounts(forProvider: "github-copilot"), [])
        for (providerId, _) in removed {
            XCTAssertEqual(
                try reloaded.accounts(forProvider: providerId).map(\.accountRef),
                ["\(providerId):old"]
            )
        }

        // The no-card/no-fetch rule for ids outside the catalog can only be
        // exercised after the catalog drops them (guarded so this holds both).
        let removedIDs = Set(removed.map(\.providerId))
        let absentIDs = removedIDs.filter { id in
            !ProviderCatalog.locked.providers.contains { $0.id == id }
        }
        for id in absentIDs {
            XCTAssertFalse(model.isRegistered(id), id)
            XCTAssertNil(model.card(for: id), id)
        }
        if !absentIDs.isEmpty {
            XCTAssertFalse(bridge.usageRequests.contains { absentIDs.contains($0.providerId) })
        }
    }

    func testStoredAntigravityAccountShowsACardAgainWhileStillRemovedProvidersStayStored() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let records = directory.appendingPathComponent("ProviderAccounts")
        let loginFile = directory.appendingPathComponent("auth.json")
        let seed = try ProviderManagementStore(storageDirectory: records)
        let credentials = AuthFileCredentialStore(fileURL: loginFile)
        let antigravityLogin = BridgeCredential.oauth(
            access: "invented-access",
            refresh: "invented-refresh",
            expiresAtMs: 1_787_011_200_000,
            identity: ["email": "old@example.com", "projectId": "invented-project"]
        )
        let antigravity = AccountRecord(
            providerId: "google-antigravity",
            accountRef: "google-antigravity:old",
            displayName: "Old",
            credentialRevision: try credentials.save(
                credential: antigravityLogin, for: "google-antigravity:old")
        )
        try seed.upsert(account: antigravity)
        let removed: [(providerId: String, login: BridgeCredential?)] = [
            ("google-gemini-cli", antigravityLogin),
            ("ollama", nil),
        ]
        for (providerId, login) in removed {
            let accountRef = "\(providerId):old"
            let revision = try login.map {
                try credentials.save(credential: $0, for: accountRef)
            } ?? 0
            try seed.upsert(account: AccountRecord(
                providerId: providerId,
                accountRef: accountRef,
                displayName: "Old",
                credentialRevision: revision
            ))
        }
        func removedRecordBytes() throws -> [Data] {
            try removed.map {
                try Data(contentsOf: records.appendingPathComponent("\($0.providerId).json"))
            }
        }
        func removedLogins() throws -> [String: NSDictionary] {
            let document = try JSONSerialization.jsonObject(
                with: Data(contentsOf: loginFile)) as? [String: Any]
            let credentials = try XCTUnwrap(document?["credentials"] as? [String: Any])
            var result: [String: NSDictionary] = [:]
            for (providerId, _) in removed where credentials["\(providerId):old"] != nil {
                result["\(providerId):old"] = try XCTUnwrap(
                    credentials["\(providerId):old"] as? NSDictionary)
            }
            return result
        }
        let recordsBefore = try removedRecordBytes()
        let loginsBefore = try removedLogins()
        XCTAssertEqual(loginsBefore.count, 1)

        let bridge = AppTestBridge()
        bridge.usageHandler = { request in
            .report(testReport(for: request, limits: [
                QuotaLimit(
                    limitId: "google-antigravity:5h",
                    productKind: .quota,
                    unit: .percent,
                    utilization: Utilization(fraction: 0.25),
                    windowSeconds: 18_000
                ),
            ]))
        }
        let model = makeModel(
            credentials: AuthFileCredentialStore(fileURL: loginFile),
            bridge: bridge,
            metadata: try ProviderManagementStore(storageDirectory: records)
        )
        XCTAssertEqual(model.accountRef(for: "google-antigravity"), "google-antigravity:old")
        XCTAssertTrue(model.isRegistered("google-antigravity"))
        XCTAssertNotNil(model.card(for: "google-antigravity"))
        XCTAssertNotNil(try AuthFileCredentialStore(fileURL: loginFile).load(for: "google-antigravity:old"))
        for (providerId, _) in removed {
            XCTAssertFalse(model.isRegistered(providerId), providerId)
            XCTAssertNil(model.card(for: providerId), providerId)
        }
        await model.refresh(providerId: "google-antigravity")
        XCTAssertEqual(Set(bridge.usageRequests.map(\.providerId)), ["google-antigravity"])
        XCTAssertEqual(
            model.card(for: "google-antigravity")?.rows.map(\.limitId),
            ["google-antigravity:5h"]
        )
        XCTAssertNil(model.card(for: "google-antigravity")?.error)
        XCTAssertEqual(try removedRecordBytes(), recordsBefore)
        XCTAssertEqual(try removedLogins(), loginsBefore)
        let reloaded = try ProviderManagementStore(storageDirectory: records)
        for (providerId, _) in removed {
            XCTAssertEqual(
                try reloaded.accounts(forProvider: providerId).map(\.accountRef),
                ["\(providerId):old"]
            )
        }
        XCTAssertEqual(try reloaded.accounts(forProvider: "google-antigravity"), [antigravity])
    }

    func testSavedNekosAccountLeavesTheOtherSixWorkingAndStaysStored() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let records = directory.appendingPathComponent("ProviderAccounts")
        let nekosFile = records.appendingPathComponent("nekos.json")
        let loginFile = directory.appendingPathComponent("auth.json")
        let kept = ["anthropic", "cursor", "kimi-code", "minimax-code", "openai-codex", "zai"]
        let seed = try ProviderManagementStore(storageDirectory: records)
        let credentials = AuthFileCredentialStore(fileURL: loginFile)
        for providerId in kept + ["nekos"] {
            let accountRef = "\(providerId):saved"
            try seed.upsert(account: AccountRecord(
                providerId: providerId,
                accountRef: accountRef,
                displayName: "Saved",
                credentialRevision: try credentials.save(
                    credential: .staticCredential(kind: .apiKey, secret: "invented-\(providerId)"),
                    for: accountRef
                )
            ))
        }
        func nekosLogin() throws -> NSDictionary {
            let document = try JSONSerialization.jsonObject(with: Data(contentsOf: loginFile)) as? [String: Any]
            let logins = try XCTUnwrap(document?["credentials"] as? [String: Any])
            return try XCTUnwrap(logins["nekos:saved"] as? NSDictionary)
        }
        let recordBefore = try Data(contentsOf: nekosFile)
        let loginBefore = try nekosLogin()
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 11,
                credential: .staticCredential(kind: .apiKey, secret: "invented-new-key")
            ))
        }
        func start() throws -> TokenMeterViewModel {
            makeModel(
                credentials: AuthFileCredentialStore(fileURL: loginFile),
                bridge: bridge,
                metadata: try ProviderManagementStore(storageDirectory: records)
            )
        }

        let model = try start()
        XCTAssertEqual(Set(model.cards.map(\.provider.id)), Set(kept))
        for providerId in kept {
            await model.refresh(providerId: providerId)
        }
        XCTAssertEqual(Set(bridge.usageRequests.map(\.providerId)), Set(kept))
        XCTAssertTrue(model.cards.allSatisfy { $0.error == nil })
        XCTAssertNil(model.managementError)

        await model.register(
            providerId: "umans", method: .apiKey, inputs: LoginInputs(apiKey: "invented-typed-key")
        )
        model.remove(providerId: "zai")

        let expected = Set(kept).subtracting(["zai"]).union(["umans"])
        XCTAssertEqual(Set(model.cards.map(\.provider.id)), expected)
        XCTAssertTrue(model.cards.allSatisfy { $0.error == nil })
        XCTAssertNil(model.managementError)
        XCTAssertEqual(Set(try start().cards.map(\.provider.id)), expected, "after a restart")
        XCTAssertFalse(bridge.usageRequests.contains { $0.providerId == "nekos" })
        XCTAssertEqual(try Data(contentsOf: nekosFile), recordBefore)
        XCTAssertEqual(try nekosLogin(), loginBefore)
    }

    func testDamagedAuthFileWithRemovedProviderEntriesKeepsBackupAndRecords() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let records = directory.appendingPathComponent("ProviderAccounts")
        let loginFile = directory.appendingPathComponent("auth.json")
        let metadata = try ProviderManagementStore(storageDirectory: records)
        let credentials = AuthFileCredentialStore(fileURL: loginFile)
        let removed: [(providerId: String, login: BridgeCredential?)] = [
            ("google-gemini-cli", .staticCredential(kind: .apiKey, secret: "invented-b")),
            ("ollama", nil),
            ("ollama-cloud", .staticCredential(kind: .apiKey, secret: "invented-c")),
        ]
        for (providerId, login) in removed {
            let accountRef = "\(providerId):old"
            let revision = try login.map {
                try credentials.save(credential: $0, for: accountRef)
            } ?? 0
            try metadata.upsert(account: AccountRecord(
                providerId: providerId,
                accountRef: accountRef,
                displayName: "Old",
                credentialRevision: revision
            ))
        }
        func recordBytes() throws -> [Data] {
            try removed.map {
                try Data(contentsOf: records.appendingPathComponent("\($0.providerId).json"))
            }
        }
        let recordsBefore = try recordBytes()
        let damaged = Data(
            "{\"schemaVersion\":\"1.0.0\",\"credentials\":{\"google-gemini-cli:old\":{\"schemaVersion\":\"1.1.0\",\"truncated".utf8)
        try damaged.write(to: loginFile)
        let disk = try ProviderManagementStore(storageDirectory: records)

        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 11,
                credential: .staticCredential(kind: .apiKey, secret: "invented-new-key")
            ))
        }
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: disk)
        await model.register(
            providerId: "kimi-code",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "invented-typed-key")
        )

        let newRef = try XCTUnwrap(model.accountRef(for: "kimi-code"))
        XCTAssertNotNil(try credentials.load(for: newRef))
        XCTAssertEqual(try Data(contentsOf: credentials.backupFileURL), damaged)
        XCTAssertEqual(try recordBytes(), recordsBefore)
        let reloaded = try ProviderManagementStore(storageDirectory: records)
        XCTAssertEqual(try reloaded.accounts(forProvider: "kimi-code").map(\.accountRef), [newRef])
        for (providerId, _) in removed {
            XCTAssertEqual(
                try reloaded.accounts(forProvider: providerId).map(\.accountRef),
                ["\(providerId):old"]
            )
        }
    }
}
