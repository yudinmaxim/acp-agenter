# Memory + Coordinator — детальный план реализации

Статус: **рефактор ребрендинга завершён** (`974507fc`) — память активно развивается. Выполнено: фаза A (`04efee1e`), пилот B (`21f1251c`), C1 MCP memory tools (`34e7ed3a`), C1.5 таксономия памяти (scopes/kinds, `meta`, decision- и structure-карточки), C2.5 project scanner (фоновая карта проекта → `kind=structure`, digest-инъекция), **C2 vector search** (`74b821a4`, гибрид vector∪FTS через роутер эмбеддингов, переиндексация из `/dashboard/memory`) и **C3 hybrid recall** (`1e6cda8d`, `[Relevant memory]` по сырому промпту без LLM, кэш на dialogue). Решение по хранению: центральная БД остаётся источником истины; per-project `.acp-agenter/` — возможный будущий экспорт (обсуждалось, отложено). Дальнейший приоритет — не «догонять C2/C3», а практики из сверки с MemOS (§3.7): жёсткий дедлайн recall с механическим fallback, provenance/version карточек, инструмент коррекции, owner/profile для синхронизации истории между машинами. C4 LLM-координатор остаётся опциональным: сначала измерить, хватает ли hybrid. `code_lookup`/symbol index частично закрыт внешним `sqlang` MCP (tree-sitter syntax rows, `query`/`mutate`), который роутер инжектит в ACP-сессии вместе с memory и host-runner — все три built-in MCP имеют dashboard-тоглы (`settings.acpBuiltinMcp`, default on) на `/dashboard/mcp-servers`. Сверка с MemOS (MemTensor/MemOS, Apache-2.0) сделана 2026-12-17 по README, paper abstract и README локального плагина; их SQLite-схема не разбиралась. Базируется на:
- `docs/ACP-SYNC-RESEARCH-REPORT.md` (факты по ACP-синхронизации и памяти)
- Закоммиченный пилот: `04efee1e` (фаза A, hardening) + `21f1251c` (фаза B, projectMemory)
- Обсуждение архитектуры: координатор-модель + MCP для рабочего агента + graceful degradation

## 1. Целевая архитектура

```
                        ┌──────────────────────────────────────┐
 user prompt (ACP/REST) │        СЛОЙ КООРДИНАТОРА              │
                        │  (опционально, настраиваемая модель)  │
                        │                                      │
                        │  pre-prompt:                         │
                        │   - переформулировка запроса         │
                        │   - memory.search → top-K cards      │
                        │   - (v2) semantic trim контекста     │
                        │  post-turn (по debounce):            │
                        │   - куратор: что из хода →           │
                        │     projectMemory kind=project       │
                        └──────────────┬───────────────────────┘
                                       │ enriched prompt / side-effects
                                       ▼
                        ┌──────────────────────────────────────┐
                        │      РАБОЧИЙ АГЕНТ (ACP child)       │
                        │  codex-acp / opencode-acp / …        │
                        │                                      │
                        │  видит: [Context update]             │
                        │         [Project memory] digest      │
                        │         tool results                 │
                        │                                      │
                        │  MCP tools (активный доступ):        │
                        │   - memory_search(query)             │
                        │   - memory_remember(kind,title,body) │
                        │   - memory_digest()                  │
                        └──────────────┬───────────────────────┘
                                       │ turn result
                                       ▼
                        ┌──────────────────────────────────────┐
                        │   projectMemory (SQLite + FTS5)      │
                        │   + harvest каждого успешного хода   │
                        │   (уже работает, idempotent)         │
                        └──────────────────────────────────────┘
```

### Принципы

1. **Координатор — не в цепочке исполнения.** Он только обогащает промпт и курирует память. Падение/таймаут/отсутствие настройки → система работает как сейчас.
2. **MCP ортогонален координатору.** Агент может искать в памяти сам, даже если координатор выключен или упал.
3. **Слои сжатия не конкурируют:** RTK/headroom — механическое сжатие REST-пути; координатор — семантический роутинг + единственный механизм, работающий в ACP-ветке (где RTK/headroom отсутствуют).
4. **Хранение и редактирование уже безопасны:** redaction на записи (`secretRedaction.js`), fail-open harvest, FTS5 trigram с LIKE-fallback.

## 2. Текущее состояние (что уже есть)

| Компонент | Статус | Где |
|---|---|---|
| `projectMemory` таблица + FTS5 | ✅ | `src/lib/db/schema.js`, `src/lib/db/repos/projectMemoryRepo.js` |
| Harvest каждого хода | ✅ | `open-sse/acp/server.js` (`addTurnMemory`, идемпотентно, cancelled пропускаются) |
| Digest-инъекция (1×/Zed-сессию) | ✅ | `server.js`, fail-open |
| API `/api/project-memory/{search,add,list,digest,scan}` | ✅ | `src/app/api/project-memory/*/route.js`, под dashboardGuard auth |
| Replay-hardening (маркеры, статусы, retry, redaction) | ✅ | `server.js`, коммит `04efee1e` |
| Таксономия: scopes/kinds + enum на ingress | ✅ | `src/shared/constants/memory.js`, API-роуты, `memory/mcpServer.js` |
| Decision-карточка: `options/chosen/rationale/consequences` в `meta` | ✅ | `projectMemory.meta` (JSON), `buildDecisionContent`, MCP `memory_remember` |
| Structure-карточка: карта модулей в digest перед фактами | ✅ | `kind=structure`, `digestMemory` |
| Project scanner: карта проекта фоном при `session/new` | ✅ | `src/lib/memory/projectScanner.js`, `server.js`, `/api/project-memory/scan` |
| MCP-инфраструктура gateway | ✅ | `src/lib/mcp/` (client, stdioSseBridge, toolBridge, proxyTargets), `mcpServersRepo`, dashboard `/dashboard/mcp-servers`, `/api/mcp-proxy/[id]` |
| Проброс `mcpServers` в `session/new` | ✅ | `server.js` — Zed-серверы + memory MCP + реестр `mcpServers` (через `/api/mcp-proxy/<id>`) + host-runner; dedupe по имени, fail-open; `clientMcpServers` сохраняются в dialogue для respawn (не персистятся — могут содержать credentials) |
| RTK (механическое сжатие tool_result) | ✅ REST only | `open-sse/rtk/` в `chatCore` — **не применяется к ACP** |
| Headroom proxy + `ml` extra (Kompress-v2 HF) | ✅ REST only, опционально | `src/lib/headroom/`, Python-процесс :8787 |
| Embeddings-роутинг | ✅ | `open-sse/handlers/embeddingProviders/` (openai, gemini) |
| Координатор (LLM/embedding pre-prompt) | ❌ | — |
| MCP tools памяти для агентов | ✅ | `src/lib/memory/mcpServer.js` (search/remember/digest) |
| Vector-поиск по памяти | ✅ C2 | embeddings (float32 BLOB) + гибрид vector∪FTS; настройка `memoryEmbeddingModel`, фоновая индексация, переиндексация из UI |
| UI памяти | ✅ v1 | `/dashboard/memory`: список/поиск/фильтры, add/archive/delete, digest preview, rescan structure; `GET /api/project-memory/projects` |

## 3. Компоненты к постройке

### 3.0. Таксономия памяти (реализовано, C1.5)

Единый источник — `src/shared/constants/memory.js`. БД хранит `kind` текстом
(старые записи не ломаются), но все входы — dashboard API и memory MCP —
валидируют значения по этим спискам, чтобы категории не расползались.

| scope | kind | Кто пишет | Назначение |
|---|---|---|---|
| `project` | `note`, `fact`, `decision`, `gotcha`, `todo`, `structure` | `memory_remember`, `POST /api/project-memory/add` | durable-знание, общее для всех провайдеров |
| `thread` | `turn` | ACP harvest | один ход user/assistant, идемпотентно по `sourceRef` |
| `thread` | `note` | API | сессионная заметка, не переживает сессию |

**Decision-карточка.** `title` — формулировка решения; `content` — Markdown
(`Chosen: …`, `Why: …`, `Consequences: …`); структурированные поля — в
`projectMemory.meta`:

```json
{
  "context": "почему развилка возникла",
  "options": ["вариант A", "вариант B"],
  "chosen": "вариант A",
  "rationale": "почему он",
  "consequences": "что это стоит / что исключает",
  "decisionStatus": "accepted"
}
```

`decisionStatus` — lifecycle решения (`proposed|accepted|rejected|superseded`),
не путать с `status` записи (`active`/архив), по которому фильтрует digest.

**Structure-карточка.** `kind=structure` — карта модулей/каталогов и их
ответственности (один экран). `digestMemory` выводит её первой, отдельной
секцией «Project structure», до фактов и последних ходов.

**Инварианты:**
- `turn` не принимается в `scope=project` и не предлагается агенту;
- `meta` редактируется на записи тем же `secretRedaction`, что и `content`;
- порядок digest: structure → project facts/decisions → recent turns, общий
  бюджет `maxChars` (1800 по умолчанию).

### 3.1. MCP-сервер памяти (`acp-agenter-memory`)

**Что:** MCP-сервер с тремя tools, доступный ACP-агентам.

**Варианты транспорта:**
- **(a) HTTP/SSE к нашему gateway** — у нас уже есть `/api/mcp-proxy/[id]` и `src/lib/mcp/`; но MCP-клиент здесь — это *child agent*, а не dashboard. Проще:
- **(b) stdio→SSE bridge** — `src/lib/mcp/stdioSseBridge.js` уже умеет; либо
- **(c) встроенный in-process MCP** — server.js сам отвечает на MCP-протокол внутри ACP-процесса. Самый дешёвый: ноль новых процессов, ноль портов.

**Рекомендация: (c) in-process** — `open-sse/acp/server.js` уже держит состояние диалогов; добавить `memory_*` tools в `mcpServers` при `openChild` как наш собственный endpoint. Нужно проверить, как child ожидает mcpServers (stdio command? http url?) — `acpBase.js:1052-1077` показывает, что `mcpServers` — union трёх вариантов (http/sse/stdio). Если http — поднимаем внутренний route `/api/acp/memory-mcp` (localhost-only, loopback guard уже есть в dashboardGuard).

**Tools:**
| Tool | Args | Действие | Гейт |
|---|---|---|---|
| `memory_search` | `query`, `project?`, `limit?` | `searchMemory` (FTS + позже vector) | нет |
| `memory_remember` | `kind`, `title`, `content`, `project?`, decision-поля (`options/chosen/rationale/consequences/decisionStatus`) | `addMemory` (+ `meta` для decision) | запись под `source=agent`; approval-политика — в бэклоге |
| `memory_digest` | `project` | `getMemoryDigest` | нет |
| `memory_correct` (планируется, C5) | `id`, `instruction` | применять правку/замену существующей карточки вместо создания дубля (аналог feedback & correction в MemOS) | запись под `source=agent`, redaction |

**Регистрация:** в `onSessionNew` и `openChild` при park/restart — **добавлять** наш memory-MCP к `mcpServers` из params (не заменять! Zed может передать свои). Дедупликация по имени сервера.

**Файлы:** `open-sse/acp/server.js` (инъекция mcpServers), новый `open-sse/acp/memoryMcp.js` или `src/lib/memory/mcpServer.js`, route `/api/acp/memory-mcp/route.js` (если http-вариант), настройки `acpMemoryMcp` в settingsRepo.

**Тесты:** unit на tool-обработчики; интеграционный на `session/new` с проверкой, что mcpServers содержат memory endpoint и серверы Zed сохранены.

### 3.1a. Project scanner (реализовано, C2.5)

**Что:** карта проекта (`kind=structure`), которая строится локально и
попадает в digest раньше фактов и последних ходов.

**Когда:** фоном в `session/new` (не задерживает ответ) и гарантированно —
перед первой инъекцией digest, если карта ещё не готова. Оба вызова fail-open:
сканирование никогда не ломает сессию.

**Что собирает** (`src/lib/memory/projectScanner.js`):
- стек и пакетный менеджер по манифестам и lockfile, тест-раннер;
- манифесты, `scripts`, workspace-globs, entry points (`main`/`bin` + типовые каталоги);
- top-level каталоги с числом файлов и тремя заметными именами
  (`node_modules`, `.next`, `dist`, `vendor`, `target` и т.п. пропускаются);
- заголовок/первый абзац README, Docker-файлы, число CI-workflow.

**Инвалидация:** сигнатура из имён top-level и mtime/size манифестов. Карта
переписывается, если сигнатура изменилась или прошло больше 24 ч (`maxAgeMs`).
На обычной сессии это несколько `stat`-ов, а не обход дерева.

**Зеркало в проекте:** каждая созданная/подтверждённая карта дублируется в
`<root>/.acp-agenter/project-structure.json` (`version`, `signature`,
`scannedAt`, `title`, `content`, `meta`; secrets редактируются так же, как в
БД). Если карточка в БД отсутствует или устарела, а зеркало ещё соответствует
текущей сигнатуре и TTL — она восстанавливается **без обхода ФС**
(`restored: true`). `force` и протухшее зеркало → полный скан. `.acp-agenter`
входит в `IGNORED_DIRS`, поэтому зеркало не меняет сигнатуру и не попадает в
карту; каталог стоит добавить в `.gitignore` проекта при желании (сканер сам
в `.gitignore` не пишет). Запись best-effort: read-only root не ломает скан.

**Инварианты:**
- одна scanner-карточка на проект: upsert по
  `sourceRef=scanner:structure:<root>`, `revision` растёт при перезаписи;
- БД — источник истины, зеркало — только кэш для восстановления;
- пользовательские `kind=structure` карточки не трогаются;
- объём ограничен (`MAX_CONTENT=1500`, top-level 10, файловый бюджет 30k),
  поэтому карта быстро читается даже на монорепе и не засоряет digest;
- в digest карта выводится без bullet-префикса (multi-line Markdown) и с
  расширенным срезом 700 символов.

**API:** `GET /api/project-memory/scan?project=<root>` — сохранённые карты;
`POST { project, force?, preview? }` — пересобрать, форсировать или только
посмотреть без записи.

**Осознанно не сделано в этой фазе:** symbol index и MCP tool `code_lookup`.
Они полезны для «цепочки типов в монорепе», но требуют парсинга языков;
карта проекта уже снимает основной вопрос «что это за репозиторий».

### 3.2. Vector-поиск по памяти (реализовано, C2) (снимает проблему 5/8)

**Что:** добавить embeddings в `projectMemory` для semantic search.

**Дизайн:**
- Колонки: `embedding` (BLOB float32[]) или отдельная таблица `projectMemoryVec` (sqlite-vec если доступен; иначе brute-force cosine — на pilot-объёмах <10k записей это нормально).
- Embedding-провайдер: **настройка** `memory.embeddingModel` (напр. `openai/text-embedding-3-small`, `gemini/gemini-embedding-001`). Пусто → vector search выключен, работает FTS.
- Запись: в `addMemory` — после insert, async embed (fail-open, не блокировать ход).
- Поиск: гибрид `vector top-K ∪ FTS top-K` → merge. Без настройки — только FTS (текущее поведение).
- Размерность: хранить `embeddingDim` в settings, смена модели → переиндексация по флагу.

**Файлы:** `schema.js` (+колонки/таблица), `projectMemoryRepo.js` (+embed/search), `src/lib/memory/embeddings.js` (вызов через chatCore embedding path), settings.

**Открытый вопрос:** sqlite-vec extension на node:sqlite — нужна проверка доступности; fallback brute-force.

### 3.3. Координатор — pre-prompt router

**Что:** опциональный LLM/embedding слой перед отправкой промпта child'у.

**Настройки (`settings.memory` или `settings.acpMemory`):**
```
memory.coordinatorModel      = ""            # provider/model; пусто = выключен
memory.coordinatorTimeoutMs  = 4000
memory.searchTopK            = 3
memory.digestBudget          = 1800          # уже есть константа
memory.embeddingModel        = ""            # для 3.2, независим от coordinatorModel
```

**Pre-prompt pipeline (в `server.js`, перед `child.prompt`):**
1. Если `coordinatorModel` пуст → пропустить (текущее поведение: digest-инъекция как сейчас).
2. Иначе: собрать контекст {userPrompt, cwd/project, последние N turns, digest} → один дешёвый вызов через `chatCore` (non-stream, max_tokens ~300).
3. Ответ координатора — **строго JSON**: `{ query, topK_refs?, trim_hints?, skip_digest? }`. Парсинг fail-open: невалидный JSON → fallback на сырой запрос.
4. `searchMemory(query)` → top-K cards → инъекция блоком `[Relevant memory]` (отдельно от `[Project memory]` digest — разные бюджеты).
5. Timeout/error → лог + ход без обогащения.

**Важное разделение:**
- **digest** — всегда (дешёвый, уже работает), не зависит от координатора.
- **`[Relevant memory]`** — только при включённом координаторе, семантически отобранное.
- **`memory.search` агентом через MCP** — независимый канал, работает всегда.

**Почему не чистые embeddings без LLM:** переформулировка («пользователь имеет в виду X») и решение «какие cards показывать» — это генерация, embedding её не делает. Но v1 может быть **hybrid**: embeddings-search по сырому запросу (3.2) без LLM-вызова вообще — ноль латентности, ноль стоимости. LLM-координатор — v2, только если hybrid не хватит.

### 3.4. Координатор — post-turn куратор (v2, отложено)

- По debounce (например, раз в N минут или при session end): собрать новые turn-записи scope=thread → один вызов mid-tier модели → сжатые факты kind=project с approval-gate.
- Риск (Herdr): дешёвая модель пишет уверенные ложные факты → куратор настраивается **отдельной, более сильной моделью** или выключен по умолчанию.
- Зависит от 3.2 (vector) — куратор должен искать дубликаты семантически.

### 3.5. Semantic trim ACP-контекста (v2, отложено)

- ACP-ветка не имеет RTK/headroom. При приближении к лимиту child context — координатор решает, какие блоки `[Context update]`/tool-results сжать или выкинуть.
- До v2: полагаемся на существующие лимиты (40 entries / 24k) + маркеры усечения (уже есть).
- Требует: доступ к полному effectivePrompt и понимания бюджета child-модели — отдельное исследование.

### 3.6. UI (v1.5)

- ✅ `/dashboard/memory`: выбор проекта (known roots + custom path), full-text
  search, фильтры kind/scope/status, карточки с kind/decision-status бейджами,
  expand content, add/archive/delete, digest preview, rescan structure.
- ❌ Настройки: coordinatorModel, embeddingModel, searchTopK — рядом с acpPermissions.

### 3.7. Сверка с MemOS: что берём, что не берём (2026-12-17)

MemOS (MemTensor/MemOS, Apache-2.0) решает ту же задачу на уровне *отдельного
memory-сервиса/плагина для агентов*; мы решаем её внутри ACP-шлюза. Идеи совпадают
(память как управляемый ресурс, MCP tools, гибрид retrieval, фоновые задачи),
но копировать их runtime нецелесообразно. Берём только практики, которые
усиливают наш путь и не добавляют второй слой памяти:

| Практика MemOS | Наше решение | Куда |
|---|---|---|
| Один абсолютный дедлайн на recall `min(recallTimeoutMs, 3000)` и детерминированный `safeCutoff` по ранженным кандидатам при таймауте/битом JSON | Добавить `memoryRecallTimeoutMs` (по умолчанию 3000, максимум 3000) вокруг `buildRelevantMemoryBlock`; при таймауте — fallback на уже посчитанный FTS-результат, а не пустота/пауза. `embedTexts` сейчас не имеет таймаута, и медленный провайдер может задерживать ход | C4/C5, `relevantMemory.js`, тест на таймаут |
| `MemCube` = содержимое + provenance + versioning; кубы компонуются/мигрируются/сливаются | Расширить `meta` карточек полями `source`, `sourceRef` (уже есть у turn), `version`, `supersedes`. Это дешёвая база для дедупликации и разрешения конфликтов при синхронизации истории между машинами | C5 + бэклог «Работа с проектами из веб-интерфейса…» |
| Natural-language feedback & correction | MCP tool `memory_correct(id, instruction)` + API `POST /api/project-memory/correct`; правит существующую карточку вместо создания дубля. Снижает мусор в project-памяти | C5, `mcpServer.js`, `/api/project-memory/*` |
| Capture/relation/intent/summaries/embeddings в фоне; следующий turn никогда не ждёт предыдущую очередь | Уже соблюдено для embed-on-write (C2); зафиксировать как явный инвариант в матрице деградации и тестах, чтобы регрессия не вернулась | матрица деградации, тесты C2 |
| Память привязана к `profileId`, а не к сессии | Для «телефон → ноутбук → один проект» ввести явного владельца памяти/диалога (`projectRoot` + owner) вместо привязки к браузеру/`x-session-id`. Решение о формате — вместе с синхронизацией истории | бэклог multi-machine, C5 |
| Бенчмарки LoCoMo / LongMemEval / OmniMemEval | Не тащим их evaluation-код и не верим цифрам из чужого README; фиксируем наш baseline 5/8 на парафразах как регрессионный тест и меряем C2/C3 против него. Внешние бенчмарки — опциональный ориентир | C5, тесты recall |

**Не берём осознанно:** Neo4j + Qdrant (наш SQLite FTS5 + brute-force на
пилотных объёмах проще и уже встроен), их Viewer (у нас `/dashboard/memory`),
инсталляторы и lock-политику плагинов, слой L1→L2→L3→Skills и «LLM as kernel»
(наши decision/structure-карточки — лёгкий аналог), а также MemOS как зависимость
— он добавил бы второй memory runtime рядом с нашим. Лицензия MemOS Apache-2.0:
при прямом заимствовании кода сохраняем NOTICE/атрибуцию; мы берём только идеи.

Отдельно рассматривался **MCP→LSP proxy** (общие language server'ы на проект,
доступ агентам через MCP-tools вместо персональных LSP у каждого агента).
Инфраструктурно реализуемо по образцу memory MCP (`/api/mcp-proxy/<id>` +
`withXxxMcp` в `session/new`), но **отложено**: LSP-протокол капризен,
серверы раздувают Docker-образ, а `rg`/CLI-анализаторы закрывают большинство
сценариев. Вернуться при появлении реального спроса на type-aware references.

## 4. Матрица деградации (требование «не отваливаться»)

| Отказ | Поведение |
|---|---|
| `coordinatorModel` не задан | нет `[Relevant memory]`, digest+MCP работают |
| Координатор timeout/error/невалидный JSON | ход без обогащения, warning в лог |
| Embedding provider down | `addMemory` пишет без vector, search → FTS-only |
| Recall (C3/C4) уперся в `memoryRecallTimeoutMs` | блок `[Relevant memory]` строится из уже доступных FTS-кандидатов, ход не ждёт; пустота допустима только если кандидатов нет |
| MCP memory endpoint down | child просто не получает tools; агент работает без них |
| `memory_remember` запрещён политикой | tool возвращает ошибку-результат (не throw) |
| projectMemory DB ошибка | harvest/digest/search fail-open (уже) |
| Zed передал свои mcpServers | наши добавляются, чужие сохраняются |

## 5. Фазы и порядок

### Фаза C1 — MCP memory tools (~основной объём)
1. Изучить `acpBase.js` mcpServers variants + как Zed передаёт servers.
2. Реализовать memory-MCP endpoint (вероятно http route за loopback guard).
3. Tools: search/remember/digest → вызовы projectMemoryRepo.
4. Инъекция в `onSessionNew` + park/restart пути; merge с Zed-servers.
5. Approval-политика для `kind=project` (переиспользовать acpPermissions-подход или отдельный `memoryPermissions`).
6. Тесты: unit tools, session/new merge, fail-open.

### Фаза C2.5 — Project scanner (реализовано)
1. `scanProject` — стек, манифесты, scripts, entry points, top-level карта, README, Docker/CI.
2. `ensureStructureMemory` — одна карточка на проект, инвалидация по сигнатуре + суточный TTL.
3. Зеркало `<root>/.acp-agenter/project-structure.json` + восстановление карточки без обхода ФС.
4. Фоновый вызов в `session/new` + гарантия перед первым digest; `/api/project-memory/scan`.
5. Тесты: карта без build-каталогов, upsert/инвалидация, зеркало/restore, digest-инъекция на первом промпте.

### Фаза C2 — Vector search (реализовано)
1. Проверить sqlite-vec на node:sqlite; иначе brute-force.
2. `embeddingModel` setting + embed-on-write (async, fail-open).
3. Гибридный search: vector ∪ FTS, merge по score.
4. Тесты: recall на парафразах vs trigram baseline (5/8).

### Фаза C3 — Координатор v1 (hybrid без LLM) (реализовано)
1. Если C2 готов: pre-prompt embeddings-search по сырому userPrompt → top-K → `[Relevant memory]`.
2. Кэш по prompt-hash внутри сессии (не дублировать на каждый turn).
3. Тесты: инъекция, пустой результат, embedding-down fallback.

### Фаза C4 — Координатор v2 (LLM, опционально)
1. `coordinatorModel` setting + chatCore non-stream вызов.
2. JSON-контракт + strict parsing + fallback.
3. Бюджет латентности: timeout 4s, max_tokens 300.
4. Тесты: mock chatCore, невалидный ответ, timeout.
5. Из MemOS: один абсолютный дедлайн на recall `min(recallTimeoutMs, 3000)` для
   `buildRelevantMemoryBlock`, при таймауте/битом JSON — детерминированный fallback
   на FTS-кандидатов (`safeCutoff`-аналог), а не пустой блок.

### Фаза C5 — Куратор + trim + UI + «память между машинами» (по результатам C1–C4)
1. `memory_correct(id, instruction)` в MCP + `POST /api/project-memory/correct` —
   правка карточки вместо дубля; редактирование `meta` тем же `secretRedaction`.
2. Provenance/version в `meta`: `source`, `sourceRef`, `version`, `supersedes`
   (аналог MemCube) — основа для дедупликации и конфликтов при синхронизации.
3. Явный владелец памяти/диалога (`projectRoot` + owner/profile) вместо привязки
   к браузерному `x-session-id`; связать с бэклогом веб-работы с проектами с телефона.
4. Зафиксировать инвариант: фоновые capture/summary/embedding не блокируют
   следующий turn (уже есть для embed-on-write в C2).
5. Тесты: recall на зафиксированном наборе парафраз (baseline 5/8), коррекция,
   version/supersedes, мобильный вьюпорт настроек памяти.
6. Semantic trim ACP-контекста — только если C4 показал реальную пользу и упёрлись
   в лимит child context.

## 6. Метрики успеха

- **Использование MCP**: счётчик вызовов `memory_search`/`memory_remember` по агентам — если ноль за неделю, координатор обязателен.
- **Recall**: vector vs FTS на зафиксированном наборе парафраз (baseline 5/8).
- **Латентность**: p50/p95 добавки pre-prompt (цель <500ms для C3, <4s timeout для C4).
- **Качество digest**: ручная оценка — не устарел ли, нет ли дублей.
- **Стоимость**: tokens/день на coordinatorModel vs выигрыш в токенах рабочего агента.
- **Счётчики эффективности (реализуется)**: события памяти пишутся в kv-scope
  `memoryMetrics` (итоги + суточные бакеты, окно 30 дней): поиски (FTS/LIKE/
  semantic), пустые результаты, доля vector/hybrid, инъекции `[Relevant memory]`
  и fallback по дедлайну, cache-hit, вызовы MCP `memory_search`/`memory_remember`/
  `memory_digest`, записи по source. Читаются через `GET /api/project-memory/metrics`
  и показываются карточкой «Эффективность памяти» на `/dashboard/memory`.

## 7. Риски

| Риск | Митигация |
|---|---|
| Агенты не вызывают MCP tools сами | метрика использования; тогда C4 router становится обязательным |
| Embedding-стоимость на каждый turn | async, кэш по content-hash, батчинг |
| Дешёвый координатор врёт в JSON | strict schema + fallback на сырой запрос; mid-tier для куратора |
| mcpServers union-совместимость | проверить все 3 варианта в acpBase; тест на Zed-servers |
| Loopback-only memory endpoint | dashboardGuard LOCAL_ONLY уже покрывает `/api/acp/`? — проверить и добавить при необходимости |
| Дубли harvest (thread) vs remember (agent) | sourceRef идемпотентность уже есть; different scope |
| Recall без жёсткого дедлайна задерживает ACP-ход | `memoryRecallTimeoutMs` ≤3000 + детерминированный FTS-fallback (§3.7) |
| Одна карточка правится сразу на двух машинах | `version`/`supersedes` + явный owner/profile; источник истины — центральная БД |
| Дубли от `memory_remember` вместо исправления старой карточки | `memory_correct` + метрика дублей в digest |

## 8. Открытые вопросы

1. Какой транспорт MCP предпочтителен child'ами — проверить, что codex-acp/opencode-acp реально запрашивают и используют tools (матрица наблюдаемости из отчёта — частично «не проверено»).
2. sqlite-vec vs brute-force — бенч на 10k записей.
3. Нужен ли `kind=project` approval или auto-approve с redaction (уже на записи).
4. Влияет ли digest-инъекция на token-бюджет маленьких моделей — измерить.
5. Пересечение с `acpClientTools` bridge — не дублирует ли он функциональность MCP-tools.
6. Нужен ли C4 (LLM-координатор) после hybrid C3 — сначала метрики MCP tools и латентности.
7. Формат owner/profile для памяти и диалогов при работе с телефона/другой машины
   (связано с бэклогом «Работа с проектами из веб-интерфейса…»).
