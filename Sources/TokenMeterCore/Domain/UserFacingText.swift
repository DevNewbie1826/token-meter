// User-facing Korean sentences (piece P13): typed errors, management
// failures, and login progress guidance.
//
// Every typed error is turned into the app's own sentence: a reason followed
// by one thing the person can do. The bridge's diagnostic message is never
// read here, so raw English or a quoted secret cannot reach the screen.
// Every switch is exhaustive: a new error kind or auth method must fail to
// compile until its sentence exists. Login waiting/paste details likewise
// select an app-owned sentence and are never shown verbatim.
import Foundation

/// Where the sentence will be shown. The same error needs different words
/// during login (a key was refused, a browser sign-in was not approved) and
/// on a usage card.
public enum TextPlace: Equatable, Sendable {
    case usage
    case login(AuthMethod)
}

/// What is known about a damaged login file when the card is restored.
/// The backup is written before a damaged file is replaced.
public enum DamagedLoginFile: Equatable, Sendable {
    case notYetBackedUp
    case backedUp
}

/// Facts from the screen that change the sentence but are not part of the
/// typed error: the waiting time a rate limit ends, whether the network is
/// available, and whether a damaged login file has a kept copy.
public struct TextContext: Equatable, Sendable {
    public let rateLimitUntilText: String?
    public let networkAvailable: Bool
    public let damagedLoginFile: DamagedLoginFile?

    public init(
        rateLimitUntilText: String? = nil,
        networkAvailable: Bool = true,
        damagedLoginFile: DamagedLoginFile? = nil
    ) {
        self.rateLimitUntilText = rateLimitUntilText
        self.networkAvailable = networkAvailable
        self.damagedLoginFile = damagedLoginFile
    }
}

public enum UserFacingText {
    /// The sentence for one typed error at one place. The associated
    /// diagnostic strings on `BridgeServiceError` are never shown.
        /// The reason a login-file load failure carries, shown as-is because it
    /// is the app's own sentence, not a bridge diagnostic. One constant so
    /// the creators and this table cannot drift apart.
    public static let loginFileUnreadable = "로그인 파일을 못 읽었어요"

public static func error(
        _ error: BridgeServiceError,
        place: TextPlace,
        context: TextContext = TextContext()
    ) -> String {
        switch error {
        case .missingCredential:
            if place == .usage, let damaged = context.damagedLoginFile {
                return damagedLoginText(damaged)
            }
            return textByMethod(
                place,
                usage: "인증이 필요합니다. 다시 로그인해 주세요.",
                apiKey: "키가 거절되었습니다. 다시 입력해 주세요.",
                oauth: "로그인이 끝나지 않았습니다. 다시 시도해 주세요."
            )
        case .authRequired:
            return textByMethod(
                place,
                usage: "인증이 필요합니다. 다시 로그인해 주세요.",
                apiKey: "키가 거절되었습니다. 다시 입력해 주세요.",
                oauth: "로그인이 승인되지 않았습니다. 다시 시도해 주세요."
            )
        case .permissionDenied:
            return textByMethod(
                place,
                usage: "사용량 조회 권한이 없습니다. 프로바이더 관리에서 권한을 확인해 주세요.",
                apiKey: "키가 거절되었습니다. 다시 입력해 주세요.",
                oauth: "로그인이 승인되지 않았습니다. 다시 시도해 주세요."
            )
        case .rateLimited:
            if let until = context.rateLimitUntilText {
                return "요청 한도를 넘었습니다. \(until)까지 기다려 주세요."
            }
            return "요청 한도를 넘었습니다. 잠시 후 다시 시도해 주세요."
        case .noData:
            return textByLogin(
                place,
                usage: "표시할 사용량이 아직 없습니다. 잠시 후 새로고침해 주세요.",
                login: "표시할 사용량이 아직 없습니다. 다시 시도해 주세요."
            )
        case .timeout:
            return textByLogin(
                place,
                usage: "응답이 없습니다. 잠시 후 새로고침해 주세요.",
                login: "응답이 없습니다. 다시 시도해 주세요."
            )
        case .transport:
            if context.networkAvailable {
                return "프로바이더에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요."
            }
            return "인터넷에 연결되지 않았습니다. 연결을 확인한 뒤 다시 시도해 주세요."
        case .partialPayload:
            return textByLogin(
                place,
                usage: "서비스가 답을 보냈지만 한도를 하나도 읽지 못했습니다. 마지막으로 확인한 값은 그대로 남습니다. 잠시 후 다시 시도해 주세요.",
                login: "응답 형식이 바뀌었습니다. 앱을 최신 버전으로 업데이트해 주세요."
            )
        case .malformedPayload:
            return textByLogin(
                place,
                usage: "서비스가 보낸 응답 형식이 바뀌었습니다. 한도를 하나도 읽지 못했습니다. 마지막으로 확인한 값은 그대로 남습니다. 앱을 최신 버전으로 업데이트한 뒤 다시 시도해 주세요.",
                login: "응답 형식이 바뀌었습니다. 앱을 최신 버전으로 업데이트해 주세요."
            )
        case .invalidProtocol:
            return "응답 형식이 바뀌었습니다. 앱을 최신 버전으로 업데이트해 주세요."
        case .upstream:
            return textByMethod(
                place,
                usage: "프로바이더 서버에 문제가 있습니다. 잠시 후 다시 시도해 주세요.",
                apiKey: "키를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.",
                oauth: "프로바이더 서버가 로그인을 거절했습니다. 다시 시도해 주세요."
            )
        case .dependency(let reason):
            if place == .usage, let damaged = context.damagedLoginFile {
                return damagedLoginText(damaged)
            }
            // A load failure whose reason the app already knows (an unreadable
            // login file) keeps that reason; the reinstall line is only for
            // failures with no reason of their own.
            if reason == Self.loginFileUnreadable {
                return reason
            }
            return "로컬 도우미를 실행하지 못했습니다. 앱을 다시 설치해 주세요."
        case .callbackPortInUse:
            return textByLogin(
                place,
                usage: "로컬 도우미를 실행하지 못했습니다. 앱을 다시 설치해 주세요.",
                login: "1455번 포트를 다른 프로그램이 쓰고 있습니다. 기기 인증으로 로그인해 주세요."
            )
        case .invalidRequest, .invalidProvider, .policyViolation, .internalError:
            return textByLogin(
                place,
                usage: "요청을 처리하지 못했습니다. 앱을 다시 시작해 주세요.",
                login: "로그인을 처리하지 못했습니다. 다시 시도해 주세요."
            )
        case .credentialUpdated(_, let underlying):
            return Self.error(underlying, place: place, context: context)
        }
    }

    /// Management-window sentences for failures that have no wire kind.
    /// Each keeps the reason and adds one action.
    public enum Management {
        public static let removalFailed =
            "등록 정보와 자격 증명을 삭제하지 못했습니다. 잠시 후 다시 시도해 주세요."
        public static let credentialSaveFailed =
            "로그인 정보를 저장하지 못했습니다. 저장 공간을 확인한 뒤 다시 등록해 주세요."
        public static let accountSaveFailed =
            "계정 정보를 저장하지 못해 새 로그인을 쓰지 않았습니다. 저장 공간을 확인한 뒤 다시 등록해 주세요."
        public static let accountUpdateSaveFailed =
            "계정 정보를 저장하지 못했습니다. 저장 공간을 확인한 뒤 다시 시도해 주세요."
        public static let previousLoginDeleteFailed =
            "이전 로그인을 지우지 못했습니다. 저장 공간을 확인한 뒤 다시 등록해 주세요."
        public static let credentialMetadataSaveFailed =
            "갱신된 로그인 정보를 저장하지 못했습니다. 프로바이더 관리에서 다시 등록해 주세요."
        public static let refreshedLoginSaveFailed =
            "갱신된 로그인을 저장하지 못했습니다. 저장 공간을 확인한 뒤 다시 시도해 주세요."
        public static let reloginAccountNotFound =
            "다시 로그인할 계정을 찾지 못했습니다. 프로바이더 관리에서 계정을 다시 선택해 주세요."
        public static let storedLoginDeleteFailed =
            "저장된 로그인을 지우지 못했습니다. 잠시 후 다시 시도해 주세요."

        public static func unreadableAccountFiles(count: Int) -> String {
            "계정 정보 파일 \(count)개를 읽지 못했습니다. 읽지 못한 프로바이더를 다시 등록해 주세요."
        }
    }

    // MARK: - Login progress guidance (B5)

    /// Korean sentence for a login `waiting` event. The bridge detail only
    /// selects the step; it is never shown verbatim.
    public static func waitingText(
        _ detail: String,
        method: AuthMethod,
        codeShown: Bool
    ) -> String {
        let trimmed = detail.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("Enter code:")
            || trimmed.hasPrefix("다음 코드를 입력해 주세요:") {
            return "아래 코드를 입력해 주세요."
        }
        switch trimmed {
        case "Validating API key...",
             "Validating TheFarmer API key...",
             "API 키를 확인하는 중…":
            return "API 키를 확인하는 중…"
        case "Waiting for browser authentication...",
             "Waiting for browser authorization...",
             "브라우저 로그인을 기다리는 중…",
             "브라우저 승인을 기다리는 중…":
            return "브라우저 로그인을 기다리는 중…"
        case "Waiting for device authorization...",
             "Waiting for xAI device authorization...",
             "xAI 기기 인증을 기다리는 중…":
            return "기기 인증을 기다리는 중…"
        case "Initiating device authorization...",
             "기기 인증을 시작하는 중…":
            return "기기 인증을 시작하는 중…"
        case "Exchanging authorization code for tokens...",
             "인증 코드를 토큰으로 바꾸는 중…":
            return "인증 코드를 토큰으로 바꾸는 중…"
        case "Getting user info...":
            return "계정 정보를 가져오는 중…"
        case "Checking Cloud Code Assist account status...":
            return "계정 상태를 확인하는 중…"
        case "Provisioning the Antigravity free tier...":
            return "무료 사용 등급을 준비하는 중…"
        case "Refreshing Cloud Code Assist project...":
            return "프로젝트 정보를 새로 불러오는 중…"
        default:
            switch method {
            case .apiKey:
                return "API 키를 확인하는 중…"
            case .browser:
                return "브라우저 로그인을 기다리는 중…"
            case .device:
                return codeShown ? "아래 코드를 입력해 주세요." : "기기 인증을 기다리는 중…"
            }
        }
    }

    /// Korean sentence for a login `pasteHint` event. Known bridge hints keep
    /// their existing Korean wording; anything new gets a method-based
    /// Korean sentence instead of the bridge detail.
    public static func pasteHintText(
        _ detail: String,
        method: AuthMethod
    ) -> String {
        let trimmed = detail.trimmingCharacters(in: .whitespacesAndNewlines)
        switch trimmed {
        case "브라우저에서 로그인을 마쳐 주세요. 브라우저가 이 Mac에 연결되지 않으면 최종 주소 전체를 붙여넣어 주세요.":
            return "브라우저에서 로그인을 마쳐 주세요. 브라우저가 이 Mac에 연결되지 않으면 최종 주소 전체를 붙여넣어 주세요."
        case "브라우저에서 Z.ai 로그인을 마친 뒤 최종 zcode:// 주소를 state 값까지 포함해 붙여넣어 주세요. Token Meter는 시스템 URL 처리기를 등록하지 않습니다.":
            return "브라우저에서 Z.ai 로그인을 마친 뒤 최종 zcode:// 주소를 state 값까지 포함해 붙여넣어 주세요. Token Meter는 시스템 URL 처리기를 등록하지 않습니다."
        case "브라우저에서 OpenAI Codex 로그인을 마쳐 주세요. 승인 뒤에는 http://localhost:1455/auth/callback?code=... 주소로 이동하니, 그 주소 전체를 붙여넣어 주세요.":
            return "브라우저에서 OpenAI Codex 로그인을 마쳐 주세요. 승인 뒤에는 http://localhost:1455/auth/callback?code=... 주소로 이동하니, 그 주소 전체를 붙여넣어 주세요."
        case "Synthetic 대시보드에서 API 키를 복사해 입력해 주세요.":
            return "Synthetic 대시보드에서 API 키를 복사해 입력해 주세요."
        case "Umans 대시보드의 API Keys에서 API 키를 만들거나 복사해 입력해 주세요.":
            return "Umans 대시보드의 API Keys에서 API 키를 만들거나 복사해 입력해 주세요."
        case "Cursor 액세스 토큰이나 API 키를 붙여넣어 주세요.":
            return "Cursor 액세스 토큰이나 API 키를 붙여넣어 주세요."
        case "Token Plan을 구독한 뒤 MiniMax Token Plan API 키를 복사해 입력해 주세요.":
            return "Token Plan을 구독한 뒤 MiniMax Token Plan API 키를 복사해 입력해 주세요."
        case "로그인한 뒤 OpenCode Zen API 키를 복사해 입력해 주세요.":
            return "로그인한 뒤 OpenCode Zen API 키를 복사해 입력해 주세요."
        case "Copilot 권한이 있는 GitHub 개인 액세스 토큰을 입력해 주세요.":
            return "Copilot 권한이 있는 GitHub 개인 액세스 토큰을 입력해 주세요."
        case "대시보드(https://z.ai/manage-apikey/apikey-list)에서 API 키를 복사해 입력해 주세요.":
            return "대시보드(https://z.ai/manage-apikey/apikey-list)에서 API 키를 복사해 입력해 주세요."
        case "선택 사항(사용량 조회): 브라우저에서 Token Plan 페이지를 연 뒤 개발자 도구 → 네트워크에서 api.json 요청을 찾으세요. cs-data.qwencloud.com/data/api.json(중국은 bailian-cs.console.aliyun.com/data/api.json) 가운데 api 쿼리가 /tokenplan/personal/api/v2/usage로 끝나는 요청의 요청 헤더 → Cookie 값을 name=value; ... 전체 그대로 붙여넣으세요. 건너뛰려면 비워 두고 Enter를 누르세요.":
            return "선택 사항(사용량 조회): 브라우저에서 Token Plan 페이지를 연 뒤 개발자 도구 → 네트워크에서 api.json 요청을 찾으세요. cs-data.qwencloud.com/data/api.json(중국은 bailian-cs.console.aliyun.com/data/api.json) 가운데 api 쿼리가 /tokenplan/personal/api/v2/usage로 끝나는 요청의 요청 헤더 → Cookie 값을 name=value; ... 전체 그대로 붙여넣으세요. 건너뛰려면 비워 두고 Enter를 누르세요."
        default:
            let lower = trimmed.lowercased()
            if lower.contains("cookie") || trimmed.contains("쿠키") || trimmed.contains("api.json") {
                return "브라우저 개발자 도구에서 요청의 Cookie 헤더 전체를 붙여넣어 주세요."
            }
            if lower.contains("final url")
                || lower.contains("redirect url")
                || lower.contains("callback url")
                || trimmed.contains("최종 주소")
                || trimmed.contains("주소 전체") {
                return "브라우저에서 로그인을 마쳐 주세요. 브라우저가 이 Mac에 연결되지 않으면 최종 주소 전체를 붙여넣어 주세요."
            }
            switch method {
            case .browser:
                return "브라우저에서 로그인을 마쳐 주세요. 브라우저가 이 Mac에 연결되지 않으면 최종 주소 전체를 붙여넣어 주세요."
            case .apiKey:
                return "대시보드에서 API 키를 복사해 입력해 주세요."
            case .device:
                return "화면에 표시된 안내에 따라 입력해 주세요."
            }
        }
    }

    private static func textByMethod(
        _ place: TextPlace,
        usage: String,
        apiKey: String,
        oauth: String
    ) -> String {
        switch place {
        case .usage:
            return usage
        case .login(.apiKey):
            return apiKey
        case .login(.browser), .login(.device):
            return oauth
        }
    }

    private static func textByLogin(
        _ place: TextPlace,
        usage: String,
        login: String
    ) -> String {
        switch place {
        case .usage:
            return usage
        case .login:
            return login
        }
    }

    private static func damagedLoginText(_ damaged: DamagedLoginFile) -> String {
        switch damaged {
        case .notYetBackedUp:
            return "로그인 파일이 손상되었습니다. 다시 로그인해 주세요. 새로 로그인하면 원본을 auth.json.backup에 보관합니다."
        case .backedUp:
            return "로그인 파일이 손상되었습니다. 다시 로그인해 주세요. 원본은 auth.json.backup에 보관했습니다."
        }
    }
}
