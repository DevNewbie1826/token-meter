// Provider capability registry, metadata persistence and credential-store
// contracts. The registry is schema 1.2.0 and contains capability metadata
// only — never model catalog fields or secrets.
import Darwin
import Foundation
import XCTest
@testable import TokenMeterCore

final class ProviderManagementTests: XCTestCase {
    private static let pinnedOMPSHA: String = {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let pinURL = root.appendingPathComponent("bridge/upstream/pin.json")
        guard
            let data = try? Data(contentsOf: pinURL),
            let object = try? JSONSerialization.jsonObject(with: data),
            let pin = object as? [String: Any],
            let commit = pin["commit"] as? String
        else {
            fatalError("bridge/upstream/pin.json is missing commit")
        }
        return commit
    }()

    private static func manifestProviderIDs() throws -> [String] {
        let object = try jsonObject(from: Self.registryResourceData())
        let providers = try XCTUnwrap(object["providers"] as? [[String: Any]])
        return try providers.map { provider in
            try XCTUnwrap(provider["id"] as? String)
        }
    }

    // MARK: - Registry 1.2.0 and locked provider set

    func testAntigravityDeclaresFiveHourDailyAndWeeklyWindows() throws {
        let provider = try XCTUnwrap(ProviderCatalog.locked.providers.first { $0.id == "google-antigravity" })
        XCTAssertEqual(provider.declaredWindows, [.fiveHour, .daily, .weekly])
        XCTAssertEqual(provider.registrySupportTier, .excluded)
        XCTAssertEqual(provider.pollingPolicy, .notPolled)
        XCTAssertEqual(provider.authMethods, [.browser])
    }

    func testLatestSourceMetadataPreservesIndependentMixedAmounts() throws {
        XCTAssertEqual(ProviderCatalog.ompPinnedSHA, Self.pinnedOMPSHA)
        for id in ["anthropic", "cursor", "google-antigravity", "synthetic", "zai"] {
            let provider = try XCTUnwrap(ProviderCatalog.locked.providers.first { $0.id == id })
            XCTAssertEqual(provider.declaredUnit, .unknown, id)
            XCTAssertEqual(provider.pollingPolicy, .notPolled, id)
        }
        XCTAssertEqual(ProviderCatalog.locked.providers.first { $0.id == "anthropic" }?.declaredWindows,
                       [.fiveHour, .sevenDay, .monthly])
    }

    func testPendingDiscoveryFieldsAreNotShippedCapabilities() throws {
        var object = try jsonObject(from: Self.registryResourceData())
        var providers = try XCTUnwrap(object["providers"] as? [[String: Any]])
        providers[0]["pendingCapabilityReview"] = true
        object["providers"] = providers
        XCTAssertThrowsError(try ProviderCatalog(decoding: JSONSerialization.data(withJSONObject: object)))
        XCTAssertFalse(ProviderCatalog.locked.providers.contains { ["cline-pass", "devin", "muse-code"].contains($0.id) })
    }

    func testCatalogMatchesResourceAndDiscoveryCannotDecodeAsCatalog() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let resource = try Self.registryResourceData()
        XCTAssertEqual(try ProviderCatalog(decoding: resource), ProviderCatalog.locked)
        let discovery = try Data(contentsOf: root.appendingPathComponent("bridge/generated/provider-discovery.json"))
        XCTAssertThrowsError(try ProviderCatalog(decoding: discovery))
        let object = try jsonObject(from: discovery)
        XCTAssertEqual(Set(object.keys), ["schemaVersion", "syncedFromSha", "pendingProviders"])
        XCTAssertEqual(object["syncedFromSha"] as? String, Self.pinnedOMPSHA)
        let pending = try XCTUnwrap(object["pendingProviders"] as? [[String: Any]])
        XCTAssertEqual(pending.compactMap { $0["id"] as? String }, ["cline-pass", "devin", "muse-code"])
        for provider in pending {
            XCTAssertEqual(Set(provider.keys), ["id", "adapterSourcePath", "reviewStatus"])
            XCTAssertEqual(provider["reviewStatus"] as? String, "pendingCapabilityReview")
        }
    }

    func testLockedProviderIDsAreExactlyTheLockedEntries() throws {
        let ids = ProviderCatalog.lockedProviderIds
        let manifestIDs = try Self.manifestProviderIDs().sorted()
        XCTAssertFalse(manifestIDs.isEmpty, "the generated manifest must list providers")
        XCTAssertEqual(Set(ids).count, ids.count, "provider ids must be unique")
        XCTAssertEqual(ids, ids.sorted(), "provider ids must be stable and sorted")
        XCTAssertEqual(ids, manifestIDs)
    }

    func testBundledRegistryResourceDecodesAsSchema120() throws {
        let decoded = try ProviderCatalog(decoding: Self.registryResourceData())
        let manifestIDs = try Self.manifestProviderIDs()

        XCTAssertEqual(decoded.schemaVersion, "1.2.0")
        XCTAssertEqual(decoded.syncedFromSha, Self.pinnedOMPSHA)
        XCTAssertEqual(decoded.providers.count, manifestIDs.count)
        XCTAssertEqual(decoded.providers.map(\.id), manifestIDs)
        XCTAssertEqual(decoded, ProviderCatalog.locked)
        for provider in decoded.providers {
            XCTAssertFalse(provider.authMethods.isEmpty, "\(provider.id) must offer an auth method")
            XCTAssertFalse(provider.credentialKinds.isEmpty, "\(provider.id) must declare a credential kind")
            XCTAssertTrue(
                provider.connectorTransport.wireValue.hasPrefix("builtin-"),
                "\(provider.id) must use a builtin transport"
            )
        }
    }

    func testPackagedRegistryResourceShipsInsideTheModuleBundle() throws {
        let url = try XCTUnwrap(
            Bundle.module.url(forResource: "provider-capabilities", withExtension: "json"),
            "provider-capabilities.json must be packaged as a TokenMeterCore resource"
        )
        let decoded = try ProviderCatalog(decoding: Data(contentsOf: url))
        let manifestIDs = try Self.manifestProviderIDs()

        XCTAssertEqual(decoded.schemaVersion, ProviderCatalog.registrySchemaVersion)
        XCTAssertEqual(decoded.syncedFromSha, Self.pinnedOMPSHA)
        XCTAssertEqual(decoded.providers.map(\.id), manifestIDs)
        XCTAssertEqual(decoded, ProviderCatalog.locked, "the runtime catalog must decode the packaged resource")
    }

    func testFinalDualMethodProvidersExposeBothMethods() {
        let authMethodsByID = Dictionary(
            uniqueKeysWithValues: ProviderCatalog.locked.providers.map { ($0.id, $0.authMethods) }
        )
        XCTAssertEqual(authMethodsByID["openai-codex"], [.browser, .device])
        XCTAssertEqual(authMethodsByID["github-copilot"], [.apiKey, .device])
        XCTAssertEqual(authMethodsByID["cursor"], [.browser, .apiKey])
        XCTAssertEqual(authMethodsByID["zai"], [.apiKey, .browser])
    }

    func testLockedCatalogCarriesDisplayNamesFromManifest() throws {
        let catalog = ProviderCatalog.locked
        let manifestIDs = try Self.manifestProviderIDs()
        XCTAssertEqual(catalog.providers.count, manifestIDs.count)
        XCTAssertEqual(Set(catalog.providers.map(\.id)), Set(manifestIDs))
        for provider in catalog.providers {
            XCTAssertFalse(provider.displayName.isEmpty)
        }
        XCTAssertEqual(
            catalog.providers.first { $0.id == "github-copilot" }?.displayName,
            "GitHub Copilot"
        )
        XCTAssertEqual(
            catalog.providers.first { $0.id == "xai-oauth" }?.displayName,
            "xAI OAuth"
        )
    }

    func testGitHubCopilotRegistryCapabilities() throws {
        let github = try XCTUnwrap(
            ProviderCatalog.locked.providers.first { $0.id == "github-copilot" }
        )
        XCTAssertEqual(github.registrySupportTier, .supported)
        XCTAssertEqual(github.connectorTransport, .builtin("github-billing"))
        XCTAssertEqual(github.authMethods, [.apiKey, .device])
        XCTAssertEqual(github.credentialKinds, [.bearer, .apiKey])
        XCTAssertEqual(github.productKind, .billingUsage)
        XCTAssertEqual(github.sourceKind, .documentedApi)
        XCTAssertEqual(github.authorizationBasis, .documentedUserBilling)
        XCTAssertEqual(github.declaredUnit, .requests)
        XCTAssertEqual(github.declaredWindows, [.monthly])
        XCTAssertEqual(github.pollingPolicy, .authorizedDefault)

        for provider in ProviderCatalog.locked.providers where provider.id != "github-copilot" {
            XCTAssertEqual(provider.pollingPolicy, .notPolled)
        }
    }

    // MARK: - No model catalog anywhere

    func testEncodedCatalogContainsNoModelFields() throws {
        let data = try JSONEncoder().encode(ProviderCatalog.locked)
        let keys = collectJSONKeys(try jsonObject(from: data))
        let modelKeys = keys.filter { $0.lowercased().contains("model") }
        XCTAssertEqual(modelKeys, [], "the capability catalog must not carry model fields")
    }

    func testCatalogDecodingRejectsModelFieldsAndUnknownFields() throws {
        var object = try jsonObject(from: Self.registryResourceData())

        object["unexpectedTopLevel"] = "no"
        XCTAssertThrowsError(
            try ProviderCatalog(decoding: JSONSerialization.data(withJSONObject: object))
        )

        object.removeValue(forKey: "unexpectedTopLevel")
        if var providers = object["providers"] as? [[String: Any]], !providers.isEmpty {
            providers[0]["modelList"] = [String]()
            object["providers"] = providers
        }
        XCTAssertThrowsError(
            try ProviderCatalog(decoding: JSONSerialization.data(withJSONObject: object))
        )
    }

    func testCatalogRejectsWrongRegistryVersion() throws {
        var object = try jsonObject(from: Self.registryResourceData())
        object["schemaVersion"] = "1.1.0"
        XCTAssertThrowsError(
            try ProviderCatalog(decoding: JSONSerialization.data(withJSONObject: object))
        )
    }

    func testCatalogRoundTripsThroughCodableWithoutLoss() throws {
        let catalog = ProviderCatalog.locked
        let data = try JSONEncoder().encode(catalog)
        XCTAssertEqual(try ProviderCatalog(decoding: data), catalog)
    }

    // MARK: - Provider management persistence (no secret material)

    func testProviderStorePersistsAccountsAcrossInstancesWithoutSecrets() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let account = AccountRecord(
            providerId: "github-copilot",
            accountRef: testAccountRef,
            displayName: "Work PAT",
            credentialRevision: 3
        )
        let other = AccountRecord(
            providerId: "anthropic",
            accountRef: "00000000-0000-4000-8000-000000000003",
            displayName: "Console key",
            credentialRevision: 1
        )

        let store = try ProviderManagementStore(storageDirectory: directory)
        try store.upsert(account: account)
        try store.upsert(account: other)

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(Set(try reloaded.accounts(forProvider: "github-copilot")), [account])
        XCTAssertEqual(Set(try reloaded.accounts(forProvider: "anthropic")), [other])

        let persistedFiles = try FileManager.default
            .contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "json" }
        XCTAssertFalse(persistedFiles.isEmpty, "the store must persist to disk")
        let allowedKeys: Set<String> = [
            "accounts", "providerId", "accountRef", "displayName", "credentialRevision",
        ]
        for file in persistedFiles {
            let keys = collectJSONKeys(try jsonObject(from: try Data(contentsOf: file)))
            XCTAssertTrue(
                keys.isSubset(of: allowedKeys),
                "unexpected persisted keys \(keys.subtracting(allowedKeys)) in \(file.lastPathComponent)"
            )
        }
    }

    func testProviderStoreRemovesAccounts() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let store = try ProviderManagementStore(storageDirectory: directory)
        try store.upsert(account: AccountRecord(
            providerId: "github-copilot",
            accountRef: testAccountRef,
            displayName: "Work PAT",
            credentialRevision: 3
        ))
        try store.removeAccount(providerId: "github-copilot", accountRef: testAccountRef)

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(try reloaded.accounts(forProvider: "github-copilot"), [])
    }

    func testProviderStorePreservesAccountOrderAcrossSaveRemoveAndReload() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let store = try ProviderManagementStore(storageDirectory: directory)
        let second = AccountRecord(
            providerId: "openai-codex", accountRef: "b",
            displayName: "Second", credentialRevision: 1
        )
        let first = AccountRecord(
            providerId: "openai-codex", accountRef: "a",
            displayName: "First", credentialRevision: 1
        )
        try store.upsert(account: second)
        try store.upsert(account: first)
        XCTAssertEqual(
            try store.accounts(forProvider: "openai-codex"), [second, first],
            "accounts keep the order they were added, not accountRef order"
        )

        let renamed = AccountRecord(
            providerId: "openai-codex", accountRef: "b",
            displayName: "Second renamed", credentialRevision: 2
        )
        try store.upsert(account: renamed)
        XCTAssertEqual(
            try store.accounts(forProvider: "openai-codex"), [renamed, first],
            "replacing an account keeps its place"
        )

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(
            try reloaded.accounts(forProvider: "openai-codex"), [renamed, first],
            "reload keeps the order stored in the file"
        )

        try reloaded.removeAccount(providerId: "openai-codex", accountRef: "b")
        XCTAssertEqual(try reloaded.accounts(forProvider: "openai-codex"), [first])
        let afterRemove = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(try afterRemove.accounts(forProvider: "openai-codex"), [first])
    }

    func testMultiAccountFileKeepsVersion100Shape() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let store = try ProviderManagementStore(storageDirectory: directory)
        let one = AccountRecord(
            providerId: "openai-codex", accountRef: "codex-one",
            displayName: "One", credentialRevision: 1
        )
        let two = AccountRecord(
            providerId: "openai-codex", accountRef: "codex-two",
            displayName: "Two", credentialRevision: 2
        )
        try store.upsert(account: one)
        try store.upsert(account: two)

        // 1.0.0 decodes exactly these four fields per account.
        struct Version100Account: Decodable, Equatable {
            let providerId: String
            let accountRef: String
            let displayName: String
            let credentialRevision: Int
        }
        struct Version100Document: Decodable {
            let accounts: [Version100Account]
        }
        let data = try Data(
            contentsOf: directory.appendingPathComponent("openai-codex.json")
        )
        let decoded = try JSONDecoder().decode(Version100Document.self, from: data)
        XCTAssertEqual(decoded.accounts, [
            Version100Account(
                providerId: "openai-codex", accountRef: "codex-one",
                displayName: "One", credentialRevision: 1
            ),
            Version100Account(
                providerId: "openai-codex", accountRef: "codex-two",
                displayName: "Two", credentialRevision: 2
            ),
        ])
        let keys = collectJSONKeys(try jsonObject(from: data))
        XCTAssertEqual(keys, [
            "accounts", "providerId", "accountRef", "displayName", "credentialRevision",
        ])
    }

    func testStoredProviderIDsIncludesProvidersOutsideCatalog() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let store = try ProviderManagementStore(storageDirectory: directory)
        try store.upsert(account: AccountRecord(
            providerId: "ollama", accountRef: "ollama:old",
            displayName: "Old", credentialRevision: 1
        ))
        try store.upsert(account: AccountRecord(
            providerId: "anthropic", accountRef: "anthropic:kept",
            displayName: "Kept", credentialRevision: 1
        ))
        XCTAssertEqual(store.storedProviderIDs(), ["anthropic", "ollama"])

        try store.removeAccount(providerId: "ollama", accountRef: "ollama:old")
        XCTAssertEqual(store.storedProviderIDs(), ["anthropic"])
    }

    func testUpsertReplacingKeepsTheReplacedAccountsPosition() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let store = try ProviderManagementStore(storageDirectory: directory)
        let accounts = ["a", "b", "c"].map {
            AccountRecord(
                providerId: "openai-codex", accountRef: $0,
                displayName: $0.uppercased(), credentialRevision: 1
            )
        }
        for account in accounts { try store.upsert(account: account) }

        let replacement = AccountRecord(
            providerId: "openai-codex", accountRef: "new-b", displayName: "B again",
            credentialRevision: 1, unusedRefs: ["b"]
        )
        try store.upsert(account: replacement, replacing: "b")
        XCTAssertEqual(
            try store.accounts(forProvider: "openai-codex").map(\.accountRef),
            ["a", "new-b", "c"],
            "the replacement takes the replaced account's place"
        )

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(
            try reloaded.accounts(forProvider: "openai-codex"),
            [accounts[0], replacement, accounts[2]]
        )
    }

    func testUnusedRefsIsOptionalAndVersion100DecodingIgnoresIt() throws {
        struct Version100Account: Decodable, Equatable {
            let providerId: String
            let accountRef: String
            let displayName: String
            let credentialRevision: Int
        }
        struct Version100Document: Decodable {
            let accounts: [Version100Account]
        }

        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("openai-codex.json")

        // A record written before this field existed decodes as nil.
        let oldDocument = Data("""
        {"accounts":[{"accountRef":"old","credentialRevision":1,"displayName":"Old","providerId":"openai-codex"}]}
        """.utf8)
        try oldDocument.write(to: file)
        let oldStore = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(try oldStore.accounts(forProvider: "openai-codex").first?.unusedRefs, nil)

        // A record with the field still decodes with the four 1.0.0 fields.
        let account = AccountRecord(
            providerId: "openai-codex", accountRef: "new", displayName: "New",
            credentialRevision: 1, unusedRefs: ["old"]
        )
        try oldStore.upsert(account: account)
        let data = try Data(contentsOf: file)
        let decoded = try JSONDecoder().decode(Version100Document.self, from: data)
        XCTAssertEqual(decoded.accounts.last, Version100Account(
            providerId: "openai-codex", accountRef: "new",
            displayName: "New", credentialRevision: 1
        ))
        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(try reloaded.accounts(forProvider: "openai-codex").last?.unusedRefs, ["old"])
    }

    func testDamagedAccountFileDoesNotHideHealthyAccountsAndNamesTheFile() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let providerIds = [
            "anthropic", "cursor", "github-copilot", "kimi-code",
            "minimax-code", "xai-oauth", "zai",
        ]
        let store = try ProviderManagementStore(storageDirectory: directory)
        var expected: [String: AccountRecord] = [:]
        for providerId in providerIds {
            let account = AccountRecord(
                providerId: providerId,
                accountRef: "account-\(providerId)",
                displayName: "Account \(providerId)",
                credentialRevision: 1
            )
            expected[providerId] = account
            try store.upsert(account: account)
        }

        let damagedProviderId = "cursor"
        let damagedFileName = "\(damagedProviderId).json"
        try Data("{not-json".utf8).write(
            to: directory.appendingPathComponent(damagedFileName)
        )

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        for providerId in providerIds where providerId != damagedProviderId {
            let expectedAccount = try XCTUnwrap(expected[providerId])
            XCTAssertEqual(
                try reloaded.accounts(forProvider: providerId),
                [expectedAccount],
                providerId
            )
        }
        XCTAssertEqual(try reloaded.accounts(forProvider: damagedProviderId), [])

        let errors = reloaded.loadErrors
        XCTAssertEqual(errors.count, 1)
        let error = try XCTUnwrap(errors.first)
        XCTAssertEqual(error.kind, .corruptFile)
        XCTAssertEqual(error.fileName, damagedFileName)
        XCTAssertEqual(error.providerId, damagedProviderId)
        XCTAssertTrue(error.message.contains(damagedFileName))
    }

    func testSavesAfterDamagedLoadReplaceDamagedFileAndClearItsError() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let healthy = AccountRecord(
            providerId: "anthropic",
            accountRef: "healthy",
            displayName: "Healthy",
            credentialRevision: 2
        )
        let damagedProviderId = "cursor"
        let seed = try ProviderManagementStore(storageDirectory: directory)
        try seed.upsert(account: healthy)
        try seed.upsert(account: AccountRecord(
            providerId: damagedProviderId,
            accountRef: "broken",
            displayName: "Broken",
            credentialRevision: 1
        ))
        try Data("not json".utf8).write(
            to: directory.appendingPathComponent("\(damagedProviderId).json")
        )

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(try reloaded.accounts(forProvider: "anthropic"), [healthy])
        XCTAssertEqual(reloaded.loadErrors.map(\.fileName), ["\(damagedProviderId).json"])

        let replacement = AccountRecord(
            providerId: damagedProviderId,
            accountRef: "new-account",
            displayName: "New",
            credentialRevision: 4
        )
        try reloaded.upsert(account: replacement)
        XCTAssertEqual(try reloaded.accounts(forProvider: damagedProviderId), [replacement])
        XCTAssertEqual(reloaded.loadErrors, [])

        let afterSave = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(try afterSave.accounts(forProvider: "anthropic"), [healthy])
        XCTAssertEqual(try afterSave.accounts(forProvider: damagedProviderId), [replacement])
        XCTAssertEqual(afterSave.loadErrors, [])
    }

    func testStoreDirectoryAndProviderAccountsParentHaveOwnerOnlyPermissions() throws {
        let root = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let tokenMeterDirectory = root.appendingPathComponent("TokenMeter", isDirectory: true)
        let accountsDirectory = tokenMeterDirectory.appendingPathComponent(
            "ProviderAccounts",
            isDirectory: true
        )
        try FileManager.default.createDirectory(
            at: accountsDirectory,
            withIntermediateDirectories: true
        )
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o755))],
            ofItemAtPath: tokenMeterDirectory.path
        )
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o755))],
            ofItemAtPath: accountsDirectory.path
        )

        let store = try ProviderManagementStore(storageDirectory: accountsDirectory)
        XCTAssertEqual(try permissions(at: tokenMeterDirectory), 0o700)
        XCTAssertEqual(try permissions(at: accountsDirectory), 0o700)

        try store.upsert(account: AccountRecord(
            providerId: "github-copilot",
            accountRef: testAccountRef,
            displayName: "Work PAT",
            credentialRevision: 1
        ))
        _ = try ProviderManagementStore(storageDirectory: accountsDirectory)
        XCTAssertEqual(try permissions(at: tokenMeterDirectory), 0o700)
        XCTAssertEqual(try permissions(at: accountsDirectory), 0o700)
    }

    func testLoadingSetsAccountFilesOfAnOlderVersionToOwnerOnly() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let healthy = AccountRecord(
            providerId: "anthropic",
            accountRef: "healthy-account",
            displayName: "Healthy",
            credentialRevision: 1
        )
        try ProviderManagementStore(storageDirectory: directory).upsert(account: healthy)
        let files = ["anthropic.json", "cursor.json"].map { directory.appendingPathComponent($0) }
        try Data("{not-json".utf8).write(to: files[1])
        for file in files {
            try FileManager.default.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o644))], ofItemAtPath: file.path)
        }

        let reloaded = try ProviderManagementStore(storageDirectory: directory)

        XCTAssertEqual(try files.map { try permissions(at: $0) }, [0o600, 0o600])
        XCTAssertEqual(try reloaded.accounts(forProvider: "anthropic"), [healthy])
    }

    func testUpsertOverDamagedFileBacksUpOriginalBytesWithOwnerOnlyMode() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let providerId = "cursor"
        let providerFileURL = directory.appendingPathComponent("\(providerId).json")
        let seed = try ProviderManagementStore(storageDirectory: directory)
        try seed.upsert(account: AccountRecord(
            providerId: providerId,
            accountRef: "broken-account",
            displayName: "Broken",
            credentialRevision: 1
        ))
        let damagedBytes = Data("{\"accounts\":[broken".utf8)
        try damagedBytes.write(to: providerFileURL)
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o644))],
            ofItemAtPath: providerFileURL.path
        )

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(reloaded.loadErrors.map(\.fileName), ["\(providerId).json"])

        let replacement = AccountRecord(
            providerId: providerId,
            accountRef: "recovered-account",
            displayName: "Recovered",
            credentialRevision: 1
        )
        try reloaded.upsert(account: replacement)
        XCTAssertEqual(try reloaded.accounts(forProvider: providerId), [replacement])
        XCTAssertEqual(try permissions(at: providerFileURL), 0o600)

        let backupURL = reloaded.backupFileURL(forProvider: providerId)
        XCTAssertEqual(backupURL.lastPathComponent, "cursor.json.backup")
        XCTAssertNotEqual(backupURL.pathExtension, "json")
        XCTAssertEqual(try Data(contentsOf: backupURL), damagedBytes)
        XCTAssertEqual(try permissions(at: backupURL), 0o600)
        XCTAssertEqual(try backupFileNames(in: directory), ["cursor.json.backup"])

        // A normal rewrite keeps the original backup byte-identical.
        let second = AccountRecord(
            providerId: providerId,
            accountRef: "second-account",
            displayName: "Second",
            credentialRevision: 1
        )
        try reloaded.upsert(account: second)
        XCTAssertEqual(try Data(contentsOf: backupURL), damagedBytes)
        XCTAssertEqual(try permissions(at: backupURL), 0o600)
        XCTAssertEqual(try backupFileNames(in: directory), ["cursor.json.backup"])
    }

    func testAFileDamagedWhileTheStoreIsOpenIsBackedUpEachTime() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("cursor.json")
        let accounts = ["first", "second"].map {
            AccountRecord(
                providerId: "cursor", accountRef: $0, displayName: $0, credentialRevision: 1)
        }
        let store = try ProviderManagementStore(storageDirectory: directory)
        let backup = store.backupFileURL(forProvider: "cursor")
        let secondBackup = backup.deletingLastPathComponent()
            .appendingPathComponent("\(backup.lastPathComponent)-2")
        try store.upsert(account: accounts[0])

        try Data("{first damage".utf8).write(to: file)
        try store.upsert(account: accounts[1])
        XCTAssertEqual(try Data(contentsOf: backup), Data("{first damage".utf8))
        XCTAssertEqual(try permissions(at: backup), 0o600)
        XCTAssertFalse(FileManager.default.fileExists(atPath: secondBackup.path))
        XCTAssertEqual(
            try ProviderManagementStore(storageDirectory: directory).accounts(forProvider: "cursor"),
            accounts)

        try Data("{second damage".utf8).write(to: file)
        try store.removeAccount(providerId: "cursor", accountRef: "unknown")
        XCTAssertEqual(try Data(contentsOf: file), Data("{second damage".utf8))
        try store.removeAccount(providerId: "cursor", accountRef: "first")
        XCTAssertEqual(try Data(contentsOf: backup), Data("{first damage".utf8))
        XCTAssertEqual(try Data(contentsOf: secondBackup), Data("{second damage".utf8))
        XCTAssertEqual(try permissions(at: backup), 0o600)
        XCTAssertEqual(try permissions(at: secondBackup), 0o600)

        try Data("{third damage".utf8).write(to: file)
        try store.removeAccount(providerId: "cursor", accountRef: "second")
        XCTAssertEqual(try Data(contentsOf: backup), Data("{first damage".utf8))
        XCTAssertEqual(try Data(contentsOf: secondBackup), Data("{third damage".utf8))
        XCTAssertEqual(try permissions(at: backup), 0o600)
        XCTAssertEqual(try permissions(at: secondBackup), 0o600)
        XCTAssertEqual(
            try backupFileNames(in: directory),
            ["cursor.json.backup", "cursor.json.backup-2"]
        )
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))

        // Damage identical to either copy writes nothing new.
        try Data("{first damage".utf8).write(to: file)
        try store.upsert(account: accounts[0])
        XCTAssertEqual(try Data(contentsOf: backup), Data("{first damage".utf8))
        XCTAssertEqual(try Data(contentsOf: secondBackup), Data("{third damage".utf8))
        XCTAssertEqual(
            try backupFileNames(in: directory),
            ["cursor.json.backup", "cursor.json.backup-2"]
        )
        XCTAssertEqual(try permissions(at: backup), 0o600)
        XCTAssertEqual(try permissions(at: secondBackup), 0o600)
    }

    func testUnreadableDamagedFileIsNotReplacedAndThrowsTypedError() throws {
        try XCTSkipIf(geteuid() == 0, "permission-based unreadable file is not enforceable as root")
        let directory = makeTempDirectory()
        let providerFileURL = directory.appendingPathComponent("cursor.json")
        defer {
            try? FileManager.default.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o600))],
                ofItemAtPath: providerFileURL.path
            )
            try? FileManager.default.removeItem(at: directory)
        }

        let providerId = "cursor"
        let seed = try ProviderManagementStore(storageDirectory: directory)
        try seed.upsert(account: AccountRecord(
            providerId: providerId,
            accountRef: "broken-account",
            displayName: "Broken",
            credentialRevision: 1
        ))
        let damagedBytes = Data("{not-json".utf8)
        try damagedBytes.write(to: providerFileURL)

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        let loadError = try XCTUnwrap(reloaded.loadErrors.first)
        XCTAssertEqual(loadError.kind, .corruptFile)
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o000))],
            ofItemAtPath: providerFileURL.path
        )

        let replacement = AccountRecord(
            providerId: providerId,
            accountRef: "replacement",
            displayName: "Replacement",
            credentialRevision: 1
        )
        XCTAssertThrowsError(try reloaded.upsert(account: replacement)) { error in
            guard let storeError = error as? ProviderManagementStoreError else {
                return XCTFail("expected ProviderManagementStoreError, got \(error)")
            }
            XCTAssertEqual(storeError.kind, .unreadableFile)
            XCTAssertEqual(storeError.fileName, "cursor.json")
            XCTAssertEqual(storeError.providerId, providerId)
        }
        XCTAssertFalse(FileManager.default.fileExists(
            atPath: reloaded.backupFileURL(forProvider: providerId).path
        ))
        XCTAssertTrue(FileManager.default.fileExists(atPath: providerFileURL.path))

        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o600))],
            ofItemAtPath: providerFileURL.path
        )
        XCTAssertEqual(try Data(contentsOf: providerFileURL), damagedBytes)
        XCTAssertEqual(try reloaded.accounts(forProvider: providerId), [])
        XCTAssertEqual(reloaded.loadErrors.count, 1)
    }

    func testRemoveAccountOfUnknownAccountLeavesDamagedFileUntouched() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let providerId = "cursor"
        let providerFileURL = directory.appendingPathComponent("\(providerId).json")
        let seed = try ProviderManagementStore(storageDirectory: directory)
        try seed.upsert(account: AccountRecord(
            providerId: providerId,
            accountRef: "broken-account",
            displayName: "Broken",
            credentialRevision: 1
        ))
        let damagedBytes = Data("{not-json".utf8)
        try damagedBytes.write(to: providerFileURL)

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(reloaded.loadErrors.map(\.fileName), ["\(providerId).json"])

        try reloaded.removeAccount(providerId: providerId, accountRef: "unknown-account")

        XCTAssertEqual(try Data(contentsOf: providerFileURL), damagedBytes)
        XCTAssertFalse(FileManager.default.fileExists(
            atPath: reloaded.backupFileURL(forProvider: providerId).path
        ))
        XCTAssertEqual(reloaded.loadErrors.count, 1)
        XCTAssertEqual(try reloaded.accounts(forProvider: providerId), [])
    }

    func testDamagedFileBackupIsNotLoadedAsAnAccountFileAfterRestart() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }

        let providerId = "cursor"
        let healthy = AccountRecord(
            providerId: "anthropic",
            accountRef: "healthy-account",
            displayName: "Healthy",
            credentialRevision: 1
        )
        let seed = try ProviderManagementStore(storageDirectory: directory)
        try seed.upsert(account: healthy)
        try seed.upsert(account: AccountRecord(
            providerId: providerId,
            accountRef: "broken-account",
            displayName: "Broken",
            credentialRevision: 1
        ))
        let damagedBytes = Data("{not-json".utf8)
        try damagedBytes.write(to: directory.appendingPathComponent("\(providerId).json"))

        let reloaded = try ProviderManagementStore(storageDirectory: directory)
        let replacement = AccountRecord(
            providerId: providerId,
            accountRef: "replacement",
            displayName: "Replacement",
            credentialRevision: 1
        )
        try reloaded.upsert(account: replacement)
        let backupURL = reloaded.backupFileURL(forProvider: providerId)
        let secondBackupURL = backupURL.deletingLastPathComponent()
            .appendingPathComponent("\(backupURL.lastPathComponent)-2")
        XCTAssertTrue(FileManager.default.fileExists(atPath: backupURL.path))
        XCTAssertEqual(try Data(contentsOf: backupURL), damagedBytes)
        XCTAssertNotEqual(backupURL.pathExtension, "json")

        let secondDamagedBytes = Data("{second-damage".utf8)
        try secondDamagedBytes.write(to: directory.appendingPathComponent("\(providerId).json"))
        let secondReplacement = AccountRecord(
            providerId: providerId,
            accountRef: "replacement-2",
            displayName: "Replacement Two",
            credentialRevision: 1
        )
        try reloaded.upsert(account: secondReplacement)
        XCTAssertEqual(try Data(contentsOf: backupURL), damagedBytes)
        XCTAssertEqual(try Data(contentsOf: secondBackupURL), secondDamagedBytes)
        XCTAssertNotEqual(secondBackupURL.pathExtension, "json")
        XCTAssertEqual(
            try backupFileNames(in: directory),
            ["cursor.json.backup", "cursor.json.backup-2"]
        )

        let restarted = try ProviderManagementStore(storageDirectory: directory)
        XCTAssertEqual(restarted.loadErrors, [])
        XCTAssertEqual(
            try restarted.accounts(forProvider: providerId),
            [replacement, secondReplacement]
        )
        XCTAssertEqual(try restarted.accounts(forProvider: "anthropic"), [healthy])
        XCTAssertEqual(try permissions(at: backupURL), 0o600)
        XCTAssertEqual(try permissions(at: secondBackupURL), 0o600)
    }

    private func permissions(at url: URL) throws -> Int {
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        let permissions = try XCTUnwrap(attributes[.posixPermissions] as? NSNumber)
        return permissions.intValue
    }

    private func backupFileNames(in directory: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: directory.path)
            .filter { $0.contains(".backup") }
            .sorted()
    }

    private static func registryResourceData() throws -> Data {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        return try Data(contentsOf: root.appendingPathComponent(
            "Sources/TokenMeterCore/Resources/provider-capabilities.json"
        ))
    }
}
