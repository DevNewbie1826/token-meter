// Provider/account management persistence (plan criterion 3).
//
// One JSON document per provider holds non-secret account metadata only:
// providerId, accountRef, displayName, credentialRevision, and what must hold
// after a restart (notBeforeMs, refusedRevision). Secrets live
// exclusively in the credential file `auth.json` managed by
// `AuthFileCredentialStore` under `Application Support/TokenMeter`; nothing in
// this store is secret or secret-derived. Documents are written atomically
// (temporary file + rename). The storage directory (and the TokenMeter parent
// when the directory is ProviderAccounts) is kept at 0700.
//
// Loading is per-file: one damaged provider document is recorded as a typed
// `ProviderManagementStoreError` naming that file while every healthy file is
// still available; replacing or removing a damaged file first keeps
// byte-identical 0600 backups next to it (`*.json.backup`, then
// `*.json.backup-2`); the first backup is never overwritten.
import Foundation

public struct AccountRecord: Equatable, Hashable, Codable, Sendable {
    public let providerId: String
    public let accountRef: String
    public let displayName: String
    public let credentialRevision: Int
    /// Wall-clock time before which the provider wants no request.
    public let notBeforeMs: Int64?
    /// Revision of the login the provider has refused.
    public let refusedRevision: Int?
    /// Logins this record names as replaced or not yet stored, so a login
    /// that a crash left behind is always found again. Never the record's
    /// own accountRef.
    public let unusedRefs: [String]?
    /// The identity the bridge reported for the last login of this account.
    public let accountIdentity: String?

    public init(
        providerId: String, accountRef: String, displayName: String, credentialRevision: Int,
        notBeforeMs: Int64? = nil, refusedRevision: Int? = nil,
        unusedRefs: [String]? = nil, accountIdentity: String? = nil
    ) {
        self.providerId = providerId
        self.accountRef = accountRef
        self.displayName = displayName
        self.credentialRevision = credentialRevision
        self.notBeforeMs = notBeforeMs
        self.refusedRevision = refusedRevision
        self.unusedRefs = unusedRefs
        self.accountIdentity = accountIdentity
    }
}

public struct ProviderManagementStoreError: Error, Equatable, Sendable {
    public enum Kind: String, Equatable, Sendable {
        case unreadableFile
        case corruptFile
        case storage
    }

    public let kind: Kind
    /// The damaged file's name (for load errors), never a full path.
    public let fileName: String?
    /// Provider id derived from the damaged file name, when identifiable.
    public let providerId: String?
    public let message: String

    public init(message: String) {
        self.init(kind: .storage, fileName: nil, providerId: nil, message: message)
    }

    public init(
        kind: Kind,
        fileName: String? = nil,
        providerId: String? = nil,
        message: String
    ) {
        self.kind = kind
        self.fileName = fileName
        self.providerId = providerId
        self.message = message
    }
}

public final class ProviderManagementStore: @unchecked Sendable {
    private let storageDirectory: URL
    private let lock = NSLock()
    private var accountsByProvider: [String: [AccountRecord]]
    private var loadErrorsStorage: [ProviderManagementStoreError]

    private struct ProviderAccountsDocument: Codable {
        let accounts: [AccountRecord]
    }

    public init(storageDirectory: URL) throws {
        self.storageDirectory = storageDirectory
        self.accountsByProvider = [:]
        self.loadErrorsStorage = []
        try Self.prepareStorageDirectory(storageDirectory)
        let loaded = try Self.loadAccounts(from: storageDirectory)
        self.accountsByProvider = loaded.accounts
        self.loadErrorsStorage = loaded.errors
    }

    /// Damaged account files found during loading, each with a typed kind and
    /// the damaged file/provider name. Healthy files remain in the store.
    public var loadErrors: [ProviderManagementStoreError] {
        lock.lock()
        defer { lock.unlock() }
        return loadErrorsStorage
    }

    /// First 0600 backup path for a provider file (`<provider>.json.backup`).
    /// It is never overwritten; later different damage goes to `.backup-2`.
    public func backupFileURL(forProvider providerId: String) -> URL {
        OwnerOnlyStoreFile.backupURL(for: fileURL(forProvider: providerId))
    }

    // MARK: - Accounts

    /// Writes the account, in one step with taking out the one it replaces.
    public func upsert(account: AccountRecord, replacing oldRef: String? = nil) throws {
        lock.lock()
        defer { lock.unlock() }
        var accounts = accountsByProvider[account.providerId] ?? []
        if let oldRef, oldRef != account.accountRef,
           let oldIndex = accounts.firstIndex(where: { $0.accountRef == oldRef }) {
            // The new record takes the replaced account's place in one write.
            let existingIndex = accounts.firstIndex(where: { $0.accountRef == account.accountRef })
            accounts.removeAll { $0.accountRef == oldRef || $0.accountRef == account.accountRef }
            var insertIndex = oldIndex
            if let existingIndex, existingIndex < oldIndex { insertIndex -= 1 }
            insertIndex = min(max(insertIndex, 0), accounts.count)
            accounts.insert(account, at: insertIndex)
        } else if let oldRef, oldRef != account.accountRef {
            accounts.removeAll { $0.accountRef == oldRef }
            if let index = accounts.firstIndex(where: { $0.accountRef == account.accountRef }) {
                accounts[index] = account
            } else {
                accounts.append(account)
            }
        } else if let index = accounts.firstIndex(where: { $0.accountRef == account.accountRef }) {
            accounts[index] = account
        } else {
            accounts.append(account)
        }
        // The array keeps its order: new accounts append, replaced accounts
        // keep their place.
        try persist(providerId: account.providerId, accounts: accounts)
        accountsByProvider[account.providerId] = accounts
        clearLoadErrors(forFileName: fileURL(forProvider: account.providerId).lastPathComponent)
    }

    public func removeAccount(providerId: String, accountRef: String) throws {
        lock.lock()
        defer { lock.unlock() }
        let destination = fileURL(forProvider: providerId)
        let fileName = destination.lastPathComponent
        let existingAccounts = accountsByProvider[providerId] ?? []
        let accountWasPresent = existingAccounts.contains { $0.accountRef == accountRef }
        if isDamagedFile(destination) && !accountWasPresent {
            // A damaged file cannot prove this account is absent; never
            // discard its bytes for a removal that matches nothing in memory.
            return
        }
        var accounts = existingAccounts
        accounts.removeAll { $0.accountRef == accountRef }
        if accounts.isEmpty {
            // Idempotent cleanup: the file may never have existed.
            try backUpDamagedFileIfNeeded(for: destination, providerId: providerId)
            if FileManager.default.fileExists(atPath: destination.path) {
                do {
                    try FileManager.default.removeItem(at: destination)
                } catch {
                    throw ProviderManagementStoreError(
                        kind: .storage,
                        message: "failed to remove accounts for \(providerId)"
                    )
                }
            }
            accountsByProvider.removeValue(forKey: providerId)
        } else {
            try persist(providerId: providerId, accounts: accounts)
            accountsByProvider[providerId] = accounts
        }
        clearLoadErrors(forFileName: fileName)
    }

    public func accounts(forProvider providerId: String) throws -> [AccountRecord] {
        lock.lock()
        defer { lock.unlock() }
        return accountsByProvider[providerId] ?? []
    }

    /// Every provider id that has at least one stored account, in sorted
    /// order. Includes ids that are no longer in the provider catalog.
    public func storedProviderIDs() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return accountsByProvider
            .filter { !$0.value.isEmpty }
            .map(\.key)
            .sorted()
    }

    // MARK: - Registry

    /// Strictly decodes a capability registry document synchronized by the
    /// bridge's OMP sync. The packaged resource is the shipped source of
    /// truth; an on-disk override is honored when present for development.
    public func loadRegistry(from url: URL) throws -> ProviderCatalog {
        guard FileManager.default.fileExists(atPath: url.path) else {
            return .locked
        }
        return try ProviderCatalog(decoding: try Data(contentsOf: url))
    }

    // MARK: - Persistence

    private func persist(providerId: String, accounts: [AccountRecord]) throws {
        let document = ProviderAccountsDocument(accounts: accounts)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data: Data
        do {
            data = try encoder.encode(document)
        } catch {
            throw ProviderManagementStoreError(
                kind: .storage,
                message: "failed to encode accounts for \(providerId)"
            )
        }
        let destination = fileURL(forProvider: providerId)
        try backUpDamagedFileIfNeeded(for: destination, providerId: providerId)
        try ensureStorageDirectory()
        do {
            try OwnerOnlyStoreFile.writeAtomically(data, to: destination)
        } catch {
            throw ProviderManagementStoreError(
                kind: .storage,
                message: "failed to persist accounts for \(providerId)"
            )
        }
    }

    private func ensureStorageDirectory() throws {
        try Self.prepareStorageDirectory(storageDirectory)
    }

    private static func prepareStorageDirectory(_ directory: URL) throws {
        let fileManager = FileManager.default
        var isDirectory: ObjCBool = false
        if fileManager.fileExists(atPath: directory.path, isDirectory: &isDirectory) {
            guard isDirectory.boolValue else {
                throw ProviderManagementStoreError(
                    kind: .storage,
                    message: "failed to prepare provider store directory"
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
                throw ProviderManagementStoreError(
                    kind: .storage,
                    message: "failed to prepare provider store directory"
                )
            }
        }
        do {
            try fileManager.setAttributes(
                [.posixPermissions: NSNumber(value: Int16(0o700))],
                ofItemAtPath: directory.path
            )
            if directory.lastPathComponent == "ProviderAccounts" {
                let tokenMeterDirectory = directory.deletingLastPathComponent()
                try fileManager.setAttributes(
                    [.posixPermissions: NSNumber(value: Int16(0o700))],
                    ofItemAtPath: tokenMeterDirectory.path
                )
            }
        } catch {
            throw ProviderManagementStoreError(
                kind: .storage,
                message: "failed to prepare provider store directory"
            )
        }
    }

    /// Looks at the file itself too: it can be damaged after it was loaded.
    private func isDamagedFile(_ file: URL) -> Bool {
        if loadErrorsStorage.contains(where: { $0.fileName == file.lastPathComponent }) { return true }
        guard FileManager.default.fileExists(atPath: file.path) else { return false }
        guard let data = try? Data(contentsOf: file) else { return true }
        return (try? JSONDecoder().decode(ProviderAccountsDocument.self, from: data)) == nil
    }

    private func backUpDamagedFileIfNeeded(for destination: URL, providerId: String) throws {
        let fileName = destination.lastPathComponent
        guard isDamagedFile(destination) else { return }
        try ensureStorageDirectory()
        do {
            try OwnerOnlyStoreFile.backupDamagedFile(
                at: destination,
                to: OwnerOnlyStoreFile.backupURL(for: destination)
            )
        } catch OwnerOnlyStoreFile.BackupFailure.unreadableSource {
            throw ProviderManagementStoreError(
                kind: .unreadableFile,
                fileName: fileName,
                providerId: providerId,
                message: "failed to read provider store file \(fileName) for backup"
            )
        } catch {
            throw ProviderManagementStoreError(
                kind: .storage,
                fileName: fileName,
                providerId: providerId,
                message: "failed to back up provider store file \(fileName)"
            )
        }
    }

    private func clearLoadErrors(forFileName fileName: String) {
        loadErrorsStorage.removeAll { $0.fileName == fileName }
    }

    private func fileURL(forProvider providerId: String) -> URL {
        storageDirectory.appendingPathComponent("\(Self.fileNameSafe(providerId)).json")
    }

    /// Percent-encodes anything outside a conservative filename alphabet so
    /// arbitrary provider ids never traverse the storage directory.
    private static func fileNameSafe(_ providerId: String) -> String {
        let allowed = CharacterSet(
            charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"
        )
        return providerId.addingPercentEncoding(withAllowedCharacters: allowed) ?? providerId
    }

    private static func providerId(fromFileName fileName: String) -> String? {
        let suffix = ".json"
        guard fileName.hasSuffix(suffix) else { return nil }
        let stem = String(fileName.dropLast(suffix.count))
        return stem.removingPercentEncoding ?? stem
    }

    private static func loadAccounts(
        from directory: URL
    ) throws -> (accounts: [String: [AccountRecord]], errors: [ProviderManagementStoreError]) {
        let files: [URL]
        do {
            files = try FileManager.default.contentsOfDirectory(
                at: directory,
                includingPropertiesForKeys: nil
            )
        } catch {
            throw ProviderManagementStoreError(
                kind: .storage,
                message: "failed to list provider store directory"
            )
        }
        var result: [String: [AccountRecord]] = [:]
        var errors: [ProviderManagementStoreError] = []
        let jsonFiles = files
            .filter { $0.pathExtension == "json" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        for file in jsonFiles {
            let fileName = file.lastPathComponent
            let damagedProviderId = Self.providerId(fromFileName: fileName)
            let data: Data
            do {
                data = try Data(contentsOf: file)
            } catch {
                errors.append(ProviderManagementStoreError(
                    kind: .unreadableFile,
                    fileName: fileName,
                    providerId: damagedProviderId,
                    message: "unreadable provider store file \(fileName)"
                ))
                continue
            }
            // 1.0.0 set no permissions. The folder is owner-only already, so a
            // failure here must not hide the accounts.
            try? OwnerOnlyStoreFile.setOwnerOnlyPermissions(at: file)
            let document: ProviderAccountsDocument
            do {
                document = try JSONDecoder().decode(ProviderAccountsDocument.self, from: data)
            } catch {
                errors.append(ProviderManagementStoreError(
                    kind: .corruptFile,
                    fileName: fileName,
                    providerId: damagedProviderId,
                    message: "corrupt provider store file \(fileName)"
                ))
                continue
            }
            for account in document.accounts {
                result[account.providerId, default: []].append(account)
            }
        }
        return (result, errors)
    }
}
