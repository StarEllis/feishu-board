# Ubuntu 看板运维

服务名为 `feishu-board.service`，独立用户为 `feishu-board`。程序和 Linux 可执行文件在 `/opt/feishu-board`，运行数据与飞书 CLI 主目录在 `/var/lib/feishu-board`。项目内的 `data` 是指向该主目录下 `data` 的链接。不要用 Mac 的 bin 或整个 data 覆盖云端目录。

## 维护与授权

在 Mac 上双击同目录的「管理云端看板.command」，通过 SSH 转发管理页。脚本默认使用示例别名 `aliyun-vps`，可用环境变量 `FEISHU_BOARD_SSH_HOST` 指定自己的 SSH 主机别名。它只绑定 127.0.0.1:15178。若打开过其他管理隧道，先结束旧隧道。关闭管理窗口后，服务器继续运行。云端需从该管理页单独授权飞书。只读范围见 lib/lark.mjs 中的 SCOPES。

在 VPS 上查看运行状态和最近日志，可执行以下命令。日志可能包含群名，请勿直接转发。

```sh
sudo systemctl status feishu-board --no-pager
sudo journalctl -u feishu-board --since '10 minutes ago' --no-pager
sudo systemctl list-timers feishu-board-cert.timer
```

## 私网与证书

管理端口保持回环监听。手机入口依赖 VPS 加入 Tailscale，配置目标节点的私网地址、HTTPS 主机名及授权设备列表至 data/mobile.json。将同一主机名写入 root 管理的 /etc/feishu-board/https-host 后启用 feishu-board-cert.timer 并启动 feishu-board-cert.service。看板只读 /etc/feishu-board/tls 下的 board.crt 和 board.key。证书临期自动续签。无需在阿里云开启公网 15178、5178 或 8443 端口。

部分阿里云主机使用的 DNS 服务器处于 Tailscale 过滤的 100.64.0.0/10 地址段。仅当确认遇到此冲突且网卡、DNS 地址和规则相符时，才需要可选的 `feishu-board-dns.service`。它只允许 eth0 上已建立 DNS 查询的指定回包交回 INPUT 规则处理。定时器会在 Tailscale 重建规则后补回例外。

HTTPS 证书和 Tailscale 设备登录分别管理。设备需要重新认证时，先检查 `sudo tailscale status`，再按 Tailscale 的提示重新登录原有私网。无需重新创建飞书应用。

## 迁移与切换

initial-import.mjs 仅用于首次导入。先停目标看板，使用 SSH 将 Mac 导出结果直接通过管道传给目标端的 import，禁止把导出内容打印到屏幕、写进仓库或日志。它只迁移群选择、行情数据、熬鹰记录和提醒偏好，保留目标节点的新推送密钥。目标已有持仓或订阅时拒绝覆盖。

分别在两端设置 [data/board.json](../../README.md#可选的熬鹰看板)，迁移脚本不会复制该文件。完成飞书授权后检查目标群、最近同步时间和最新报告。用 iPhone 将云端 HTTPS 地址添加到主屏幕并订阅推送。测试成功后把 Mac 上的 `pushEnabled` 设为 `false` 并重启本地服务。回退时先关云端推送，再恢复 Mac 端订阅。
