# 飞书群看板

在浏览器里多列盯飞书群：用你本人的飞书账号**只读**消息（经官方 `lark-cli`），不进群、不发消息。

## macOS

1. 装 [Node.js](https://nodejs.org) 20 以上版本。
2. 装 lark-cli：`npm install -g @larksuite/cli`
3. 下载本项目，在项目目录中执行 `npm ci --ignore-scripts` 安装 Web Push 依赖，然后双击 `start.command`。
4. 浏览器打开页面后点「授权飞书」。

如果是下载的 zip，macOS 可能拦截双击，可在终端运行 `zsh start.command`。下面的 `.vbs` / `.ps1` / `.bat` 只用于 Windows。

### 可选的 macOS 后台服务

安装了 `~/Library/LaunchAgents/local.feishu-board.plist` 的 Mac 会在用户登录后自动运行看板，关闭浏览器不会停止同步。双击 `start.command` 可打开已经运行的看板。服务通过 `caffeinate -i` 阻止空闲睡眠，显示器可正常熄屏。手动睡眠、关机或退出 macOS 账号会中断访问。

手机需要连接 Tailscale。服务只在本机和 `data/mobile.json` 配置的私网地址监听，私网入口限制为指定设备。网卡恢复后会在 10 秒内重试。飞书授权过期时，请在 Mac 上打开 <http://127.0.0.1:5178/> 重新授权。

运行目录是 `~/Library/Application Support/FeishuBoard`，项目的 `data` 链接到该目录的同一份数据。日志在 `~/Library/Logs/FeishuBoard/server.log`。在本项目根目录修改源码后，可用以下命令更新已安装的服务，保留配置和数据。

```sh
runtime="$HOME/Library/Application Support/FeishuBoard"
test -x "$runtime/bin/node" &&
  "$runtime/bin/node" --check server.mjs &&
  cp server.mjs package.json package-lock.json "$runtime/" &&
  npm ci --ignore-scripts --prefix "$runtime" &&
  cp -R lib public "$runtime/" &&
  launchctl kill SIGTERM "gui/$(id -u)/local.feishu-board"
```

## 可选的熬鹰看板

默认只显示群看板。要启用熬鹰持仓、实盘和提醒，在服务目录下创建 `data/board.json`，填写自己有权访问的飞书群 ID。授权后可在本机管理页的 `/api/chats` 中按群名查找对应的 `id`。重启看板后生效。也可以用环境变量 `FEISHU_BOARD_EAGLE_CHAT` 指定群 ID，优先于文件配置。

```json
{
  "eagleChatId": "替换为自己的飞书群 ID",
  "pushEnabled": true
}
```

如果同时运行多份看板，只在负责发送通知的实例保留 `"pushEnabled": true`。其他实例设为 `false` 后重启，将停用桌面通知与手机推送并清空待重试队列，看板内提醒和群同步仍保留。未配置此开关时默认开启，需要另外订阅才能收到手机推送。请勿把 `data/`、群 ID 或日志上传到仓库。

### 熬鹰持仓

打开「熬鹰持仓」时，手机或电脑会直接向币安订阅 USDT 永续合约标记价，正常每秒更新。看板按飞书最新报告中的方向、持仓量和开仓均价估算浮动盈亏。请分别查看行情时间和报告时间，仓位变化要等飞书发来新报告才会显示。

若行情中断，看板会尝试从币安公开 HTTP 接口获取报价。报价过期后，相应价格和浮动盈亏显示为「—」。只要有一个仓位缺少有效报价，总浮动盈亏也显示为「—」。「熬鹰实盘」中的历史记录保留原价。

### 熬鹰提醒

「群看板」顶部的铃铛与「熬鹰实盘」的「提醒」打开同一面板，电脑也可以从「熬鹰持仓」进入。「全部标为已读」在群看板的筛选栏里。默认提醒开仓、减仓、平仓，可选加仓和调杠杆。使用同一看板的设备共享提醒类型，锁屏推送按设备和网址分别订阅。只处理启用之后的新信号，过滤重复、持仓快照和超过 5 分钟的信号。网络或飞书中断时可能延迟或漏报。最近 30 条提醒保存在运行看板的机器上。

iPhone 请先连接 Tailscale，用 Safari 打开「提醒」面板中的 HTTPS 地址，选择「分享」→「添加到主屏幕」，从主屏幕图标打开并允许通知。选择「发送测试推送」检查通知中心。如果需要取消，在同一面板选择「关闭本机推送」。

仅为 `data/mobile.json` 中的 `httpsHost` 申请 Tailscale 证书，监听同一私网地址的 8443 端口。服务会在证书临近到期时自动申请续期。订阅地址和推送密钥存放在 `data/eagle-alerts.json`，TLS 私钥保存在 `data/https/`。不要将这些文件发给其他人或提交到版本库。用 `node --test test/alerts.test.mjs` 运行离线测试。

从 Mac 迁移到 [VPS](deploy/linux/README.md) 后，用云端地址重新添加主屏幕图标并开启推送。先确认新图标能收到测试通知，再关闭旧看板的推送，以免漏收或重复提醒。

## Windows

首次运行请在项目目录中执行 `npm ci --ignore-scripts`，然后双击 `启动看板.vbs`。右下角会出现看板图标，双击图标打开页面，右键可「查看运行日志 / 重启服务 / 退出」。日志写在 `data\server.log`。重复双击只会打开页面，不会再起一份。

开机自启：`shell:startup` 文件夹里有「飞书群看板」快捷方式（带 `/silent`，开机只在托盘里跑、不弹浏览器）。不想自启就删掉那个快捷方式。

想看实时输出时用 `start.bat`（黑窗口，关窗口即停止），或：

```bash
node server.mjs
```

会自动打开 http://127.0.0.1:5178 。第一次需要点「授权飞书」，在弹出的飞书页面同意只读权限。

需要 Node 20+ 和 lark-cli（仓库里不带）：把 `lark-cli.exe` 放到 `bin/`，或装到 PATH，或用环境变量 `FEISHU_BOARD_LARK_CLI` 指定路径。

## 用法

- 左侧勾选群 → 上板成为一列；没勾的群每 90 秒扫一次，只抽合约地址进「地址雷达」。
- 顶部搜索框：输入时过滤看板上已加载的消息；按回车（或点「搜全部群」）用飞书搜索所有群，包括没上板的群和历史消息；点某条结果可以看它前后各 20 条消息。需要应用开通 `search:message` 权限；提示没权限就重新授权一次。
- 拖列标题换位置，拖列右边缘改宽度（双击恢复 300px），可折叠成窄条。
- 关键词命中会高亮；开「桌面提醒」后，命中关键词或 @我 的新消息会弹系统通知。
- 点地址卡的「详情」看行情、首喊价位、喊单人和各群原消息。
- 实盘播报：发「XX当前全部持仓」和「XX交易信号」的群会自动出现在顶部播报条：左边是当前持仓（浮盈每 30 秒按 Binance 标记价实时计算，备用 Bybit），右边滚动开仓 / 加仓 / 减仓 / 调杠杆 / 平仓记录（可滚轮或拖动回看），点任一条看这笔交易的浮盈曲线。第一次认出这种群时会往回翻 2000 条补齐记录。

## 数据

- 行情：DexScreener（市值/流动性/成交）、GeckoTerminal（K 线）。需要代理时，`start.bat` 已设 `NODE_USE_ENV_PROXY=1`，会用系统的 `HTTPS_PROXY`。
- `data/state.json`：看板上的群、见过的地址和首喊价位。`data/images/`：消息图片缓存。
- 列宽、折叠、关键词、已读位置存在浏览器 localStorage。
