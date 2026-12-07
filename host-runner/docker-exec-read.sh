#!/bin/sh
# Host-side allowlist for `docker exec` from the container.
#
# Only the two containers of our stack and read-only commands are accepted.
# There is no shell here: argv is passed straight to docker exec, so a
# metacharacter in an argument cannot escape into the host shell.
set -eu

container=${1:-}
shift || true

case "$container" in
  acp-agenter-acp-ui|koda-proxy) ;;
  *) echo "docker-exec-read: container '$container' is not allowed" >&2; exit 2 ;;
esac

cmd=${1:-}
case "$cmd" in
  printenv|env|pwd|ls|cat|head|tail|grep|date|id|hostname|stat|find) ;;
  *) echo "docker-exec-read: command '$cmd' is not allowed" >&2; exit 2 ;;
esac

exec docker exec "$container" "$@"
