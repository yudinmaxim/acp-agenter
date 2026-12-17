---
name: host-console
description: Use when a task needs a command on the host — Docker, Compose, Godot, host files, E2E stack, PHP/Playwright tests. Trigger on "хост", "команда на хосте", "host console", "hostrunner", "docker", "докер", "godot", "годот", "gdscript", "project.godot", "e2e stack", "e2e-stack", "поднять e2e", "изолированный стек", "E2E API", or when `e2e_real` fails its preflight.
---

# Консоль хоста через hostrunner

`host-console` не подключается автоматически: выбери его в одном из слотов
скиллов ACP-сессии (или включи baseline в деплое через `DEFAULT_SKILL_IDS`),
когда задаче нужны команды хоста.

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
| `godot_version` | версия Godot на хосте (`godot --version`) |
| `godot_check` | разбор GDScript без запуска (`--headless --check-only --script res://…gd`) |
| `godot_import` | импорт ассетов и обновление `.godot/` (`--headless --import`) |
| `godot_run` | headless-прогон проекта N кадров (`--headless --quit-after N`) |
| `godot_export` | экспорт по пресету (`--headless --export-release <preset> <path>`) |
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

## Godot на хосте

В контейнере Godot нет — редактор и шаблоны экспорта стоят на хосте
(сейчас `~/Programs/Godot/Godot_v4.6-stable_linux.x86_64`). Для любого
Godot-проекта задавай `cwd` = каталог с `project.godot` и вызывай `godot_*`
через `hostrunner_run`:

```json
{"tool":"godot_version","cwd":"/home/maxim/Projects/GodotGames/ferst-game","waitMs":0}
{"tool":"godot_check","cwd":"/home/maxim/Projects/GodotGames/ferst-game","args":["res://scripts/player.gd"],"waitMs":0}
{"tool":"godot_import","cwd":"/home/maxim/Projects/GodotGames/ferst-game","waitMs":0}
{"tool":"godot_run","cwd":"/home/maxim/Projects/GodotGames/ferst-game","args":["300"],"waitMs":0}
{"tool":"godot_export","cwd":"/home/maxim/Projects/GodotGames/ferst-game","args":["Linux/X11","build/game.x86_64"],"waitMs":0}
```

- Все команды идут с `--headless`: окно редактора не открывается, вывод и
  ошибки — в логе задания (`hostrunner_tail`); ненулевой `exitCode` = ошибка
  парсинга или рантайма.
- `godot_check`: скрипт задаётся только как `res://…gd` внутри проекта;
  `Parse Error` в `stderrTail` и `failed` = синтаксическая ошибка.
- `godot_run`: аргумент — число кадров (1..100000, по умолчанию 120); удобно
  для смоук-теста запуска сцены (`print` из `_ready` виден в логе).
- `godot_import`: обновляет `.godot/` и импорт ассетов; запускай после
  добавления/переименования ресурсов.
- `godot_export`: пресет должен существовать в `export_presets.cfg`, путь
  вывода — относительный, внутри проекта, каталог уже создан; на хосте должны
  быть установлены export templates.
- Если Godot не найден, укажи абсолютный путь к бинарнику в дашборде:
  Host Runner → «Godot на хосте» → «Бинарник Godot (GODOT_BIN)» (или задай
  `GODOT_BIN` в `envAllowlist` / `~/.aag-host-runner/tools.json`); проверить —
  `godot_version` или `host_preflight`.

## Правила

- Не запускай `docker`/`docker-compose`/`godot` из контейнера — их там нет.
  Godot — только через `godot_*` hostrunner.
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
