// Text styles, long account names and VoiceOver of the panel, management
// window and login sheet.
//
// The views are inspected through the same evaluated-body mirror that
// QuotaLabelTests uses: strings and explicit colors inside the built SwiftUI
// value, before rendering. Contrast itself is measured on a Mac; these tests
// pin the parts that would otherwise regress silently: primary label color
// instead of secondary or status-colored text, color kept on icons, a named
// refresh spinner, the management row's VoiceOver label, and the full-width
// account detail block for a long Korean account name.
import Foundation
import SwiftUI
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

@MainActor
final class WindowTextTests: XCTestCase {
    private let t0: Int64 = 1_787_011_200_000

    private func makeModel(
        bridge: AppTestBridge = AppTestBridge(),
        clock: MutableAppTestClock? = nil
    ) -> TokenMeterViewModel {
        TokenMeterViewModel(
            credentialStore: AppTestCredentialStore(),
            bridge: bridge,
            providerManagementStore: nil,
            clock: clock ?? MutableAppTestClock(nowMs: t0),
            jitter: FixedAppTestJitter(value: 0.5),
            monitorsNetwork: false,
            openURL: { _ in }
        )
    }

    private func capability(_ id: String) throws -> ProviderCapability {
        try XCTUnwrap(ProviderCatalog.locked.providers.first { $0.id == id })
    }

    private func stubLogin(_ bridge: AppTestBridge) {
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 1,
                credential: .staticCredential(kind: .apiKey, secret: "invented-test-key")
            ))
        }
    }

    // MARK: - C14: the spinning refresh button has a VoiceOver name

    func testRefreshingCardNamesTheSpinner() async throws {
        let bridge = AppTestBridge()
        stubLogin(bridge)
        let model = makeModel(bridge: bridge)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))

        let started = expectation(description: "refresh started")
        bridge.onUsageStarted = { started.fulfill() }
        let (gate, release) = AsyncStream<Void>.makeStream()
        bridge.usageGate = { [gate] in
            var iterator = gate.makeAsyncIterator()
            _ = await iterator.next()
        }
        let refreshing = Task { await model.refresh(providerId: "github-copilot") }
        await fulfillment(of: [started], timeout: 2)
        let card = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertTrue(
            model.refreshingProviderIDs.contains(card.provider.id),
            "the card must be rendered while the fetch is in flight"
        )

        let view = MenuPanelView(model: model, openManagement: {}).providerCard(card)

        XCTAssertTrue(
            renderedParts(of: view, as: String.self).contains("새로고침 중"),
            "the spinner replaces the label, so the refresh button needs its own name"
        )

        release.yield(())
        await refreshing.value
    }

    // MARK: - C14: the management row reads the provider name only

    func testManagementRowVoiceOverLabelNamesOnlyTheProvider() {
        for provider in ProviderCatalog.locked.providers {
            XCTAssertEqual(provider.managementRowAccessibilityLabel, provider.displayName)
            XCTAssertFalse(
                provider.managementRowAccessibilityLabel.contains("모델 목록 없음"),
                "\(provider.id) row must not announce a model list"
            )
        }
    }

    // MARK: - C13: text uses the primary label color, color stays on icons

    func testCardTextUsesPrimaryLabelColor() throws {
        let provider = try capability("github-copilot")
        let model = makeModel()
        let card = ProviderQuotaCard(
            provider: provider,
            accountRef: "account",
            accountName: "테스트 계정",
            rows: [],
            freshness: .fresh(fetchedAtMs: t0),
            error: nil
        )
        let view = MenuPanelView(model: model, openManagement: {}).providerCard(card)

        let colors = renderedParts(of: view, as: Color.self)
        XCTAssertTrue(colors.contains(.primary), "account name must use the primary label color")
        XCTAssertTrue(colors.contains(.green), "the fresh icon keeps its color")
    }

    func testCardSkippedLimitsTextUsesPrimaryLabelColor() throws {
        let provider = try capability("github-copilot")
        let model = makeModel()
        let card = ProviderQuotaCard(
            provider: provider,
            accountRef: "account",
            accountName: "테스트 계정",
            rows: [],
            skippedLimits: 1,
            freshness: .fresh(fetchedAtMs: t0),
            error: nil,
            lastSuccessAtMs: t0
        )
        let view = MenuPanelView(model: model, openManagement: {}).providerCard(card)

        XCTAssertTrue(
            renderedParts(of: view, as: String.self).contains("읽지 못한 한도 1개"),
            "the skipped row count is still shown"
        )
        let colors = renderedParts(of: view, as: Color.self)
        XCTAssertTrue(colors.contains(.primary), "skipped text must use the primary label color")
        XCTAssertTrue(colors.contains(.orange), "the warning icon keeps its color")
    }

    func testCardErrorTextUsesPrimaryLabelColor() throws {
        let provider = try capability("github-copilot")
        let model = makeModel()
        let card = ProviderQuotaCard(
            provider: provider,
            accountRef: "account",
            accountName: "테스트 계정",
            rows: [],
            freshness: nil,
            error: .authRequired
        )
        let view = MenuPanelView(model: model, openManagement: {}).providerCard(card)

        let errorRows = renderedParts(of: view, as: ErrorRowView.self)
        let errorRow = try XCTUnwrap(errorRows.first)
        XCTAssertTrue(errorRows.allSatisfy { $0.message == model.errorText(for: card) })

        let strings = renderedParts(of: errorRow.body, as: String.self)
        let colors = renderedParts(of: errorRow.body, as: Color.self)
        let fonts = renderedParts(of: errorRow.body, as: Font.self)
        XCTAssertTrue(
            strings.contains { $0.hasPrefix("오류.") },
            "the error label is still announced to VoiceOver"
        )
        XCTAssertTrue(
            strings.contains("exclamationmark.triangle.fill"),
            "error row uses unified triangle icon"
        )
        XCTAssertTrue(colors.contains(.primary), "error text must use the primary label color")
        XCTAssertTrue(colors.contains(.red), "the error icon keeps its unified severity color")
        XCTAssertTrue(fonts.contains(.callout), "error row uses unified callout typography")
    }

    func testFooterVersionUsesPrimaryLabelColor() {
        let model = makeModel()
        let panel = MenuPanelView(model: model, openManagement: {}, version: "1.0.0")

        let colors = renderedParts(of: panel.footer, as: Color.self)
        XCTAssertTrue(colors.contains(.primary), "version must use the primary label color")
    }

    func testManagementWindowTextUsesPrimaryLabelColor() {
        let model = makeModel()
        let view = ProviderManagementView(model: model)

        let colors = renderedParts(of: view.body, as: Color.self)
        XCTAssertTrue(colors.contains(.primary), "intro text must use the primary label color")
    }

    func testManagementErrorTextUsesPrimaryLabelColor() throws {
        let model = makeModel()
        model.managementError = UserFacingText.Management.removalFailed
        let view = ProviderManagementView(model: model)

        let errorRows = renderedParts(of: view.body, as: ErrorRowView.self)
        let errorRow = try XCTUnwrap(errorRows.first)
        XCTAssertTrue(errorRows.allSatisfy { $0.message == UserFacingText.Management.removalFailed })

        let colors = renderedParts(of: errorRow.body, as: Color.self)
        let fonts = renderedParts(of: errorRow.body, as: Font.self)
        XCTAssertTrue(colors.contains(.primary), "error text must use the primary label color")
        XCTAssertTrue(colors.contains(.red), "the error icon keeps its unified severity color")
        XCTAssertTrue(fonts.contains(.callout), "error row uses unified callout typography")
    }

    func testManageSheetAndLoginSheetShareErrorRowView() async throws {
        let provider = try capability("minimax-code")
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { _ in .failure(.authRequired) }
        let model = makeModel(bridge: bridge)
        let stored = await model.register(
            providerId: provider.id,
            method: .apiKey,
            inputs: LoginInputs(apiKey: "bad-key")
        )
        XCTAssertFalse(stored)

        let loginSheet = ProviderLoginSheet(provider: provider, method: .apiKey, model: model)
        let loginErrorRows = renderedParts(of: loginSheet.body, as: ErrorRowView.self)
        let loginErrorRow = try XCTUnwrap(loginErrorRows.first)
        let expectedLoginError = model.loginErrorText(.authRequired, method: .apiKey)
        XCTAssertTrue(loginErrorRows.allSatisfy { $0.message == expectedLoginError })
        XCTAssertEqual(loginErrorRow.message, expectedLoginError)

        model.managementError = UserFacingText.Management.credentialSaveFailed
        let manageSheet = ProviderManageSheet(
            provider: provider,
            model: model,
            addAccount: { _ in },
            logInAgain: { _, _, _ in }
        )
        let manageErrorRows = renderedParts(of: manageSheet.body, as: ErrorRowView.self)
        let manageErrorRow = try XCTUnwrap(manageErrorRows.first)
        XCTAssertTrue(
            manageErrorRows.allSatisfy { $0.message == UserFacingText.Management.credentialSaveFailed }
        )
        XCTAssertEqual(manageErrorRow.message, UserFacingText.Management.credentialSaveFailed)
    }

    func testLoginFieldLabelUsesPrimaryLabelColor() {
        let field = ProviderLoginField(
            kind: .apiKey,
            isOptional: false,
            isSecure: true,
            isMultiline: false
        )
        let view = ProviderLoginFieldView(
            providerID: "minimax-code",
            field: field,
            value: .constant("")
        )

        let colors = renderedParts(of: view.body, as: Color.self)
        XCTAssertTrue(colors.contains(.primary), "field label must use the primary label color")
    }

    func testLoginSheetSubtitleUsesPrimaryLabelColor() throws {
        let model = makeModel()
        let provider = try capability("minimax-code")
        let sheet = ProviderLoginSheet(provider: provider, method: .apiKey, model: model)

        let colors = renderedParts(of: sheet.body, as: Color.self)
        XCTAssertTrue(
            colors.contains(.primary),
            "subtitle and field label must use the primary label color"
        )
    }

    // MARK: - C15: a 40-letter Korean account name stays readable to its end

    func testAccountNameDetailUsesPrimaryLabelColor() throws {
        let provider = try capability("github-copilot")
        let model = makeModel()
        let card = ProviderQuotaCard(
            provider: provider,
            accountRef: "account",
            accountName: "테스트 계정",
            rows: [],
            freshness: .fresh(fetchedAtMs: t0),
            error: nil
        )
        let view = MenuPanelView(model: model, openManagement: {})

        let colors = renderedParts(of: view.cardDetail(for: card), as: Color.self)
        XCTAssertTrue(colors.contains(.primary), "account name must use the primary label color")
    }

    func testLongKoreanAccountNameIsRenderedInFullWithPrimaryColor() throws {
        let longName = String(repeating: "가", count: 40)
        let provider = try capability("github-copilot")
        let model = makeModel()
        let card = ProviderQuotaCard(
            provider: provider,
            accountRef: "account",
            accountName: longName,
            rows: [],
            freshness: .fresh(fetchedAtMs: t0),
            error: nil,
            lastSuccessAtMs: t0
        )
        let view = MenuPanelView(model: model, openManagement: {})

        let detail = view.cardDetail(for: card)
        let detailStrings = renderedParts(of: detail, as: String.self)
        XCTAssertTrue(
            detailStrings.contains(longName),
            "the whole 40-letter name must be rendered, not cut"
        )
        XCTAssertTrue(
            detailStrings.contains("마지막 성공 \(model.clockText(t0))"),
            "the last success line stays beside the name"
        )
        XCTAssertTrue(
            renderedParts(of: detail, as: Color.self).contains(.primary),
            "the account detail text must use the primary label color"
        )

        let cardView = view.providerCard(card)
        let cardStrings = renderedParts(of: cardView, as: String.self)
        XCTAssertTrue(
            cardStrings.contains(longName),
            "the card renders the account name in the full-width detail block"
        )
        // The accessibility label is built from string interpolation, so the
        // view value stores the provider name and the account name as the
        // label's parts, not as one composed String; the full name itself is
        // pinned above, and the real announcement is checked by the Mac AX run.
        XCTAssertTrue(
            cardStrings.contains(provider.displayName),
            "VoiceOver label carries the provider name beside the full account name"
        )
    }
}
