import SwiftUI
import TokenMeterCore

extension QuotaRow {
    /// A limit without a resolved fraction must not render a fabricated
    /// zero-width bar; it stays visibly unknown.
    var showsProgressBar: Bool { fraction != nil }
}

struct QuotaRowView: View {
    let row: QuotaRow
    /// Time since the row was projected, so a reset time is judged against
    /// the clock while the panel stays open.
    var elapsedMs: Int64 = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 8) {
                Circle()
                    .fill(severityColor)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(windowLabel)
                    .font(.subheadline.weight(.medium))
                    .fixedSize(horizontal: false, vertical: true)
                Spacer()
                Text(amountLabel)
                    .font(.subheadline.monospacedDigit())
            }

            if row.showsProgressBar {
                GeometryReader { geometry in
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Color.primary.opacity(0.10))
                        Capsule()
                            .fill(severityColor)
                            .frame(width: geometry.size.width * clampedFraction)
                    }
                }
                .frame(height: 8)
            }

            HStack {
                Text(productLabel)
                Spacer()
                if let resetLabel {
                    Text(resetLabel)
                }
            }
            .font(.caption)
            .foregroundStyle(.primary)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityText)
        .accessibilityIdentifier("quota-row-\(row.id)")
    }

    private var accessibilityText: String {
        var parts = [windowLabel, amountLabel, severityLabel]
        if let reset = resetLabel {
            parts.append(reset)
        }
        return parts.joined(separator: ", ")
    }

    private var clampedFraction: Double {
        min(max(row.fraction ?? 0, 0), 1)
    }

    private var windowLabel: String {
        // With a decoded period, the provider label carries only the scope
        // (for example "Opus") and the row reads "7일 · Opus"; no label
        // reads just the Korean period. Without a period value the existing
        // label / limitId fallback stays unchanged.
        if let periodLabel {
            if let scope = trimmedLabel {
                return "\(periodLabel) · \(scope)"
            }
            return periodLabel
        }
        if let label = row.label, !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return label
        }
        return row.limitId
    }

    private var trimmedLabel: String? {
        guard let label = row.label?.trimmingCharacters(in: .whitespacesAndNewlines),
              !label.isEmpty else { return nil }
        return label
    }

    private var periodLabel: String? {
        guard let seconds = row.windowSeconds, seconds > 0 else { return nil }
        if seconds == 2_592_000 { return "월간" }
        if seconds % 86_400 == 0 {
            return "\(seconds / 86_400)일"
        }
        if seconds % 3_600 == 0 {
            return "\(seconds / 3_600)시간"
        }
        if seconds % 60 == 0 {
            return "\(seconds / 60)분"
        }
        return "\(seconds)초"
    }

    private var amountLabel: String {
        if let fraction = row.fraction {
            // The shared 0...2-decimal formatter keeps boundary percentages
            // such as 79.99/94.99/99.99 visually inside their severity bands
            // instead of rounding across them.
            return "\(formatted(fraction * 100))% 사용"
        }
        if let used = row.used, let limit = row.limit {
            return "\(formatted(used)) / \(formatted(limit)) \(unitLabel)"
        }
        if let used = row.used {
            return "\(formatted(used)) \(unitLabel) 사용"
        }
        // A known remaining amount is honest data even when used/fraction are
        // absent (including zero); only genuinely absent figures stay unknown.
        if let remaining = row.remaining, let limit = row.limit {
            return "\(formatted(remaining)) / \(formatted(limit)) \(unitLabel) 남음"
        }
        if let remaining = row.remaining {
            return "\(formatted(remaining)) \(unitLabel) 남음"
        }
        return "사용량 알 수 없음"
    }

    private var resetLabel: String? {
        guard let milliseconds = row.resetsInMs else {
            return nil
        }
        let remaining = milliseconds - elapsedMs
        if remaining <= 0 {
            return "리셋됨, 확인 중"
        }
        let hours = remaining / 3_600_000
        if hours >= 48 {
            return "\(hours / 24)일 후 리셋"
        }
        if hours > 0 {
            return "\(hours)시간 후 리셋"
        }
        return "\(max(remaining / 60_000, 1))분 후 리셋"
    }

    private var severityColor: Color {
        switch row.severity {
        case .ok:
            .blue
        case .warning:
            .orange
        case .critical, .exhausted:
            .red
        case .unknown:
            .secondary
        }
    }

    private var severityLabel: String {
        switch row.severity {
        case .ok:
            "정상"
        case .warning:
            "주의"
        case .critical:
            "위험"
        case .exhausted:
            "소진"
        case .unknown:
            "알 수 없음"
        }
    }

    private var productLabel: String {
        switch row.productKind {
        case .quota:
            "쿼터"
        case .billingUsage:
            "결제 기간 사용량"
        case .organizationUsage:
            "조직 사용량"
        }
    }

    private var unitLabel: String {
        switch row.unit {
        case .percent:
            "%"
        case .tokens:
            "tokens"
        case .credits:
            "credits"
        case .requests:
            "requests"
        case .usd:
            "USD"
        case .minutes:
            "minutes"
        case .bytes:
            "bytes"
        case .unknown:
            "units"
        }
    }

    private func formatted(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(0 ... 2)))
    }
}
