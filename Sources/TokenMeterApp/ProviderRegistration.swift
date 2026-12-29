import Foundation
import TokenMeterCore

/// One registration action exposed by a provider's synchronized manifest.
/// The API-key action also carries the static credential kind declared by
/// the provider; the credential itself is always minted by the bridge.
enum ProviderRegistrationMethod: Equatable, Sendable, Identifiable {
    case apiKey(StaticCredentialKind)
    case browser
    case device

    var id: String { authMethod.rawValue }

    var authMethod: AuthMethod {
        switch self {
        case .apiKey: .apiKey
        case .browser: .browser
        case .device: .device
        }
    }
}

struct ProviderRegistrationCapability: Equatable, Sendable {
    let methods: [ProviderRegistrationMethod]
}

// MARK: - Provider-specific login input fields

/// The structured input slots the login sheet can collect. These mirror the
/// `LoginInputs` wire fields; nothing here invents a new auth method —
/// methods still come from the canonical manifest.
enum ProviderLoginFieldKind: String, Equatable, Sendable, CaseIterable {
    case apiKey
    case cookieHeader
    case apiBaseUrl
    case enterpriseHost
}

struct ProviderLoginField: Equatable, Identifiable, Sendable {
    let kind: ProviderLoginFieldKind
    let isOptional: Bool
    let isSecure: Bool
    let isMultiline: Bool

    var id: String { kind.rawValue }
}

/// Login input fields are read from the same generated manifest as the login
/// methods. Every API-key method starts with the secure key field; provider
/// extra fields (Alibaba cookie/base URL, GitHub device enterprise host) come
/// from `ProviderCapability.loginFields` in the JSON.
enum ProviderLoginFieldPolicy {
    static func fields(for provider: ProviderCapability, method: AuthMethod) -> [ProviderLoginField] {
        let extras = provider.loginFields
            .filter { $0.method == method }
            .compactMap { spec -> ProviderLoginField? in
                guard let kind = ProviderLoginFieldKind(rawValue: spec.kind) else { return nil }
                return ProviderLoginField(
                    kind: kind,
                    isOptional: spec.isOptional,
                    isSecure: spec.isSecure,
                    isMultiline: spec.isMultiline
                )
            }
        switch method {
        case .apiKey:
            return [
                ProviderLoginField(
                    kind: .apiKey,
                    isOptional: false,
                    isSecure: true,
                    isMultiline: false
                ),
            ] + extras
        case .browser, .device:
            return extras
        }
    }

    /// Maps collected field values onto the login wire inputs.
    ///
    /// Every present input must be a non-empty string on the wire
    /// (`field "inputs.<k>" must be a non-empty string`), so blank values
    /// are omitted. For Alibaba an omitted cookie beside a given API key
    /// skips quota reporting; only a login without an API key asks for it.
    static func loginInputs(from values: [ProviderLoginFieldKind: String]) -> LoginInputs {
        func trimmedNonEmpty(_ kind: ProviderLoginFieldKind) -> String? {
            guard let raw = values[kind] else { return nil }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        return LoginInputs(
            apiKey: trimmedNonEmpty(.apiKey),
            apiBaseUrl: trimmedNonEmpty(.apiBaseUrl),
            cookieHeader: trimmedNonEmpty(.cookieHeader),
            enterpriseHost: trimmedNonEmpty(.enterpriseHost)
        )
    }
}

extension ProviderCapability {
    /// Registration is entirely projected from the catalog. There is no
    /// provider classification table in the app.
    var registrationCapability: ProviderRegistrationCapability {
        ProviderRegistrationCapability(
            methods: authMethods.compactMap { method in
                switch method {
                case .apiKey:
                    guard let kind = pastedCredentialKind else { return nil }
                    return .apiKey(kind)
                case .browser:
                    guard !credentialKinds.isEmpty else { return nil }
                    return .browser
                case .device:
                    guard !credentialKinds.isEmpty else { return nil }
                    return .device
                }
            }
        )
    }

    var registrationMethods: [ProviderRegistrationMethod] {
        registrationCapability.methods
    }

    var allowsAutomaticRefresh: Bool {
        pollingPolicy == .authorizedDefault
    }

    func registrationMethod(for method: AuthMethod) -> ProviderRegistrationMethod? {
        registrationMethods.first { $0.authMethod == method }
    }

    /// The method used when a card asks to log an account in again.
    var primaryRegistrationMethod: ProviderRegistrationMethod? {
        registrationMethods.first
    }

    /// A credential is acceptable when its kind is declared by the
    /// manifest. OAuth-family methods (browser/device) mint `oauth` credentials
    /// by construction of the OMP flows — including GitHub's device flow,
    /// whose usage-oriented registry list carries only the static arms.
    func accepts(_ credential: BridgeCredential, for method: AuthMethod? = nil) -> Bool {
        if credential == .none {
            return false
        }
        if credentialKinds.contains(credential.kind) {
            return true
        }
        if credential.kind == .oauth,
           let method,
           method == .browser || method == .device {
            return authMethods.contains(method)
        }
        return false
    }

    private var pastedCredentialKind: StaticCredentialKind? {
        // A bearer declaration takes precedence when both are accepted. This
        // covers token-paste providers such as GitHub while API-key-only
        // manifests naturally produce the apiKey arm.
        if credentialKinds.contains(.bearer) { return .bearer }
        if credentialKinds.contains(.apiKey) { return .apiKey }
        return nil
    }
}
