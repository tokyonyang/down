# PC를 꺼도 계속 돌게 만들기 (Oracle Cloud 서버 배포)

## 왜 PC가 켜져 있어야 했나

이 봇은 **롱 폴링** 방식입니다. `bot.launch()`가 텔레그램 서버에 계속 접속을 유지하면서 새 메시지를 기다립니다.
즉 `node bot.js` 프로세스가 살아 있는 동안만 동작합니다. 터미널을 닫거나 PC를 끄면 프로세스가 죽고 봇도 멈춥니다.

해결책은 하나입니다. **24시간 켜져 있는 서버에서 프로세스를 관리해 주는 것.**
이미 SRT 봇을 올려둔 Oracle Cloud 서버가 있으니, 같은 서버에 서비스 하나만 더 추가하면 됩니다.

이 봇은 폴링 방식이라 **외부에서 들어오는 접속이 필요 없습니다.**
방화벽이나 Security List에 포트를 열 필요가 없습니다. 웹훅 방식보다 훨씬 간단합니다.

---

## 0단계 — 먼저 확인할 것 (중요)

**2026년 6월 15일에 Oracle 무료 티어 사양이 절반으로 줄었습니다.**
Ampere A1 무료 한도가 4 OCPU / 24GB에서 **2 OCPU / 12GB**로 변경됐습니다.
한도를 넘게 잡아둔 인스턴스는 종료되므로, 서버가 살아 있는지부터 확인하세요.

서버에 SSH로 접속한 뒤:

```bash
uname -m          # aarch64 = ARM(A1), x86_64 = Micro
nproc             # CPU 개수
free -h           # 메모리
df -h /           # 디스크 여유
systemctl is-active srt-bot   # 기존 봇 서비스명으로 바꿔서 확인
```

결과에 따라 판단이 갈립니다.

| 결과 | 상황 | 조치 |
|---|---|---|
| `aarch64` + 메모리 8~12GB | A1.Flex. 최적 | 그대로 진행 |
| `aarch64` + 메모리 24GB 표시 | 구 한도. 종료 대상일 수 있음 | 콘솔에서 2 OCPU / 12GB로 리사이즈 |
| `x86_64` + 메모리 약 1GB | E2.1.Micro | 진행 가능하지만 ffmpeg 압축이 느림. 설치 스크립트가 스왑을 만들어 줍니다 |

---

## 1단계 — GitHub에 코드 올리기

로컬 개발 환경 없이 GitHub 웹 UI만으로 진행합니다.

1. GitHub에서 새 저장소를 만듭니다. 예: `clipgrab-bot` (**Private 권장**)
2. `Add file` → `Upload files`로 아래 파일을 올립니다.

```
bot.js
package.json
Dockerfile
README.md
.gitignore
.env.example
deploy/install.sh
deploy/update.sh
deploy/oracle-setup.md
```

`deploy` 폴더는 업로드 창에서 파일명을 `deploy/install.sh`로 입력하면 자동으로 생성됩니다.

> Private 저장소로 만들면 서버에서 clone할 때 인증이 필요합니다.
> 번거로우면 Public으로 두되, **토큰과 쿠키는 절대 저장소에 넣지 마세요.**
> 이 프로젝트는 토큰을 `/etc/clipgrab.env`에 따로 두므로 코드만 공개해도 안전합니다.

---

## 2단계 — 서버에 설치

SSH 접속 후 세 줄입니다.

```bash
sudo apt update
git clone https://github.com/내계정/clipgrab-bot.git ~/clipgrab-src
sudo bash ~/clipgrab-src/deploy/install.sh
```

스크립트가 하는 일:

- ffmpeg, Node.js 22, yt-dlp(nightly) 설치
- 메모리 1.5GB 미만이면 2GB 스왑 생성
- `clipgrab` 전용 시스템 사용자 생성 (로그인 불가)
- `/opt/clipgrab`에 코드 배치 후 `npm install`
- `/etc/clipgrab.env` 생성 (권한 600, root 소유)
- `clipgrab.service` 등록
- **`yt-dlp-update.timer` 등록** — 매일 새벽 yt-dlp를 자동 갱신하고 봇을 재시작

마지막 항목이 중요합니다. 다운로드가 갑자기 실패하는 원인의 대부분은 플랫폼이 구조를 바꾼 것이고,
그 해결책은 yt-dlp 최신 버전입니다. 이걸 자동화하면 손이 갈 일이 거의 없어집니다.

---

## 3단계 — 토큰 넣고 시작

```bash
sudo nano /etc/clipgrab.env
```

```env
TELEGRAM_BOT_TOKEN=BotFather에서_받은_토큰
ALLOWED_TELEGRAM_USER_IDS=본인_텔레그램_ID
DEBUG_TELEGRAM_USER_IDS=본인_텔레그램_ID
MAX_CONCURRENT=1
```

저장하고(`Ctrl+O`, `Enter`, `Ctrl+X`) 시작합니다.

```bash
sudo systemctl start clipgrab
sudo journalctl -u clipgrab -f
```

로그에 `Telegram bot starting`과 `yt-dlp 버전: ...`이 보이면 정상입니다.
텔레그램에서 `/diag`를 보내 서버 상태를 확인하세요.

**이제 PC를 꺼도 됩니다.** SSH 창을 닫아도 systemd가 프로세스를 유지하고, 서버가 재부팅되어도 자동으로 다시 뜹니다.

---

## 기존 SRT 봇과 함께 돌리기

문제되지 않습니다. 다만 세 가지만 확인하세요.

**1. 토큰은 봇마다 달라야 합니다.** 같은 토큰으로 두 프로세스가 폴링하면 `409 Conflict`가 나면서 둘 다 메시지를 놓칩니다.
BotFather에서 별도 봇을 새로 만드세요.

**2. 메모리 분배.** 영상 압축이 돌 때 ffmpeg가 메모리를 씁니다. 서비스 파일에 `MemoryMax`가 걸려 있어 서버 전체가 죽지는 않습니다.

```bash
free -h                                  # 여유 확인
systemctl show clipgrab -p MemoryMax     # 현재 상한
sudo systemctl edit clipgrab             # 조정하려면
```

1GB Micro 인스턴스라면 `/etc/clipgrab.env`에 `ALLOW_TRANSCODE=0`을 넣어 재인코딩을 끄는 편이 안전합니다.
49MB를 넘는 영상은 실패하지만, 쇼츠·릴스는 대부분 그 아래입니다.

**3. 포트 충돌.** 헬스체크 서버가 3000번을 씁니다. 기존 봇이 쓰고 있으면 `PORT=3001`로 바꾸세요.

```bash
sudo ss -tlnp | grep -E '3000|3001'
```

---

## 알아둘 위험 하나

Oracle은 **유휴 상태인 무료 인스턴스를 회수할 수 있습니다.** 공식 기준은 7일간 아래를 모두 만족하는 경우입니다.

- CPU 사용률 95번째 백분위수가 20% 미만
- 네트워크 사용률 20% 미만
- 메모리 사용률 20% 미만 (A1 shape만 해당)

텔레그램 봇은 평소 CPU를 거의 쓰지 않아 이론적으로 대상이 될 수 있습니다.
가장 깔끔한 해결책은 계정을 **Pay As You Go로 업그레이드**하는 것입니다.
업그레이드해도 무료 한도 내 사용분은 계속 무료이고, 유휴 회수 대상에서 빠집니다.
카드 등록이 부담이면 백업만 챙겨두세요. 이 봇은 상태를 저장하지 않으므로 인스턴스를 다시 만들고 스크립트만 재실행하면 복구됩니다.

Oracle 무료 티어의 **월 10TB 아웃바운드 전송**은 영상을 보내는 봇에 특히 유리합니다.
유료 PaaS는 대개 egress를 GB당 과금하므로 영상 봇에는 불리합니다.

---

## 다른 선택지

| 방법 | 비용 | 판단 |
|---|---|---|
| **Oracle Cloud Always Free** | ₩0 | 이미 서버가 있고, 10TB 전송이 무료. **추천** |
| Render 무료 플랜 | ₩0 | **불가.** 15분 무접속 시 인스턴스가 내려갑니다. 폴링 봇은 인바운드 트래픽이 없어 계속 잠듭니다 |
| Render Starter | 월 $7부터 | 동작하지만 Oracle이 있으면 지출할 이유가 없음 |
| Railway | 신규 $5 크레딧(30일), 이후 Hobby 월 $5부터 | 무료 플랜은 월 $1 크레딧으로 사실상 부족. egress 과금 주의 |
| 집 미니PC·라즈베리파이 | 전기료 | 가능하지만 결국 "PC를 켜두는 것"의 다른 형태. 전원·인터넷 끊김에 취약 |
| Vercel / GitHub Actions | ₩0 | **불가.** 실행 시간 제한이 있어 상시 폴링 프로세스를 유지할 수 없음 |

Vercel은 웹훅 방식으로 바꾸면 이론상 가능하지만, ffmpeg 실행과 수십 MB 파일 처리가 서버리스 함수의 시간·용량 제한에 맞지 않습니다. 이 봇은 서버 방식이 맞습니다.

---

## 운영 명령어 모음

```bash
sudo systemctl status clipgrab          # 상태
sudo journalctl -u clipgrab -f          # 실시간 로그
sudo journalctl -u clipgrab --since "1 hour ago"
sudo systemctl restart clipgrab         # 재시작
sudo systemctl stop clipgrab            # 정지
sudo nano /etc/clipgrab.env             # 설정 변경 후 restart 필요

sudo bash /opt/clipgrab/deploy/update.sh   # 코드 업데이트
sudo systemctl start yt-dlp-update         # yt-dlp 즉시 갱신
systemctl list-timers yt-dlp-update        # 다음 자동 갱신 시각

yt-dlp --version
df -h /                                  # 디스크 여유
```

디스크가 차오르면 남은 임시 파일 때문일 수 있습니다.
서비스가 `PrivateTmp=true`로 격리된 전용 `/tmp`를 쓰므로, 재시작하면 잔여 파일이 함께 정리됩니다.

```bash
sudo systemctl restart clipgrab
```
