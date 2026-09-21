#!/usr/bin/env python3
from pathlib import Path
import json
import sys

ROOT = Path.cwd()
REQUIRED = ["bot.js","Dockerfile","package.json","install.sh",".env.example","README.md","oracle-setup.md","update.sh"]

def die(msg):
    print(f"[ERROR] {msg}", file=sys.stderr)
    sys.exit(1)

for name in REQUIRED:
    if not (ROOT / name).exists():
        die(f"{name} 파일을 찾을 수 없습니다. 저장소 루트에서 실행하세요.")

original = {name: (ROOT / name).read_text(encoding="utf-8") for name in REQUIRED}
updated = dict(original)

def replace_once(text, old, new, label):
    count = text.count(old)
    if count != 1:
        die(f"{label}: 대상 문자열이 {count}개 발견되었습니다. 안전을 위해 중단합니다.")
    return text.replace(old, new, 1)

bot = updated["bot.js"]

bot = replace_once(bot,
'''function extractorArgsFor(platform) {
  const custom = process.env[`EXTRACTOR_ARGS_${platform.toUpperCase()}`];
  if (custom) return custom;
  if (platform === "youtube") {
    // 데이터센터 IP에서 "Sign in to confirm you're not a bot"이 뜰 때
    // 클라이언트를 바꾸면 우회되는 경우가 있다. 상황에 따라 env로 덮어쓸 수 있다.
    return process.env.EXTRACTOR_ARGS_YOUTUBE_DEFAULT || "youtube:player_client=default,tv";
  }
  return null;
}''',
'''function extractorArgsFor(platform) {
  const custom = process.env[`EXTRACTOR_ARGS_${platform.toUpperCase()}`];
  if (custom) return custom;

  // YouTube client / PO Token 요구사항은 자주 바뀐다.
  // 기본 client를 코드에 고정하지 않고 최신 yt-dlp의 기본 선택을 사용한다.
  // 문제가 있는 환경에서만 EXTRACTOR_ARGS_YOUTUBE 또는
  // EXTRACTOR_ARGS_YOUTUBE_DEFAULT로 명시적으로 덮어쓴다.
  if (platform === "youtube") {
    return process.env.EXTRACTOR_ARGS_YOUTUBE_DEFAULT || null;
  }
  return null;
}''', "bot.js / extractor args")

bot = replace_once(bot,
'''function readableSize(bytes) {
  if (!Number.isFinite(bytes)) return "알 수 없음";
  return `${(bytes / 1048576).toFixed(1)}MB`;
}

bot.start((ctx) =>''',
'''function readableSize(bytes) {
  if (!Number.isFinite(bytes)) return "알 수 없음";
  return `${(bytes / 1048576).toFixed(1)}MB`;
}

function nodeMajorVersion() {
  const match = /^v?(\\d+)/.exec(process.version);
  return match ? Number(match[1]) : 0;
}

function nodeSupportsYtDlpEjs() {
  return nodeMajorVersion() >= 22;
}

bot.start((ctx) =>''', "bot.js / node helpers")

bot = replace_once(bot,
'''  const cookieList = Object.keys(COOKIE_FILES);
  lines.push(`쿠키: ${cookieList.length ? cookieList.join(", ") : "없음"}`);
  lines.push(`node: ${process.version}`);
  lines.push(`동시 처리: ${running}/${MAX_CONCURRENT} (대기 ${waiting.length})`);
  lines.push(`한도: ${TELEGRAM_LIMIT_MB}MB / ${Math.round(MAX_DURATION_SEC / 60)}분`);

  await ctx.reply(lines.join("\\n"));''',
'''  const cookieList = Object.keys(COOKIE_FILES);
  const youtubeCookie = Boolean(cookiesFor("youtube"));
  const youtubeExtractorOverride = Boolean(extractorArgsFor("youtube"));

  lines.push(`쿠키: ${cookieList.length ? cookieList.join(", ") : "없음"}`);
  lines.push(`YouTube 쿠키: ${youtubeCookie ? "설정됨" : "없음 (공개 영상은 없어도 될 수 있음)"}`);
  lines.push(`node: ${process.version} ${nodeSupportsYtDlpEjs() ? "✅ EJS 지원" : "❌ Node 22+ 필요"}`);
  lines.push(`YouTube extractor override: ${youtubeExtractorOverride ? "설정됨" : "없음 (yt-dlp 기본값 사용)"}`);
  lines.push(`동시 처리: ${running}/${MAX_CONCURRENT} (대기 ${waiting.length})`);
  lines.push(`한도: ${TELEGRAM_LIMIT_MB}MB / ${Math.round(MAX_DURATION_SEC / 60)}분`);

  await ctx.reply(lines.join("\\n"));''', "bot.js / diag")

bot = replace_once(bot,
'''    const url = await resolveRedirect(rawUrl);
    const platform = platformOf(url);
    if (url !== rawUrl) console.log(`URL 변환: ${rawUrl} -> ${url}`);

    await setStatus("다운로드 중입니다.");''',
'''    const url = await resolveRedirect(rawUrl);
    const platform = platformOf(url);
    if (url !== rawUrl) console.log(`URL 변환: ${rawUrl} -> ${url}`);

    if (platform === "youtube" && !nodeSupportsYtDlpEjs()) {
      throw new Error(`YOUTUBE_NODE_TOO_OLD: 현재 ${process.version}; YouTube EJS 처리를 위해 Node 22 이상이 필요합니다.`);
    }

    await setStatus("다운로드 중입니다.");''', "bot.js / node guard")

bot = replace_once(bot,
'''  if (l.includes("not_installed: yt-dlp")) return "서버에 yt-dlp가 설치되어 있지 않습니다. 배포 로그를 확인해 주세요.";''',
'''  if (l.includes("youtube_node_too_old"))
    return "YouTube 처리를 위해 Node.js 22 이상이 필요합니다. 서버 런타임을 업데이트해 주세요.";
  if (l.includes("not_installed: yt-dlp")) return "서버에 yt-dlp가 설치되어 있지 않습니다. 배포 로그를 확인해 주세요.";''', "bot.js / classifier")

bot = replace_once(bot,
'''  const badCodec = meta.vcodec && !["h264", "avc1"].includes(meta.vcodec);
  const needShrink = stat.size > limitBytes;

  if (!badCodec && !needShrink) return { path: current, meta };''',
'''  const badVideoCodec = meta.vcodec && !["h264", "avc1"].includes(meta.vcodec);
  const badAudioCodec = meta.acodec && !["aac", "mp4a"].includes(meta.acodec);
  const needShrink = stat.size > limitBytes;

  if (!badVideoCodec && !badAudioCodec && !needShrink) return { path: current, meta };''', "bot.js / codecs")

bot = replace_once(bot,
'''  if (needShrink) await onStatus?.(`용량이 커서 압축 중입니다. (${(stat.size / 1048576).toFixed(1)}MB)`);
  else await onStatus?.("호환 포맷으로 변환 중입니다.");''',
'''  if (needShrink) await onStatus?.(`용량이 커서 압축 중입니다. (${(stat.size / 1048576).toFixed(1)}MB)`);
  else await onStatus?.("H.264/AAC 호환 포맷으로 변환 중입니다.");''', "bot.js / status")

updated["bot.js"] = bot

docker = updated["Dockerfile"]
docker = replace_once(docker, "FROM node:20-bookworm", "FROM node:22-bookworm", "Dockerfile / Node")
docker = replace_once(docker, '/opt/venv/bin/pip install --no-cache-dir -U "yt-dlp[default]"',
                      '/opt/venv/bin/pip install --no-cache-dir -U --pre "yt-dlp[default]"',
                      "Dockerfile / yt-dlp")
updated["Dockerfile"] = docker

pkg = json.loads(updated["package.json"])
pkg["engines"] = {"node": ">=22"}
updated["package.json"] = json.dumps(pkg, ensure_ascii=False, indent=2) + "\n"

install = updated["install.sh"]
install = replace_once(install, "# ─── 3. Node.js 20+", "# ─── 3. Node.js 22+", "install.sh / heading")
install = replace_once(install, '[[ "$MAJOR" -ge 20 ]] && NEED_NODE=0',
                       '[[ "$MAJOR" -ge 22 ]] && NEED_NODE=0', "install.sh / Node")
install = replace_once(install,
                       '  SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
                       '  SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
                       "install.sh / source path")
install = replace_once(install,
'''MAX_CONCURRENT=1
ALLOW_TRANSCODE=1
YT_DLP_UPDATE_ON_BOOT=0
PORT=3000''',
'''MAX_CONCURRENT=1
ALLOW_TRANSCODE=1
YT_DLP_UPDATE_ON_BOOT=0

# YouTube: 공개 영상은 쿠키 없이도 동작할 수 있습니다.
# 데이터센터 IP에서 봇 확인/로그인 요구가 뜰 때만 아래 중 하나를 사용하세요.
COOKIES_YOUTUBE_B64=
YOUTUBE_COOKIES_FILE=
EXTRACTOR_ARGS_YOUTUBE=

PORT=3000''', "install.sh / YouTube env")
install = install.replace("$APP_DIR/deploy/update.sh", "$APP_DIR/update.sh")
updated["install.sh"] = install

env = updated[".env.example"]
env = replace_once(env,
'''# 다운로드 제한 시간. 기본 180초
DOWNLOAD_TIMEOUT_MS=180000

# Supported links include YouTube, Instagram/Reels, Threads, X/Twitter.
''',
'''# 다운로드 제한 시간. 기본 180초
DOWNLOAD_TIMEOUT_MS=180000

# 영상 길이/다운로드/동시 처리 제한
MAX_DURATION_SEC=1800
DOWNLOAD_LIMIT_MB=400
MAX_CONCURRENT=1
MAX_URLS_PER_MESSAGE=3
ALLOW_TRANSCODE=1
YT_DLP_UPDATE_ON_BOOT=0

# YouTube 로그인/봇 확인 대응 (필요한 경우에만 설정)
COOKIES_YOUTUBE_B64=
YOUTUBE_COOKIES_FILE=

# 기본적으로 비워두면 최신 yt-dlp가 적절한 YouTube client를 선택합니다.
EXTRACTOR_ARGS_YOUTUBE=

# 플랫폼별 쿠키(선택)
COOKIES_INSTAGRAM_B64=
COOKIES_X_B64=
INSTAGRAM_COOKIES_FILE=
X_COOKIES_FILE=
THREADS_COOKIES_FILE=

# Supported links include YouTube, Instagram/Reels, Threads, X/Twitter.
''', ".env.example")
updated[".env.example"] = env

readme = updated["README.md"]
readme = replace_once(readme,
'''python -m pip install -U --pre "yt-dlp[default]"   # ffmpeg는 별도 설치
npm install''',
'''# Node.js 22 이상 필요 (YouTube EJS)
python -m pip install -U --pre "yt-dlp[default]"   # ffmpeg는 별도 설치
npm install''', "README / local")
readme = replace_once(readme,
'''| YouTube가 서버 IP를 봇으로 판단했습니다 | 클라우드 IP 차단 | `COOKIES_YOUTUBE_B64` 설정. 또는 `EXTRACTOR_ARGS_YOUTUBE=youtube:player_client=tv` 시도 |''',
'''| YouTube가 서버 IP를 봇으로 판단했습니다 | 클라우드 IP 차단/YouTube 검증 | 먼저 Node 22+와 최신 yt-dlp 확인. 필요하면 `COOKIES_YOUTUBE_B64` 설정. client 강제는 마지막 수단으로 `EXTRACTOR_ARGS_YOUTUBE` 사용 |''',
"README / error row")
readme = replace_once(readme,
'''`/diag`를 보내면 yt-dlp 버전, ffmpeg 여부, 쿠키 적용 상태, 현재 큐를 확인할 수 있습니다.''',
'''`/diag`를 보내면 yt-dlp/ffmpeg 버전, Node 22+ EJS 지원 여부, YouTube 쿠키/추출기 override 상태, 현재 큐를 확인할 수 있습니다.''',
"README / diag")
readme += '''

---

## 2026년 YouTube 안정성 메모

- **Node.js 22 이상이 필수**입니다. yt-dlp의 YouTube EJS 처리를 위해 Node 22+를 사용합니다.
- YouTube의 `player_client`를 코드에서 기본 강제하지 않습니다. 최신 yt-dlp의 기본 선택을 우선 사용합니다.
- 공개 영상은 쿠키 없이 동작할 수 있습니다. 클라우드/데이터센터 IP에서 "Sign in to confirm you're not a bot"이 반복될 때만 YouTube 쿠키를 적용하세요.
- YouTube PO Token 정책은 계속 바뀝니다. 기본 client로도 403이 지속되면 최신 yt-dlp PO Token Provider 가이드에 맞춰 provider를 별도로 구성하세요.
- 계정 쿠키를 사용할 경우 자동화 트래픽으로 계정이 제한될 수 있으므로 주 계정보다는 별도 계정을 권장합니다.
'''
updated["README.md"] = readme

oracle = updated["oracle-setup.md"]
oracle = oracle.replace("deploy/install.sh", "install.sh")
oracle = oracle.replace("/opt/clipgrab/deploy/update.sh", "/opt/clipgrab/update.sh")
oracle = replace_once(oracle, "- ffmpeg, Node.js 22, yt-dlp(nightly) 설치",
                      "- ffmpeg, **Node.js 22+**, yt-dlp(nightly) 설치", "oracle / Node")
oracle = replace_once(oracle,
'''DEBUG_TELEGRAM_USER_IDS=본인_텔레그램_ID
MAX_CONCURRENT=1''',
'''DEBUG_TELEGRAM_USER_IDS=본인_텔레그램_ID
MAX_CONCURRENT=1

# YouTube에서 봇 확인/로그인 요구가 날 때만 추가
# COOKIES_YOUTUBE_B64=...
# 또는 YOUTUBE_COOKIES_FILE=/경로/cookies.txt''',
"oracle / env")
updated["oracle-setup.md"] = oracle

update = updated["update.sh"]
update = replace_once(update, "#   sudo bash /opt/clipgrab/deploy/update.sh",
                      "#   sudo bash /opt/clipgrab/update.sh", "update.sh / path")
updated["update.sh"] = update

changed = []
for name in REQUIRED:
    if updated[name] != original[name]:
        (ROOT / name).write_text(updated[name], encoding="utf-8", newline="\n")
        changed.append(name)

print("[OK] 수정 완료")
for name in changed:
    print(" -", name)
print("\\n다음 확인:")
print(" node --check bot.js")
print(" git diff --check")
print(" git diff")
