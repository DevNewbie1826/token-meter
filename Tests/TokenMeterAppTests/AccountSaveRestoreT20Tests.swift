import Darwin
import Foundation
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

/// The real file-backed credential store, with a way to make one delete throw
/// (a storage write failure on the replaced login).
private final class RefusingDeleteCredentialStore: CredentialStoreProtocol, @unchecked Sendable {
    private let real: AuthFileCredentialStore
    private let lock = NSLock()
    private var refused: Set<String> = []

    init(real: AuthFileCredentialStore) {
        self.real = real
    }

    func refuseDelete(for accountRef: String) {
        lock.lock()
        refused.insert(accountRef)
        lock.unlock()
    }

    @discardableResult
    func save(credential: BridgeCredential, for accountRef: String) throws -> Int {
        try real.save(credential: credential, for: accountRef)
    }

    func load(for accountRef: String) throws -> StoredCredential? {
        try real.load(for: accountRef)
    }

    func delete(for accountRef: String) throws {
        lock.lock()
        let shouldRefuse = refused.contains(accountRef)
        lock.unlock()
        if shouldRefuse {
            throw CocoaError(.fileWriteNoPermission)
        }
        try real.delete(for: accountRef)
    }
}

@MainActor
final class AccountSaveRestoreT20Tests: XCTestCase {
    private func makeStoreDirectories() throws -> (
        root: URL, logins: URL, records: URL
    ) {
        let root = temporaryStoreDirectory()
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let logins = root.appendingPathComponent("auth.json", isDirectory: false)
        let records = root.appendingPathComponent("ProviderAccounts", isDirectory: true)
        return (root, logins, records)
    }

    private func stubLogin(_ bridge: AppTestBridge, secret: String) {
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 1,
                credential: .staticCredential(kind: .apiKey, secret: secret)
            ))
        }
    }

    private func credentialRefs(_ store: AuthFileCredentialStore) throws -> Set<String> {
        guard FileManager.default.fileExists(atPath: store.fileURL.path) else { return [] }
        let object = try JSONSerialization.jsonObject(
            with: Data(contentsOf: store.fileURL)
        ) as? [String: Any]
        let credentials = object?["credentials"] as? [String: Any] ?? [:]
        return Set(credentials.keys)
    }

    /// (a) Delete of the replaced login fails: the record names it until the
    /// next start deletes exactly it; other logins and a login no record names
    /// stay.
    func testReplacedOldLoginDeleteFailureIsSweptOnRestartAndOtherLoginsStay() async throws {
        let paths = try makeStoreDirectories()
        defer { try? FileManager.default.removeItem(at: paths.root) }

        let realCredentials = AuthFileCredentialStore(fileURL: paths.logins)
        let credentials = RefusingDeleteCredentialStore(real: realCredentials)
        let metadata = try ProviderManagementStore(storageDirectory: paths.records)
        let bridge = AppTestBridge()
        stubLogin(bridge, secret: "invented-first-login")
        let model = TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            providerManagementStore: metadata
        )
        _ = try realCredentials.save(
            credential: .staticCredential(kind: .apiKey, secret: "invented-other"),
            for: "minimax-code:kept"
        )
        try metadata.upsert(account: AccountRecord(
            providerId: "minimax-code",
            accountRef: "minimax-code:kept",
            displayName: "Kept",
            credentialRevision: 1
        ))
        _ = try realCredentials.save(
            credential: .staticCredential(kind: .apiKey, secret: "invented-unnamed"),
            for: "no-record:unnamed"
        )

        await model.register(
            providerId: "synthetic",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "invented-typed-first")
        )
        let oldRef = try XCTUnwrap(model.accountRef(for: "synthetic"))
        XCTAssertNotNil(try realCredentials.load(for: oldRef))

        credentials.refuseDelete(for: oldRef)
        stubLogin(bridge, secret: "invented-second-login")
        await model.register(
            providerId: "synthetic",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "invented-typed-second"),
            replacingAccountRef: oldRef
        )

        let newRef = try XCTUnwrap(model.accountRef(for: "synthetic"))
        XCTAssertNotEqual(newRef, oldRef)
        XCTAssertEqual(
            model.managementError,
            UserFacingText.Management.previousLoginDeleteFailed
        )
        XCTAssertNotNil(try realCredentials.load(for: newRef))
        XCTAssertNotNil(
            try realCredentials.load(for: oldRef),
            "delete failed, so the record still names the replaced login"
        )

        let pendingMetadata = try ProviderManagementStore(storageDirectory: paths.records)
        let pending = try pendingMetadata.accounts(forProvider: "synthetic")
        XCTAssertEqual(pending.map(\.accountRef), [newRef])
        XCTAssertEqual(pending.first?.unusedRefs, [oldRef])

        let restartedCredentials = AuthFileCredentialStore(fileURL: paths.logins)
        let restarted = TokenMeterViewModel(
            credentialStore: restartedCredentials,
            bridge: AppTestBridge(),
            providerManagementStore: try ProviderManagementStore(storageDirectory: paths.records)
        )
        XCTAssertEqual(restarted.accountRef(for: "synthetic"), newRef)
        XCTAssertNil(try restartedCredentials.load(for: oldRef), "the replaced login is gone")
        XCTAssertNotNil(try restartedCredentials.load(for: newRef))
        XCTAssertNotNil(
            try restartedCredentials.load(for: "minimax-code:kept"),
            "another account's login is untouched"
        )
        XCTAssertNotNil(
            try restartedCredentials.load(for: "no-record:unnamed"),
            "a login no record names is never swept"
        )
        let cleared = try ProviderManagementStore(storageDirectory: paths.records)
            .accounts(forProvider: "synthetic")
        XCTAssertEqual(cleared.map(\.accountRef), [newRef])
        XCTAssertNil(cleared.first?.unusedRefs)
    }

    /// Another new login before the old login could be deleted: no named ref
    /// is lost, and the next start deletes both.
    func testASecondReplacementBeforeCleanupKeepsBothNamedRefs() async throws {
        let paths = try makeStoreDirectories()
        defer { try? FileManager.default.removeItem(at: paths.root) }

        let realCredentials = AuthFileCredentialStore(fileURL: paths.logins)
        let credentials = RefusingDeleteCredentialStore(real: realCredentials)
        let metadata = try ProviderManagementStore(storageDirectory: paths.records)
        let bridge = AppTestBridge()
        stubLogin(bridge, secret: "invented-first-login")
        let model = TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            providerManagementStore: metadata
        )

        await model.register(
            providerId: "synthetic",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "invented-typed-first")
        )
        let firstRef = try XCTUnwrap(model.accountRef(for: "synthetic"))

        credentials.refuseDelete(for: firstRef)
        stubLogin(bridge, secret: "invented-second-login")
        await model.register(
            providerId: "synthetic",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "invented-typed-second"),
            replacingAccountRef: firstRef
        )
        let secondRef = try XCTUnwrap(model.accountRef(for: "synthetic"))
        XCTAssertNotEqual(secondRef, firstRef)
        XCTAssertEqual(
            model.managementError,
            UserFacingText.Management.previousLoginDeleteFailed
        )

        credentials.refuseDelete(for: secondRef)
        stubLogin(bridge, secret: "invented-third-login")
        await model.register(
            providerId: "synthetic",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "invented-typed-third"),
            replacingAccountRef: secondRef
        )
        let thirdRef = try XCTUnwrap(model.accountRef(for: "synthetic"))
        XCTAssertNotEqual(thirdRef, secondRef)
        XCTAssertEqual(
            model.managementError,
            UserFacingText.Management.previousLoginDeleteFailed
        )

        let pending = try ProviderManagementStore(storageDirectory: paths.records)
            .accounts(forProvider: "synthetic")
        XCTAssertEqual(pending.map(\.accountRef), [thirdRef])
        XCTAssertEqual(
            Set(pending.first?.unusedRefs ?? []),
            Set([firstRef, secondRef]),
            "no named ref is lost when another new login comes first"
        )
        XCTAssertEqual(pending.first?.unusedRefs?.count, 2)

        let restartedCredentials = AuthFileCredentialStore(fileURL: paths.logins)
        let restarted = TokenMeterViewModel(
            credentialStore: restartedCredentials,
            bridge: AppTestBridge(),
            providerManagementStore: try ProviderManagementStore(storageDirectory: paths.records)
        )
        XCTAssertEqual(restarted.accountRef(for: "synthetic"), thirdRef)
        XCTAssertNil(try restartedCredentials.load(for: firstRef))
        XCTAssertNil(try restartedCredentials.load(for: secondRef))
        XCTAssertNotNil(try restartedCredentials.load(for: thirdRef))
        XCTAssertNil(
            try ProviderManagementStore(storageDirectory: paths.records)
                .accounts(forProvider: "synthetic").first?.unusedRefs
        )
    }

    /// (b) Record removal fails: the message is shown, the account stays, and
    /// a second removal ends it.
    func testFailedRecordRemovalShowsMessageAndSecondRemovalEndsIt() async throws {
        let paths = try makeStoreDirectories()
        let recordFile = paths.records.appendingPathComponent("synthetic.json")
        defer {
            try? FileManager.default.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o600))],
                ofItemAtPath: recordFile.path
            )
            try? FileManager.default.removeItem(at: paths.root)
        }

        let credentials = AuthFileCredentialStore(fileURL: paths.logins)
        let metadata = try ProviderManagementStore(storageDirectory: paths.records)
        let bridge = AppTestBridge()
        stubLogin(bridge, secret: "invented-remove-login")
        let model = TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            providerManagementStore: metadata
        )
        await model.register(
            providerId: "synthetic",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "invented-typed-remove")
        )
        let accountRef = try XCTUnwrap(model.accountRef(for: "synthetic"))
        XCTAssertNotNil(try credentials.load(for: accountRef))

        try XCTSkipIf(geteuid() == 0, "permission-based read failure is not enforceable as root")
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o000))],
            ofItemAtPath: recordFile.path
        )

        model.remove(providerId: "synthetic")

        XCTAssertEqual(
            model.managementError,
            UserFacingText.Management.removalFailed
        )
        XCTAssertTrue(model.isRegistered("synthetic"), "the failed removal keeps the account")
        XCTAssertNotNil(model.card(for: "synthetic"))
        XCTAssertNotNil(
            try credentials.load(for: accountRef),
            "a metadata failure must keep the account's login"
        )

        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o600))],
            ofItemAtPath: recordFile.path
        )
        model.remove(providerId: "synthetic")

        XCTAssertNil(model.managementError)
        XCTAssertFalse(model.isRegistered("synthetic"))
        XCTAssertNil(model.card(for: "synthetic"))
        XCTAssertNil(try credentials.load(for: accountRef))
        XCTAssertTrue(
            try ProviderManagementStore(storageDirectory: paths.records)
                .accounts(forProvider: "synthetic").isEmpty
        )
    }

    func testCredentialDeleteFailureStillRemovesMetadataAndLeavesNoListedAccount() async throws {
        let paths = try makeStoreDirectories()
        defer { try? FileManager.default.removeItem(at: paths.root) }
        let credentials = AppTestCredentialStore()
        let metadata = try ProviderManagementStore(storageDirectory: paths.records)
        let bridge = AppTestBridge()
        stubLogin(bridge, secret: "invented-remove-login")
        let model = TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            providerManagementStore: metadata
        )
        await model.register(
            providerId: "synthetic",
            method: .apiKey,
            inputs: LoginInputs(apiKey: "invented-typed-remove")
        )
        let accountRef = try XCTUnwrap(model.accountRef(for: "synthetic"))
        credentials.failsDeleting = true

        model.remove(providerId: "synthetic", accountRef: accountRef)

        XCTAssertEqual(
            model.managementError,
            UserFacingText.Management.previousLoginDeleteFailed
        )
        XCTAssertFalse(model.isRegistered("synthetic"))
        XCTAssertNil(model.card(for: "synthetic"))
        XCTAssertTrue(
            try ProviderManagementStore(storageDirectory: paths.records)
                .accounts(forProvider: "synthetic").isEmpty,
            "the record leaves before its login, so the account is not listed"
        )
        XCTAssertNotNil(
            credentials.stored(for: accountRef),
            "only an unlisted credential can remain when its delete fails"
        )
    }

    /// (c) A record left without its login after a restart asks for a login,
    /// and removal works.
    func testRecordLeftWithoutItsLoginAfterRestartShowsMissingCredentialAndRemoves() async throws {
        let paths = try makeStoreDirectories()
        defer { try? FileManager.default.removeItem(at: paths.root) }

        let metadata = try ProviderManagementStore(storageDirectory: paths.records)
        try metadata.upsert(account: AccountRecord(
            providerId: "synthetic",
            accountRef: "synthetic:missing",
            displayName: "Missing",
            credentialRevision: 1
        ))
        let credentials = AuthFileCredentialStore(fileURL: paths.logins)
        let model = TokenMeterViewModel(
            credentialStore: credentials,
            bridge: AppTestBridge(),
            providerManagementStore: try ProviderManagementStore(storageDirectory: paths.records)
        )
        XCTAssertTrue(model.isRegistered("synthetic"))
        await model.refresh(providerId: "synthetic")
        XCTAssertEqual(model.card(for: "synthetic")?.error, .missingCredential)

        model.remove(providerId: "synthetic")

        XCTAssertNil(model.managementError)
        XCTAssertFalse(model.isRegistered("synthetic"))
        XCTAssertNil(model.card(for: "synthetic"))
        XCTAssertTrue(
            try ProviderManagementStore(storageDirectory: paths.records)
                .accounts(forProvider: "synthetic").isEmpty
        )
    }

    private enum CrashKind: String, CaseIterable {
        case firstAfterRecord
        case firstAfterCredential
        case afterMark
        case afterSaveNew
        case afterMove
        case afterFinal
        case chainedPending
    }

    /// L020/T20: stop after each write of a first login and of a replacement,
    /// restart: no login stays in auth.json that no record names, except the
    /// ones that were there before.
    func testCrashAfterEachWriteLeavesNoLoginWithoutARecord() async throws {
        let oldRef = "synthetic:old"
        let secondRef = "synthetic:second"
        let newRef = "synthetic:new"
        let earlierRef = "synthetic:earlier"
        let firstNewRef = "openai-codex:new"
        let keptRef = "minimax-code:kept"
        let unnamedRef = "no-record:unnamed"
        let replacements: Set<CrashKind> = [
            .afterMark, .afterSaveNew, .afterMove, .afterFinal, .chainedPending,
        ]

        for kind in CrashKind.allCases {
            let paths = try makeStoreDirectories()
            defer { try? FileManager.default.removeItem(at: paths.root) }
            let metadata = try ProviderManagementStore(storageDirectory: paths.records)
            let credentials = AuthFileCredentialStore(fileURL: paths.logins)
            _ = try credentials.save(
                credential: .staticCredential(kind: .apiKey, secret: "invented-kept"),
                for: keptRef
            )
            try metadata.upsert(account: AccountRecord(
                providerId: "minimax-code",
                accountRef: keptRef,
                displayName: "Kept",
                credentialRevision: 1
            ))
            _ = try credentials.save(
                credential: .staticCredential(kind: .apiKey, secret: "invented-unnamed"),
                for: unnamedRef
            )
            if replacements.contains(kind) {
                _ = try credentials.save(
                    credential: .staticCredential(kind: .apiKey, secret: "invented-old"),
                    for: oldRef
                )
                try metadata.upsert(account: AccountRecord(
                    providerId: "synthetic",
                    accountRef: oldRef,
                    displayName: "Old",
                    credentialRevision: 1
                ))
                _ = try credentials.save(
                    credential: .staticCredential(kind: .apiKey, secret: "invented-second"),
                    for: secondRef
                )
                try metadata.upsert(account: AccountRecord(
                    providerId: "synthetic",
                    accountRef: secondRef,
                    displayName: "Second",
                    credentialRevision: 1
                ))
            }

            var expectedOrder: [String] = []
            var expectedAuth: Set<String> = [keptRef, unnamedRef]
            switch kind {
            case .firstAfterRecord:
                try metadata.upsert(account: AccountRecord(
                    providerId: "openai-codex",
                    accountRef: firstNewRef,
                    displayName: "First",
                    credentialRevision: 1
                ))
            case .firstAfterCredential:
                try metadata.upsert(account: AccountRecord(
                    providerId: "openai-codex",
                    accountRef: firstNewRef,
                    displayName: "First",
                    credentialRevision: 1
                ))
                _ = try credentials.save(
                    credential: .staticCredential(kind: .apiKey, secret: "invented-new-first"),
                    for: firstNewRef
                )
                expectedAuth.insert(firstNewRef)
            case .afterMark:
                try metadata.upsert(account: AccountRecord(
                    providerId: "synthetic",
                    accountRef: oldRef,
                    displayName: "Old",
                    credentialRevision: 1,
                    unusedRefs: [newRef]
                ))
                expectedOrder = [oldRef, secondRef]
                expectedAuth.formUnion([oldRef, secondRef])
            case .afterSaveNew:
                try metadata.upsert(account: AccountRecord(
                    providerId: "synthetic",
                    accountRef: oldRef,
                    displayName: "Old",
                    credentialRevision: 1,
                    unusedRefs: [newRef]
                ))
                _ = try credentials.save(
                    credential: .staticCredential(kind: .apiKey, secret: "invented-new"),
                    for: newRef
                )
                expectedOrder = [oldRef, secondRef]
                expectedAuth.formUnion([oldRef, secondRef])
            case .afterMove:
                _ = try credentials.save(
                    credential: .staticCredential(kind: .apiKey, secret: "invented-new"),
                    for: newRef
                )
                try metadata.upsert(account: AccountRecord(
                    providerId: "synthetic",
                    accountRef: newRef,
                    displayName: "Old",
                    credentialRevision: 1,
                    unusedRefs: [oldRef]
                ), replacing: oldRef)
                expectedOrder = [newRef, secondRef]
                expectedAuth.formUnion([newRef, secondRef])
            case .afterFinal:
                _ = try credentials.save(
                    credential: .staticCredential(kind: .apiKey, secret: "invented-new"),
                    for: newRef
                )
                try credentials.delete(for: oldRef)
                try metadata.upsert(account: AccountRecord(
                    providerId: "synthetic",
                    accountRef: newRef,
                    displayName: "Old",
                    credentialRevision: 1
                ), replacing: oldRef)
                expectedOrder = [newRef, secondRef]
                expectedAuth.formUnion([newRef, secondRef])
            case .chainedPending:
                _ = try credentials.save(
                    credential: .staticCredential(kind: .apiKey, secret: "invented-earlier"),
                    for: earlierRef
                )
                _ = try credentials.save(
                    credential: .staticCredential(kind: .apiKey, secret: "invented-new"),
                    for: newRef
                )
                try metadata.upsert(account: AccountRecord(
                    providerId: "synthetic",
                    accountRef: newRef,
                    displayName: "Old",
                    credentialRevision: 1,
                    unusedRefs: [oldRef, earlierRef]
                ), replacing: oldRef)
                expectedOrder = [newRef, secondRef]
                expectedAuth.formUnion([newRef, secondRef])
            }

            let restartedCredentials = AuthFileCredentialStore(fileURL: paths.logins)
            let model = TokenMeterViewModel(
                credentialStore: restartedCredentials,
                bridge: AppTestBridge(),
                providerManagementStore: try ProviderManagementStore(storageDirectory: paths.records)
            )
            XCTAssertEqual(
                try credentialRefs(restartedCredentials), expectedAuth, kind.rawValue)
            let reloaded = try ProviderManagementStore(storageDirectory: paths.records)
            if replacements.contains(kind) {
                let records = try reloaded.accounts(forProvider: "synthetic")
                XCTAssertEqual(records.map(\.accountRef), expectedOrder, kind.rawValue)
                XCTAssertNil(records.first?.unusedRefs, kind.rawValue)
                XCTAssertEqual(model.accountRef(for: "synthetic"), expectedOrder.first, kind.rawValue)
            } else if kind == .firstAfterRecord {
                XCTAssertTrue(model.isRegistered("openai-codex"), kind.rawValue)
                await model.refresh(providerId: "openai-codex")
                XCTAssertEqual(model.card(for: "openai-codex")?.error, .missingCredential)
                model.remove(providerId: "openai-codex")
                XCTAssertFalse(model.isRegistered("openai-codex"))
                XCTAssertTrue(
                    try ProviderManagementStore(storageDirectory: paths.records)
                        .accounts(forProvider: "openai-codex").isEmpty,
                    kind.rawValue
                )
            } else {
                XCTAssertEqual(model.accountRef(for: "openai-codex"), firstNewRef, kind.rawValue)
                await model.refresh(providerId: "openai-codex")
                XCTAssertNil(model.card(for: "openai-codex")?.error, kind.rawValue)
                let records = try ProviderManagementStore(storageDirectory: paths.records)
                    .accounts(forProvider: "openai-codex")
                XCTAssertEqual(records.map(\.accountRef), [firstNewRef], kind.rawValue)
                XCTAssertNil(records.first?.unusedRefs, kind.rawValue)
            }
        }
    }
}
