#!/bin/zsh -l
# macOS：双击启动飞书群看板。关掉这个终端窗口即停止。
cd "$(dirname "$0")" || exit 1

stop() { echo "$1"; read -k1 "?按任意键关闭"; exit 1; }

command -v node >/dev/null || stop "没找到 Node.js，请先安装 Node 20 以上版本：https://nodejs.org"
if [[ -z "$FEISHU_BOARD_LARK_CLI" && ! -x bin/lark-cli ]] && ! command -v lark-cli >/dev/null; then
  stop "没找到 lark-cli，请先在终端运行：npm install -g @larksuite/cli"
fi

# 让 Node 的 fetch 走系统里设置的 HTTP(S)_PROXY（查行情用；飞书本身直连）
export NODE_USE_ENV_PROXY=1
node server.mjs
