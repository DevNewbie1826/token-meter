import SwiftUI
import TokenMeterCore

struct ProviderManagementView: View {
    @ObservedObject var model: TokenMeterViewModel
    @State private var sheet: ProviderSheet?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text("프로바이더 관리")
                    .font(.title2.bold())
                Text("카탈로그에 등록된 \(model.catalog.providers.count)개 프로바이더입니다. 모델 목록은 가져오지 않습니다.")
                    .foregroundStyle(Color.primary)
            }

            List(model.catalog.providers, id: \.id) { provider in
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(provider.displayName)
                            .font(.body.weight(.medium))
                        Text(provider.id)
                            .font(.caption.monospaced())
                            .foregroundStyle(Color.primary)
                    }

                    Spacer()
                    registrationActions(for: provider)
                }
                .padding(.vertical, 4)
                .accessibilityElement(children: .contain)
                .accessibilityLabel(provider.managementRowAccessibilityLabel)
            }

            if !model.unlistedProviderLogins.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("더 이상 제공하지 않는 프로바이더")
                    Text("예전에 저장한 로그인이 남아 있습니다. 필요하지 않으면 지울 수 있습니다.")
                    ForEach(model.unlistedProviderLogins) { item in
                        HStack(spacing: 8) {
                            Text(item.providerId)
                            Text(item.accountLabels.joined(separator: ", "))
                            Spacer()
                            Button("저장된 로그인 지우기", role: .destructive) {
                                model.removeStoredLogins(providerId: item.providerId)
                            }
                            .accessibilityIdentifier("provider-remove-legacy-\(item.providerId)")
                        }
                    }
                }
            }

            if let managementError = model.managementError {
                Label {
                    Text(managementError)
                        .foregroundStyle(Color.primary)
                } icon: {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(Color.red)
                }
            }
        }
        .padding(20)
        .frame(width: 640, height: 600)
        .sheet(item: $sheet) { target in
            switch target {
            case .register(let provider, let method, let accountRef, let initialLabel):
                ProviderLoginSheet(
                    provider: provider,
                    method: method.authMethod,
                    model: model,
                    accountRef: accountRef,
                    initialAccountLabel: initialLabel
                )
            case .manage(let provider):
                ProviderManageSheet(
                    provider: provider,
                    model: model,
                    addAccount: { method in
                        sheet = .register(
                            provider, method, accountRef: nil, initialLabel: "")
                    },
                    logInAgain: { method, accountRef, label in
                        sheet = .register(
                            provider, method, accountRef: accountRef, initialLabel: label)
                    }
                )
            }
        }
        .onAppear { presentReloginRequest(model.reloginRequest) }
        .onChange(of: model.reloginRequest) { _, request in
            presentReloginRequest(request)
        }
        .accessibilityIdentifier("provider-management-window")
    }

    private func presentReloginRequest(_ request: ReloginRequest?) {
        guard let request else { return }
        defer { model.consumeReloginRequest(request.id) }
        guard let provider = model.catalog.providers.first(where: { $0.id == request.providerId }),
              let method = provider.primaryRegistrationMethod,
              let account = model.accounts(forProvider: provider.id)
                  .first(where: { $0.accountRef == request.accountRef })
        else { return }
        sheet = .register(
            provider,
            method,
            accountRef: account.accountRef,
            initialLabel: account.accountLabel
        )
    }

    @ViewBuilder
    private func registrationActions(for provider: ProviderCapability) -> some View {
        if model.isRegistered(provider.id) {
            Button("관리") { sheet = .manage(provider) }
                .accessibilityIdentifier("provider-action-\(provider.id)")
        } else {
            HStack(spacing: 6) {
                ForEach(model.registrationActions(for: provider.id)) { action in
                    Button(action.title) {
                        sheet = .register(
                            provider, action.method, accountRef: nil, initialLabel: "")
                    }
                    .accessibilityIdentifier(action.accessibilityID)
                }
            }
        }
    }

}

private enum ProviderSheet: Identifiable {
    case register(
        ProviderCapability, ProviderRegistrationMethod, accountRef: String?, initialLabel: String
    )
    case manage(ProviderCapability)

    var id: String {
        switch self {
        case .register(let provider, let method, let accountRef, _):
            "register-\(provider.id)-\(method.id)-\(accountRef ?? "new")"
        case .manage(let provider):
            "manage-\(provider.id)"
        }
    }
}

private struct ProviderManageSheet: View {
    let provider: ProviderCapability
    @ObservedObject var model: TokenMeterViewModel
    let addAccount: (ProviderRegistrationMethod) -> Void
    let logInAgain: (ProviderRegistrationMethod, String, String) -> Void
    @Environment(\.dismiss) private var dismiss

    private var accounts: [ProviderAccountSummary] {
        model.accounts(forProvider: provider.id)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("\(provider.displayName) 관리")
                .font(.title3.bold())
            if let card = model.card(for: provider.id), accounts.count == 1 {
                Text(card.accountName)
                    .foregroundStyle(Color.primary)
                    .fixedSize(horizontal: false, vertical: true)
                Text("등록된 자격 증명으로 사용량을 조회합니다.")
                    .foregroundStyle(Color.primary)
            }
            if accounts.isEmpty {
                Text("등록된 계정이 없습니다.")
            }
            ForEach(accounts) { account in
                VStack(alignment: .leading, spacing: 6) {
                    let index = accounts.firstIndex(where: {
                        $0.accountRef == account.accountRef
                    }) ?? 0
                    if accounts.count > 1 {
                        Text(account.accountLabel)
                            .foregroundStyle(Color.primary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    HStack(spacing: 8) {
                        ForEach(model.registrationActions(for: provider.id)) { action in
                            Button("다시 로그인: \(action.title)") {
                                logInAgain(
                                    action.method, account.accountRef, account.accountLabel)
                            }
                            .accessibilityIdentifier(
                                "provider-again-\(provider.id)-\(account.accountRef)-\(action.method.id)"
                            )
                        }
                        Spacer()
                        Button("제거", role: .destructive) {
                            model.remove(
                                providerId: provider.id, accountRef: account.accountRef)
                            if model.accounts(forProvider: provider.id).isEmpty,
                               model.managementError == nil {
                                dismiss()
                            }
                        }
                        .accessibilityIdentifier(
                            index == 0
                                ? "provider-remove-\(provider.id)"
                                : "provider-remove-\(provider.id)-\(account.accountRef)"
                        )
                    }
                }
            }
            HStack(spacing: 8) {
                ForEach(model.registrationActions(for: provider.id)) { action in
                    Button("계정 추가: \(action.title)") { addAccount(action.method) }
                        .accessibilityIdentifier(
                            "provider-add-\(provider.id)-\(action.method.id)")
                }
            }
            if let managementError = model.managementError {
                Label {
                    Text(managementError)
                        .foregroundStyle(Color.primary)
                } icon: {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(Color.red)
                }
            }
            HStack {
                Spacer()
                Button("닫기") { dismiss() }
            }
        }
        .padding(20)
        .frame(width: 480)
    }
}
