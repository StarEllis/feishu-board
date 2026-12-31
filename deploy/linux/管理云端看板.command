#!/bin/zsh
# 在 Mac 上打开仅本机可用的管理通道，退出时不会停止 VPS 上的看板。
set -eu
cd "$HOME"
server="${FEISHU_BOARD_SSH_HOST:-aliyun-vps}"
port=15178
url="http://127.0.0.1:$port/"
echo "正在连接云端看板，用完后可关闭这个窗口。"
if /usr/sbin/lsof -nP -iTCP:$port -sTCP:LISTEN >/dev/null 2>&1; then
  echo "本机 $port 端口已被占用。请先确认原有管理通道是否已打开，避免连接到其他服务。"
  exit 1
fi
/usr/bin/ssh -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes \
  -o ConnectTimeout=15 -o ServerAliveInterval=25 -o ServerAliveCountMax=3 \
  -L "127.0.0.1:$port:127.0.0.1:$port" "$server" &
tunnel=$!
trap 'kill "$tunnel" 2>/dev/null || true' EXIT
for i in {1..30}; do
  kill -0 "$tunnel" 2>/dev/null || exit 1
  if /usr/bin/curl --noproxy '*' -fs --max-time 3 "${url}api/auth" | /usr/bin/grep -q '"loggedIn"'; then
    echo "管理通道已就绪。请在浏览器完成飞书授权。退出通道可按 Control+C。"
    /usr/bin/open "$url"
    wait "$tunnel"
    exit
  fi
  sleep 1
done
echo "没有连上管理页，请检查 SSH 连接和云端看板服务。"
exit 1
