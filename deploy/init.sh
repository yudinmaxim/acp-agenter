#!/usr/bin/env bash
# Генерирует docker-compose.yml + .env для развёртывания acp-agenter с
# ACP-агентами в общем netns с вашим VPN-контейнером (gluetun).
#
# Использование:
#   ./deploy/init.sh [REPO_DIR] [OUT_DIR]
#
#   REPO_DIR — чекаут acp-agenter-max-exp (default: репозиторий этого скрипта)
#   OUT_DIR  — куда писать compose (default: ~/acp-agenter-vpn)
#
# Переменные окружения:
#   PORT=20130            порт, который опубликует ваш VPN-контейнер
#   AGENTS=codex-acp,opencode-acp,devin-cli
#   PROJECTS_DIR=$HOME/Projects   каталог проектов, видимый агентам
#
# Скрипт детектит каталоги агентов в $HOME и включает маунты только для
# существующих. Бинарники ищет в стандартных местах; если ваш CLI лежит
# elsewhere — добавьте его каталог в BIN_PATHS вручную в .env не выйдет,
# PATH собирается здесь: поправьте секцию volumes/PATH в результате.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${1:-$SCRIPT_DIR/..}" && pwd)"
OUT_DIR="$(mkdir -p "${2:-$HOME/acp-agenter-vpn}" && cd "${2:-$HOME/acp-agenter-vpn}" && pwd)"
PORT="${PORT:-20130}"
AGENTS="${AGENTS:-codex-acp,opencode-acp}"
PROJECTS_DIR="${PROJECTS_DIR:-$HOME/Projects}"
IMAGE="vpn-acp-agenter-acp-ui:latest"

[ -f "$REPO_DIR/Dockerfile" ] || { echo "error: $REPO_DIR/Dockerfile not found" >&2; exit 1; }
[ -d "$PROJECTS_DIR" ] || echo "warn: PROJECTS_DIR $PROJECTS_DIR does not exist — agents will see an empty dir" >&2

# --- mounts ---------------------------------------------------------------
# mount <host-path> <container-path> [ro] — добавляет строку volume,
# только если host-путь существует.
volumes=()
mount() {
  local src="$1" dst="$2" mode="${3:-rw}"
  [ -e "$src" ] || return 0
  if [ "$mode" = "ro" ]; then
    volumes+=("      - $src:$dst:ro")
  else
    volumes+=("      - $src:$dst")
  fi
}

has_agent() { [[ ",$AGENTS," == *",$1,"* ]]; }

# Базовое
volumes+=("      - acp-agenter-acp-data:/app/data")
mount "$PROJECTS_DIR" "$PROJECTS_DIR"

# codex
if has_agent codex-acp; then
  mount "$HOME/.codex" /home/node/.codex
  mount "$HOME/.cache/codex-runtimes" "$HOME/.cache/codex-runtimes" ro
fi

# opencode
if has_agent opencode-acp; then
  mount "$HOME/.config/opencode" /home/node/.config/opencode
  mount "$HOME/.local/share/opencode" /home/node/.local/share/opencode
  mount "$HOME/.local/state/opencode" /home/node/.local/state/opencode
  mount "$HOME/.cache/opencode" /home/node/.cache/opencode
fi

# devin-cli: state отделён от хостового devin (своя sessions.db),
# credentials и бинарь монтируются из ~/.local/share/devin.
DEVIN_STATE="$OUT_DIR/devin-state"
if has_agent devin-cli; then
  if [ -f "$HOME/.local/share/devin/credentials.toml" ]; then
    mkdir -p "$DEVIN_STATE"
    mount "$DEVIN_STATE" /home/node/.local/share/devin
    mount "$HOME/.local/share/devin/credentials.toml" /home/node/.local/share/devin/credentials.toml
    mount "$HOME/.local/share/devin/cli/_versions" /home/node/.local/share/devin/cli/_versions ro
    mount "$HOME/.config/devin" /home/node/.config/devin
    echo "devin-cli: state dir -> $DEVIN_STATE"
  else
    echo "warn: devin-cli в AGENTS, но $HOME/.local/share/devin/credentials.toml не найден — маунты devin пропущены" >&2
  fi
fi

# Бинари хоста: монтируем по ТОМУ ЖЕ пути, что на хосте (ro), и добавляем
# в PATH — так CLI, установленные через npm -g/nvm, видны внутри контейнера.
# nvm монтируем ЦЕЛИКОМ: bin/* — симлинки на ../lib/node_modules, без lib
# глобально установленные CLI не запустятся.
bin_paths=()
mount "$HOME/.local/bin" "$HOME/.local/bin" ro
mount "$HOME/.opencode/bin" "$HOME/.opencode/bin" ro
[ -d "$HOME/.nvm" ] && mount "$HOME/.nvm" "$HOME/.nvm" ro
for d in "$HOME/.local/bin" "$HOME/.opencode/bin" "$HOME/.nvm/versions/node"/*/bin; do
  [ -d "$d" ] && bin_paths+=("$d")
done
BIN_PATHS="$(IFS=:; echo "${bin_paths[*]:-/nonexistent}")"

# --- ACP_MODEL_ALLOW -------------------------------------------------------
# По умолчанию разрешаем все модели каждого включённого агента.
# opencode-acp — особый случай: child-id вида "opencode/<model>", поэтому
# qualified id = "opencode-acp/opencode/<model>" (как в проде).
allow=""
for a in ${AGENTS//,/ }; do
  [ -n "$allow" ] && allow+=","
  if [ "$a" = "opencode-acp" ]; then
    allow+="opencode-acp/opencode/*"
  else
    allow+="$a/*"
  fi
done

# --- .env ------------------------------------------------------------------
PASSWORD="$(head -c 24 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 20)"
cat > "$OUT_DIR/.env" <<EOF
# Сгенерировано deploy/init.sh — не коммитьте.
INITIAL_PASSWORD=$PASSWORD
PORT=$PORT
ACP_PROVIDERS=$AGENTS
ACP_MODEL_ALLOW=$allow
EOF
chmod 600 "$OUT_DIR/.env"

# --- verdaccio / npm registry ---------------------------------------------
# Сборка образа идёт через локальный verdaccio (кэш npm-пакетов на хосте).
# Если он не отвечает — пробуем поднять сами.
# Адрес можно переопределить: VERDACCIO_URL=http://IP:4873/prefix ./deploy/init.sh
VERDACCIO_URL="${VERDACCIO_URL:-http://127.0.0.1:4873}"
ensure_verdaccio() {
  curl -sf --max-time 3 "${VERDACCIO_URL}/-/ping" >/dev/null 2>&1 && return 0

  local cfg=""
  for c in \
    "$HOME/.config/verdaccio/config.yaml" \
    "$HOME/.config/verdaccio/config.yml" \
    /etc/verdaccio/config.yaml \
    /etc/verdaccio/config.yml; do
    [ -f "$c" ] && cfg="$c" && break
  done

  if command -v verdaccio >/dev/null 2>&1 && [ -n "$cfg" ]; then
    echo "verdaccio не отвечает — запускаю (config: $cfg)"
    nohup verdaccio --config "$cfg" >/tmp/verdaccio.log 2>&1 &
    local i
    for i in $(seq 1 30); do
      sleep 1
      curl -sf --max-time 2 "${VERDACCIO_URL}/-/ping" >/dev/null 2>&1 && return 0
    done
    echo "warn: verdaccio не поднялся за 30с (лог: /tmp/verdaccio.log)" >&2
  else
    echo "warn: verdaccio не запущен; бинарь или конфиг не найдены" >&2
  fi
  return 1
}

# Build-шаг npm ci в Dockerfile идёт через обычный bridge docker0, поэтому
# verdaccio нужно достать по адресу, видимому из build-контейнера. Если он
# слушает только loopback — поднимаем TCP-форвардер <docker0-ip>:<port> ->
# 127.0.0.1:<port> (verdaccio сам не перебиндиваем).
DOCKER_GW=$(ip -4 addr show docker0 2>/dev/null | awk '/inet /{print $2}' | cut -d/ -f1)
[ -n "$DOCKER_GW" ] || DOCKER_GW=172.17.0.1

VSCH="${VERDACCIO_URL%%://*}"
VREST="${VERDACCIO_URL#*://}"
VHOSTPORT="${VREST%%/*}"
case "$VREST" in */*) VPATH="/${VREST#*/}" ;; *) VPATH="" ;; esac
VPORT="${VHOSTPORT##*:}"
[ "$VPORT" != "$VHOSTPORT" ] || VPORT=4873
BUILD_REGISTRY="${VSCH}://${DOCKER_GW}:${VPORT}${VPATH}"

ensure_registry_forward() {
  curl -sf --max-time 3 "${BUILD_REGISTRY}/-/ping" >/dev/null 2>&1 && return 0

  if command -v socat >/dev/null 2>&1; then
    nohup socat "TCP-LISTEN:${VPORT},bind=${DOCKER_GW},fork,reuseaddr" \
      "TCP:127.0.0.1:${VPORT}" >/tmp/registry-forward.log 2>&1 &
  elif command -v python3 >/dev/null 2>&1; then
    cat > /tmp/registry-forward.py <<PY
import socket, threading
def pipe(a, b):
    try:
        while True:
            d = a.recv(65536)
            if not d:
                break
            b.sendall(d)
    except OSError:
        pass
    finally:
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("${DOCKER_GW}", ${VPORT}))
srv.listen(64)
while True:
    c, _ = srv.accept()
    u = socket.create_connection(("127.0.0.1", ${VPORT}))
    threading.Thread(target=pipe, args=(c, u), daemon=True).start()
    threading.Thread(target=pipe, args=(u, c), daemon=True).start()
PY
    nohup python3 /tmp/registry-forward.py >/tmp/registry-forward.log 2>&1 &
  else
    echo "warn: нет socat/python3 для форвардера ${DOCKER_GW}:${VPORT}" >&2
    return 1
  fi

  local i
  for i in $(seq 1 10); do
    sleep 1
    curl -sf --max-time 2 "${BUILD_REGISTRY}/-/ping" >/dev/null 2>&1 && return 0
  done
  echo "warn: форвардер ${DOCKER_GW}:${VPORT} не отвечает (лог: /tmp/registry-forward.log)" >&2
  return 1
}

NPM_REGISTRY_ARG="https://registry.npmjs.org/"
if ensure_verdaccio; then
  if ensure_registry_forward; then
    NPM_REGISTRY_ARG="$BUILD_REGISTRY"
    echo "npm registry для сборки: $NPM_REGISTRY_ARG (verdaccio через $DOCKER_GW)"
  else
    echo "warn: build-контейнер не достанет verdaccio — npm пойдёт на registry.npmjs.org" >&2
  fi
fi

# --- docker-compose.yml ----------------------------------------------------
cat > "$OUT_DIR/docker-compose.yml" <<EOF
# Сгенерировано deploy/init.sh ($(date -u +%Y-%m-%dT%H:%M:%SZ)).
# VPN-сервис (gluetun) сюда НЕ входит — добавьте свой файлом:
#   docker compose -f docker-compose.yml -f /path/to/vpn.yml up -d
services:
  acp-agenter-acp-ui:
    build:
      context: $REPO_DIR
      dockerfile: $REPO_DIR/Dockerfile
      args:
        NODE_IMAGE: node:22-bookworm-slim
        NPM_REGISTRY: $NPM_REGISTRY_ARG
        APP_VERSION: vpn-agents
    image: $IMAGE
    container_name: acp-agenter-acp-ui
    security_opt:
      - seccomp=unconfined
    network_mode: "service:gluetun"
    depends_on:
      - gluetun
    ports: !reset []
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "20m"
        max-file: "3"
    env_file: .env
    environment:
      NODE_ENV: production
      HOSTNAME: "0.0.0.0"
      DATA_DIR: /app/data
      HOME: /home/node
      NODE_OPTIONS: "--experimental-loader /app/alias-loader.mjs"
      PATH: /app/data/npm-global/bin:/usr/local/bin:/usr/bin:/bin:$BIN_PATHS
      PYTHONUSERBASE: /app/data/pylocal
      PIP_USER: "1"
      PIP_BREAK_SYSTEM_PACKAGES: "1"
      NPM_CONFIG_PREFIX: /app/data/npm-global
      ACPAGENTER_TRUSTED_PEERS: "172.20.0.1"
      GIT_CONFIG_COUNT: "1"
      GIT_CONFIG_KEY_0: safe.directory
      GIT_CONFIG_VALUE_0: "*"
    volumes:
$(printf '%s\n' "${volumes[@]}")

volumes:
  acp-agenter-acp-data:
    name: acp-agenter-acp-data
EOF

cat <<EOF

Готово:
  $OUT_DIR/docker-compose.yml
  $OUT_DIR/.env            (пароль дашборда внутри, chmod 600)

Дальше:
  1. Добавьте свой VPN-сервис (gluetun) отдельным compose-файлом — он должен
     называться сервисом \`gluetun\` и публиковать порт $PORT на 127.0.0.1.
  2. docker compose -f $OUT_DIR/docker-compose.yml -f /path/to/vpn.yml build
  3. docker compose -f $OUT_DIR/docker-compose.yml -f /path/to/vpn.yml up -d

Dashboard: http://127.0.0.1:$PORT/dashboard  (пароль — в .env)
EOF
