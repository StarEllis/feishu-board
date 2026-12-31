#!/bin/zsh -l
# macOS：已安装后台服务时只打开看板，否则在终端中运行。
cd "$(dirname "$0")" || exit 1

stop() { echo "$1"; read -k1 "?按任意键关闭"; exit 1; }

label=local.feishu-board
agent="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
if [[ -f "$agent" ]]; then
  launchctl print "$domain/$label" >/dev/null 2>&1 || launchctl bootstrap "$domain" "$agent" || stop "后台服务启动失败，请查看 ~/Library/Logs/FeishuBoard/server.log"
  launchctl kickstart "$domain/$label" || stop "后台服务未能启动"
  for attempt in {1..50}; do
    if curl --noproxy '*' -fsS --max-time 1 -o /dev/null http://127.0.0.1:5178/ 2>/dev/null; then
      open http://127.0.0.1:5178/
      exit 0
    fi
    sleep 0.2
  done
  stop "看板尚未就绪，请查看 ~/Library/Logs/FeishuBoard/server.log"
fi

command -v node >/dev/null || stop "没找到 Node.js，请先安装 Node 20 以上版本：https://nodejs.org"
if [[ -z "$FEISHU_BOARD_LARK_CLI" && ! -x bin/lark-cli ]] && ! command -v lark-cli >/dev/null; then
  stop "没找到 lark-cli，请先在终端运行：npm install -g @larksuite/cli"
fi

# 让 Node 的 fetch 走系统里设置的 HTTP(S)_PROXY（查行情用；飞书本身直连）
export NODE_USE_ENV_PROXY=1
node server.mjs
