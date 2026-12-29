import Combine
import Foundation
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

/// B5: login waiting/paste guidance comes from the app's Korean table,
/// never the bridge detail verbatim.
@MainActor
final class LoginGuidanceTextTests: XCTestCase {
    private func hasHangul(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            (scalar.value >= 0xAC00 && scalar.value <= 0xD7A3)
                || (scalar.value >= 0x3131 && scalar.value <= 0x318E)
        }
    }

    func testWaitingTextPinsKoreanSentencesAndIgnoresUnknownDetails() {
        let cases: [(String, AuthMethod, Bool, String)] = [
            ("Validating API key...", .apiKey, false, "API 키를 확인하는 중…"),
            ("Validating TheFarmer API key...", .apiKey, false, "API 키를 확인하는 중…"),
            ("API 키를 확인하는 중…", .apiKey, false, "API 키를 확인하는 중…"),
            ("Waiting for browser authentication...", .browser, false, "브라우저 로그인을 기다리는 중…"),
            ("Waiting for browser authorization...", .device, true, "브라우저 로그인을 기다리는 중…"),
            ("브라우저 로그인을 기다리는 중…", .browser, false, "브라우저 로그인을 기다리는 중…"),
            ("브라우저 승인을 기다리는 중…", .device, true, "브라우저 로그인을 기다리는 중…"),
            ("Waiting for device authorization...", .device, true, "기기 인증을 기다리는 중…"),
            ("Waiting for xAI device authorization...", .device, false, "기기 인증을 기다리는 중…"),
            ("xAI 기기 인증을 기다리는 중…", .device, false, "기기 인증을 기다리는 중…"),
            ("Initiating device authorization...", .device, false, "기기 인증을 시작하는 중…"),
            ("기기 인증을 시작하는 중…", .device, false, "기기 인증을 시작하는 중…"),
            ("Exchanging authorization code for tokens...", .browser, false, "인증 코드를 토큰으로 바꾸는 중…"),
            ("인증 코드를 토큰으로 바꾸는 중…", .browser, false, "인증 코드를 토큰으로 바꾸는 중…"),
            ("Getting user info...", .browser, false, "계정 정보를 가져오는 중…"),
            ("Checking Cloud Code Assist account status...", .browser, false, "계정 상태를 확인하는 중…"),
            ("Provisioning the Antigravity free tier...", .browser, false, "무료 사용 등급을 준비하는 중…"),
            ("Refreshing Cloud Code Assist project...", .browser, false, "프로젝트 정보를 새로 불러오는 중…"),
            ("Enter code: INVENTED-CODE-1234", .device, true, "아래 코드를 입력해 주세요."),
            ("다음 코드를 입력해 주세요: INVENTED-CODE-1234", .device, false, "아래 코드를 입력해 주세요."),
        ]
        for (detail, method, codeShown, expected) in cases {
            let output = UserFacingText.waitingText(
                detail,
                method: method,
                codeShown: codeShown
            )
            XCTAssertEqual(output, expected, "detail: \(detail)")
            XCTAssertTrue(hasHangul(output), "not Korean: \(output)")
        }

        let invented = [
            ("Waiting for an invented upstream step...", AuthMethod.browser, false, "브라우저 로그인을 기다리는 중…"),
            ("Invented api key status", AuthMethod.apiKey, false, "API 키를 확인하는 중…"),
            ("Invented device status", AuthMethod.device, false, "기기 인증을 기다리는 중…"),
            ("Invented device status with code", AuthMethod.device, true, "아래 코드를 입력해 주세요."),
        ]
        for (detail, method, codeShown, expected) in invented {
            let output = UserFacingText.waitingText(
                detail,
                method: method,
                codeShown: codeShown
            )
            XCTAssertEqual(output, expected)
            XCTAssertFalse(output.contains(detail), "bridge detail shown: \(output)")
        }
    }

    func testPasteHintTextReusesExistingKoreanGuidance() {
        let browserHint = "브라우저에서 로그인을 마쳐 주세요. 브라우저가 이 Mac에 연결되지 않으면 최종 주소 전체를 붙여넣어 주세요."
        let zaiHint = "브라우저에서 Z.ai 로그인을 마친 뒤 최종 zcode:// 주소를 state 값까지 포함해 붙여넣어 주세요. Token Meter는 시스템 URL 처리기를 등록하지 않습니다."
        let codexHint = "브라우저에서 OpenAI Codex 로그인을 마쳐 주세요. 승인 뒤에는 http://localhost:1455/auth/callback?code=... 주소로 이동하니, 그 주소 전체를 붙여넣어 주세요."
        let cookieHint = "선택 사항(사용량 조회): 브라우저에서 Token Plan 페이지를 연 뒤 개발자 도구 → 네트워크에서 api.json 요청을 찾으세요. cs-data.qwencloud.com/data/api.json(중국은 bailian-cs.console.aliyun.com/data/api.json) 가운데 api 쿼리가 /tokenplan/personal/api/v2/usage로 끝나는 요청의 요청 헤더 → Cookie 값을 name=value; ... 전체 그대로 붙여넣으세요. 건너뛰려면 비워 두고 Enter를 누르세요."

        let cases: [(String, AuthMethod, String)] = [
            (browserHint, .browser, browserHint),
            (zaiHint, .browser, zaiHint),
            (codexHint, .browser, codexHint),
            ("Synthetic 대시보드에서 API 키를 복사해 입력해 주세요.", .apiKey, "Synthetic 대시보드에서 API 키를 복사해 입력해 주세요."),
            ("Umans 대시보드의 API Keys에서 API 키를 만들거나 복사해 입력해 주세요.", .apiKey, "Umans 대시보드의 API Keys에서 API 키를 만들거나 복사해 입력해 주세요."),
            ("Cursor 액세스 토큰이나 API 키를 붙여넣어 주세요.", .apiKey, "Cursor 액세스 토큰이나 API 키를 붙여넣어 주세요."),
            ("Token Plan을 구독한 뒤 MiniMax Token Plan API 키를 복사해 입력해 주세요.", .apiKey, "Token Plan을 구독한 뒤 MiniMax Token Plan API 키를 복사해 입력해 주세요."),
            ("로그인한 뒤 OpenCode Zen API 키를 복사해 입력해 주세요.", .apiKey, "로그인한 뒤 OpenCode Zen API 키를 복사해 입력해 주세요."),
            ("Copilot 권한이 있는 GitHub 개인 액세스 토큰을 입력해 주세요.", .apiKey, "Copilot 권한이 있는 GitHub 개인 액세스 토큰을 입력해 주세요."),
            ("대시보드(https://z.ai/manage-apikey/apikey-list)에서 API 키를 복사해 입력해 주세요.", .apiKey, "대시보드(https://z.ai/manage-apikey/apikey-list)에서 API 키를 복사해 입력해 주세요."),
            (cookieHint, .apiKey, cookieHint),
        ]
        for (detail, method, expected) in cases {
            let output = UserFacingText.pasteHintText(detail, method: method)
            XCTAssertEqual(output, expected)
            XCTAssertTrue(hasHangul(output), "not Korean: \(output)")
        }

        let invented: [(String, AuthMethod, String)] = [
            ("Paste the final address from the invented browser flow", .browser, browserHint),
            ("Paste the invented redirect URL", .apiKey, browserHint),
            ("Copy the invented API key from the dashboard", .apiKey, "대시보드에서 API 키를 복사해 입력해 주세요."),
            ("Copy the invented Cookie header from DevTools", .apiKey, "브라우저 개발자 도구에서 요청의 Cookie 헤더 전체를 붙여넣어 주세요."),
            ("Follow the invented device instructions", .device, "화면에 표시된 안내에 따라 입력해 주세요."),
        ]
        for (detail, method, expected) in invented {
            let output = UserFacingText.pasteHintText(detail, method: method)
            XCTAssertEqual(output, expected)
            XCTAssertTrue(hasHangul(output), "not Korean: \(output)")
            XCTAssertFalse(output.contains(detail), "bridge detail shown: \(output)")
        }
    }

    func testLoginProgressUsesKoreanTableInsteadOfBridgeDetail() async {
        let bridge = AppTestBridge()
        let inventedWaiting = "Waiting for an invented browser step..."
        let inventedPaste = "Paste the final address from the invented browser flow"
        bridge.initialLoginEvents = { _ in
            [
                .pasteHint(detail: inventedPaste),
                .waiting(detail: "Waiting for browser authentication..."),
                .waiting(detail: inventedWaiting),
            ]
        }
        bridge.stubLoginOutcome { request in
            .success(LoginSuccess(
                providerId: request.providerId,
                completedAtMs: 1,
                credential: .oauth(
                    access: "invented-b5-access",
                    refresh: "invented-b5-refresh"
                )
            ))
        }
        let model = TokenMeterViewModel(
            credentialStore: AppTestCredentialStore(),
            bridge: bridge,
            openURL: { _ in }
        )
        var seen: [String] = []
        var cancellables: Set<AnyCancellable> = []
        model.$authenticationProgress.sink { progress in
            if let status = progress["anthropic"]?.statusText {
                seen.append(status)
            }
        }.store(in: &cancellables)

        let stored = await model.register(providerId: "anthropic", method: .browser)

        XCTAssertTrue(stored)
        let browserHint = "브라우저에서 로그인을 마쳐 주세요. 브라우저가 이 Mac에 연결되지 않으면 최종 주소 전체를 붙여넣어 주세요."
        XCTAssertTrue(seen.contains(browserHint), "missing browser paste guidance: \(seen)")
        XCTAssertTrue(seen.contains("브라우저 로그인을 기다리는 중…"), "missing Korean waiting text: \(seen)")
        for status in seen {
            XCTAssertFalse(status.contains(inventedWaiting), "raw waiting detail shown: \(status)")
            XCTAssertFalse(status.contains(inventedPaste), "raw paste detail shown: \(status)")
            XCTAssertFalse(
                status.contains("Waiting for browser authentication"),
                "raw bridge waiting shown: \(status)"
            )
        }
    }
}
