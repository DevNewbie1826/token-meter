// File-owned credential storage behind `~/Library/Application Support/TokenMeter/auth.json`.
//
// One JSON document holds every logical credential. Each account's value is
// a versioned storage envelope holding the complete TokenMeter credential
// union and its revision counter. Provider and account display metadata —
// and the credential revision mirrored into `AccountRecord` — live outside
// this file; nothing secret-derived is ever used as an identifier or
// included in an error.
//
// The containing directory is kept at 0700 and auth.json at 0600. A save
// never silently destroys an unreadable file: the original bytes are first
// copied to a 0600 backup next to it (`auth.json.backup`); the first backup
// is never overwritten and later different damage goes to
// `auth.json.backup-2`.
import Darwin
import Foundation

public struct StoredCredential: Equatable, Sendable {
    public let credential: BridgeCredential
    public let revision: Int

    public init(credential: BridgeCredential, revision: Int) {
        self.credential = credential
        self.revision = revision
    }

    /// The credential's primary secret: the static secret, or the access
    /// token the oauth `secret` mirrors. Kept for current app call sites;
    /// new code should forward `credential` so oauth metadata is preserved.
    public var secret: String {
        credential.secret
    }

    /// Compatibility constructor for the 1.0.0-era secret-only API. The
    /// bare secret is represented as the static bearer credential the old
    /// app built at fetch time.
    @available(*, deprecated, message: "use init(credential:revision:)")
    public init(secret: String, revision: Int) {
        self.init(
            credential: .staticCredential(kind: .bearer, secret: secret),
            revision: revision
        )
    }
}

public struct AuthFileCredentialStoreError: Error, Equatable, Sendable {
    /// Classifies why the store failed. `isDamaged` separates a present but
    /// unusable auth.json from an absent file (which loads as nil).
    public enum Kind: String, Equatable, Sendable {
        case unreadable
        case corrupt
        case unsupportedSchema
        case storage
    }

    public let kind: Kind
    public let message: String

    /// True when an existing auth.json is present but unreadable, corrupt or
    /// has an unsupported schema. A missing file is reported as `nil` by load,
    /// not as an error.
    public var isDamaged: Bool {
        switch kind {
        case .unreadable, .corrupt, .unsupportedSchema:
            return true
        case .storage:
            return false
        }
    }

    public init(message: String) {
        self.init(kind: .storage, message: message)
    }

    public init(kind: Kind, message: String) {
        self.kind = kind
        self.message = message
    }
}

public final class AuthFileCredentialStore: @unchecked Sendable {
    // Per-entry storage schema is independent from the TokenMeter wire
    // version. The 1.2.0 `none` arm is never persisted, so existing 1.1.0
    // items remain readable without migration.
    public static let envelopeSchemaVersion = "1.1.0"
    public static let documentSchemaVersion = "1.0.0"

    public let fileURL: URL
    let lock = NSLock()

    /// Damaged-login facts computed for one observed state of auth.json,
    /// the logins note and the first backup. Guarded by `lock`; invalidated
    /// whenever the store writes a document or the note.
    var cachedDamagedLoginSnapshot: DamagedLoginSnapshot?

    /// Number of disk-backed reads/decodes of the damaged-login inputs.
    /// Repeated reason requests for unchanged files reuse the snapshot.
    var damagedLoginReasonReadCount = 0

    /// First backup path used before an unreadable auth.json is replaced by a
    /// save. It is never overwritten; later different damage goes to
    /// `auth.json.backup-2`. The original bytes are preserved verbatim at 0600.
    public var backupFileURL: URL {
        OwnerOnlyStoreFile.backupURL(for: fileURL)
    }

    public init(fileURL: URL) {
        self.fileURL = fileURL
        // Best-effort early correction of an existing 0755 folder; every
        // public operation re-prepares the directory and throws on failure.
        try? Self.prepareDirectory(at: fileURL.deletingLastPathComponent())
    }

    public init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        self.fileURL = base
            .appendingPathComponent("TokenMeter", isDirectory: true)
            .appendingPathComponent("auth.json", isDirectory: false)
        // Best-effort early correction of an existing 0755 folder; every
        // public operation re-prepares the directory and throws on failure.
        try? Self.prepareDirectory(at: self.fileURL.deletingLastPathComponent())
    }

    struct Document: Codable, Equatable {
        let schemaVersion: String
        var credentials: [String: Envelope]
    }

    struct Envelope: Codable, Equatable {
        let schemaVersion: String
        let credential: BridgeCredential
        let revision: Int
    }

    /// Compatibility API: stores the bare secret as a static bearer
    /// credential and bumps the revision atomically.
    @discardableResult
    public func save(secret: String, for accountRef: String) throws -> Int {
        try save(
            credential: .staticCredential(kind: .bearer, secret: secret),
            for: accountRef
        )
    }

    /// Stores the full credential union and bumps the revision atomically,
    /// returning the new revision (1 for a fresh item). The `none` arm
    /// removes any prior entry and returns metadata revision 0.
    @discardableResult
    public func save(credential: BridgeCredential, for accountRef: String) throws -> Int {
        lock.lock()
        defer { lock.unlock() }
        // An explicit save is the recovery path. Before a damaged file is
        // replaced, its exact bytes are kept in the 0600 backups, keeping the
        // first copy; an unreadable file that cannot be backed up is never
        // overwritten.
        var document: Document
        var noteBeforeDamage: DamagedLoginsNote?
        var damagedCopyInFirstBackup = false
        var firstBackupExistedBeforeDamage = false
        do {
            document = try loadDocument()
        } catch let error as AuthFileCredentialStoreError where error.isDamaged {
            noteBeforeDamage = readDamagedLoginsNote()
            firstBackupExistedBeforeDamage = FileManager.default.fileExists(
                atPath: backupFileURL.path
            )
            try backUpDamagedStore()
            damagedCopyInFirstBackup = damagedBytesAreInFirstBackup()
            document = Document(
                schemaVersion: Self.documentSchemaVersion,
                credentials: [:]
            )
        }
        let revision: Int
        if credential == .none {
            document.credentials.removeValue(forKey: accountRef)
            revision = 0
        } else {
            revision = (document.credentials[accountRef]?.revision ?? 0) + 1
            document.credentials[accountRef] = Envelope(
                schemaVersion: Self.envelopeSchemaVersion,
                credential: credential,
                revision: revision
            )
        }
        try persist(document)
        cachedDamagedLoginSnapshot = nil
        let storedRefs = Set(document.credentials.keys)
        if let previousNote = noteBeforeDamage {
            updateDamagedLoginsNoteAfterReplacement(
                previous: previousNote,
                storedRefs: storedRefs,
                accountRef: accountRef,
                damagedCopyInFirstBackup: damagedCopyInFirstBackup,
                firstBackupExistedBefore: firstBackupExistedBeforeDamage
            )
        } else {
            syncDamagedLoginsNote(withStoredRefs: storedRefs, removing: accountRef)
        }
        return revision
    }

    /// Loads the complete decoded credential union and its revision. Returns
    /// nil when the file or entry is absent; a present damaged file throws an
    /// `AuthFileCredentialStoreError` with `isDamaged == true`.
    public func load(for accountRef: String) throws -> StoredCredential? {
        lock.lock()
        defer { lock.unlock() }
        let document = try loadDocument()
        syncDamagedLoginsNote(withStoredRefs: Set(document.credentials.keys))
        guard let envelope = document.credentials[accountRef] else { return nil }
        return StoredCredential(
            credential: envelope.credential,
            revision: envelope.revision
        )
    }

    /// Idempotent: deleting a missing item succeeds. A damaged document is
    /// never discarded implicitly by a delete.
    public func delete(for accountRef: String) throws {
        lock.lock()
        defer { lock.unlock() }
        var document = try loadDocument()
        if document.credentials.removeValue(forKey: accountRef) != nil {
            try persist(document)
            cachedDamagedLoginSnapshot = nil
        }
        syncDamagedLoginsNote(
            withStoredRefs: Set(document.credentials.keys),
            removing: accountRef
        )
    }

    // MARK: - Internals

    private static func prepareDirectory(at directory: URL) throws {
        let fileManager = FileManager.default
        var isDirectory: ObjCBool = false
        if fileManager.fileExists(atPath: directory.path, isDirectory: &isDirectory) {
            guard isDirectory.boolValue else {
                throw AuthFileCredentialStoreError(
                    kind: .storage,
                    message: "failed to prepare credential store directory"
                )
            }
        } else {
            do {
                try fileManager.createDirectory(
                    at: directory,
                    withIntermediateDirectories: true,
                    attributes: [.posixPermissions: NSNumber(value: Int16(0o700))]
                )
            } catch {
                throw AuthFileCredentialStoreError(
                    kind: .storage,
                    message: "failed to prepare credential store directory"
                )
            }
        }
        do {
            try fileManager.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o700))],
                ofItemAtPath: directory.path
            )
        } catch {
            throw AuthFileCredentialStoreError(
                kind: .storage,
                message: "failed to prepare credential store directory"
            )
        }
    }

    private func ensureStorageDirectory() throws {
        try Self.prepareDirectory(at: fileURL.deletingLastPathComponent())
    }

    func loadDocument() throws -> Document {
        try ensureStorageDirectory()
        let path = fileURL.path
        guard FileManager.default.fileExists(atPath: path) else {
            return Document(schemaVersion: Self.documentSchemaVersion, credentials: [:])
        }
        let data: Data
        do {
            data = try Data(contentsOf: fileURL)
        } catch {
            throw AuthFileCredentialStoreError(kind: .unreadable, message: "failed to read credential store")
        }
        // A readable file is tightened even if its contents are damaged; an
        // unreadable file fails above and is left untouched for backup/save.
        do {
            try OwnerOnlyStoreFile.setOwnerOnlyPermissions(at: fileURL)
        } catch {
            throw AuthFileCredentialStoreError(
                kind: .storage,
                message: "failed to secure credential store permissions"
            )
        }
        let document: Document
        do {
            document = try JSONDecoder().decode(Document.self, from: data)
        } catch {
            // Never forward JSONDecoder diagnostics: stored credential bytes
            // must not appear in logs or errors.
            throw AuthFileCredentialStoreError(kind: .corrupt, message: "corrupt credential store")
        }
        guard document.schemaVersion == Self.documentSchemaVersion else {
            throw AuthFileCredentialStoreError(
                kind: .unsupportedSchema,
                message: "unsupported credential store schema"
            )
        }
        for envelope in document.credentials.values {
            guard envelope.schemaVersion == Self.envelopeSchemaVersion else {
                throw AuthFileCredentialStoreError(
                    kind: .unsupportedSchema,
                    message: "unsupported credential envelope schema"
                )
            }
        }
        return document
    }

    private func backUpDamagedStore() throws {
        guard FileManager.default.fileExists(atPath: fileURL.path) else { return }
        try ensureStorageDirectory()
        do {
            try OwnerOnlyStoreFile.backupDamagedFile(at: fileURL, to: backupFileURL)
        } catch OwnerOnlyStoreFile.BackupFailure.unreadableSource {
            // Without the original bytes a byte-identical backup is
            // impossible, so save refuses to overwrite the damaged file.
            throw AuthFileCredentialStoreError(
                kind: .unreadable,
                message: "failed to read credential store for backup"
            )
        } catch {
            throw AuthFileCredentialStoreError(
                kind: .storage,
                message: "failed to back up credential store"
            )
        }
    }

    private func persist(_ document: Document) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data: Data
        do {
            data = try encoder.encode(document)
        } catch {
            // Never forward the encoding error: it may quote encoded input.
            throw AuthFileCredentialStoreError(kind: .storage, message: "failed to encode credential store")
        }
        try ensureStorageDirectory()
        do {
            try OwnerOnlyStoreFile.writeAtomically(data, to: fileURL)
        } catch {
            throw AuthFileCredentialStoreError(kind: .storage, message: "failed to persist credential store")
        }
    }
}

/// Shared owner-only file operations for the credential and provider stores.
enum OwnerOnlyStoreFile {
    enum BackupFailure: Error {
        case unreadableSource
        case writeFailed
    }

    static func setOwnerOnlyPermissions(at url: URL) throws {
        try FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: Int16(0o600))],
            ofItemAtPath: url.path
        )
    }

    static func backupURL(for fileURL: URL) -> URL {
        fileURL.deletingLastPathComponent()
            .appendingPathComponent("\(fileURL.lastPathComponent).backup", isDirectory: false)
    }

    /// Copies the exact bytes to the 0600 sidecar backups: the first backup is
    /// never overwritten, later different damage goes to `<backup>-2`, holding
    /// only the latest such damage, and bytes equal to either copy write
    /// nothing new. Throws before touching source.
    static func backupDamagedFile(at source: URL, to backup: URL) throws {
        let fileManager = FileManager.default
        guard fileManager.fileExists(atPath: source.path) else { return }
        let bytes: Data
        do {
            bytes = try Data(contentsOf: source)
        } catch {
            throw BackupFailure.unreadableSource
        }
        let secondBackup = backup.deletingLastPathComponent()
            .appendingPathComponent("\(backup.lastPathComponent)-2", isDirectory: false)
        let firstBytes = try existingBackupBytes(at: backup)
        let secondBytes = try existingBackupBytes(at: secondBackup)
        if firstBytes == bytes || secondBytes == bytes {
            let matched = firstBytes == bytes ? backup : secondBackup
            do {
                try setOwnerOnlyPermissions(at: matched)
            } catch {
                throw BackupFailure.writeFailed
            }
            return
        }
        do {
            try writeAtomically(bytes, to: firstBytes == nil ? backup : secondBackup)
        } catch {
            throw BackupFailure.writeFailed
        }
    }

    /// A missing backup reads as nil; an unreadable existing backup fails the
    /// backup before the damaged source is touched.
    private static func existingBackupBytes(at url: URL) throws -> Data? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        do {
            return try Data(contentsOf: url)
        } catch {
            throw BackupFailure.writeFailed
        }
    }

    /// Writes through a sibling temporary file created with 0600 permissions
    /// from the moment it exists, then atomically replaces/moves it into place
    /// and re-asserts 0600.
    static func writeAtomically(_ data: Data, to destination: URL) throws {
        let fileManager = FileManager.default
        let temporary = destination.deletingLastPathComponent()
            .appendingPathComponent(".\(destination.lastPathComponent).tmp-\(UUID().uuidString)")
        do {
            try writeNewOwnerOnlyFile(data, to: temporary)
            if fileManager.fileExists(atPath: destination.path) {
                _ = try fileManager.replaceItemAt(destination, withItemAt: temporary)
            } else {
                try fileManager.moveItem(at: temporary, to: destination)
            }
            try setOwnerOnlyPermissions(at: destination)
        } catch {
            try? fileManager.removeItem(at: temporary)
            throw error
        }
    }

    /// Creates a new file with 0600 permissions at creation time (no window
    /// with wider permissions) and writes `data` into it; never replaces an
    /// existing file.
    static func writeNewOwnerOnlyFile(_ data: Data, to url: URL) throws {
        let descriptor = open(url.path, O_WRONLY | O_CREAT | O_EXCL, mode_t(0o600))
        guard descriptor >= 0 else {
            let code = errno
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(code), userInfo: nil)
        }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        do {
            try handle.write(contentsOf: data)
            try handle.close()
        } catch {
            try? handle.close()
            throw error
        }
    }
}
