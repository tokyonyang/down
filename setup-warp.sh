#!/usr/bin/env bash
#
# Cloudflare WARP를 로컬 SOCKS5 프록시(127.0.0.1:40000)로 띄우고
# YouTube / Instagram 요청만 이 프록시를 거치게 설정합니다.
#
# 왜 필요한가:
#   오라클 클라우드 같은 데이터센터 IP는 YouTube가 "Sign in to confirm you're not a bot",
#   Instagram이 "empty media response"로 막습니다. WARP를 거치면 Cloudflare IP로 나가서
#   대부분 풀립니다. (X, Threads는 원래 잘 되므로 프록시를 쓰지 않습니다.)
#
#   sudo bash /opt/clipgrab/setup-warp.sh
#
set -euo pipefail

ENV_FILE="${ENV_FILE:-/etc/clipgrab.env}"
WARP_DIR="/etc/wireproxy"
PROXY_ADDR="127.0.0.1:40000"

if [[ $EUID -ne 0 ]]; then
  echo "sudo로 실행해 주세요."
  exit 1
fi

case "$(uname -m)" in
  x86_64)  ARCH=amd64 ;;
  aarch64) ARCH=arm64 ;;
  *) echo "지원하지 않는 아키텍처: $(uname -m)"; exit 1 ;;
esac

latest_asset() {  # repo, grep 패턴
  curl -fsSL "https://api.github.com/repos/$1/releases/latest" \
    | grep -o '"browser_download_url": *"[^"]*"' | cut -d'"' -f4 | grep -E "$2" | head -1
}

echo "▶ wgcf / wireproxy 설치 ($ARCH)"
WGCF_URL="$(latest_asset ViRb3/wgcf "linux_${ARCH}\$")"
WP_URL="$(latest_asset whyvl/wireproxy "linux_${ARCH}\.tar\.gz\$")"
[[ -n "$WGCF_URL" && -n "$WP_URL" ]] || { echo "릴리스 주소를 찾지 못했습니다."; exit 1; }
curl -fsSL "$WGCF_URL" -o /usr/local/bin/wgcf && chmod +x /usr/local/bin/wgcf
curl -fsSL "$WP_URL" | tar -xz -C /usr/local/bin wireproxy && chmod +x /usr/local/bin/wireproxy

echo "▶ WARP 계정 등록"
mkdir -p "$WARP_DIR" && cd "$WARP_DIR"
[[ -f wgcf-account.toml ]] || wgcf register --accept-tos
wgcf generate   # → wgcf-profile.conf

cat > "$WARP_DIR/wireproxy.conf" <<EOF
WGConfig = $WARP_DIR/wgcf-profile.conf

[Socks5]
BindAddress = $PROXY_ADDR
EOF

cat > /etc/systemd/system/wireproxy.service <<EOF
[Unit]
Description=Cloudflare WARP SOCKS5 proxy (wireproxy)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/wireproxy -c $WARP_DIR/wireproxy.conf
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable wireproxy
systemctl restart wireproxy
# wireproxy가 포트를 열 때까지 최대 15초 대기
for _ in $(seq 15); do (echo >/dev/tcp/127.0.0.1/40000) 2>/dev/null && break; sleep 1; done

echo "▶ 프록시 확인"
if curl -fsS --max-time 15 --socks5-hostname "$PROXY_ADDR" https://www.cloudflare.com/cdn-cgi/trace | grep -q "warp=on"; then
  echo "WARP 연결 OK"
else
  echo "! WARP 확인 실패. journalctl -u wireproxy 로 로그를 확인하세요."
  exit 1
fi

echo "▶ $ENV_FILE 에 프록시 등록"
touch "$ENV_FILE"
for key in PROXY_YOUTUBE PROXY_INSTAGRAM; do
  sed -i "/^${key}=/d" "$ENV_FILE"
  echo "${key}=socks5://${PROXY_ADDR}" >> "$ENV_FILE"
done

systemctl restart clipgrab
echo "완료. 텔레그램에서 /diag → '프록시: youtube=on, instagram=on' 인지 확인하세요."
