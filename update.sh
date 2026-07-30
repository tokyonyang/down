#!/usr/bin/env bash
#
# GitHub에서 최신 코드를 받아 재시작합니다.
#   sudo bash /opt/clipgrab/deploy/update.sh
#
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/clipgrab}"
SERVICE_USER="clipgrab"

if [[ $EUID -ne 0 ]]; then
  echo "sudo로 실행해 주세요."
  exit 1
fi

cd "$APP_DIR"

# root로 실행되지만 폴더 소유자는 서비스 계정이라, git이 안전을 위해
# 이 경로를 신뢰할 수 있는 디렉터리로 등록해줘야 pull이 거부되지 않는다.
git config --global --add safe.directory "$APP_DIR"

if [[ -d .git ]]; then
  echo "▶ git pull"
  git pull --ff-only
else
  echo "! git 저장소가 아닙니다. 파일을 직접 덮어쓴 뒤 이 스크립트를 다시 실행하세요."
fi

echo "▶ 의존성 갱신"
npm install --omit=dev --no-audit --no-fund
chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR"

echo "▶ 재시작"
systemctl restart clipgrab
sleep 3
systemctl --no-pager --lines=20 status clipgrab
