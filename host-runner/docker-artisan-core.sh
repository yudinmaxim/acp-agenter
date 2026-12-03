#!/bin/sh
# Host-side allowlist for Laravel Artisan inside the science-to-regions dev stack.
#
# `docker compose exec` is arbitrary code execution, so this wrapper exposes
# only the commands an agent legitimately needs to inspect and seed `core`.
# No shell is involved: argv goes straight to docker-compose.
set -eu

COMPOSE_FILE=/home/maxim/Projects/MIPT/science-to-regions/docker-compose.yml
SERVICE=core

cmd=${1:-}
case "$cmd" in
  --version|migrate|migrate:status|db:seed|route:list|about) ;;
  *) echo "docker-artisan-core: command '$cmd' is not allowed" >&2; exit 2 ;;
esac

for arg in "$@"; do
  case "$arg" in
    *[!A-Za-z0-9_:./=@-]*)
      echo "docker-artisan-core: invalid argument '$arg'" >&2
      exit 2
      ;;
  esac
done

exec docker-compose -f "$COMPOSE_FILE" exec -T "$SERVICE" php artisan "$@"
