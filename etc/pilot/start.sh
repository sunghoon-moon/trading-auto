#!/usr/bin/env bash
# Mac/Linux: 더블클릭 또는 ./start.sh  (예: ./start.sh --demo)
cd "$(dirname "$0")"
PY=python3
command -v python3 >/dev/null || { echo "python3가 없어요. https://www.python.org/downloads/ 에서 설치하세요."; read -r -p "엔터를 누르면 닫혀요"; exit 1; }
$PY -c "import requests, jwt" 2>/dev/null || $PY -m pip install -q -r requirements.txt || { echo "부품 설치 실패 - 인터넷을 확인하세요"; read -r -p "엔터"; exit 1; }
exec $PY server.py --open "$@"
