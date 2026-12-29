import Foundation
import XCTest
@testable import TokenMeterCore
@testable import TokenMeterApp

/// N23 / P13 PR 6: a lost login is called damaged only when the note proves
/// the account was in the replaced auth.json and the copy is at the named
/// backup; every uncertain case asks plainly for a new login.
final class DamagedLoginReasonTests: XCTestCase {
    private func makeStore() -> (store: AuthFileCredentialStore, directory: URL) {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(
                "TokenMeterDamagedLoginTests-\(UUID().uuidString)",
                isDirectory: true
            )
        let store = AuthFileCredentialStore(
            fileURL: directory.appendingPathComponent("auth.json")
        )
        return (store, directory)
    }

    func testDamagedReplacementNamesOnlyLostLoginsUntilTheyLogInAgain() throws {
        let (store, directory) = makeStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let team = "minimax-code:team"
        let other = "synthetic:other"
        let never = "kimi-code:never"

        XCTAssertEqual(try store.save(secret: "invented-team", for: team), 1)
        XCTAssertEqual(try store.save(secret: "invented-other", for: other), 1)
        XCTAssertNil(store.damagedLoginFile(for: team))
        XCTAssertNil(store.restoreLoginError(for: team))

        let damaged = Data("{not-json".utf8)
        try damaged.write(to: store.fileURL)
        XCTAssertEqual(store.damagedLoginFile(for: team), .notYetBackedUp)
        XCTAssertEqual(store.damagedLoginFile(for: other), .notYetBackedUp)
        XCTAssertNil(store.damagedLoginFile(for: never))
        XCTAssertEqual(
            store.restoreLoginError(for: team),
            .dependency(UserFacingText.loginFileUnreadable)
        )
        XCTAssertEqual(store.restoreLoginError(for: never), .missingCredential)

        XCTAssertEqual(try store.save(secret: "invented-team-again", for: team), 1)
        XCTAssertEqual(try Data(contentsOf: store.backupFileURL), damaged)
        XCTAssertNil(store.damagedLoginFile(for: team))
        XCTAssertEqual(store.damagedLoginFile(for: other), .backedUp)
        XCTAssertNil(store.damagedLoginFile(for: never))

        let restarted = AuthFileCredentialStore(fileURL: store.fileURL)
        XCTAssertNil(restarted.damagedLoginFile(for: team))
        XCTAssertEqual(restarted.damagedLoginFile(for: other), .backedUp)
        XCTAssertNil(restarted.damagedLoginFile(for: never))
        XCTAssertNil(try restarted.load(for: other))
        XCTAssertEqual(restarted.restoreLoginError(for: other), .missingCredential)
        XCTAssertNil(restarted.restoreLoginError(for: team))

        XCTAssertEqual(try restarted.save(secret: "invented-other-again", for: other), 1)
        XCTAssertNil(restarted.damagedLoginFile(for: other))
        let restartedAgain = AuthFileCredentialStore(fileURL: store.fileURL)
        XCTAssertNil(restartedAgain.damagedLoginFile(for: other))
        XCTAssertTrue(FileManager.default.fileExists(atPath: restartedAgain.backupFileURL.path))
        XCTAssertNil(restartedAgain.damagedLoginFile(for: never))
    }

    func testBackupAloneDoesNotCallRemovedOrNeverLoggedInAccountsDamaged() throws {
        let (store, directory) = makeStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let kept = "minimax-code:kept"
        let removedBefore = "synthetic:removed-before"
        let removedAfter = "zai:removed-after"
        let never = "cursor:never"

        XCTAssertEqual(try store.save(secret: "invented-kept", for: kept), 1)
        XCTAssertEqual(try store.save(secret: "invented-before", for: removedBefore), 1)
        XCTAssertEqual(try store.save(secret: "invented-after", for: removedAfter), 1)
        try store.delete(for: removedBefore)

        try Data("{not-json".utf8).write(to: store.fileURL)
        XCTAssertEqual(try store.save(secret: "invented-kept-again", for: kept), 1)

        XCTAssertNil(store.damagedLoginFile(for: kept))
        XCTAssertNil(store.damagedLoginFile(for: removedBefore))
        XCTAssertEqual(store.damagedLoginFile(for: removedAfter), .backedUp)
        XCTAssertNil(store.damagedLoginFile(for: never))

        let restarted = AuthFileCredentialStore(fileURL: store.fileURL)
        XCTAssertNil(restarted.damagedLoginFile(for: kept))
        XCTAssertNil(restarted.damagedLoginFile(for: removedBefore))
        XCTAssertEqual(restarted.damagedLoginFile(for: removedAfter), .backedUp)
        XCTAssertNil(restarted.damagedLoginFile(for: never))

        try restarted.delete(for: removedAfter)
        XCTAssertNil(restarted.damagedLoginFile(for: removedAfter))
        let restartedAgain = AuthFileCredentialStore(fileURL: store.fileURL)
        XCTAssertNil(restartedAgain.damagedLoginFile(for: removedAfter))
        XCTAssertNil(restartedAgain.damagedLoginFile(for: removedBefore))
        XCTAssertNil(restartedAgain.damagedLoginFile(for: never))
        XCTAssertNil(restartedAgain.damagedLoginFile(for: kept))
    }

    func testASecondDamageInTheSecondBackupOrBesideAnOldBackupStaysPlainLogin() throws {
        let (store, directory) = makeStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let first = "minimax-code:first"
        let second = "synthetic:second"
        let firstDamage = Data("{first-damage".utf8)
        let secondDamage = Data("{second-damage".utf8)

        XCTAssertEqual(try store.save(secret: "invented-first", for: first), 1)
        try firstDamage.write(to: store.fileURL)
        XCTAssertEqual(try store.save(secret: "invented-first-again", for: first), 1)
        XCTAssertEqual(try Data(contentsOf: store.backupFileURL), firstDamage)

        XCTAssertEqual(try store.save(secret: "invented-second", for: second), 1)
        try secondDamage.write(to: store.fileURL)
        XCTAssertEqual(try store.save(secret: "invented-first-third", for: first), 1)

        let secondBackup = store.fileURL.deletingLastPathComponent()
            .appendingPathComponent("auth.json.backup-2")
        XCTAssertEqual(try Data(contentsOf: store.backupFileURL), firstDamage)
        XCTAssertEqual(try Data(contentsOf: secondBackup), secondDamage)
        XCTAssertNil(store.damagedLoginFile(for: second))
        XCTAssertNil(store.damagedLoginFile(for: first))

        try Data("{third-damage".utf8).write(to: store.fileURL)
        XCTAssertNil(store.damagedLoginFile(for: first))
        XCTAssertNil(store.damagedLoginFile(for: second))
    }

    func testARemovedFirstBackupDropsAnOldLossInsteadOfNamingANewCopy() throws {
        let (store, directory) = makeStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let kept = "minimax-code:kept"
        let lost = "synthetic:lost"

        XCTAssertEqual(try store.save(secret: "invented-kept", for: kept), 1)
        XCTAssertEqual(try store.save(secret: "invented-lost", for: lost), 1)
        try Data("{first-damage".utf8).write(to: store.fileURL)
        XCTAssertEqual(try store.save(secret: "invented-kept-again", for: kept), 1)
        XCTAssertEqual(store.damagedLoginFile(for: lost), .backedUp)

        try FileManager.default.removeItem(at: store.backupFileURL)
        XCTAssertNil(store.damagedLoginFile(for: lost))

        try Data("{second-damage".utf8).write(to: store.fileURL)
        XCTAssertEqual(try store.save(secret: "invented-kept-third", for: kept), 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.backupFileURL.path))
        XCTAssertNil(store.damagedLoginFile(for: lost))
    }

    func testDamagedLoginReasonReadsTheFileOnceWhileUnchangedAndAgainAfterAChange() throws {
        let (store, directory) = makeStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        let team = "minimax-code:team"
        let other = "synthetic:other"

        XCTAssertEqual(try store.save(secret: "invented-team", for: team), 1)
        XCTAssertEqual(try store.save(secret: "invented-other", for: other), 1)
        XCTAssertEqual(store.damagedLoginReasonReadCount, 0)

        for _ in 0..<10 {
            XCTAssertNil(store.damagedLoginFile(for: team))
            XCTAssertNil(store.damagedLoginFile(for: other))
        }
        XCTAssertEqual(
            store.damagedLoginReasonReadCount, 1,
            "repeated reason requests for unchanged files reuse one read/decode"
        )

        try Data("{not-json".utf8).write(to: store.fileURL)
        XCTAssertEqual(store.damagedLoginFile(for: team), .notYetBackedUp)
        XCTAssertEqual(
            store.damagedLoginReasonReadCount, 2,
            "a changed credential file recomputes the reason"
        )
        XCTAssertEqual(store.damagedLoginFile(for: team), .notYetBackedUp)
        XCTAssertEqual(store.damagedLoginFile(for: other), .notYetBackedUp)
        XCTAssertEqual(store.damagedLoginReasonReadCount, 2)

        XCTAssertEqual(try store.save(secret: "invented-team-again", for: team), 1)
        XCTAssertNil(store.damagedLoginFile(for: team))
        XCTAssertEqual(store.damagedLoginFile(for: other), .backedUp)
        XCTAssertEqual(store.damagedLoginReasonReadCount, 3)
        XCTAssertEqual(store.damagedLoginFile(for: other), .backedUp)
        XCTAssertEqual(store.damagedLoginReasonReadCount, 3)
    }
}
