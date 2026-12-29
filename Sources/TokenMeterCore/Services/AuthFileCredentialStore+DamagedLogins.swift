// The note that keeps a damaged auth.json's lost logins truthful across a
// restart. It never parses or rescues the damaged file: it only remembers
// which account references the last valid auth.json held, and which of those
// lost their login when a damaged file was replaced by a save. Only account
// references are written; credential material never enters the note.
import Darwin
import Foundation

struct DamagedLoginsNote: Codable, Equatable, Sendable {
    static let currentSchemaVersion = "1.0.0"

    let schemaVersion: String
    var storedRefs: [String]
    var lostRefs: [String]

    init(storedRefs: Set<String>, lostRefs: Set<String>) {
        self.schemaVersion = Self.currentSchemaVersion
        self.storedRefs = storedRefs.sorted()
        self.lostRefs = lostRefs.sorted()
    }

    static let empty = DamagedLoginsNote(storedRefs: [], lostRefs: [])
}

/// Identity of one file that decides a damaged-login reason. Modification
/// time and size catch content changes; device and inode catch replacement.
struct StoreFileIdentity: Equatable {
    let device: Int64
    let inode: UInt64
    let size: Int64
    let modifiedSeconds: Int64
    let modifiedNanoseconds: Int64

    init?(url: URL) {
        var info = stat()
        guard stat(url.path, &info) == 0 else { return nil }
        device = Int64(info.st_dev)
        inode = UInt64(info.st_ino)
        size = Int64(info.st_size)
        modifiedSeconds = Int64(info.st_mtimespec.tv_sec)
        modifiedNanoseconds = Int64(info.st_mtimespec.tv_nsec)
    }
}

/// The credential files whose state decides the damaged-login reason.
struct DamagedLoginFingerprint: Equatable {
    let credentialFile: StoreFileIdentity?
    let noteFile: StoreFileIdentity?
    let backupFile: StoreFileIdentity?
}

/// Damaged-login facts computed once for one file state, so repeated card
/// renders and panel ticks reuse them without reading or decoding a file.
struct DamagedLoginSnapshot {
    let fingerprint: DamagedLoginFingerprint
    let note: DamagedLoginsNote
    let backupExists: Bool
    let fileIsDamaged: Bool

    func reason(for accountRef: String) -> DamagedLoginFile? {
        if backupExists {
            return note.lostRefs.contains(accountRef) ? .backedUp : nil
        }
        if fileIsDamaged, note.storedRefs.contains(accountRef) {
            return .notYetBackedUp
        }
        return nil
    }
}

extension AuthFileCredentialStore {
    /// Sidecar next to auth.json (owner-only like the store). Its name avoids
    /// "backup" so existing backup listings keep naming only auth.json.backup
    /// and auth.json.backup-2.
    var damagedLoginsNoteURL: URL {
        fileURL.deletingLastPathComponent()
            .appendingPathComponent("\(fileURL.lastPathComponent).logins", isDirectory: false)
    }

    func readDamagedLoginsNote() -> DamagedLoginsNote {
        guard let data = try? Data(contentsOf: damagedLoginsNoteURL),
              let note = try? JSONDecoder().decode(DamagedLoginsNote.self, from: data),
              note.schemaVersion == DamagedLoginsNote.currentSchemaVersion
        else { return .empty }
        return note
    }

    func writeDamagedLoginsNote(_ note: DamagedLoginsNote) {
        cachedDamagedLoginSnapshot = nil
        if note.storedRefs.isEmpty && note.lostRefs.isEmpty {
            clearDamagedLoginsNote()
            return
        }
        do {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            let data = try encoder.encode(note)
            try OwnerOnlyStoreFile.writeAtomically(data, to: damagedLoginsNoteURL)
        } catch {
            // A stale note must never make a later card claim a wrong reason.
            clearDamagedLoginsNote()
        }
    }

    func clearDamagedLoginsNote() {
        cachedDamagedLoginSnapshot = nil
        try? FileManager.default.removeItem(at: damagedLoginsNoteURL)
    }

    /// Mirrors the stored account references of a valid auth.json into the
    /// note and drops any account that now has a login (or was removed).
    func syncDamagedLoginsNote(
        withStoredRefs storedRefs: Set<String>,
        removing accountRef: String? = nil
    ) {
        let note = readDamagedLoginsNote()
        var lost = Set(note.lostRefs)
        lost.subtract(storedRefs)
        if let accountRef {
            _ = lost.remove(accountRef)
        }
        let updated = DamagedLoginsNote(storedRefs: storedRefs, lostRefs: lost)
        if updated == note, FileManager.default.fileExists(atPath: damagedLoginsNoteURL.path) {
            return
        }
        writeDamagedLoginsNote(updated)
    }

    /// Called after a damaged file was replaced and the new document written.
    /// Newly lost logins are named only when the damaged bytes are proven to
    /// be in auth.json.backup; a later damage kept only in auth.json.backup-2
    /// is not called auth.json.backup.
    func updateDamagedLoginsNoteAfterReplacement(
        previous: DamagedLoginsNote,
        storedRefs: Set<String>,
        accountRef: String,
        damagedCopyInFirstBackup: Bool,
        firstBackupExistedBefore: Bool
    ) {
        // If the first backup was missing before this replacement, an older
        // lost login's copy is gone; only bytes in the new first backup count.
        var lost: Set<String> = firstBackupExistedBefore ? Set(previous.lostRefs) : []
        if damagedCopyInFirstBackup {
            lost.formUnion(Set(previous.storedRefs).subtracting(storedRefs))
        }
        lost.subtract(storedRefs)
        _ = lost.remove(accountRef)
        writeDamagedLoginsNote(DamagedLoginsNote(storedRefs: storedRefs, lostRefs: lost))
    }

    /// True when auth.json's exact current bytes are the kept copy at
    /// auth.json.backup (compared byte-for-byte, without decoding them).
    func damagedBytesAreInFirstBackup() -> Bool {
        guard let source = try? Data(contentsOf: fileURL),
              let backup = try? Data(contentsOf: backupFileURL)
        else { return false }
        return source == backup
    }

    /// The damaged-login reason for one account, or nil when it is not
    /// certain that this account's login was lost by a damaged file.
    ///
    /// - `.notYetBackedUp` while auth.json is damaged, the account was in the
    ///   last valid file, and no copy exists yet.
    /// - `.backedUp` after a damaged replacement loss whose bytes are kept in
    ///   auth.json.backup and before the account logs in again.
    /// - nil for an absent login, a removed account, an account that never
    ///   had a login, or any case where the kept copy is not proven to be
    ///   auth.json.backup.
    ///
    /// The facts are read and decoded once per observed file state and
    /// reused while auth.json, its note and its first backup keep the same
    /// identity, size and modification time. Repeated card renders therefore
    /// only stat those files instead of reading and decoding auth.json.
    public func damagedLoginFile(for accountRef: String) -> DamagedLoginFile? {
        lock.lock()
        defer { lock.unlock() }
        return currentDamagedLoginSnapshot().reason(for: accountRef)
    }

    private func damagedLoginFingerprint() -> DamagedLoginFingerprint {
        DamagedLoginFingerprint(
            credentialFile: StoreFileIdentity(url: fileURL),
            noteFile: StoreFileIdentity(url: damagedLoginsNoteURL),
            backupFile: StoreFileIdentity(url: backupFileURL)
        )
    }

    /// Caller holds `lock`.
    private func currentDamagedLoginSnapshot() -> DamagedLoginSnapshot {
        let fingerprint = damagedLoginFingerprint()
        if let cached = cachedDamagedLoginSnapshot, cached.fingerprint == fingerprint {
            return cached
        }
        damagedLoginReasonReadCount += 1
        let note = readDamagedLoginsNote()
        let backupExists = FileManager.default.fileExists(atPath: backupFileURL.path)
        var fileIsDamaged = false
        if !backupExists {
            do {
                _ = try loadDocument()
            } catch let error as AuthFileCredentialStoreError where error.isDamaged {
                fileIsDamaged = true
            } catch {
                fileIsDamaged = false
            }
        }
        let snapshot = DamagedLoginSnapshot(
            fingerprint: damagedLoginFingerprint(),
            note: note,
            backupExists: backupExists,
            fileIsDamaged: fileIsDamaged
        )
        cachedDamagedLoginSnapshot = snapshot
        return snapshot
    }
}
