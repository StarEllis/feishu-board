#!/bin/bash
# 阿里云 DHCP 下发的两个 DNS 地址与 Tailscale 的防伪造网段重叠。
# 只把这台服务器发起的 DNS 查询的回包交还给已有 INPUT 规则处理。
set -euo pipefail
iptables -w 3 -S ts-input 2>/dev/null | grep -q -- '-s 100.64.0.0/10 ! -i tailscale0 -j DROP' || exit 0
for server in 100.100.2.136 100.100.2.138; do
  ip -4 route get "$server" | grep -q ' dev eth0 ' || continue
  for transport in udp tcp; do
    args=(-i eth0 -s "$server"/32 -p "$transport" --sport 53 -m conntrack --ctstate ESTABLISHED --ctdir REPLY -m comment --comment feishu-aliyun-dns-reply -j RETURN)
    iptables -w 3 -C ts-input "${args[@]}" 2>/dev/null || iptables -w 3 -I ts-input 1 "${args[@]}"
  done
done
