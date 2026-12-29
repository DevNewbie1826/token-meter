import Foundation
import XCTest
import TokenMeterCore
@testable import TokenMeterApp

/// B8: a busy callback port decodes as its own kind, reaches the login sheet
/// as a Korean reason naming the device-login alternative, and saves no
/// account. Every other error shown in the sheet reads in the login place.
@MainActor
final class BusyCallbackPortLoginTests: XCTestCase {
    private func makeModel(
        credentials: CredentialStoreProtocol = AppTestCredentialStore(),
        bridge: AppTestBridge = AppTestBridge(),
        metadata: ProviderManagementStore? = nil
    ) -> TokenMeterViewModel {
        TokenMeterViewModel(
            credentialStore: credentials,
            bridge: bridge,
            providerManagementStore: metadata
        )
    }

    func testWireKindDecodesToCallbackPortInUse() throws {
        let decoded = try XCTUnwrap(BridgeServiceError(
            wireCode: "callbackPortInUse",
            message: "loopback port 1455 is in use",
            retryAfterMs: nil
        ))
        XCTAssertEqual(decoded, .callbackPortInUse)
        XCTAssertEqual(decoded.wireCode, "callbackPortInUse")
        XCTAssertNil(decoded.wireMessage)
    }

    func testBusyCallbackPortShowsKoreanReasonAndDeviceAlternative() async throws {
        let directory = temporaryStoreDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let metadata = try ProviderManagementStore(storageDirectory: directory)
        let credentials = AppTestCredentialStore()
        let bridge = AppTestBridge()
        bridge.stubLoginOutcome { _ in
            .failure(.callbackPortInUse)
        }
        let model = makeModel(credentials: credentials, bridge: bridge, metadata: metadata)

        await model.register(providerId: "openai-codex", method: .browser)

        XCTAssertEqual(model.authenticationErrors["openai-codex"], .callbackPortInUse)
        let browserText = model.loginErrorText(.callbackPortInUse, method: .browser)
        XCTAssertEqual(
            browserText,
            "1455번 포트를 다른 프로그램이 쓰고 있습니다. 기기 인증으로 로그인해 주세요."
        )
        XCTAssertTrue(browserText.contains("1455번 포트"))
        XCTAssertTrue(browserText.contains("기기 인증"))
        XCTAssertEqual(
            model.loginErrorText(.callbackPortInUse, method: .device),
            browserText
        )
        XCTAssertEqual(
            UserFacingText.error(.callbackPortInUse, place: .usage),
            "로컬 도우미를 실행하지 못했습니다. 앱을 다시 설치해 주세요."
        )
        XCTAssertFalse(model.isRegistered("openai-codex"))
        XCTAssertNil(model.accountRef(for: "openai-codex"))
        XCTAssertTrue(credentials.storedRefs.isEmpty)
        XCTAssertTrue(try metadata.accounts(forProvider: "openai-codex").isEmpty)
        XCTAssertTrue(bridge.usageRequests.isEmpty)
        XCTAssertEqual(bridge.loginRequests.map(\.providerId), ["openai-codex"])
        XCTAssertEqual(bridge.loginRequests.map(\.method), [.browser])
    }

    func testSheetErrorTextUsesLoginPlaceForEveryError() {
        let model = makeModel()
        let keyRefused = "키가 거절되었습니다. 다시 입력해 주세요."
        let notApproved = "로그인이 승인되지 않았습니다. 다시 시도해 주세요."
        let rateLimited = "요청 한도를 넘었습니다. 잠시 후 다시 시도해 주세요."
        let noData = "표시할 사용량이 아직 없습니다. 다시 시도해 주세요."
        let timeout = "응답이 없습니다. 다시 시도해 주세요."
        let transport = "프로바이더에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요."
        let format = "응답 형식이 바뀌었습니다. 앱을 최신 버전으로 업데이트해 주세요."
        let dependency = "로컬 도우미를 실행하지 못했습니다. 앱을 다시 설치해 주세요."
        let internalFailure = "로그인을 처리하지 못했습니다. 다시 시도해 주세요."
        let busyPort = "1455번 포트를 다른 프로그램이 쓰고 있습니다. 기기 인증으로 로그인해 주세요."
        let cases: [(error: BridgeServiceError, apiKey: String, oauth: String)] = [
            (.missingCredential, keyRefused, "로그인이 끝나지 않았습니다. 다시 시도해 주세요."),
            (.authRequired, keyRefused, notApproved),
            (.permissionDenied, keyRefused, notApproved),
            (.rateLimited(retryAfterMs: 5_000), rateLimited, rateLimited),
            (.noData, noData, noData),
            (.timeout, timeout, timeout),
            (.transport("failure"), transport, transport),
            (.malformedPayload("failure"), format, format),
            (.partialPayload("failure"), format, format),
            (.invalidProtocol("failure"), format, format),
            (
                .upstream("failure"),
                "키를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.",
                "프로바이더 서버가 로그인을 거절했습니다. 다시 시도해 주세요."
            ),
            (.dependency("failure"), dependency, dependency),
            (.invalidRequest("failure"), internalFailure, internalFailure),
            (.invalidProvider("failure"), internalFailure, internalFailure),
            (.policyViolation("failure"), internalFailure, internalFailure),
            (.internalError("failure"), internalFailure, internalFailure),
            (.callbackPortInUse, busyPort, busyPort),
            (
                .credentialUpdated(
                    BridgeCredential.oauth(access: "sk-FAKE-SECRET-123"),
                    underlying: .upstream("failure")
                ),
                "키를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.",
                "프로바이더 서버가 로그인을 거절했습니다. 다시 시도해 주세요."
            ),
        ]
        for method in AuthMethod.allCases {
            for (index, entry) in cases.enumerated() {
                let expected = method == .apiKey ? entry.apiKey : entry.oauth
                let text = model.loginErrorText(entry.error, method: method)
                XCTAssertEqual(text, expected, "case \(index) method \(method)")
                XCTAssertFalse(text.contains("failure"), "case \(index) wire text leaked")
                XCTAssertFalse(text.contains("sk-FAKE-SECRET-123"), "case \(index) secret leaked")
                XCTAssertTrue(text.hasSuffix("주세요."), "case \(index) no action")
            }
        }
    }
}
