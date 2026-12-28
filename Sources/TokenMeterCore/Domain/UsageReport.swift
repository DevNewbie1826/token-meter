// Domain value types for usage reports (plan: "Protocol decisions").
//
// There is deliberately no model catalog type anywhere in this module: a
// limit is identified by `limitId`, `productKind`, `unit` and utilization
// only. Heterogeneous windows/units are never aggregated — each limit stays
// an independent row.
import Foundation

/// Units a limit can be denominated in. `unknown` keeps unrepresentable
/// units visible instead of guessing.
public enum UsageUnit: String, Codable, Equatable, Sendable, CaseIterable {
    case percent
    case tokens
    case credits
    case requests
    case usd
    case minutes
    case bytes
    case unknown
}

/// Product kinds are never substituted or cross-aggregated.
public enum ProductKind: String, Codable, Equatable, Sendable, CaseIterable {
    case quota
    case billingUsage
    case organizationUsage
    case localActivity
}

/// Utilization of a single limit. `fraction` is the resolved utilization in
/// [0, ∞) when the provider exposed one (explicitly or derived). Raw used,
/// limit, remaining and remainingFraction values are preserved when present.
/// A remaining amount alone never implies a fraction or denominator.
public struct Utilization: Equatable, Sendable {
    public let fraction: Double?
    public let used: Double?
    public let limit: Double?
    public let remaining: Double?
    public let remainingFraction: Double?

    public init(
        fraction: Double? = nil,
        used: Double? = nil,
        limit: Double? = nil,
        remaining: Double? = nil,
        remainingFraction: Double? = nil
    ) {
        self.fraction = fraction
        self.used = used
        self.limit = limit
        self.remaining = remaining
        self.remainingFraction = remainingFraction
    }
}

/// One independent quota window as normalized by a connector.
public struct QuotaLimit: Equatable, Sendable {
    public let limitId: String
    public let productKind: ProductKind
    public let unit: UsageUnit
    public let utilization: Utilization
    public let windowSeconds: Int64?
    public let resetsAtMs: Int64?
    /// Optional provider-provided display label carried verbatim from the
    /// wire `usageWindow.label`; never a machine-consumed identifier.
    public let label: String?

    public init(
        limitId: String,
        productKind: ProductKind,
        unit: UsageUnit,
        utilization: Utilization,
        windowSeconds: Int64? = nil,
        resetsAtMs: Int64? = nil,
        label: String? = nil
    ) {
        self.limitId = limitId
        self.productKind = productKind
        self.unit = unit
        self.utilization = utilization
        self.windowSeconds = windowSeconds
        self.resetsAtMs = resetsAtMs
        self.label = label
    }
}

/// A complete, correlated usage report. Only complete reports are cached
/// (plan: "Cache only complete reports").
public struct UsageReport: Equatable, Sendable {
    public let schemaVersion: String
    public let requestId: String
    public let providerId: String
    public let connectorId: String
    public let accountRef: String
    public let fetchedAtMs: Int64
    public let limits: [QuotaLimit]
    /// Windows of the answer that could not be read and are missing in `limits`.
    public let skippedLimits: Int
    /// Set only when the connector rotated a credential during this fetch.
    public let refreshedCredential: BridgeCredential?

    public init(
        schemaVersion: String,
        requestId: String,
        providerId: String,
        connectorId: String,
        accountRef: String,
        fetchedAtMs: Int64,
        limits: [QuotaLimit],
        skippedLimits: Int = 0,
        refreshedCredential: BridgeCredential? = nil
    ) {
        self.schemaVersion = schemaVersion
        self.requestId = requestId
        self.providerId = providerId
        self.connectorId = connectorId
        self.accountRef = accountRef
        self.fetchedAtMs = fetchedAtMs
        self.limits = limits
        self.skippedLimits = skippedLimits
        self.refreshedCredential = refreshedCredential
    }
}
