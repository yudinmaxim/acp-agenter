#!/usr/bin/env bash
# Whitelisted hostrunner tool: VPN channel status/switch for the ~/vpn stack.
#
# `status` is read-only. `gluetun` and `singbox` delegate to the operator's
# own enable-*.sh scripts — switching recreates the VPN containers (and the
# acp-agenter container shares their network namespace), so the caller should
# expect the dashboard request that triggered the switch to drop. The job
# itself keeps running on the host and its result lands in `out/` normally.
set -euo pipefail

VPN_DIR="${HOSTRUNNER_VPN_DIR:-/home/maxim/vpn}"
action="${1:-status}"

case "$action" in
  status)
    found=0
    for name in gluetun singbox; do
      if docker container inspect "$name" >/dev/null 2>&1; then
        state="$(docker inspect -f '{{.State.Status}}' "$name" 2>/dev/null || echo unknown)"
        echo "$name: $state"
        found=1
      fi
    done
    [ "$found" -eq 1 ] || echo "no vpn container (gluetun/singbox) found"
    ;;
  gluetun)
    exec "$VPN_DIR/enable-vpn.sh"
    ;;
  singbox)
    exec "$VPN_DIR/enable-hiddify.sh"
    ;;
  *)
    echo "usage: vpn-switch.sh {status|gluetun|singbox}" >&2
    exit 2
    ;;
esac
