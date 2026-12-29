import Foundation
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

/// Stored logins of providers that left the catalog stay until the person
/// removes exactly the chosen provider.
@MainActor
final class RemovedProviderLoginsTests: XCTestCase {
    private let removedProviders: [(providerId: String, login: BridgeCredential?)] = [
        (
            "google-antigravity",
            .oauth(
                access: "invented-access",
                refresh: "invented-refresh",
                expiresAtMs: 1_787_011_200_000,
                identity: ["email": "old@example.invalid"]
            )
        ),
        (
            "google-gemini-cli",
            .oauth(access: "invented-access-2", refresh: "invented-refresh-2")
        ),
        ("ollama", nil),
        (
            "ollama-cloud",
            .staticCredential(kind: .apiKey, secret: "invented-old-key")
        ),
    ]

    private func authKeys(_ credentials: AuthFileCredentialStore) throws -> Set<String> {
        let data = try Data(contentsOf: credentials.fileURL)
        let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        let entries = object?["credentials"] as? [String: Any] ?? [:]
        return Set(entries.keys)
    }

    private func recordFile(_ records: URL, _ providerId: String) -> URL {
        records.appendingPathComponent("\(providerId).json")
    }

    func testRemovingOneRemovedProvidersLoginLeavesTheOthersAndTheKeptAccount() async throws {
        let root = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let records = root.appendingPathComponent("ProviderAccounts", isDirectory: true)
        let logins = root.appendingPathComponent("auth.json", isDirectory: false)
        let seed = try ProviderManagementStore(storageDirectory: records)
        let credentials = AuthFileCredentialStore(fileURL: logins)
        for (providerId, login) in removedProviders {
            let ref = "\(providerId):old"
            let revision = try login.map {
                try credentials.save(credential: $0, for: ref)
            } ?? 0
            try seed.upsert(account: AccountRecord(
                providerId: providerId,
                accountRef: ref,
                displayName: "Old",
                credentialRevision: revision
            ))
        }
        let keptLogin = BridgeCredential.staticCredential(kind: .apiKey, secret: "invented-kept-key")
        try seed.upsert(account: AccountRecord(
            providerId: "minimax-code",
            accountRef: "minimax-code:kept",
            displayName: "Kept",
            credentialRevision: try credentials.save(
                credential: keptLogin, for: "minimax-code:kept")
        ))
        let keyBefore = try authKeys(credentials)
        let bytesBefore = Dictionary(uniqueKeysWithValues: try removedProviders.map { item in
            (item.providerId, try Data(contentsOf: recordFile(records, item.providerId)))
        })
        let keptBytes = try Data(contentsOf: recordFile(records, "minimax-code"))

        let model = TokenMeterViewModel(
            credentialStore: credentials,
            bridge: AppTestBridge(),
            providerManagementStore: try ProviderManagementStore(storageDirectory: records)
        )
        await model.refresh(providerId: "minimax-code")
        XCTAssertEqual(
            model.unlistedProviderLogins.map(\.providerId),
            removedProviders.map(\.providerId).sorted()
        )
        XCTAssertEqual(Set(model.cards.map(\.provider.id)), ["minimax-code"])
        XCTAssertEqual(try authKeys(credentials), keyBefore, "start and refresh remove nothing")
        for (providerId, _) in removedProviders {
            XCTAssertEqual(
                try Data(contentsOf: recordFile(records, providerId)),
                bytesBefore[providerId],
                "start and refresh keep \(providerId)"
            )
        }

        model.removeStoredLogins(providerId: "google-antigravity")

        XCTAssertNil(model.managementError)
        XCTAssertEqual(
            model.unlistedProviderLogins.map(\.providerId),
            ["google-gemini-cli", "ollama", "ollama-cloud"]
        )
        XCTAssertFalse(
            FileManager.default.fileExists(atPath: recordFile(records, "google-antigravity").path)
        )
        XCTAssertNil(try credentials.load(for: "google-antigravity:old"))
        let keyAfter = try authKeys(credentials)
        XCTAssertEqual(keyAfter, keyBefore.subtracting(["google-antigravity:old"]))

        for (providerId, login) in removedProviders where providerId != "google-antigravity" {
            XCTAssertEqual(
                try Data(contentsOf: recordFile(records, providerId)),
                bytesBefore[providerId],
                "\(providerId) record stays byte-identical"
            )
            let ref = "\(providerId):old"
            if let login {
                let stored = try credentials.load(for: ref)
                XCTAssertTrue(stored?.credential == login, "\(providerId) login stays")
            } else {
                XCTAssertNil(try credentials.load(for: ref))
            }
        }
        let reloaded = try ProviderManagementStore(storageDirectory: records)
        XCTAssertEqual(try reloaded.accounts(forProvider: "minimax-code").map(\.accountRef), ["minimax-code:kept"])
        XCTAssertEqual(try reloaded.accounts(forProvider: "ollama").map(\.accountRef), ["ollama:old"])
        XCTAssertEqual(
            try reloaded.accounts(forProvider: "ollama-cloud").map(\.accountRef),
            ["ollama-cloud:old"]
        )
        XCTAssertEqual(
            try reloaded.accounts(forProvider: "google-gemini-cli").map(\.accountRef),
            ["google-gemini-cli:old"]
        )
        XCTAssertTrue(try reloaded.accounts(forProvider: "google-antigravity").isEmpty)
        XCTAssertEqual(try Data(contentsOf: recordFile(records, "minimax-code")), keptBytes)
        let keptStored = try credentials.load(for: "minimax-code:kept")
        XCTAssertTrue(keptStored?.credential == keptLogin)
        XCTAssertTrue(model.isRegistered("minimax-code"))
        XCTAssertNotNil(model.card(for: "minimax-code"))
        XCTAssertFalse(model.isRegistered("google-gemini-cli"))
        XCTAssertNil(model.card(for: "google-gemini-cli"))
    }

    func testDamagedAuthFileLeavesRemovedProvidersLoginsAndRecordsUntouched() throws {
        let root = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let records = root.appendingPathComponent("ProviderAccounts", isDirectory: true)
        let logins = root.appendingPathComponent("auth.json", isDirectory: false)
        let seed = try ProviderManagementStore(storageDirectory: records)
        let credentials = AuthFileCredentialStore(fileURL: logins)
        for (providerId, login) in removedProviders {
            let ref = "\(providerId):old"
            let revision = try login.map {
                try credentials.save(credential: $0, for: ref)
            } ?? 0
            try seed.upsert(account: AccountRecord(
                providerId: providerId,
                accountRef: ref,
                displayName: "Old",
                credentialRevision: revision
            ))
        }
        try seed.upsert(account: AccountRecord(
            providerId: "minimax-code",
            accountRef: "minimax-code:kept",
            displayName: "Kept",
            credentialRevision: try credentials.save(
                credential: .staticCredential(kind: .apiKey, secret: "invented-kept-key"),
                for: "minimax-code:kept")
        ))
        let damaged = Data("{\"schemaVersion\":\"1.0.0\",\"credentials\":{\"truncated".utf8)
        try damaged.write(to: logins)
        let bytesBefore = Dictionary(uniqueKeysWithValues: try removedProviders.map { item in
            (item.providerId, try Data(contentsOf: recordFile(records, item.providerId)))
        })

        let model = TokenMeterViewModel(
            credentialStore: AuthFileCredentialStore(fileURL: logins),
            bridge: AppTestBridge(),
            providerManagementStore: try ProviderManagementStore(storageDirectory: records)
        )
        XCTAssertEqual(model.unlistedProviderLogins.count, 4)
        XCTAssertTrue(model.isRegistered("minimax-code"))

        model.removeStoredLogins(providerId: "google-antigravity")

        XCTAssertEqual(model.managementError, "저장된 로그인을 지우지 못했습니다.")
        XCTAssertEqual(try Data(contentsOf: logins), damaged, "a damaged auth.json is not touched")
        XCTAssertFalse(FileManager.default.fileExists(
            atPath: logins.appendingPathExtension("backup").path
        ))
        for (providerId, _) in removedProviders {
            XCTAssertEqual(
                try Data(contentsOf: recordFile(records, providerId)),
                bytesBefore[providerId],
                "\(providerId) record stays when its login could not be removed"
            )
        }
        XCTAssertEqual(model.unlistedProviderLogins.count, 4)
    }
}
