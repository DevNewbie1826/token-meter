// User-facing Korean error text (piece P13).
//
// Every typed error is turned into the app's own sentence: a reason followed
// by one thing the person can do. The bridge's diagnostic message is never
// read here, so raw English or a quoted secret cannot reach the screen.
// Every switch is exhaustive: a new error kind or auth method must fail to
// compile until its sentence exists.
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
        public static let previousLoginDeleteFailed =
            "이전 로그인을 지우지 못했습니다. 저장 공간을 확인한 뒤 다시 등록해 주세요."
        public static let credentialMetadataSaveFailed =
            "갱신된 로그인 정보를 저장하지 못했습니다. 프로바이더 관리에서 다시 등록해 주세요."
        public static let refreshedLoginSaveFailed =
            "갱신된 로그인을 저장하지 못했습니다. 저장 공간을 확인한 뒤 다시 시도해 주세요."

        public static func unreadableAccountFiles(count: Int) -> String {
            "계정 정보 파일 \(count)개를 읽지 못했습니다. 읽지 못한 프로바이더를 다시 등록해 주세요."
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
