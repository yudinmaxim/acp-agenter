# Runbook: восстановление AcpAgenter (бывший AcpAgenter)

Этот файл — инструкция для локального агента/оператора, если AcpAgenter
(контейнер acp-agenter-acp-ui) недоступен или сломан. Все команды выполняются на
хосте, если не указано иное. Пути предполагают установку из
`/home/maxim/Projects/personal-projects/acp-agenter-max-exp`.

## 1. Архитектура (что где живёт)

- **Контейнер приложения**: сервис `acp-agenter-acp-ui`, проект Compose `vpn`,
  сетевой namespace `gluetun`/`singbox` (VPN). Порт приложения `20130`.
- **Хост-демон hostrunner**: systemd user service `aag-host-runner`,
  читает `~/.aag-host-runner/tools.json`, пишет в `~/.aag-host-runner/out`.
- **Очередь hostrunner**: `~/.aag-host-runner/in` (rw), `~/.aag-host-runner/out` (ro),
  смонтированы в контейнер как `/var/lib/aag-runner/in|out`.
- **E2E-стек science-to-regions**: живёт на хосте, доступен по `172.20.0.1:24171/24173/24174`.
- **VPN-конфиги**: `/home/maxim/vpn/docker-compose.yml` + `docker-compose.vpn.yml`
  (или `docker-compose.vpn-hiddify.yml`).
- **Оверлей hostrunner**: `host-runner/docker-compose.hostrunner.yml`.

## 2. Быстрая диагностика

```bash
# 2.1 Приложение отвечает?
curl -sS http://127.0.0.1:20130/api/health || echo "APP DOWN"

# 2.2 Контейнер жив?
docker ps --filter name=acp-agenter-acp-ui --format '{{.Names}} {{.Status}}'

# 2.3 Демон hostrunner жив?
systemctl --user status aag-host-runner --no-pager | head -20
./host-runner/hostrunner-ctl status

# 2.4 E2E-стек жив?
for u in http://172.20.0.1:24171/up http://172.20.0.1:24173/ http://172.20.0.1:24174/; do
  printf '%s -> ' "$u"; curl -sS -o /dev/null -w '%{http_code}\n' --max-time 5 "$u" || echo ERR
done
```

## 3. Перезапуск приложения (без пересборки)

```bash
cd /home/maxim/vpn
docker-compose -p vpn \
  -f docker-compose.yml \
  -f docker-compose.vpn.yml \
  -f /home/maxim/Projects/personal-projects/acp-agenter-max-exp/host-runner/docker-compose.hostrunner.yml \
  up -d acp-agenter-acp-ui
```

Если канал Hysteria2 — замени `docker-compose.vpn.yml` на `docker-compose.vpn-hiddify.yml`.

## 4. Пересборка приложения

```bash
cd /home/maxim/vpn
docker-compose -p vpn \
  -f docker-compose.yml \
  -f docker-compose.vpn.yml \
  -f /home/maxim/Projects/personal-projects/acp-agenter-max-exp/host-runner/docker-compose.hostrunner.yml \
  up -d --build acp-agenter-acp-ui
```

После пересборки образ будет `acp-agenter:latest` (service/container/volume имена сохранены).

## 5. Восстановление hostrunner-демона

```bash
# 5.1 Если демон не запущен:
systemctl --user daemon-reload
systemctl --user enable --now aag-host-runner
systemctl --user status aag-host-runner

# 5.2 Если whitelist повреждён:
./host-runner/hostrunner-ctl status
# при необходимости:
./host-runner/hostrunner-ctl init          # создать из шаблона
./host-runner/hostrunner-ctl set-password  # ключ из пароля дашборда

# 5.3 Логи демона:
journalctl --user -u aag-host-runner -f
```

## 6. Добавление инструмента в whitelist (e2e_stack_up / e2e_real)

Живой whitelist на хосте (`~/.aag-host-runner/tools.json`) не смонтирован в контейнер.
Добавить можно через дашборд `/dashboard/host-runner` (пароль дашборда) или командой на хосте:

```bash
python3 - <<'PY'
import json, pathlib
p = pathlib.Path.home() / '.aag-host-runner/tools.json'
cfg = json.loads(p.read_text())
cfg['tools']['e2e_stack_up'] = {
    'description': 'Bootstrap isolated science-to-regions E2E stack on the host',
    'argv': ['/home/maxim/Projects/MIPT/science-to-regions/scripts/e2e-stack.sh'],
    'allowedCwd': ['/home/maxim/Projects/MIPT/science-to-regions'],
    'allowArgs': False,
    'timeoutMs': 900000,
    'maxTimeoutMs': 1800000,
    'env': {'E2E_HOST_GATEWAY': '172.20.0.1',
            'PATH': '/home/maxim/.nvm/versions/node/v24.19.0/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/home/maxim/.local/bin'},
}
cfg['tools']['e2e_real'] = {
    'description': 'science-to-regions real E2E',
    'argv': ['/home/maxim/.nvm/versions/node/v24.19.0/bin/node',
             '/home/maxim/Projects/MIPT/science-to-regions/scripts/e2e-real.mjs'],
    'allowedCwd': ['/home/maxim/Projects/MIPT/science-to-regions'],
    'allowArgs': False,
    'timeoutMs': 300000,
    'maxTimeoutMs': 1800000,
    'env': {'E2E_HOST_GATEWAY': '172.20.0.1',
            'PLAYWRIGHT_BROWSERS_PATH': '/var/lib/docker/volumes/acp-agenter-acp-data/_data/ms-playwright'},
}
p.write_text(json.dumps(cfg, indent=2) + '\n')
print('tools:', ', '.join(cfg['tools']))
PY
```

После изменения ключа (`set-password`) демон может держать устаревший снимок —
выполни `touch ~/.aag-host-runner/tools.json`, чтобы он переопубликовал его.

## 7. Поднятие E2E-стека

Через hostrunner (после регистрации инструмента):

```json
{"tool":"e2e_stack_up","cwd":"/home/maxim/Projects/MIPT/science-to-regions","waitMs":0}
```

Затем опрашивать `hostrunner_status` / `hostrunner_tail`. Успешный `ok` → все 4
эндпоинта отвечают 200. Требования на хосте:
- запущен контейнер dev-БД `science_regions_db`;
- существует `.env.e2e.local`;
- собран образ `science-to-region-core:latest`.

Прямой запуск на хосте (если hostrunner недоступен):

```bash
cd /home/maxim/Projects/MIPT/science-to-regions
bash scripts/e2e-stack.sh
```

## 8. Koda ACP: Connection error

Симптом: `session/prompt failed Error: Connection error` внутри Koda CLI.
Проверить:
- сеть контейнера идёт через VPN (`network_mode: service:gluetun`);
- прокси провайдера и переменные окружения в логе (Журнал консоли);
- временно включить `KODA_ACP_DEBUG=1` в compose и пересобрать.
Отложено в BACKLOG (маршрутизация Koda вне VPN).

## 9. Логи

- Приложение: `/app/data` (в контейнере), Журнал консоли в дашборде.
- ACP: `console.error` контейнера → `docker logs acp-agenter-acp-ui`.
- hostrunner: `~/.aag-host-runner/out/*.log`, `~/.aag-host-runner/audit.jsonl`.
- Демон: `journalctl --user -u aag-host-runner`.
- E2E: `artifacts/e2e/<run_id>/run.log`.

## 10. Аварийный доступ (если контейнер полностью мёртв)

1. Проверить хост-демон: `systemctl --user status aag-host-runner`.
2. Запустить приложение напрямую на хосте (если node_modules доступны):
   ```bash
   cd /home/maxim/Projects/personal-projects/acp-agenter-max-exp
   npm run build && npm start   # порт 20127
   ```
3. Репозиторий и данные: `/home/maxim/Projects/...`, `/app/data` (в контейнере)
   смонтирован из volume; на хосте данные в `/app/data` недоступны вне контейнера,
   но БД SQLite лежит в volume `acp-agenter-acp-data`.

## 11. Полезные файлы

- `.docs/BACKLOG.md` — отложенные задачи и планы (локально, не в git).
- `FORK.md` — отличия форка от оригинала.
- `host-runner/README.md` — документация hostrunner.
- `docs/contanerization/` — compose-файлы.
- `RECOVERY.md` — этот файл.

## 12. Частые ошибки

| Симптом | Причина | Действие |
|---|---|---|
| `tool X not whitelisted` | whitelist на хосте устарел | добавить через API/команду (раздел 6) |
| `bad_mac` | ключ демона от другого пароля | `hostrunner-ctl set-password`, затем `touch tools.json` |
| `stale_snapshot` | снимок устарел | `touch ~/.aag-host-runner/tools.json` |
| E2E API не отвечает | стек не поднят | `e2e_stack_up` или `bash scripts/e2e-stack.sh` |
| Playwright «Executable doesn't exist» | нет прав на `/var/lib/docker/volumes` | см. README раздел 5 |
| Демон не стартует | пустой `tools` | fail closed — добавить хотя бы один инструмент |
| Контейнер не видит docker | нет docker.sock | ожидаемо; использовать hostrunner |
