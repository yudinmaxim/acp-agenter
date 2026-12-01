---
name: e2e-stack
description: Use when the isolated science-to-regions E2E stack is down or its API is unreachable, or when the task is to bring it up, check it, or run real E2E tests. Trigger on mentions of "e2e stack", "поднять e2e", "e2e-stack", "изолированный стек", "E2E API", or when `e2e_real` fails its preflight.
---

# Изолированный E2E-стек science-to-regions

## Общая схема

- Контейнер 9¾ **не имеет** `docker.sock` и `docker` CLI: `network_mode: service:gluetun`, только сетевой namespace.
- E2E-стек (`db-e2e`, `core-e2e`, `nginx-core-e2e`, `account-e2e`, `admin-e2e`) живёт **на хосте** и доступен из контейнера по шлюзу `172.20.0.1`.
- Адреса (доступны из контейнера):
  - API: `http://172.20.0.1:24171/api`
  - Account SPA: `http://172.20.0.1:24173`
  - Admin SPA: `http://172.20.0.1:24174`
  - E2E PostgreSQL: `172.20.0.1:25432`
- Поднимать и проверять стек можно **только через hostrunner** — никогда не вызывай `docker` напрямую из контейнера.

## Доступные инструменты hostrunner

| Инструмент | Что делает |
|---|---|
| `e2e_stack_up` | Собирает `account`/`admin` в `artifacts/e2e/www`, поднимает контейнеры из `docker-compose.e2e.yml`, сбрасывает E2E-БД, копирует структуру таблиц из dev-БД, накатывает миграции/сидеры, проверяет HTTP-адреса. |
| `e2e_real` | Проверяет доступность API/SPA, создаёт фикстуры, запускает Playwright (`account/playwright.real.config.js`), очищает данные. Падает на префлайте, если стек не поднят. |

Вызов через `hostrunner_run`:

```json
{"tool":"e2e_stack_up","cwd":"/home/maxim/Projects/MIPT/science-to-regions","waitMs":0}
```

Долгие задачи запускай с `waitMs: 0`, затем опрашивай `hostrunner_status` и читай `hostrunner_tail`. `e2e_stack_up` занимает до ~15 минут, `e2e_real` — до ~30.

## Диагностика «E2E API не отвечает»

1. Проверь эндпоинты из контейнера:
   ```bash
   node -e 'const urls=["http://172.20.0.1:24171/up","http://172.20.0.1:24171/api/init","http://172.20.0.1:24173/","http://172.20.0.1:24174/"];(async()=>{for(const u of urls){try{const c=new AbortController();setTimeout(()=>c.abort(),4000);const r=await fetch(u,{signal:c.signal});console.log(u,"->",r.status)}catch(e){console.log(u,"-> ERR",String(e).slice(0,80))}}})()'
   ```
2. Если все недоступны — стек не поднят: вызови `e2e_stack_up`.
3. Если `e2e_stack_up` падает:
   - `docker compose or docker-compose is required` → на хосте нет `docker` в `PATH` демона. Инструмент уже задаёт явный `PATH`; проверь `./host-runner/hostrunner-ctl status` и перезапусти демон.
   - `Source DB container 'science_regions_db' is not running` → подними dev-БД или задай `E2E_SOURCE_DB_CONTAINER`.
   - `Missing .env.e2e.local` → скопируй `.env.e2e.example` и заполни секреты.
   - `image science-to-region-core:latest` не найден → собери образ `docker compose build core` в dev-стеке.

## Правила

- Не запускай `docker`/`docker compose` из контейнера — они недоступны; используй hostrunner.
- Не меняй `scripts/e2e-stack.sh` и `docker-compose.e2e.yml` без явной просьбы: они сбрасывают E2E-БД и копируют структуру из dev-БД.
- После успешного `e2e_stack_up` (`status: ok`) можно запускать `e2e_real`; он сам пересоберёт account SPA и прогонит Playwright.
- Если `e2e_real` упал на префлайте, не пытайся «починить» тестами — сначала подними стек через `e2e_stack_up`.

## Быстрая проверка после поднятия

- `http://172.20.0.1:24171/up` → 200
- `http://172.20.0.1:24171/api/init` → 200
- `http://172.20.0.1:24173/` → 200
- `http://172.20.0.1:24174/` → 200
