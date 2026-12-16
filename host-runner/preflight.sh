#!/usr/bin/env bash
# Whitelisted hostrunner tool: host preflight for the onboarding wizard.
#
# Prints one JSON object describing the tools the host-runner ecosystem needs.
# Read-only: every probe is a --version/which-style check, nothing is installed
# or mutated. Missing tools report ok:false with a hint, never abort the run.
set -uo pipefail

# The daemon runs this probe with a filtered env (no XDG_RUNTIME_DIR), which
# made `systemctl --user` report "unknown" even while the unit is active.
if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
fi
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "${XDG_RUNTIME_DIR:-/nonexistent}/bus" ]; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
fi

probe() {
  # probe <key> <command...>
  local key="$1"; shift
  local out
  if out="$("$@" 2>&1 | head -n 1)"; then
    printf '"%s":{"ok":true,"version":%s},' "$key" "$(json_str "$out")"
  else
    printf '"%s":{"ok":false,"version":null,"error":%s},' "$key" "$(json_str "$out")"
  fi
}

have() { command -v "$1" >/dev/null 2>&1; }

json_str() {
  # minimal JSON string escaping: first line only, capped length
  local s
  s="$(printf '%s' "$1" | head -n1 | tr -d '\r\n' | head -c 200 | \
    sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  printf '"%s"' "$s"
}

checks=""
add() { checks="${checks}${checks:+,}$1"; }

if have node; then
  add "$(probe node node --version | sed 's/,$//')"
else
  add '"node":{"ok":false,"version":null,"hint":"install Node.js >= 18 on the host"}'
fi
if have python3; then
  add "$(probe python3 python3 --version | sed 's/,$//')"
else
  add '"python3":{"ok":false,"version":null,"hint":"install python3 (host-runner daemon needs it)"}'
fi
if have docker; then
  add "$(probe docker docker --version | sed 's/,$//')"
else
  add '"docker":{"ok":false,"version":null,"hint":"install Docker on the host"}'
fi
if have docker-compose || have docker; then
  if docker compose version >/dev/null 2>&1; then
    add "$(probe docker_compose docker compose version | sed 's/,$//')"
  elif have docker-compose; then
    add "$(probe docker_compose docker-compose --version | sed 's/,$//')"
  else
    add '"docker_compose":{"ok":false,"version":null,"hint":"need docker compose plugin or docker-compose v1"}'
fi
else
  add '"docker_compose":{"ok":false,"version":null,"hint":"need docker compose plugin or docker-compose v1"}'
fi

# Godot lives on the host (the container image has no editor), so the same
# wrapper the godot_* hostrunner tools use is the authoritative probe.
godot_cli="$(dirname "$0")/godot-cli.sh"
if [ -x "$godot_cli" ]; then
  add "$(probe godot "$godot_cli" version | sed 's/,$//')"
else
  add '"godot":{"ok":false,"version":null,"hint":"host-runner/godot-cli.sh is missing"}'
fi

if have systemctl; then
  state="$(systemctl --user is-active aag-host-runner.service 2>/dev/null || echo unknown)"
  printf '{"checks":{%s},"systemdUser":{"ok":%s,"unit":"aag-host-runner.service","state":"%s"}}\n' \
    "${checks%,}" \
    "$([ "$state" = active ] && echo true || echo false)" \
    "$state"
else
  printf '{"checks":{%s},"systemdUser":{"ok":false,"unit":"aag-host-runner.service","state":"no-systemctl"}}\n' "${checks%,}"
fi
