#!/usr/bin/env bash
# Whitelisted hostrunner tool: systemd --user control for the host daemon.
#
# The daemon cannot restart or stop *itself* synchronously — the job thread
# would die before publishing its result. stop/restart are therefore scheduled
# through a transient systemd timer a couple of seconds out, so the job can
# finish and write <id>.json first. `start` is immediate but only useful when
# the daemon is already alive-but-misconfigured; a fully stopped daemon cannot
# process this job at all (nothing watches `in/` then).
set -euo pipefail

UNIT="${HOSTRUNNER_SYSTEMD_UNIT:-aag-host-runner.service}"
action="${1:-status}"

case "$action" in
  status|is-active)
    systemctl --user is-active "$UNIT" || true
    systemctl --user show "$UNIT" \
      -p ActiveState -p SubState -p MainPID -p ExecMainStartTimestamp \
      --value | paste -sd' ' -
    ;;
  start)
    systemctl --user start "$UNIT"
    ;;
  stop|restart)
    # Unique unit name per call so repeated clicks do not collide.
    stamp="$(date +%s)-$$"
    systemd-run --user --on-active=2 --unit="aag-hr-${action}-${stamp}" \
      systemctl --user "$action" "$UNIT"
    echo "scheduled '$action' of $UNIT in ~2s"
    ;;
  *)
    echo "usage: daemon-ctl.sh {status|is-active|start|stop|restart}" >&2
    exit 2
    ;;
esac
