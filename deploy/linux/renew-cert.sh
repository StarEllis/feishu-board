#!/bin/bash
set -euo pipefail
umask 077
host=$(cat /etc/feishu-board/https-host)
[[ "$host" =~ ^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$ ]] || exit 1
cd /etc/feishu-board/tls
if [[ -s board.key && -s board.crt ]] && openssl x509 -checkend 1209600 -in board.crt -noout >/dev/null &&
  openssl x509 -noout -checkhost "$host" -in board.crt | grep -q 'does match' &&
  cmp -s <(openssl x509 -in board.crt -pubkey -noout) <(openssl pkey -in board.key -pubout); then
  exit 0
fi
tmp=$(mktemp -d .issue.XXXXXX)
cleanup() {
  for file in "$tmp/board.crt" "$tmp/board.key"; do
    if [[ -f "$file" ]]; then unlink "$file"; fi
  done
  rmdir "$tmp"
}
trap cleanup EXIT
/usr/bin/tailscale cert --min-validity=336h --cert-file="$tmp/board.crt" --key-file="$tmp/board.key" "$host"
openssl x509 -checkend 0 -in "$tmp/board.crt" -noout
openssl x509 -noout -checkhost "$host" -in "$tmp/board.crt" | grep -q 'does match'
cmp <(openssl x509 -in "$tmp/board.crt" -pubkey -noout) <(openssl pkey -in "$tmp/board.key" -pubout)
chown root:feishu-board "$tmp"/board.{crt,key}
chmod 0640 "$tmp"/board.{crt,key}
mv "$tmp/board.key" board.key
mv "$tmp/board.crt" board.crt
