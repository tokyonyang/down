# Clipgrab Telegram Bot v2

YouTube / Shorts, Instagram / Reels, Threads, X 링크를 텔레그램 봇에 보내면 mp4로 돌려줍니다.

기존 v1에서 오류가 반복됐던 원인을 수정한 버전입니다.

---

## v1에서 오류가 났던 이유

### 1. YouTube에 모바일 User-Agent를 강제로 붙였다 (가장 큰 원인)

v1은 모든 플랫폼에 iPhone Safari UA를 붙였습니다.

```js
"--user-agent", YT_DLP_USER_AGENT   // 전체 적용
```

yt-dlp는 YouTube에서 어떤 플레이어 클라이언트로 요청하는지에 맞춰 헤더를 스스로 맞춥니다.
여기에 외부에서 아이폰 UA를 덮어쓰면 클라이언트와 헤더가 어긋나서
`HTTP Error 403`, `Requested format is not available`, 재생 불가 파일이 나옵니다.

v2는 YouTube에는 UA를 건드리지 않고, Instagram / Threads / X에만 적용합니다.

### 2. 임시 폴더 전체를 스캔해서 조각 파일을 골랐다

```js
fs.readdirSync(os.tmpdir()).find((name) => name.startsWith(id));
```

병합 전 조각 파일(`<id>.f399.mp4`, `<id>.f140.m4a`)이 남아 있을 때
`find`는 먼저 발견한 것을 반환합니다. 즉 **음성 없는 영상**이나 **소리만 있는 파일**이 전송됩니다.

v2는 작업마다 전용 폴더를 만들고, 조각 파일을 뒤로 미루는 정렬로 병합 결과만 고릅니다.
(이 동작은 테스트로 검증했습니다.)

### 3. `--max-filesize` 초과 시 "파일을 찾지 못했어요"로 표시됐다

yt-dlp는 용량 초과 시 **종료 코드 0으로 정상 종료**합니다. 파일만 없습니다.
그래서 v1은 원인을 알 수 없는 메시지를 냈습니다.

v2는 stdout/stderr를 검사해 용량 초과와 길이 초과를 구분하고,
49MB를 넘으면 ffmpeg로 자동 압축해서 보냅니다.

### 4. 같은 링크를 두 번 요청해서 429를 유발했다

v1은 `-J`로 정보를 받고, 다시 다운로드했습니다. 요청이 2배입니다.
Instagram과 X는 이 정도로도 요청 제한에 걸립니다.

v2는 `--write-info-json`으로 **한 번만** 요청합니다.
길이 제한도 `--match-filter`로 yt-dlp가 직접 판단합니다.

### 5. 동시 실행 제한이 없었다

링크를 여러 개 붙여 보내면 다운로드와 인코딩이 동시에 돌아
무료 티어에서 메모리 초과로 컨테이너가 죽습니다. v2는 순차 처리합니다.

### 6. 그 외

- 코덱이 VP9/AV1이면 텔레그램에서 재생이 안 되는 경우 → H.264/AAC로 변환
- `?igsh=`, `?si=` 같은 추적 파라미터가 추출 실패를 유발 → 자동 제거
- `t.co` 단축 링크 미지원 → 리다이렉트 해석 추가
- SIGTERM 처리 미흡으로 재배포 시 `409 Conflict` → tini + graceful shutdown
- Threads는 yt-dlp 지원이 불안정 → HTML에서 직접 찾는 폴백 추가

---

## 배포

### Railway / Render (Docker)

1. 이 폴더를 GitHub 저장소에 올립니다.
2. Railway 또는 Render에서 저장소를 연결합니다. Dockerfile을 자동으로 인식합니다.
3. 환경변수에 `TELEGRAM_BOT_TOKEN`, `ALLOWED_TELEGRAM_USER_IDS`를 넣습니다.
4. 텔레그램에서 봇에게 `/diag`를 보내 상태를 확인합니다.

Render 무료 플랜은 유휴 상태에서 인스턴스를 내립니다. 폴링 방식 봇에는 유료 플랜이나 Railway가 맞습니다.

### 로컬 실행

```bash
python -m pip install -U --pre "yt-dlp[default]"   # ffmpeg는 별도 설치
npm install
cp .env.example .env      # 토큰 입력
npm start
```

---

## 오류별 대응표

| 봇이 보내는 메시지 | 실제 원인 | 조치 |
|---|---|---|
| YouTube가 서버 IP를 봇으로 판단했습니다 | 오라클 등 데이터센터 IP 차단 | `sudo bash /opt/clipgrab/setup-warp.sh` 로 WARP 프록시 적용. 그래도 안 되면 `YOUTUBE_COOKIES_FILE` 추가 |
| Instagram이 서버 IP의 비로그인 접근을 막았습니다 | 데이터센터 IP 비로그인 차단 | `setup-warp.sh` 적용. 그래도 안 되면 `INSTAGRAM_COOKIES_FILE` 추가 |
| 로그인을 요구합니다 | Instagram/X는 대부분 로그인 필요 | `COOKIES_INSTAGRAM_B64` / `COOKIES_X_B64` 설정 |
| 요청 제한에 걸렸습니다 | 429 | 5~10분 대기. `MAX_CONCURRENT=1` 유지 |
| 서버 접근을 차단했습니다 | 403 | 쿠키 갱신. 쿠키는 며칠 단위로 만료됩니다 |
| 영상이 포함되지 않은 게시물이거나… | 추출기 구버전 | `YT_DLP_UPDATE_ON_BOOT=1` 후 재시작, 또는 재배포 |
| 압축해도 49MB 아래로… | 긴 영상 | `MAX_DURATION_SEC`를 줄이거나 짧은 영상만 사용 |
| 지원되지 않는 링크 형식입니다 | 공유용 단축 링크 | 원본 게시물 주소로 다시 시도 |
| 서버에 yt-dlp가 설치되어 있지 않습니다 | 빌드 실패 | Docker 배포인지 확인. Nixpacks면 Dockerfile 인식 강제 |

`/diag`를 보내면 yt-dlp 버전, ffmpeg 여부, 쿠키 적용 상태, 현재 큐를 확인할 수 있습니다.
`DEBUG_TELEGRAM_USER_IDS`에 본인 ID를 넣으면 원본 오류 스택도 함께 받습니다.

---

## 쿠키에 대해

쿠키는 본인 계정의 로그인 정보입니다. 다음을 유의하세요.

- 브라우저 확장으로 `cookies.txt`를 내려받아 base64로 넣습니다.
- 유효기간이 짧습니다. 며칠~몇 주 단위로 다시 넣어야 합니다.
- 자동화 트래픽으로 계정이 제한될 수 있습니다. 주 계정 대신 별도 계정을 권장합니다.
- 쿠키를 넣은 저장소는 절대 공개하지 마세요. `.env`는 `.gitignore`에 포함되어 있습니다.

---

## 주의

- `ALLOWED_TELEGRAM_USER_IDS`를 비워두면 링크를 아는 누구나 봇을 사용합니다. 반드시 설정하세요.
- 개인 감상 범위를 벗어나 타인의 콘텐츠를 재업로드·재배포하는 용도로 쓰면 저작권 문제가 생깁니다.
- 각 플랫폼 이용약관은 자동 다운로드를 제한하는 경우가 있습니다. 계정 제한 위험은 본인 책임입니다.
