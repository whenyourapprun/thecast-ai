# THECAST-AI

설치 파일과 새 릴리스는 [THECAST-AI 릴리스](https://github.com/whenyourapprun/thecast-ai/releases/latest)에서 제공합니다. 기존 설치본의 자동 업데이트를 위해 전환 버전 2.0.13은 이전 다운로드 저장소에도 제공합니다.

THECAST-AI 2.x는 OpenCode 서버에 연결하는 Electron 데스크톱 앱입니다. 서버의 모델, API 키와 검증 방법은 [서버 안내](server/README.md)를 참고하세요.

로컬 개발은 `npm ci`, `npm start`를 사용하고, 데스크톱 검증은 `npm run check`, `npm test`로 실행합니다. 설치본은 Linux, Windows, macOS에서 각각 `npm run dist:linux`, `npm run dist:win`, `npm run dist:mac`으로 빌드합니다.

> 아래 내용은 이전 1.x의 DeepSeek Harness 연결에 관한 보관 문서입니다. 현재 2.x의 연결 방식이나 요구 사항으로 사용하지 마세요.

DeepSeek Harness를 브라우저 탭이 아니라 **독립 데스크톱 애플리케이션**으로 실행하는 크로스플랫폼 셸입니다.
리눅스 · Windows · macOS에서 동일한 소스로 빌드됩니다.

- 이름: **THECAST-AI**
- 기반: Electron (Chromium + Node) — 기존 JavaScript 웹 UI를 OS 네이티브 프로그램으로 패키징
- 화면: `dsh web` 이 제공하는 DeepSeek Harness UI 그대로
- 추가 기능: **연결 선택(로컬/원격)**, 전용 창·아이콘·메뉴, 로컬 서버 자동 기동, 인증 세션 자동 주입
- 창 제목은 항상 **THECAST-AI** 로 고정 (DSH 세션 제목이 창 제목을 덮어쓰지 않음)

![THECAST-AI 데스크톱 앱](docs/screenshot.png)

---

## 1. 요구 사항

| 항목 | 버전 |
| --- | --- |
| Node.js | 24.9 이상 (`@deepseek-ai/dsh` 요구사항) |
| DeepSeek Harness | `npm i -g @deepseek-ai/dsh` 또는 기존 설치 |
| OS | Linux(x64/arm64) · Windows 10+ · macOS 12+ |

THECAST-AI는 DSH를 새로 구현하지 않고, 설치된 `dsh web` 백엔드에 붙습니다.
이미 떠 있는 서버가 있으면 **재사용**하고, 없으면 앱이 직접 띄웁니다.

---

## 2. 실행

```bash
npm install
npm start
```

## 3. 빌드 (컴파일)

```bash
npm run dist:linux    # AppImage + deb  ->  dist/
npm run dist:win      # NSIS 설치본 + portable exe (Windows에서 실행)
npm run dist:mac      # dmg + zip (macOS에서 실행)
```

| 플랫폼 | 파일 | 비고 |
| --- | --- | --- |
| Linux | `THECAST-AI-1.0.0.AppImage` | 설치 없이 실행 |
| Linux | `thecast-ai_1.0.0_amd64.deb` | `sudo apt install ./thecast-ai_1.0.0_amd64.deb` |
| Linux | `thecast-ai-1.0.0.tar.gz` | 포터블 (압축 해제 후 `thecast-ai` 실행, FUSE 불필요) |
| Windows | `THECAST-AI-1.0.0-x64.exe` | 설치형 / portable |
| macOS | `THECAST-AI-1.0.0.dmg` | 드래그 설치 |

> Windows/macOS 설치본은 해당 OS(또는 CI 러너)에서 빌드하는 것을 권장합니다. Linux에서는 AppImage/deb/tar.gz가 정상 빌드됩니다.
>
> AppImage는 `libfuse2` 가 필요합니다 (Ubuntu 24.04+ 기본 미설치).
> 없으면 `sudo apt install libfuse2t64` 또는 포터블 tar.gz / deb 를 사용하세요.

## 3-1. 연결 선택 (로컬 / 원격)

![연결 선택 화면](docs/picker.png)

앱을 켜면 마지막 연결로 자동 접속합니다. 다른 대상으로 바꾸려면:

- 메뉴 **연결 → 연결 목록…** (단축키 `Ctrl+Shift+O`), 또는
- 메뉴 **연결** 에서 대상 클릭

연결 목록에서 할 수 있는 일:

| 동작 | 설명 |
| --- | --- |
| 연결 | 해당 서버로 즉시 전환 |
| ＋ 새 연결 | 로컬 dsh web(호스트·포트) 또는 원격 URL 등록 |
| 편집(연필) | 이름·주소·자동 실행·dsh 경로·작업 폴더 수정 |
| 삭제(휴지통) | 연결 제거 (최소 1개는 유지) |
| 자동 접속 | 시작 시 마지막 연결로 자동 접속 on/off |

현재 연결은 앱 화면 **좌측 상단(기존 deepseek 로고 자리)** 에 아이콘과 이름으로 표시되고,
그 부분을 클릭하면 연결 목록이 열립니다. 메뉴 **연결** 에서도 선택된 항목에 라디오 체크가 표시됩니다.

사이드바를 접으면 좌측 레일 상단에 **THE CAST 아이콘**이 표시되고, 클릭하면 사이드바가 다시 펼쳐집니다.

- 로컬 연결: 이 컴퓨터의 `dsh web` (기본 `127.0.0.1:3080`). 서버가 없으면 자동 실행.
- 원격 연결: `https://...` 주소의 DSH. 해당 서버의 로그인 절차(QR/SSO)를 앱 안에서 그대로 진행합니다.

기본 제공 연결:

| 이름 | 주소 | 로그인 |
| --- | --- | --- |
| 이 리눅스 장비 | `http://127.0.0.1:3080` | 로컬 (자동) |
| LLM 서버 | `https://llm.blacksmithio.com` | TheCast QR 로그인 |
| DeepSeek 서버 | `https://deepseek.blacksmithio.com` | DSH QR 로그인 |

원격 로그인은 해당 호스트의 세션 쿠키로 유지되며, SSO 팝업/리다이렉트는 앱 내부에서 처리됩니다.

## 4. Linux 설치 (권장)

```bash
./scripts/install-linux.sh
```

- `~/.local/opt/thecast-ai/THECAST-AI.AppImage` 복사
- 앱 메뉴에 **THECAST-AI** 등록 (`~/.local/share/applications/thecast-ai.desktop`)
- `~/.local/bin/thecast-ai` 실행 파일 생성

## 4-1. 크로스플랫폼 빌드 (CI)

`.github/workflows/build.yml` 에 GitHub Actions 매트릭스가 포함되어 있습니다.
main 브랜치에 푸시하면 Linux / Windows / macOS 설치본이 각 러너에서 빌드되어 아티팩트로 업로드됩니다.

## 5. 설정

연결 목록 파일: `~/.config/THECAST-AI/connections.json` (Windows: `%APPDATA%\THECAST-AI\connections.json`)

```json
{
  "version": 1,
  "autoConnect": true,
  "lastUsedId": "local",
  "items": [
    {
      "id": "local",
      "kind": "local",
      "name": "이 리눅스 장비",
      "host": "127.0.0.1",
      "port": 3080,
      "autoStart": true,
      "dshBin": "",
      "workspace": "",
      "trustedHosts": [],
      "extraArgs": []
    },
    {
      "id": "c1",
      "kind": "remote",
      "name": "원격 팀 서버",
      "url": "https://dsh.example.com"
    }
  ]
}
```

| 키 | 설명 |
| --- | --- |
| `items[].kind` | `local`(이 컴퓨터의 dsh web) 또는 `remote`(URL) |
| `items[].port` | 로컬 `dsh web` 포트 (기본 3080) |
| `items[].autoStart` | 서버가 없을 때 자동으로 `dsh web` 실행 |
| `items[].dshBin` | `dsh` 실행 파일 경로 강제 지정 |
| `items[].workspace` | 앱이 띄우는 서버의 작업 디렉터리 |
| `lastUsedId` / `autoConnect` | 마지막 선택 / 시작 시 자동 접속 |

창 크기·위치는 `config.json` 에 저장됩니다.

## 6. 동작 방식

0. 연결 선택 화면에서 대상을 고르면(자동 접속 시 마지막 대상) 아래 순서로 진행
1. `http://127.0.0.1:3080/` 헬스 체크
2. 서버가 없으면 `dsh web --no-open --port 3080` 을 자식 프로세스로 기동 (로그: `~/.config/THECAST-AI/logs/server.log`)
3. `dsh web` 은 서명된 브라우저 세션 쿠키를 요구합니다. 앱은 `~/.dsh/.credentials.yaml` 의
   `client-connection/browser-session` 시크릿으로 동일한 HMAC 쿠키를 발급해 넣습니다.
4. 준비되면 Electron 창에 UI를 로드합니다.

## 7. 문제 해결

**`No usable sandbox` / `SUID sandbox helper` 오류**  
Ubuntu 23.10+ 는 unprivileged user namespace를 AppArmor로 제한합니다. 패키징된 앱의 실행 래퍼가
`--no-sandbox` 를 자동으로 붙이므로 일반 실행에서는 발생하지 않습니다.

**`dsh 실행 파일을 찾지 못했습니다`**  
`npm i -g @deepseek-ai/dsh` 후 `/usr/local/bin/dsh` 또는 `~/.local/bin/dsh` 존재를 확인하고,
필요하면 설정의 `dshBin` 에 절대 경로를 지정합니다.

**포트 충돌**  
설정의 `port` 를 3082 등으로 변경합니다.

## 8. 구조

```
thecast-ai/
├─ src/
│  ├─ main.js          # 창 · 서버 수명주기 · 인증 쿠키 · 메뉴
│  ├─ preload.js       # 로딩 화면 브리지 (contextIsolation)
│  └─ loading.html     # 스플래시 / 오류 화면
├─ build/icon.png      # 1024px 앱 아이콘
├─ scripts/
│  ├─ make-icon.py     # 아이콘 생성
│  ├─ after-pack.js    # Linux 샌드박스 래퍼
│  └─ install-linux.sh # 사용자 설치
└─ package.json        # electron-builder 설정 포함
```

---

THECAST · 2026

## 9. 배포 (OS별 다운로드 페이지)

site/index.html 은 Chrome 다운로드 페이지처럼 접속한 OS를 감지해 해당 설치 파일을 바로 내려받는 정적 페이지입니다.

```
site/
├─ index.html          # OS 자동 감지 + 다운로드 버튼
└─ downloads/          # 실제 설치 파일 (scripts/stage-site.sh 로 채움)
```

- 파일 이름 규칙
  - Windows: THECAST-AI-Setup-1.0.0.exe, THECAST-AI-1.0.0-portable.exe
  - macOS: THECAST-AI-1.0.0.dmg
  - Linux: THECAST-AI-1.0.0.AppImage, thecast-ai_1.0.0_amd64.deb
- 빌드 후 ./scripts/stage-site.sh 를 실행하면 dist/ 산출물이 site/downloads/ 로 복사됩니다.
- 웹 서버에는 site/ 디렉터리를 그대로 올리면 됩니다 (정적 호스팅).

기본 연결은 **원격 우선**입니다. 새로 설치하면 LLM 서버 / DeepSeek 서버 두 개가 기본으로 보이고,
첫 실행에서 QR 로그인만 하면 이후에는 자동으로 열립니다. 로컬 dsh 가 없는 PC에서도 동작합니다.

## 10. 한글 입력 (Linux)

패키징된 앱의 런처가 다음 환경변수를 **비어 있을 때만** 설정합니다.

```
[ -z "$GTK_IM_MODULE" ] && GTK_IM_MODULE=fcitx
[ -z "$QT_IM_MODULE" ] && QT_IM_MODULE=fcitx
[ -z "$XMODIFIERS" ] && XMODIFIERS=@im=fcitx
```

fcitx5 + fcitx5-hangul 환경에서 메뉴·바로가기·터미널 어느 경로로 실행해도 한글 입력과 CapsLock 한/영 전환이 동작합니다.
다른 입력기(ibus 등)를 쓰는 경우 세션 환경변수가 그대로 전달되므로 덮어쓰지 않습니다.
