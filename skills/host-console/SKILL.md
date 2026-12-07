---
name: host-console
description: Use when a task needs a command on the host — Docker, Compose, host files, E2E stack, PHP/Playwright tests. Trigger on "хост", "команда на хосте", "host console", "hostrunner", "docker", "докер", "e2e stack", "e2e-stack", "поднять e2e", "изолированный стек", "E2E API", or when `e2e_real` fails its preflight.
---

# Консоль хоста через hostrunner

Контейнер AcpAgenter живёт в сетевом namespace gluetun: у него **нет**
`docker.sock` и `docker`/`docker-compose` CLI. Все команды хоста идут только
через инструменты hostrunner (`hostrunner_run` → `hostrunner_status` /
`hostrunner_tail`). Прямой `docker` из контейнера недоступен — не пытайся.

## Пул инструментов

| Инструмент | Что делает |
| --- | --- |
| `docker_ps` | список контейнеров хоста (имена, статус, порты) |
| `docker_inspect` | `docker inspect <name-or-id>` |
| `docker_logs` | последние 200 строк лога контейнера |
| `docker_compose_ps` | статус VPN-стека (`docker-compose -p vpn … ps`) |
| `docker_compose_build` | `docker-compose … build <service>` |
| `docker_compose_up` | `docker-compose … up -d <service>` |
| `docker_compose_restart` | `docker-compose … restart <service>` |
| `docker_exec_read` | read-only команды внутри `acp-agenter-acp-ui` / `koda-proxy` |
| `docker_artisan_core` | allowlisted Artisan внутри сервиса `core` dev-стека science-to-regions: `--version`, `migrate`, `migrate:status`, `db:seed`, `route:list`, `about` |
| `e2e_stack_up` | поднять изолированный E2E-стек science-to-regions |
| `e2e_real` | реальные E2E-тесты (Playwright) на хосте |
| `php_test` / `php_lint` / `phpstan` / `composer_test` | PHP-инструменты хоста |
| `e2e_playwright` / `e2e_playwright_ui` | Playwright на хосте (Xvfb при необходимости) |

Compose-инструменты используют фиксированный набор `-f`-файлов из
`/home/maxim/vpn` и оверлеев репозитория; аргумент — только имя сервиса.

## Как вызывать

```json
{"tool":"docker_ps","cwd":"/home/maxim/Projects","waitMs":0}
{"tool":"docker_artisan_core","cwd":"/home/maxim/Projects","args":["db:seed","--class=AdminSeeder","--force"],"waitMs":0}
```

`docker_compose_exec` как отдельного инструмента **нет**: произвольный exec —
это выполнение кода в контейнере, поэтому для Laravel открыт только узкий
`docker_artisan_core`. Для E2E-стека сиды ставит `e2e_stack_up`.

Долгие задачи (`docker_compose_build`, `e2e_stack_up`, `e2e_real`) запускай с
`waitMs: 0`, затем опрашивай `hostrunner_status` и читай `hostrunner_tail`.
`cwd` должен быть внутри `allowedRoots` (по умолчанию `/home/maxim/Projects`).

## Правила

- Не запускай `docker`/`docker-compose` из контейнера — их там нет.
- Не обходи whitelist: произвольный `docker run`, монтирование хоста и запись
  в контейнеры через пул недоступны осознанно. `docker_exec_read` — только
  чтение (`printenv`, `ls`, `cat`, `grep`, `head`, `tail`, `stat`, `find`).
- Переменные окружения демона задаются в `~/.aag-host-runner/tools.json`, не в
  argv. После изменения whitelist перезапусти демона или внеси инструмент
  через админку.
- Не меняй `scripts/e2e-stack.sh` и `docker-compose.e2e.yml` без явной просьбы:
  они сбрасывают E2E-БД и копируют структуру из dev-БД.

## Изолированный E2E-стек science-to-regions

Контейнеры `db-e2e`, `core-e2e`, `nginx-core-e2e`, `account-e2e`, `admin-e2e`
живут на хосте и доступны по шлюзу `172.20.0.1`:

- API: `http://172.20.0.1:24171/api`
- Account SPA: `http://172.20.0.1:24173`
- Admin SPA: `http://172.20.0.1:24174`
- E2E PostgreSQL: `172.20.0.1:25432`

Подъём: `{"tool":"e2e_stack_up","cwd":"/home/maxim/Projects/MIPT/science-to-regions","waitMs":0}`,
затем `e2e_real`. `e2e_stack_up` ≈15 минут, `e2e_real` ≈30 минут.

Диагностика «E2E API не отвечает»:

1. Проверь эндпоинты из контейнера (`/up`, `/api/init`, SPA) — если они
   недоступны, `e2e_real` упадёт на префлайте.
2. Если все недоступны — стек не поднят: `e2e_stack_up`.
3. `docker compose or docker-compose is required` → нет `docker` в PATH демона;
   проверь `./host-runner/hostrunner-ctl status` и перезапуск демона.
4. `Source DB container 'science_regions_db' is not running` → подними dev-БД
   или задай `E2E_SOURCE_DB_CONTAINER`.
5. `Missing .env.e2e.local` → скопируй `.env.e2e.example`.
6. `image science-to-region-core:latest` не найден → пересобери образ в dev-стеке.

Быстрая проверка после подъёма: `/up` → 200, `/api/init` → 200, оба SPA → 200.
