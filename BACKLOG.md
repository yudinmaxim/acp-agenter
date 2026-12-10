# Backlog

## Онбординг в веб-интерфейсе (вместо мастера в CLI)

- Status: in progress (2026-12-09). Сделано: heartbeat `daemon.state.json`,
  `GET /api/host-runner/status`, `GET /api/host-runner/jobs`, `POST
  /api/host-runner/control` (фиксированные действия → whitelisted tools,
  мутации за паролем), hostrunner-инструменты `daemon_ctl`/`vpn_switch`/
  `host_preflight`, страница `/dashboard/onboarding` (Getting Started),
  postinstall-бутстрап демона в CLI (`cli/hooks/hostRunnerRuntime.js`,
  systemd-unit с `__AAG_HOST_RUNNER_DIR__`). Осталось: расширить страницу
  (headroom, ACP-агенты, docker-панель), автоподсказку о мастере при первом
  запуске, `set-password` через UI не предусмотрен (остаётся `host-runner setup`).
- Решение: **мастер живёт в дашборде, а не в терминале**. CLI остаётся тонким
  лаунчером.

### Поток пользователя

1. Установить пакет (`npm i -g acp-agenter`); `postinstall` готовит минимум
   хостовой части (host-runner daemon: `init` + systemd unit + enable), чтобы
   у дашборда уже был канал к хосту.
2. Запустить `acp-agenter` без аргументов: поднимается сервер, CLI сразу
   предлагает открыть веб-интерфейс (первый пункт меню; при первом запуске —
   подсказка про мастер).
3. В дашборде открывается страница онбординга: она объясняет, что и для чего
   можно настраивать, показывает чекапы и ведёт по шагам.

### Что делает страница онбординга

- **Обзор возможностей**: провайдеры API vs ACP-агенты, token saver, квоты,
  hostrunner, Docker-инструменты, скиллы, VPN-каналы — что включать и зачем.
- **Preflight**: node/python/docker/pip/systemd, доступ к хосту через hostrunner.
- **Hostrunner**: статус демона, whitelist, пароль для подписи правок; кнопки
  start/stop/restart через новый инструмент `daemon_ctl` с фиксированным argv.
- **VPN**: выбор канала (gluetun/singbox), состояние туннеля, переключение
  через `vpn_switch` (с предупреждением о даунтайме).
- **Headroom**: уже полностью в UI (`/api/headroom/*`) — установка extras,
  старт/стоп, URL, автостарт.
- **ACP-агенты**: Catalog sync, какие модели публиковать, per-agent proxy
  (в т.ч. `http://koda-proxy:8888` для Koda мимо VPN).
- **Docker/хостовые команды**: панель вызова `docker_*` инструментов через
  hostrunner (`docker_ps`, `docker_logs`, `docker_artisan_core`, …).
- **Финал**: ссылка на дашборд usage/ Request Logger и `RECOVERY.md`.

### Почему так

- Не надо дублировать enquirer-мастер в CLI и упаковывать `host-runner/`,
  `deploy/` и systemd unit в npm-пакет — unit генерируется один раз при
  `postinstall`, а не «на пятом шаге мастера».
- Все секреты остаются на хосте/в keychain; UI подписывает правки паролем
  дашборда, как уже делает `/api/host-runner/config`.
- Единственное, что остаётся вне UI, — сама установка пакета и системные
  зависимости; и то может автоматизироваться в `postinstall`.

### Зависимости

- New: `/api/host-runner/status`, hostrunner tools `daemon_ctl` и `vpn_switch`.
- Bootstrap в `cli/hooks/postinstall.js` (идемпотентно, без перетирания whitelist).
- Старый `acp-agenter host-runner setup` оставить как аварийный ручной путь.

## Управление демонами через админку

- Status: planned; реализуется вместе с онбордингом (см. выше) — отдельным
  проектом больше не является.
- Цель: в дашборде (`/dashboard/host-runner` или отдельная страница) показывать
  статус hostrunner-демона (running/stopped, PID, uptime) и кнопки
  start/stop/restart, а также статус прокси (koda-proxy) и E2E-стека.
- Реализация: демон пишет `out/daemon.state.json` (PID, startedAt, status);
  контейнер читает его из ro-маунта. Для start/stop — новый тип сообщения
  в очереди (`daemon.command.json`) или отдельный механизм (systemd D-Bus
  недоступен из контейнера, поэтому скорее всего через hostrunner-ctl
  обёртку или прямой вызов systemctl через hostrunner с новым инструментом).
- Зависимость: этап 1 npm-дистрибуции (CLI `host-runner setup`).

## ACP providers: полный переход и чистка «имитации провайдеров»

- Status: planned (2026-11-30).
- Цель: уйти от модели, где ACP-агенты и внешние API эмулируются как «провайдеры»
  AcpAgenter (списки моделей, квоты, capability-флаги, имитация OpenAI-совместимых
  эндпоинтов), и перейти к нативным ACP-провайдерам: агент запускается как
  ACP-процесс, общается по ACP, а AcpAgenter выступает только шлюзом/маршрутизатором
  сессий, а не притворяется провайдером.
- Почему: имитация создаёт дублирование логики (модельные каталоги, лимиты,
  ошибки, трансляция запросов), усложняет поддержку и маскирует реальные
  возможности агентов. Нативный ACP проще и честнее.
- Шаги:
  1. Инвентаризация: какие «провайдеры» в AcpAgenter на самом деле ACP-агенты
     (codex-acp, opencode-acp, koda-acp, cursor-acp, omp-acp, devin-cli) и какие
     — реальные API-провайдеры (OpenAI, Anthropic, Google, ...).
  2. Разделение в коде: ACP-провайдеры не должны проходить через `open-sse`
     provider-registry/capabilities/translator как обычные API. Выделить отдельный
     путь (ACP executor + session pool) без эмуляции моделей.
  3. Удалить имитацию: убрать фейковые model catalogs, quota tracking и
     capability-флаги для ACP-агентов; брать модели/возможности из ACP
     `session/new`/`initialize` (как уже делается для Koda).
  4. Унифицировать UX: в дашборде отдельная секция «ACP-агенты», отдельно от
     «Провайдеры API»; без смешивания.
  5. Миграция данных: существующие подключения ACP-агентов перенести в новый
     формат; старые записи пометить deprecated и убрать после переходного периода.
  6. Тесты: покрыть ACP-путь отдельно; не полагаться на provider-тесты.
  7. Документация: обновить README/FORK.md, описать, что AcpAgenter — шлюз для
     ACP-агентов + API-провайдеров, а не эмулятор.
- Риски: большой объём изменений, регрессии в маршрутизации; нужна поэтапная
  миграция с сохранением обратной совместимости на переходный период.
- Этическая заметка: форк MIT-лицензированного проекта. Сохранять copyright
  notice (decolua and contributors), не присваивать оригинальную работу себе,
  чётко маркировать форк и авторство, по возможности возвращать полезные
  исправления в апстрим через небольшие PR. Не использовать бренд/имя
  оригинала вводящим в заблуждение образом.

## Модульность провайдеров (без пересборки)

- Status: planned (2026-11-30).
- Цель: каждый провайдер (API или ACP-агент) должен добавляться как отдельный
  модуль без пересборки роутера: положил модуль в каталог, включил в конфиге —
  заработало.
- Идея: единый контракт провайдера-модуля:
  - манифест (`provider.json`): id, имя, тип (api/acp), capability, entrypoint;
  - entrypoint — JS-модуль, реализующий интерфейс (init, listModels, chat,
    healthCheck, ...);
  - загрузка через динамический `import()` из каталога модулей (например
    `modules/providers/<id>/`), а не хардкод в `open-sse/providers/registry`.
- Шаги:
  1. Выделить интерфейс провайдера (абстрактный класс/TS-интерфейс) и текущие
     провайдеры привести к нему.
  2. Сделать загрузчик модулей: сканирование каталога, валидация манифеста,
     динамический импорт, изоляция ошибок (один сломанный модуль не роняет роутер).
  3. Конфиг: список включённых модулей в настройках/БД, а не в коде.
  4. Управление через дашборд: установка/включение/отключение модулей без
     рестарта (или с горячей перезагрузкой registry).
  5. Для ACP-агентов — модуль = запуск ACP-процесса + session pool.
  6. Документация для авторов модулей + пример «hello provider».
- Польза: новые провайдеры/агенты добавляются без rebuild, форк остаётся
  расширяемым, меньше конфликтов при синхронизации с апстримом.

## Переименование собранного пакета

- Status: planned (2026-11-30).
- Цель: раз уж идём своим путём, собранный пакет/образ должны называться
  по-своему, а не `acp-agenter`/`acp-agenter-app`, чтобы не путать с оригиналом и
  избежать случайной перезаписи стоковой версией (`npm i -g acp-agenter`).
 - Выбранное имя: `AcpAgenter` (проверено: в сети/GitHub/npm не используется;
   «Agenter» существует только как отдельный Python-SDK, не конфликтует).
   Подзаголовок/описание: «Multiprovider Agent».
   UI-бренд можно оставить `9¾` или сменить на `AcpAgenter`.
- Что переименовать:
  - `package.json` `name` (сейчас `acp-agenter-app`);
  - Docker image/tag (`acp-agenter-acp-ui` и базовые имена);
  - CLI-пакет (если публикуем);
  - npm/global-установка и скрипты синхронизации (`acp-agenter-fork-sync`);
  - документация, compose-файлы, имена volume.
- Важно: не ломать существующие установки — предусмотреть миграцию/алиасы
  на переходный период.

## Koda ACP: routing outside the VPN

- Status: in progress (2026-11-30).
- Revisit whether Koda CLI traffic can be routed outside the VPN while keeping
  the rest of AcpAgenter's traffic in its current VPN network namespace.
- Current diagnostic clue: Koda starts and opens an ACP session, but its
  upstream request can fail with `Connection error`; this may be an egress,
  TLS, or upstream API issue rather than ACP session framing.
- Plan (proxy-container, без хоста):
  1. Запустить прокси в отдельном контейнере `koda-proxy` с прямой сетью
     (overlay `host-runner/docker-compose.koda-proxy.yml`), без VPN.
  2. Koda CLI поддерживает `--proxy` флаг — добавлено в executor
     (`KODA_PROXY` / `HTTP_PROXY` / `HTTPS_PROXY` env).
  3. KODA_PROXY + HTTP_PROXY/HTTPS_PROXY инжектятся автоматически через compose env.
     resolveSpawnPlan подхватывает HTTP_PROXY и передаёт его дочернему процессу.
  4. Проверить, уйдёт ли `Connection error`.
  5. Если Koda не уважает прокси — fallback: отдельный контейнер
     koda-acp-worker без VPN + ACP remote bridge.
- Не менять широкую VPN-маршрутизацию, пока не поняты сетевые ограничения.
- Прокси запускается через compose, не через hostrunner (жёсткий таймаут).

## От человека

- [x] Five-Lens (adversarial self-reasoning) добавлен как bundled-скилл:
  `skills/adversarial-self-reasoning/SKILL.md` (портативный промпт — там же).

При получении данныхъ от агента для построения меню с режимами работы агента и т.д. надо ДОПОЛНЯТЬ наше меню, но не ЗАМЕНЯТЬ наше меню.

Host Runner перенести как подпункт в группу MCP Servers
