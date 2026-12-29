// File-based credential store contracts. Secrets live only in auth.json;
// tests isolate each case to its own temporary directory.
import Darwin
import Foundation
import XCTest
@testable import TokenMeterCore

final class AuthFileCredentialStoreTests: XCTestCase {
    func testStaticSecretSaveRoundTripsAndBumpsRevisions() throws {
        let (store, directory) = makeIsolatedStore()
        defer { try? FileManager.default.removeItem(at: directory) }

        XCTAssertEqual(try store.save(secret: "first-secret", for: testAccountRef), 1)
        XCTAssertEqual(
            try store.load(for: testAccountRef),
            StoredCredential(
                credential: .staticCredential(kind: .bearer, secret: "first-secret"),
                revision: 1
            )
        )

        XCTAssertEqual(try store.save(secret: "second-secret", for: testAccountRef), 2)
        XCTAssertEqual(
            try store.load(for: testAccountRef),
            StoredCredential(
                credential: .staticCredential(kind: .bearer, secret: "second-secret"),
                revision: 2
            )
        )
    }

    func testOAuthCredentialRoundTrips() throws {
        let (store, directory) = makeIsolatedStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let credential = BridgeCredential.oauth(
            access: "oauth-access",
            refresh: "oauth-refresh",
            expiresAtMs: testNowMs + 3_600_000,
            refreshEndpoint: "https://oauth.example.com/token",
            clientId: "client-id",
            identity: ["login": "octocat", "accountId": "42"]
        )

        XCTAssertEqual(try store.save(credential: credential, for: testAccountRef), 1)
        XCTAssertEqual(
            try store.load(for: testAccountRef),
            StoredCredential(credential: credential, revision: 1)
        )
    }

    func testNoneCredentialReturnsRevisionZeroAndClearsTheEntry() throws {
        let (store, directory) = makeIsolatedStore()
        defer { try? FileManager.default.removeItem(at: directory) }

        XCTAssertEqual(
            try store.save(
                credential: .staticCredential(kind: .apiKey, secret: "replace-me"),
                for: testAccountRef
            ),
            1
        )
        XCTAssertEqual(try store.save(credential: .none, for: testAccountRef), 0)
        XCTAssertNil(try store.load(for: testAccountRef))
    }

    func testDeleteThenLoadReturnsNil() throws {
        let (store, directory) = makeIsolatedStore()
        defer { try? FileManager.default.removeItem(at: directory) }

        XCTAssertEqual(try store.save(secret: "to-delete", for: testAccountRef), 1)
        try store.delete(for: testAccountRef)
        XCTAssertNil(try store.load(for: testAccountRef))
        try store.delete(for: testAccountRef)
        XCTAssertNil(try store.load(for: testAccountRef))
    }

    func testDataPersistsAcrossASecondStoreInstance() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let fileURL = directory.appendingPathComponent("auth.json")
        let first = AuthFileCredentialStore(fileURL: fileURL)

        XCTAssertEqual(try first.save(secret: "persisted-secret", for: testAccountRef), 1)

        let second = AuthFileCredentialStore(fileURL: fileURL)
        XCTAssertEqual(
            try second.load(for: testAccountRef),
            StoredCredential(
                credential: .staticCredential(kind: .bearer, secret: "persisted-secret"),
                revision: 1
            )
        )
    }

    func testCorruptFileMakesLoadThrowAndLaterSaveRecoversTheStore() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let fileURL = directory.appendingPathComponent("auth.json")
        try Data("{not-json".utf8).write(to: fileURL)
        let store = AuthFileCredentialStore(fileURL: fileURL)

        XCTAssertThrowsError(try store.load(for: testAccountRef)) { error in
            XCTAssertTrue(error is AuthFileCredentialStoreError)
        }

        XCTAssertEqual(try store.save(secret: "recovered-secret", for: testAccountRef), 1)
        XCTAssertEqual(
            try store.load(for: testAccountRef),
            StoredCredential(
                credential: .staticCredential(kind: .bearer, secret: "recovered-secret"),
                revision: 1
            )
        )
    }

    func testTemporaryFileIsCreatedOwnerOnlyAndNeverOverwrites() throws {
        let (store, directory) = makeIsolatedStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let temporary = store.fileURL.deletingLastPathComponent()
            .appendingPathComponent(".auth.json.tmp-test")
        defer { try? FileManager.default.removeItem(at: temporary) }

        try OwnerOnlyStoreFile.writeNewOwnerOnlyFile(Data("secret-bytes".utf8), to: temporary)

        XCTAssertEqual(try permissions(at: temporary), 0o600)
        XCTAssertEqual(try Data(contentsOf: temporary), Data("secret-bytes".utf8))
        XCTAssertThrowsError(
            try OwnerOnlyStoreFile.writeNewOwnerOnlyFile(Data("other".utf8), to: temporary)
        )
        XCTAssertEqual(try Data(contentsOf: temporary), Data("secret-bytes".utf8))
    }

    func testSavedFileHasOwnerReadWritePermissions() throws {
        let (store, directory) = makeIsolatedStore()
        defer { try? FileManager.default.removeItem(at: directory) }

        XCTAssertEqual(try store.save(secret: "permission-secret", for: testAccountRef), 1)

        let attributes = try FileManager.default.attributesOfItem(atPath: store.fileURL.path)
        let permissions = try XCTUnwrap(attributes[.posixPermissions] as? NSNumber)
        XCTAssertEqual(permissions.intValue, 0o600)
    }

    func testAbsentFileLoadsNilWhileDamagedFileThrowsTypedError() throws {
        let (store, directory) = makeIsolatedStore()
        defer { try? FileManager.default.removeItem(at: directory) }

        XCTAssertNil(try store.load(for: testAccountRef))

        try Data("{not-json".utf8).write(to: store.fileURL)
        XCTAssertThrowsError(try store.load(for: testAccountRef)) { error in
            guard let storeError = error as? AuthFileCredentialStoreError else {
                return XCTFail("expected AuthFileCredentialStoreError, got \(error)")
            }
            XCTAssertTrue(storeError.isDamaged)
            XCTAssertEqual(storeError.kind, .corrupt)
        }
    }

    func testDamagedFileBackupsKeepFirstAndSecondHoldsLatestDamage() throws {
        let directory = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let tokenMeterDirectory = directory.appendingPathComponent("TokenMeter", isDirectory: true)
        try FileManager.default.createDirectory(at: tokenMeterDirectory, withIntermediateDirectories: true)
        let fileURL = tokenMeterDirectory.appendingPathComponent("auth.json")
        let firstDamagedBytes = Data("{\"schemaVersion\":\"1.0.0\",\"credentials\":{broken".utf8)
        try firstDamagedBytes.write(to: fileURL)
        let store = AuthFileCredentialStore(fileURL: fileURL)

        XCTAssertEqual(try store.save(secret: "recovered-secret", for: testAccountRef), 1)

        let backupURL = store.backupFileURL
        let secondBackupURL = tokenMeterDirectory.appendingPathComponent("auth.json.backup-2")
        XCTAssertEqual(backupURL.lastPathComponent, "auth.json.backup")
        XCTAssertEqual(try Data(contentsOf: backupURL), firstDamagedBytes)
        XCTAssertEqual(try permissions(at: backupURL), 0o600)
        XCTAssertEqual(try permissions(at: store.fileURL), 0o600)
        XCTAssertEqual(try backupFileNames(in: tokenMeterDirectory), ["auth.json.backup"])

        // A normal rewrite keeps the first backup untouched.
        XCTAssertEqual(try store.save(secret: "second-secret", for: testAccountRef), 2)
        XCTAssertEqual(try Data(contentsOf: backupURL), firstDamagedBytes)
        XCTAssertEqual(try backupFileNames(in: tokenMeterDirectory), ["auth.json.backup"])

        // Second damage keeps the first backup and writes the second copy.
        let secondDamagedBytes = Data("{second-damage".utf8)
        try secondDamagedBytes.write(to: store.fileURL)
        XCTAssertEqual(try store.save(secret: "third-secret", for: testAccountRef), 1)
        XCTAssertEqual(try Data(contentsOf: backupURL), firstDamagedBytes)
        XCTAssertEqual(try Data(contentsOf: secondBackupURL), secondDamagedBytes)
        XCTAssertEqual(try permissions(at: backupURL), 0o600)
        XCTAssertEqual(try permissions(at: secondBackupURL), 0o600)
        XCTAssertEqual(
            try backupFileNames(in: tokenMeterDirectory),
            ["auth.json.backup", "auth.json.backup-2"]
        )

        // Third damage keeps the first backup and replaces only the second.
        let thirdDamagedBytes = Data("{third-damage".utf8)
        try thirdDamagedBytes.write(to: store.fileURL)
        XCTAssertEqual(try store.save(secret: "fourth-secret", for: testAccountRef), 1)
        XCTAssertEqual(try Data(contentsOf: backupURL), firstDamagedBytes)
        XCTAssertEqual(try Data(contentsOf: secondBackupURL), thirdDamagedBytes)
        XCTAssertEqual(try permissions(at: backupURL), 0o600)
        XCTAssertEqual(try permissions(at: secondBackupURL), 0o600)
        XCTAssertEqual(
            try backupFileNames(in: tokenMeterDirectory),
            ["auth.json.backup", "auth.json.backup-2"]
        )

        // Damage identical to either copy writes nothing new.
        try firstDamagedBytes.write(to: store.fileURL)
        XCTAssertEqual(try store.save(secret: "fifth-secret", for: testAccountRef), 1)
        XCTAssertEqual(try Data(contentsOf: backupURL), firstDamagedBytes)
        XCTAssertEqual(try Data(contentsOf: secondBackupURL), thirdDamagedBytes)
        try thirdDamagedBytes.write(to: store.fileURL)
        XCTAssertEqual(try store.save(secret: "sixth-secret", for: testAccountRef), 1)
        XCTAssertEqual(try Data(contentsOf: backupURL), firstDamagedBytes)
        XCTAssertEqual(try Data(contentsOf: secondBackupURL), thirdDamagedBytes)
        XCTAssertEqual(
            try backupFileNames(in: tokenMeterDirectory),
            ["auth.json.backup", "auth.json.backup-2"]
        )
    }

    func testUnreadableFileIsNeverOverwrittenWithoutBackup() throws {
        try XCTSkipIf(geteuid() == 0, "permission-based unreadable file is not enforceable as root")
        let (store, directory) = makeIsolatedStore()
        defer {
            try? FileManager.default.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o600))],
                ofItemAtPath: store.fileURL.path
            )
            try? FileManager.default.removeItem(at: directory)
        }
        let originalBytes = Data("{not-json".utf8)
        try originalBytes.write(to: store.fileURL)
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o000))],
            ofItemAtPath: store.fileURL.path
        )

        XCTAssertThrowsError(try store.save(secret: "must-not-overwrite", for: testAccountRef)) { error in
            guard let storeError = error as? AuthFileCredentialStoreError else {
                return XCTFail("expected AuthFileCredentialStoreError, got \(error)")
            }
            XCTAssertEqual(storeError.kind, .unreadable)
            XCTAssertTrue(storeError.isDamaged)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.backupFileURL.path))

        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o600))],
            ofItemAtPath: store.fileURL.path
        )
        XCTAssertEqual(try Data(contentsOf: store.fileURL), originalBytes)
    }

    func testDirectoryAndFileModesAreOwnerOnlyAcrossRewrites() throws {
        let root = makeTempDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let tokenMeterDirectory = root.appendingPathComponent("TokenMeter", isDirectory: true)
        try FileManager.default.createDirectory(at: tokenMeterDirectory, withIntermediateDirectories: true)
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o755))],
            ofItemAtPath: tokenMeterDirectory.path
        )
        let fileURL = tokenMeterDirectory.appendingPathComponent("auth.json")
        let store = AuthFileCredentialStore(fileURL: fileURL)

        XCTAssertEqual(try permissions(at: tokenMeterDirectory), 0o700)

        XCTAssertEqual(try store.save(secret: "first-secret", for: testAccountRef), 1)
        XCTAssertEqual(try permissions(at: tokenMeterDirectory), 0o700)
        XCTAssertEqual(try permissions(at: fileURL), 0o600)

        XCTAssertEqual(try store.save(secret: "second-secret", for: testAccountRef), 2)
        XCTAssertEqual(try permissions(at: tokenMeterDirectory), 0o700)
        XCTAssertEqual(try permissions(at: fileURL), 0o600)

        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o644))],
            ofItemAtPath: fileURL.path
        )
        _ = try store.load(for: testAccountRef)
        XCTAssertEqual(try permissions(at: fileURL), 0o600)
    }

    private func makeIsolatedStore() -> (AuthFileCredentialStore, URL) {
        let directory = makeTempDirectory()
        let store = AuthFileCredentialStore(
            fileURL: directory.appendingPathComponent("auth.json")
        )
        return (store, directory)
    }

    private func permissions(at url: URL) throws -> Int {
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        let permissions = try XCTUnwrap(attributes[.posixPermissions] as? NSNumber)
        return permissions.intValue
    }

    private func backupFileNames(in directory: URL) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: directory.path)
            .filter { $0.contains("backup") }
            .sorted()
    }
}
