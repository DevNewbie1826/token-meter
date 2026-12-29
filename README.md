# Token Meter

Token Meter는 macOS 메뉴 막대에 프로바이더별 사용 한도를 보여 주는 앱입니다. 화면과 계정 저장은 Swift 앱(`Sources/`)이 맡고, 로그인과 한도 조회를 하는 도우미 프로그램은 `bridge/`의 TypeScript(Bun) 코드로 만듭니다. 앱을 만들면 도우미가 앱 안에 함께 들어갑니다.

## 준비물

- macOS 14 이상
- Swift 도구 모음(`swift`)
- Bun (CI에서 1.5.0을 사용합니다)
- Python 3(`python3`), `git`, macOS 기본 도구(`codesign`, `lsof`, `security`)
- 이 Mac에서 만든 고정 코드 서명 인증서가 들어 있는 키체인 파일

인증서가 없으면 한 번만 만듭니다. "키체인 접근" 앱의 메뉴에서 "인증서 지원 > 인증서 생성…"을 고르고, 이름을 정한 뒤 신원 유형은 "자체 서명 루트", 인증서 유형은 "코드 서명"으로 만듭니다. 로그인 키체인에 만들었다면 키체인 파일은 `~/Library/Keychains/login.keychain-db`입니다. 다음 업데이트에도 같은 인증서를 써야 하므로 지우지 않습니다.

빌드 스크립트는 임시(ad-hoc) 서명으로 대신하지 않습니다. 빌드 전에 키체인 잠금을 직접 풀어 두어야 하며(로그인 키체인은 보통 로그인할 때 풀립니다), 스크립트는 키체인을 열거나 만들지 않습니다. 키체인의 코드 서명 인증서는 다음 명령으로 확인할 수 있습니다.

```sh
security find-identity -p codesigning '<키체인 파일 경로>'
```

## 설치

모든 명령은 저장소 폴더에서 실행합니다.

### 1. 앱 만들기

서명 인증서 이름(또는 40자리 SHA-1)과 키체인 파일 경로를 환경 변수로 넘겨 빌드합니다.

```sh
TOKEN_METER_SIGN_IDENTITY='<인증서 이름 또는 SHA-1>' \
TOKEN_METER_KEYCHAIN='<키체인 파일의 전체 경로>' \
  scripts/build-all.sh
```

이 명령은 도우미와 Swift 앱을 빌드하고, `Packaging/version.txt`의 버전과 현재 커밋을 넣은 `Info.plist`, 고지 파일, 자원 묶음을 갖춘 `.omo/build/TokenMeter.app`을 만듭니다. 그다음 고정 인증서로 서명하고 `scripts/verify-bundle.sh`로 검사한 뒤, 앱 안에 들어간 도우미로 프로바이더 목록과 시험용 한도 조회를 실행해 앱 번들의 자원 파일과 값이 맞는지 확인합니다.

### 2. 앱 설치

TokenMeter가 실행 중이면 먼저 종료합니다. 설치 스크립트는 실행 중인 앱을 찾으면 아무것도 바꾸지 않고 멈춥니다.

계정 데이터 폴더는 미리 만들어 두어야 합니다.

```sh
mkdir -p "$HOME/Library/Application Support/TokenMeter"
```

만든 앱을 설치합니다.

```sh
scripts/release/install-app.sh \
  --bundle .omo/build/TokenMeter.app \
  --app-folder /Applications \
  --data-dir "$HOME/Library/Application Support/TokenMeter"
```

스크립트는 새 앱의 코드 서명을 먼저 확인한 뒤 설치합니다. 서명 확인에 실패하면 설치된 앱을 그대로 둡니다. 설치가 끝나면 설치한 버전과 커밋, 보관한 이전 앱을 출력하고, 계정 데이터 폴더의 내용이 바뀌지 않았는지 앞뒤 지문을 비교해 확인합니다.

`open /Applications/TokenMeter.app`으로 실행하거나 Finder에서 엽니다. 메뉴 막대 아이콘을 눌러 사용합니다.

## 업데이트

1. TokenMeter를 종료합니다.
2. 새 코드를 받은 뒤 "설치"의 1번처럼 `scripts/build-all.sh`를 다시 실행해 새 `.omo/build/TokenMeter.app`을 만듭니다.
3. "설치"의 2번과 같은 `install-app.sh` 명령을 실행합니다. 지금 설치된 앱은 `<app-folder>/.token-meter-previous/TokenMeter.app`에 바로 전 버전 하나로 보관되고, 계정 데이터 폴더는 그대로 남습니다.
4. 새 앱을 실행합니다.

설치나 되돌리기가 중간에 끊겨 `.token-meter-stage` 또는 `.token-meter-swap-old` 폴더가 남아 있으면, 다음 실행은 그 폴더들을 먼저 정리하고 설치된 버전과 보관된 버전을 알린 뒤 종료 코드 3으로 끝납니다. 안내대로 한 번 더 실행합니다.

## 되돌리기

TokenMeter를 종료한 뒤 다음 명령을 실행합니다.

```sh
scripts/release/rollback-app.sh \
  --app-folder /Applications \
  --data-dir "$HOME/Library/Application Support/TokenMeter"
```

보관된 이전 앱(`<app-folder>/.token-meter-previous/TokenMeter.app`)이 없으면 이유를 알리고 멈춥니다. 있으면 현재 앱과 보관된 앱을 맞바꾸고 계정 데이터 폴더는 그대로 둡니다. 맞바꾼 뒤에는 방금 내려온 앱이 `.token-meter-previous`에 보관되므로, 같은 명령을 한 번 더 실행하면 새 버전으로 돌아갑니다. 끊긴 경우의 정리는 설치와 같습니다.

빌드, 서명, 태그 준비, 설치, 되돌리기 스크립트의 자세한 동작은 `scripts/release/README.md`에 있습니다.

## 개발과 확인

도우미 검사(저장소 루트에서):

```sh
cd bridge
bun install --frozen-lockfile
bun test
bun run typecheck
bun run build
```

Swift 빌드와 시험(Mac에서):

```sh
swift build
swift test
```

프로바이더 정의를 바꾸면 다음 명령으로 `Sources/TokenMeterCore/Resources/provider-capabilities.json`을 다시 만듭니다. 이 파일이 오래되면 도우미 시험이 실패합니다.

```sh
cd bridge
bun run generate:providers
```

도우미의 프로바이더 목록과 원본 관리 방법은 `bridge/README.md`에 있습니다.

## 상류 코드 업데이트

여러 프로바이더의 한도 읽기 코드는 oh-my-pi의 출시본에서 복사한 파일을 그대로 씁니다. 기준 출시본과 파일별 해시는 `bridge/upstream/pin.json`에 있습니다.

```sh
cd bridge
bun scripts/sync-upstream.ts --verify
bun scripts/sync-upstream.ts --check <출시 태그>
bun scripts/sync-upstream.ts --apply <출시 태그>
```

- `--verify`는 복사한 파일과 시험 응답의 해시, 그리고 기준 출시본의 나이(30일 이내)를 확인합니다.
- `--check`는 해당 출시 태그를 임시 폴더에 받아 프로바이더별로 한도 읽기, 로그인 참고 파일, 시험 응답의 변경·추가·삭제를 보여 줍니다.
- `--apply`는 `bridge/upstream/`에 커밋하지 않은 변경이 있으면 거절하고, 없으면 복사본·시험 응답·연결 고리·`pin.json`을 새 태그 기준으로 바꿉니다. 바뀐 파일은 `git diff`로 보고 `git checkout`으로 되돌립니다. 새 태그가 새 파일을 더하면 그 파일은 `git status`에만 나타나므로 직접 지워야 합니다.

복사본은 직접 고치지 않습니다. 로그인 절차는 `bridge/src/providers/`의 우리 코드가 맡습니다. 다만 한도 읽기 파일이 참조하는 네 개의 로그인 참고 파일(`registry/oauth/`의 cursor, kimi, pkce, xai-oauth)은 복사본에 함께 들어가 다른 복사본처럼 고정되며, 한도 읽기가 그 안의 도우미 함수를 사용합니다. `--check`가 로그인 참고 파일의 변경을 알리면 `bridge/src/providers/`의 해당 코드를 직접 맞춰야 합니다. `--apply`는 로그인 참고 파일의 해시를 `pin.json`에 기록합니다.

## 데이터와 고지

- 로그인 정보는 `~/Library/Application Support/TokenMeter/auth.json`에, 계정 정보는 그 옆의 `ProviderAccounts` 폴더에 저장됩니다. 설치와 되돌리기 스크립트는 이 데이터 폴더를 바꾸지 않습니다.
- 제3자 고지는 저장소 루트의 `THIRD_PARTY_NOTICES.md`에 있습니다. 빌드한 앱에는 `Contents/Resources/THIRD_PARTY_NOTICES.md`로 함께 들어갑니다.
