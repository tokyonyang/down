#!/usr/bin/env bash
#
# Clipgrab Telegram Bot 설치 스크립트 (Ubuntu 22.04 / 24.04, x86 및 ARM 모두)
# 여러 번 실행해도 안전합니다.
#
#   curl -fsSL <raw주소>/deploy/install.sh | sudo bash
# 또는
#   sudo bash deploy/install.sh
#
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/clipgrab}"
VENV_DIR="/opt/yt-dlp-venv"
ENV_FILE="/etc/clipgrab.env"
SERVICE_USER="clipgrab"
REPO_URL="${REPO_URL:-}"

log() { printf '\n\033[1;36m▶ %s\033[0m\n' "$1"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$1"; }

if [[ $EUID -ne 0 ]]; then
  echo "sudo로 실행해 주세요: sudo bash $0"
  exit 1
fi

log "시스템 정보"
ARCH="$(uname -m)"
RAM_MB="$(free -m | awk '/^Mem:/{print $2}')"
echo "아키텍처: $ARCH / 메모리: ${RAM_MB}MB"

# ─── 1. 메모리 1.5GB 미만이면 스왑 생성 (ffmpeg OOM 방지) ────────────
if [[ "$RAM_MB" -lt 1500 ]]; then
  if ! swapon --show | grep -q '/swapfile'; then
    log "메모리가 적어 2GB 스왑을 생성합니다"
    fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
    grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  else
    echo "스왑이 이미 있습니다."
  fi
  warn "1GB 인스턴스에서는 ffmpeg 압축이 매우 느립니다. ALLOW_TRANSCODE=0 을 고려하세요."
fi

# ─── 2. 패키지 ──────────────────────────────────────────────────────
log "필수 패키지 설치"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ffmpeg python3-venv python3-pip curl ca-certificates git

# ─── 3. Node.js 20+ ─────────────────────────────────────────────────
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
  [[ "$MAJOR" -ge 20 ]] && NEED_NODE=0
fi

if [[ "$NEED_NODE" -eq 1 ]]; then
  log "Node.js 22 설치"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
fi
echo "node $(node -v) / npm $(npm -v)"

# ─── 4. yt-dlp (nightly) ────────────────────────────────────────────
log "yt-dlp 설치 (nightly)"
if [[ ! -d "$VENV_DIR" ]]; then
  python3 -m venv "$VENV_DIR"
fi
"$VENV_DIR/bin/pip" install --quiet --no-cache-dir -U pip
"$VENV_DIR/bin/pip" install --quiet --no-cache-dir -U --pre "yt-dlp[default]"
ln -sf "$VENV_DIR/bin/yt-dlp" /usr/local/bin/yt-dlp
echo "yt-dlp $(/usr/local/bin/yt-dlp --version)"

# ─── 5. 전용 사용자 ─────────────────────────────────────────────────
log "서비스 전용 사용자 생성"
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
else
  echo "사용자 $SERVICE_USER 가 이미 있습니다."
fi
mkdir -p "$APP_DIR"

# ─── 6. 소스 배치 ───────────────────────────────────────────────────
log "봇 소스 배치"
if [[ -n "$REPO_URL" ]]; then
  if [[ -d "$APP_DIR/.git" ]]; then
    git config --global --add safe.directory "$APP_DIR"
    git -C "$APP_DIR" pull --ff-only
  else
    git clone --depth 1 "$REPO_URL" "$APP_DIR.tmp"
    cp -a "$APP_DIR.tmp/." "$APP_DIR/"
    rm -rf "$APP_DIR.tmp"
  fi
else
  SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  if [[ -f "$SRC_DIR/bot.js" ]]; then
    cp -a "$SRC_DIR/bot.js" "$SRC_DIR/package.json" "$APP_DIR/"
  else
    warn "bot.js를 찾지 못했습니다. REPO_URL을 지정하거나 파일을 $APP_DIR 에 직접 올리세요."
  fi
fi

if [[ -f "$APP_DIR/package.json" ]]; then
  cd "$APP_DIR"
  npm install --omit=dev --no-audit --no-fund
fi
chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR"

# ─── 7. 환경변수 파일 ───────────────────────────────────────────────
if [[ ! -f "$ENV_FILE" ]]; then
  log "환경변수 파일 생성: $ENV_FILE"
  cat > "$ENV_FILE" <<'EOF'
TELEGRAM_BOT_TOKEN=여기에_토큰
ALLOWED_TELEGRAM_USER_IDS=
DEBUG_TELEGRAM_USER_IDS=
MAX_FILE_SIZE_MB=49
MAX_DURATION_SEC=1800
MAX_CONCURRENT=1
ALLOW_TRANSCODE=1
YT_DLP_UPDATE_ON_BOOT=0
PORT=3000
EOF
  chmod 600 "$ENV_FILE"
  chown root:root "$ENV_FILE"
  warn "$ENV_FILE 을 편집해서 토큰을 넣으세요: sudo nano $ENV_FILE"
else
  echo "$ENV_FILE 이 이미 있습니다. 건드리지 않습니다."
fi

# ─── 8. systemd 유닛 ────────────────────────────────────────────────
log "systemd 서비스 등록"

MEM_MAX="1500M"
[[ "$RAM_MB" -lt 1500 ]] && MEM_MAX="700M"

cat > /etc/systemd/system/clipgrab.service <<EOF
[Unit]
Description=Clipgrab Telegram Bot
Documentation=https://github.com/
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
Environment=PATH=$VENV_DIR/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/node $APP_DIR/bot.js
Restart=always
RestartSec=5

# 작업용 임시파일을 서비스 전용 /tmp에 격리한다.
# 서비스가 재시작되면 남은 영상 조각이 자동으로 사라진다.
PrivateTmp=true
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
MemoryMax=$MEM_MAX

StandardOutput=journal
StandardError=journal
SyslogIdentifier=clipgrab

[Install]
WantedBy=multi-user.target
EOF

# yt-dlp 자동 업데이트 (플랫폼 변경으로 갑자기 실패하는 문제 대응)
cat > /etc/systemd/system/yt-dlp-update.service <<EOF
[Unit]
Description=Update yt-dlp to latest nightly

[Service]
Type=oneshot
ExecStart=$VENV_DIR/bin/pip install --no-cache-dir -U --pre yt-dlp[default]
ExecStartPost=/usr/bin/systemctl try-restart clipgrab.service
EOF

cat > /etc/systemd/system/yt-dlp-update.timer <<'EOF'
[Unit]
Description=Daily yt-dlp update

[Timer]
OnCalendar=*-*-* 05:30:00
Persistent=true
RandomizedDelaySec=1800

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now yt-dlp-update.timer

if grep -q '여기에_토큰' "$ENV_FILE"; then
  systemctl enable clipgrab.service
  warn "토큰을 아직 넣지 않아 서비스를 시작하지 않았습니다."
  echo "  1) sudo nano $ENV_FILE"
  echo "  2) sudo systemctl start clipgrab"
else
  systemctl enable --now clipgrab.service
  sleep 3
  systemctl --no-pager --lines=15 status clipgrab || true
fi

log "완료"
cat <<EOF

자주 쓰는 명령
  상태 확인      sudo systemctl status clipgrab
  실시간 로그    sudo journalctl -u clipgrab -f
  재시작         sudo systemctl restart clipgrab
  환경변수 편집  sudo nano $ENV_FILE
  코드 업데이트  sudo bash $APP_DIR/deploy/update.sh
  yt-dlp 수동갱신 sudo systemctl start yt-dlp-update

EOF
