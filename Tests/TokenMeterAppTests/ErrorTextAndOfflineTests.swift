import Foundation
import SwiftUI
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

/// N21: every card sentence comes from the Korean error table, never the
/// bridge's wire message.
@MainActor
final class ErrorTextAndOfflineTests: XCTestCase {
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

    // MARK: - P13 PR 1: errorText takes its sentence from UserFacingText

    func testErrorTextComesFromTheTableNotTheWireMessage() {
        let model = makeModel()
        let secret = "sk-FAKE-SECRET-N21"

        XCTAssertEqual(
            model.errorText(.missingCredential),
            "인증이 필요합니다. 다시 로그인해 주세요."
        )
        XCTAssertEqual(
            model.errorText(.authRequired),
            "인증이 필요합니다. 다시 로그인해 주세요."
        )
        XCTAssertEqual(
            model.errorText(.permissionDenied),
            "사용량 조회 권한이 없습니다. 프로바이더 관리에서 권한을 확인해 주세요."
        )
        XCTAssertEqual(
            model.errorText(.noData),
            "표시할 사용량이 아직 없습니다. 잠시 후 새로고침해 주세요."
        )
        XCTAssertEqual(
            model.errorText(.timeout),
            "응답이 없습니다. 잠시 후 새로고침해 주세요."
        )
        XCTAssertEqual(
            model.errorText(
                .transport("network failure contacting https://example.test \(secret)")),
            "프로바이더에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요."
        )

        let malformed = "synthetic API key validation endpoint returned a non-JSON body \(secret)"
        XCTAssertEqual(
            model.errorText(.malformedPayload(malformed)),
            "서비스가 보낸 응답 형식이 바뀌었습니다. 한도를 하나도 읽지 못했습니다. 마지막으로 확인한 값은 그대로 남습니다. 앱을 최신 버전으로 업데이트한 뒤 다시 시도해 주세요."
        )
        XCTAssertEqual(
            model.errorText(.partialPayload("no utilization for limit: 5h \(secret)")),
            "서비스가 답을 보냈지만 한도를 하나도 읽지 못했습니다. 마지막으로 확인한 값은 그대로 남습니다. 잠시 후 다시 시도해 주세요."
        )
        XCTAssertEqual(
            model.errorText(.dependency("Credential file refresh writeback failed")),
            "로컬 도우미를 실행하지 못했습니다. 앱을 다시 설치해 주세요."
        )
        // A damaged login file with no note the store can name still shows
        // its own reason (an unreadable login file), not a reinstall order.
        XCTAssertEqual(
            model.errorText(.dependency(UserFacingText.loginFileUnreadable)),
            "로그인 파일을 못 읽었어요"
        )
        XCTAssertEqual(
            model.errorText(.upstream("HTTP 500 \(secret)")),
            "프로바이더 서버에 문제가 있습니다. 잠시 후 다시 시도해 주세요."
        )
        XCTAssertEqual(
            model.errorText(.internalError("bug \(secret)")),
            "요청을 처리하지 못했습니다. 앱을 다시 시작해 주세요."
        )

        for text in [
            model.errorText(.malformedPayload(malformed)),
            model.errorText(.partialPayload("no utilization \(secret)")),
            model.errorText(.upstream("HTTP 500 \(secret)")),
            model.errorText(.internalError("bug \(secret)")),
        ] {
            XCTAssertFalse(text.contains(secret), "wire secret leaked: \(text)")
            XCTAssertFalse(text.contains("non-JSON"), "wire message leaked: \(text)")
            XCTAssertTrue(text.hasSuffix("주세요."), "no action: \(text)")
        }
    }

    func testRateLimitTextKeepsTheClockDeadline() {
        let model = makeModel()
        let untilText = model.clockText(t0 + 60_000)
        XCTAssertEqual(
            model.errorText(.rateLimited(retryAfterMs: 60_000), rateLimitUntilMs: t0 + 60_000),
            "요청 한도를 넘었습니다. \(untilText)까지 기다려 주세요."
        )
        XCTAssertEqual(
            model.errorText(.rateLimited(retryAfterMs: nil), rateLimitUntilMs: nil),
            "요청 한도를 넘었습니다. 잠시 후 다시 시도해 주세요."
        )
    }

    func testCredentialUpdatedUsesTheUnderlyingSentence() {
        let model = makeModel()
        let rotated = BridgeCredential.oauth(access: "invented-rotated")
        XCTAssertEqual(
            model.errorText(
                .credentialUpdated(rotated, underlying: .malformedPayload("changed sk-FAKE"))),
            "서비스가 보낸 응답 형식이 바뀌었습니다. 한도를 하나도 읽지 못했습니다. 마지막으로 확인한 값은 그대로 남습니다. 앱을 최신 버전으로 업데이트한 뒤 다시 시도해 주세요."
        )
    }

    // MARK: - D6: offline sentence from the one path monitor

    private func stubLogins(_ bridge: AppTestBridge) {
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 1,
                credential: request.method == .browser
                    ? .oauth(access: "minted-\(request.providerId)")
                    : .staticCredential(kind: .apiKey, secret: "minted-\(request.providerId)")
            ))
        }
    }

    func testOfflineTransportFailureShowsOfflineSentenceAndKeepsStaleValues() async throws {
        let bridge = AppTestBridge()
        stubLogins(bridge)
        bridge.usageHandler = { request in .report(errorTextReport(request)) }
        let clock = MutableAppTestClock(nowMs: t0)
        let model = makeModel(bridge: bridge, clock: clock)
        await model.register(
            providerId: "github-copilot", method: .apiKey, inputs: LoginInputs(apiKey: "key"))
        let initial = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(initial.rows.count, 1)
        XCTAssertEqual(initial.freshness, .fresh(fetchedAtMs: t0))

        model.startAutomaticRefresh()
        defer { model.stopAutomaticRefresh() }
        let automation = try XCTUnwrap(model.refreshAutomation)
        XCTAssertTrue(model.isNetworkAvailable)
        automation.handlePath(satisfied: false)
        XCTAssertFalse(model.isNetworkAvailable, "the one path monitor reports offline")

        bridge.usageHandler = { _ in
            .failure(.transport("network failure contacting https://example.test"))
        }
        clock.advance(byMilliseconds: RefreshCoordinator.defaultRefreshIntervalMs)
        await model.refresh(providerId: "github-copilot")

        let card = try XCTUnwrap(model.card(for: "github-copilot"))
        XCTAssertEqual(
            card.error, .transport("network failure contacting https://example.test"))
        XCTAssertEqual(card.rows.count, 1, "the old value stays on the card")
        guard case .stale(let lastGoodAtMs) = model.displayedFreshness(for: card) else {
            return XCTFail("the old value must show as stale while offline")
        }
        XCTAssertEqual(lastGoodAtMs, t0)
        let offlineSentence = "인터넷에 연결되지 않았습니다. 연결을 확인한 뒤 다시 시도해 주세요."
        let error = try XCTUnwrap(card.error)
        XCTAssertEqual(
            model.errorText(error, rateLimitUntilMs: card.rateLimitUntilMs),
            offlineSentence
        )
        let rendered = MenuPanelView(model: model, openManagement: {}, version: "1.0")
            .providerCard(card)
        let texts = renderedParts(of: rendered, as: String.self)
        XCTAssertTrue(texts.contains(offlineSentence), "the card shows the offline sentence")
        XCTAssertTrue(texts.contains("오래됨"), "the previous value is marked stale")
        XCTAssertFalse(
            texts.contains { $0.contains("network failure") },
            "the wire message never reaches the screen"
        )
    }

    func testRefreshAutomationReportsEveryPathAndKeepsTheReturnEvent() {
        let clock = MutableAppTestClock(nowMs: t0)
        var statuses: [Bool] = []
        var returns = 0
        let automation = RefreshAutomation(
            clock: clock,
            monitorsNetwork: false,
            onTick: {},
            onWake: {},
            onNetworkAvailable: { returns += 1 },
            onNetworkStatusChanged: { statuses.append($0) }
        )
        automation.start()
        defer { automation.stop() }

        automation.handlePath(satisfied: true)
        automation.handlePath(satisfied: false)
        automation.handlePath(satisfied: true)
        automation.networkBecameAvailable()
        XCTAssertEqual(statuses, [true, false, true, true])
        XCTAssertEqual(returns, 1, "only the false-to-true change asks for a refresh")

        automation.handleDidWake()
        XCTAssertEqual(statuses, [true, false, true, true], "wake alone does not report offline")
    }
}

private func errorTextReport(_ request: UsageRequest) -> UsageReport {
    testReport(for: request, limits: [
        QuotaLimit(
            limitId: "\(request.providerId):5h",
            productKind: .quota,
            unit: .percent,
            utilization: Utilization(fraction: 0.25),
            windowSeconds: 18_000
        ),
    ])
}
