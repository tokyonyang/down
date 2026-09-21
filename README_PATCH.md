# down YouTube 2026 일괄 수정 패치

GitHub 연결이 이 저장소에 대해 **읽기만 허용**하고, branch 생성/파일 수정 API는 403으로 차단해서 직접 push는 하지 못했습니다.

## 사용법

1. 이 ZIP의 `apply_down_fix.py`를 `tokyonyang/down` 저장소 루트에 복사
2. 저장소 루트에서 실행

```bash
python3 apply_down_fix.py
```

3. 검증

```bash
node --check bot.js
git diff --check
git diff
```

## 수정 대상

- bot.js
- Dockerfile
- package.json
- install.sh
- .env.example
- README.md
- oracle-setup.md
- update.sh

## 주요 수정

- Node.js 20 → 22+
- Docker yt-dlp nightly 설치
- YouTube `player_client=default,tv` 기본 강제 제거
- `/diag`에 Node EJS / YouTube 쿠키 / extractor override 표시
- Node 22 미만이면 YouTube 요청을 명확하게 차단
- H.264뿐 아니라 AAC 오디오 코덱도 검사
- YouTube 쿠키/추출기 환경변수를 샘플과 설치 템플릿에 추가
- 루트에 있는 `install.sh`, `update.sh`와 문서 경로 일치
- `install.sh`의 `SRC_DIR` 오류 수정

서버 반영 후에는 `node -v`가 v22 이상인지 확인하고 텔레그램에서 `/diag`를 실행하세요.
