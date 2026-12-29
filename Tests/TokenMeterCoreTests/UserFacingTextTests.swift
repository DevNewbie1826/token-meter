// P13 Korean error table contracts.
//
// Every typed error, at every place, becomes the app's own Korean sentence:
// a reason and one action. The bridge's diagnostic message and any secret in
// it never appear.
import XCTest
import TokenMeterCore

final class UserFacingTextTests: XCTestCase {
    private let secret = "sk-FAKE-SECRET-123"
    private let bridgeMessage = "upstream returned HTTP 500 sk-FAKE-SECRET-123; retry later"

    private let allPlaces: [TextPlace] = [
        .usage,
        .login(.apiKey),
        .login(.browser),
        .login(.device),
    ]

    private func text(
        _ error: BridgeServiceError,
        _ place: TextPlace,
        rateLimitUntilText: String? = "15:30",
        networkAvailable: Bool = true,
        damagedLoginFile: DamagedLoginFile? = nil
    ) -> String {
        UserFacingText.error(
            error,
            place: place,
            context: TextContext(
                rateLimitUntilText: rateLimitUntilText,
                networkAvailable: networkAvailable,
                damagedLoginFile: damagedLoginFile
            )
        )
    }

    private func everyError() -> [BridgeServiceError] {
        [
            .invalidProtocol(bridgeMessage),
            .invalidRequest(bridgeMessage),
            .invalidProvider(bridgeMessage),
            .policyViolation(bridgeMessage),
            .missingCredential,
            .authRequired,
            .permissionDenied,
            .rateLimited(retryAfterMs: nil),
            .rateLimited(retryAfterMs: 60_000),
            .noData,
            .transport(bridgeMessage),
            .timeout,
            .malformedPayload(bridgeMessage),
            .partialPayload(bridgeMessage),
            .upstream(bridgeMessage),
            .dependency(bridgeMessage),
            .internalError(bridgeMessage),
            .credentialUpdated(
                BridgeCredential.oauth(access: secret),
                underlying: .upstream(bridgeMessage)
            ),
            .credentialUpdated(
                BridgeCredential.staticCredential(kind: .apiKey, secret: secret),
                underlying: .credentialUpdated(
                    BridgeCredential.oauth(access: secret),
                    underlying: .malformedPayload(bridgeMessage)
                )
            ),
        ]
    }

    private func containsHangul(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            (scalar.value >= 0xAC00 && scalar.value <= 0xD7A3)
                || (scalar.value >= 0x3131 && scalar.value <= 0x318E)
        }
    }

    private func containsASCIILetter(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            (scalar.value >= 65 && scalar.value <= 90)
                || (scalar.value >= 97 && scalar.value <= 122)
        }
    }

    // MARK: - D17 + D18: every error kind is Korean with an action, no secret

    func testEveryErrorKindAndPlaceIsKoreanWithoutBridgeTextOrSecret() {
        let contexts = [
            TextContext(rateLimitUntilText: "15:30", networkAvailable: true),
            TextContext(rateLimitUntilText: nil, networkAvailable: false),
        ]
        for error in everyError() {
            let rawMessage = error.wireMessage
            for place in allPlaces {
                for context in contexts {
                    let output = UserFacingText.error(error, place: place, context: context)
                    XCTAssertFalse(output.isEmpty, "\(error) \(place)")
                    XCTAssertTrue(containsHangul(output), "not Korean: \(output)")
                    XCTAssertTrue(output.hasSuffix("주세요."), "no action: \(output)")
                    XCTAssertFalse(output.contains(secret), "secret leaked: \(output)")
                    XCTAssertFalse(containsASCIILetter(output), "English leaked: \(output)")
                    if let rawMessage {
                        XCTAssertFalse(output.contains(rawMessage), "wire text leaked: \(output)")
                    }
                }
            }
        }
    }

    // MARK: - Card (usage) sentences

    func testUsageSentencesMatchChecklist() {
        XCTAssertEqual(
            text(.missingCredential, .usage),
            "인증이 필요합니다. 다시 로그인해 주세요."
        )
        XCTAssertEqual(
            text(.authRequired, .usage),
            "인증이 필요합니다. 다시 로그인해 주세요."
        )
        XCTAssertEqual(
            text(.permissionDenied, .usage),
            "사용량 조회 권한이 없습니다. 프로바이더 관리에서 권한을 확인해 주세요."
        )
        XCTAssertEqual(
            text(.rateLimited(retryAfterMs: 60_000), .usage, rateLimitUntilText: "15:30"),
            "요청 한도를 넘었습니다. 15:30까지 기다려 주세요."
        )
        XCTAssertEqual(
            text(.rateLimited(retryAfterMs: nil), .usage, rateLimitUntilText: nil),
            "요청 한도를 넘었습니다. 잠시 후 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.rateLimited(retryAfterMs: 60_000), .usage, rateLimitUntilText: nil),
            "요청 한도를 넘었습니다. 잠시 후 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.noData, .usage),
            "표시할 사용량이 아직 없습니다. 잠시 후 새로고침해 주세요."
        )
        XCTAssertEqual(
            text(.timeout, .usage),
            "응답이 없습니다. 잠시 후 새로고침해 주세요."
        )
        XCTAssertEqual(
            text(.transport(bridgeMessage), .usage, networkAvailable: true),
            "프로바이더에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.transport(bridgeMessage), .usage, networkAvailable: false),
            "인터넷에 연결되지 않았습니다. 연결을 확인한 뒤 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.partialPayload(bridgeMessage), .usage),
            "서비스가 답을 보냈지만 한도를 하나도 읽지 못했습니다. 마지막으로 확인한 값은 그대로 남습니다. 잠시 후 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.malformedPayload(bridgeMessage), .usage),
            "서비스가 보낸 응답 형식이 바뀌었습니다. 한도를 하나도 읽지 못했습니다. 마지막으로 확인한 값은 그대로 남습니다. 앱을 최신 버전으로 업데이트한 뒤 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.invalidProtocol(bridgeMessage), .usage),
            "응답 형식이 바뀌었습니다. 앱을 최신 버전으로 업데이트해 주세요."
        )
        XCTAssertEqual(
            text(.upstream(bridgeMessage), .usage),
            "프로바이더 서버에 문제가 있습니다. 잠시 후 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.dependency(bridgeMessage), .usage),
            "로컬 도우미를 실행하지 못했습니다. 앱을 다시 설치해 주세요."
        )
        for error in [
            BridgeServiceError.invalidRequest(bridgeMessage),
            .invalidProvider(bridgeMessage),
            .policyViolation(bridgeMessage),
            .internalError(bridgeMessage),
        ] {
            XCTAssertEqual(
                text(error, .usage),
                "요청을 처리하지 못했습니다. 앱을 다시 시작해 주세요."
            )
        }
    }

    // MARK: - L130 unreadable limits and Genie changed-format answer

    func testUnreadableLimitsAndChangedFormatAreDistinctFromNoData() {
        let noData = text(.noData, .usage)
        let unreadableLimits = text(.partialPayload(bridgeMessage), .usage)
        let changedFormat = text(.malformedPayload(bridgeMessage), .usage)

        XCTAssertEqual(
            unreadableLimits,
            "서비스가 답을 보냈지만 한도를 하나도 읽지 못했습니다. 마지막으로 확인한 값은 그대로 남습니다. 잠시 후 다시 시도해 주세요."
        )
        XCTAssertEqual(
            changedFormat,
            "서비스가 보낸 응답 형식이 바뀌었습니다. 한도를 하나도 읽지 못했습니다. 마지막으로 확인한 값은 그대로 남습니다. 앱을 최신 버전으로 업데이트한 뒤 다시 시도해 주세요."
        )
        XCTAssertNotEqual(unreadableLimits, noData)
        XCTAssertNotEqual(changedFormat, noData)
        XCTAssertNotEqual(unreadableLimits, changedFormat)
        XCTAssertTrue(changedFormat.contains("응답 형식이 바뀌었습니다"))
        XCTAssertFalse(unreadableLimits.contains("응답 형식이 바뀌었습니다"))
    }

    // MARK: - Login sentences (B3 key rejection included)

    func testLoginApiKeySentencesMatchChecklist() {
        let place = TextPlace.login(.apiKey)
        for error in [
            BridgeServiceError.missingCredential,
            .authRequired,
            .permissionDenied,
        ] {
            XCTAssertEqual(
                text(error, place),
                "키가 거절되었습니다. 다시 입력해 주세요."
            )
        }
        XCTAssertEqual(
            text(.rateLimited(retryAfterMs: 5_000), place, rateLimitUntilText: "15:30"),
            "요청 한도를 넘었습니다. 15:30까지 기다려 주세요."
        )
        XCTAssertEqual(
            text(.rateLimited(retryAfterMs: nil), place, rateLimitUntilText: nil),
            "요청 한도를 넘었습니다. 잠시 후 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.noData, place),
            "표시할 사용량이 아직 없습니다. 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.timeout, place),
            "응답이 없습니다. 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.transport(bridgeMessage), place, networkAvailable: true),
            "프로바이더에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.transport(bridgeMessage), place, networkAvailable: false),
            "인터넷에 연결되지 않았습니다. 연결을 확인한 뒤 다시 시도해 주세요."
        )
        for error in [
            BridgeServiceError.malformedPayload(bridgeMessage),
            .partialPayload(bridgeMessage),
            .invalidProtocol(bridgeMessage),
        ] {
            XCTAssertEqual(
                text(error, place),
                "응답 형식이 바뀌었습니다. 앱을 최신 버전으로 업데이트해 주세요."
            )
        }
        XCTAssertEqual(
            text(.upstream(bridgeMessage), place),
            "키를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요."
        )
        XCTAssertEqual(
            text(.dependency(bridgeMessage), place),
            "로컬 도우미를 실행하지 못했습니다. 앱을 다시 설치해 주세요."
        )
        for error in [
            BridgeServiceError.invalidRequest(bridgeMessage),
            .invalidProvider(bridgeMessage),
            .policyViolation(bridgeMessage),
            .internalError(bridgeMessage),
        ] {
            XCTAssertEqual(
                text(error, place),
                "로그인을 처리하지 못했습니다. 다시 시도해 주세요."
            )
        }
    }

    func testLoginOAuthSentencesMatchChecklist() {
        for place in [TextPlace.login(.browser), .login(.device)] {
            XCTAssertEqual(
                text(.missingCredential, place),
                "로그인이 끝나지 않았습니다. 다시 시도해 주세요."
            )
            for error in [BridgeServiceError.authRequired, .permissionDenied] {
                XCTAssertEqual(
                    text(error, place),
                    "로그인이 승인되지 않았습니다. 다시 시도해 주세요."
                )
            }
            XCTAssertEqual(
                text(.rateLimited(retryAfterMs: 5_000), place, rateLimitUntilText: "15:30"),
                "요청 한도를 넘었습니다. 15:30까지 기다려 주세요."
            )
            XCTAssertEqual(
                text(.rateLimited(retryAfterMs: nil), place, rateLimitUntilText: nil),
                "요청 한도를 넘었습니다. 잠시 후 다시 시도해 주세요."
            )
            XCTAssertEqual(
                text(.noData, place),
                "표시할 사용량이 아직 없습니다. 다시 시도해 주세요."
            )
            XCTAssertEqual(
                text(.timeout, place),
                "응답이 없습니다. 다시 시도해 주세요."
            )
            XCTAssertEqual(
                text(.transport(bridgeMessage), place, networkAvailable: true),
                "프로바이더에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요."
            )
            XCTAssertEqual(
                text(.transport(bridgeMessage), place, networkAvailable: false),
                "인터넷에 연결되지 않았습니다. 연결을 확인한 뒤 다시 시도해 주세요."
            )
            for error in [
                BridgeServiceError.malformedPayload(bridgeMessage),
                .partialPayload(bridgeMessage),
                .invalidProtocol(bridgeMessage),
            ] {
                XCTAssertEqual(
                    text(error, place),
                    "응답 형식이 바뀌었습니다. 앱을 최신 버전으로 업데이트해 주세요."
                )
            }
            XCTAssertEqual(
                text(.upstream(bridgeMessage), place),
                "프로바이더 서버가 로그인을 거절했습니다. 다시 시도해 주세요."
            )
            XCTAssertEqual(
                text(.dependency(bridgeMessage), place),
                "로컬 도우미를 실행하지 못했습니다. 앱을 다시 설치해 주세요."
            )
            for error in [
                BridgeServiceError.invalidRequest(bridgeMessage),
                .invalidProvider(bridgeMessage),
                .policyViolation(bridgeMessage),
                .internalError(bridgeMessage),
            ] {
                XCTAssertEqual(
                    text(error, place),
                    "로그인을 처리하지 못했습니다. 다시 시도해 주세요."
                )
            }
        }
    }

    // MARK: - Rotated credential wrapper

    func testCredentialUpdatedUsesUnderlyingSentence() {
        let credential = BridgeCredential.oauth(access: secret)
        let underlyingCases: [BridgeServiceError] = [
            .authRequired,
            .permissionDenied,
            .rateLimited(retryAfterMs: 30_000),
            .noData,
            .timeout,
            .transport(bridgeMessage),
            .malformedPayload(bridgeMessage),
            .upstream(bridgeMessage),
            .dependency(bridgeMessage),
            .invalidProtocol(bridgeMessage),
        ]
        let context = TextContext(rateLimitUntilText: "15:30", networkAvailable: false)
        for underlying in underlyingCases {
            let wrapped = BridgeServiceError.credentialUpdated(
                credential,
                underlying: underlying
            )
            for place in allPlaces {
                let output = UserFacingText.error(wrapped, place: place, context: context)
                XCTAssertEqual(
                    output,
                    UserFacingText.error(underlying, place: place, context: context)
                )
                XCTAssertFalse(output.contains(secret), "secret leaked: \(output)")
            }
        }
    }

    // MARK: - Context and management sentences

    func testTextContextDefaultsKeepExistingCallersUnchanged() {
        let context = TextContext()
        XCTAssertNil(context.rateLimitUntilText)
        XCTAssertTrue(context.networkAvailable)
        XCTAssertNil(context.damagedLoginFile)
        XCTAssertNotEqual(DamagedLoginFile.notYetBackedUp, .backedUp)
    }

    func testDamagedLoginFileSentencesNameTheBackup() {
        for error: BridgeServiceError in [
            .missingCredential,
            .dependency("로그인 파일을 못 읽었어요"),
        ] {
            XCTAssertEqual(
                text(error, .usage, damagedLoginFile: .notYetBackedUp),
                "로그인 파일이 손상되었습니다. 다시 로그인해 주세요. 새로 로그인하면 원본을 auth.json.backup에 보관합니다."
            )
            XCTAssertEqual(
                text(error, .usage, damagedLoginFile: .backedUp),
                "로그인 파일이 손상되었습니다. 다시 로그인해 주세요. 원본은 auth.json.backup에 보관했습니다."
            )
            XCTAssertEqual(
                text(error, .login(.browser), damagedLoginFile: .backedUp),
                text(error, .login(.browser))
            )
        }
    }

    func testManagementSentencesAreKoreanWithAction() {
        let sentences = [
            UserFacingText.Management.removalFailed,
            UserFacingText.Management.removalLoginDeleteFailed,
            UserFacingText.Management.credentialSaveFailed,
            UserFacingText.Management.accountSaveFailed,
            UserFacingText.Management.accountUpdateSaveFailed,
            UserFacingText.Management.previousLoginDeleteFailed,
            UserFacingText.Management.credentialMetadataSaveFailed,
            UserFacingText.Management.refreshedLoginSaveFailed,
            UserFacingText.Management.reloginAccountNotFound,
            UserFacingText.Management.storedLoginDeleteFailed,
            UserFacingText.Management.unreadableAccountFiles(count: 1),
            UserFacingText.Management.unreadableAccountFiles(count: 3),
        ]
        XCTAssertEqual(
            UserFacingText.Management.unreadableAccountFiles(count: 2),
            "계정 정보 파일 2개를 읽지 못했습니다. 읽지 못한 프로바이더를 다시 등록해 주세요."
        )
        for sentence in sentences {
            XCTAssertTrue(containsHangul(sentence), "not Korean: \(sentence)")
            XCTAssertTrue(sentence.hasSuffix("주세요."), "no action: \(sentence)")
            XCTAssertFalse(containsASCIILetter(sentence), "English leaked: \(sentence)")
        }
    }
}
