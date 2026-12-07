# Ребрендинг: файловая система, хост и остатки

Статус: **в работе**. Код, UI, docs и зависимости уже переименованы
(`974507fc`, `e554a9d3`, `9094a263`, `ce0eea7d`), безопасность закрыта
(`1a278b76`). Этот документ — то, что осталось **за пределами git-дерева**
и в нескольких переходных местах внутри него.

> Главное правило: переименование каталогов и Docker-volume делается один раз,
> при остановленном стеке, по шагам ниже. Сначала прочитать целиком.

## Инвентарь: что ещё осталось

### A. Хост: имена каталогов, сервисов и volume

| Что | Сейчас | Цель |
|---|---|---|
| Основной репозиторий (ветка `stable`) | `~/Projects/personal-projects/9router-max` | `acp-agenter-max` |
| Рабочий worktree (ветка `project-memory`) | `~/Projects/personal-projects/9router-max-exp` | `acp-agenter-max-exp` |
| Git-метаданные worktree | `.../9router-max/.git/worktrees/9router-max-exp` | `.../acp-agenter-max/.git/worktrees/acp-agenter-max-exp` |
| Compose-сервис и контейнер | `9router-acp-ui` | `acp-agenter-acp-ui` |
| Docker-volume | `9router-acp-data` | `acp-agenter-acp-data` |
| `NINEROUTER_TRUSTED_PEERS` в `~/vpn/docker-compose.yml` | старое имя | `ACPAGENTER_TRUSTED_PEERS` (fallback уже есть, но лучше переименовать) |
| `~/vpn/*.yml`, `~/vpn/*.sh`, `~/vpn/README.md` | абсолютные пути на `9router-max-exp`, имя сервиса | `${ACPAGENTER_REPO_DIR}` и `acp-agenter-*` |
| `~/.config/opencode/opencode.json` | `host-runner/plugin.mjs` в старом каталоге; `~/.9r-host-runner/{in,out}` | новый каталог; `~/.aag-host-runner/{in,out}` |

`~/vpn/.env` уже создан с `ACPAGENTER_REPO_DIR` — после переименования в нём
нужно поменять одно значение.

### B. HostRunner (сейчас, похоже, не работает)

- `~/.aag-host-runner/` на хосте отсутствует. Docker создал пустые
  root-owned `in/` и `out/` как источники bind-mount, поэтому запись из
  контейнера падает с `EACCES`.
- Из-за этого `hostrunner_run` в агенте возвращает
  `EACCES: permission denied, mkdir '/home/maxim/.9r-host-runner'`.
- Прочитать живой whitelist `~/.aag-host-runner/tools.json` из контейнера
  нельзя (его нет). Шаблон в репозитории — `host-runner/tools.json`.
- systemd-unit `host-runner/systemd/aag-host-runner.service` уже указывает на
  целевой путь `acp-agenter-max-exp`, но он ещё не установлен/не актуален.

### C. Сборка и артефакты

- `acp-bridge/dist/9router-acp-bridge` — старый бинарь (31 окт), не в git.
  По `acp-bridge/README.md` его надо собирать как `acp-agenter-acp-bridge`.
  Если на него ссылается Zed на хосте — обновить и путь в конфиге Zed.
- `.next/` содержит абсолютные пути старого каталога в source maps и
  standalone-артефактах. После переименования нужна чистая пересборка
  (`env -u __NEXT_PRIVATE_STANDALONE_CONFIG npm run build`).
- `package.json`: `ws` теперь объявлен явно (`^8.23.1`). Это закрывает давнюю
  дыру: ACP WebSocket импортирует `ws`, а `Dockerfile` ставил его отдельно
  через `npm install --no-save ws`.

### D. Мелочи

- Git identity этого репозитория: `user.name=9router-max-exp`. Поменять на
  `acp-agenter-max-exp` (или на своё имя) — вручную.
- Соседний проект `~/Projects/personal-projects/dsh-9router-plugin` — отдельный
  репозиторий, в этот ребрендинг не входит; решать отдельно.
- Исторические упоминания в `CHANGELOG.md` и `docs/REBRAND-PLAN.md` не трогаем.
- Legacy-fallback в коде (`"9router"` в конфигах внешних CLI, старые заголовки,
  `~/.9router` → `~/.acp-agenter`) — **остаётся намеренно**, это совместимость
  с уже установленными клиентами.

## Миграция (на хосте, пользователь `maxim`)

> Не запускать из контейнера: нужен Docker-сокет и права на `~`.

### 0. Подготовка

```bash
# закрыть opencode/zed/терминалы, которые сидят в старых каталогах
cd ~/Projects/personal-projects

# бэкап хостовых конфигов
tar -czf ~/rebrand-host-backup-$(date +%F).tgz \
  ~/vpn/docker-compose.yml ~/vpn/docker-compose.vpn.yml \
  ~/vpn/docker-compose.vpn-hiddify.yml ~/vpn/enable-vpn.sh \
  ~/vpn/enable-hiddify.sh ~/.config/opencode/opencode.json
```

Остановить активный VPN-стек (без `-v` — volume не удаляется!):

```bash
cd ~/vpn
# gluetun-канал:
docker compose -p vpn -f docker-compose.yml -f docker-compose.vpn.yml down
# или hiddify-канал:
# docker compose -p vpn -f docker-compose.yml -f docker-compose.vpn-hiddify.yml down
```

### 1. Переименовать worktree и починить git-связку

`9router-max` — основной репозиторий, `9router-max-exp` — linked worktree
(в нём лежит `.git`-файл со ссылкой на `.git/worktrees/...`). Одного `mv`
недостаточно.

```bash
cd ~/Projects/personal-projects

mv 9router-max      acp-agenter-max
mv 9router-max-exp  acp-agenter-max-exp

# 1a. ссылка worktree → каталог метаданных
printf 'gitdir: %s\n' \
  "$HOME/Projects/personal-projects/acp-agenter-max/.git/worktrees/acp-agenter-max-exp" \
  > acp-agenter-max-exp/.git

# 1b. переименовать сами метаданные worktree
mv acp-agenter-max/.git/worktrees/9router-max-exp \
   acp-agenter-max/.git/worktrees/acp-agenter-max-exp

# 1c. обратная ссылка метаданных → worktree
printf '%s\n' \
  "$HOME/Projects/personal-projects/acp-agenter-max-exp/.git" \
  > acp-agenter-max/.git/worktrees/acp-agenter-max-exp/gitdir

# 1d. проверка
git -C acp-agenter-max worktree list
git -C acp-agenter-max-exp status --short
```

Ожидается: `worktree list` показывает оба **новых** пути, `status` работает.

### 2. Перенести Docker-volume (Docker не умеет rename)

Оставляем старый volume как бэкап, новый создаём копией:

```bash
docker volume create acp-agenter-acp-data
docker run --rm \
  -v 9router-acp-data:/from \
  -v acp-agenter-acp-data:/to \
  alpine sh -c 'cp -a /from/. /to/'

# сверка размеров
docker run --rm -v 9router-acp-data:/v alpine du -sh /v
docker run --rm -v acp-agenter-acp-data:/v alpine du -sh /v
```

Старый `9router-acp-data` удалять только после успешного старта и проверки
данных.

### 3. Обновить `~/vpn` (имена и пути)

```bash
cd ~/vpn
sed -i 's#^ACPAGENTER_REPO_DIR=.*#ACPAGENTER_REPO_DIR=/home/maxim/Projects/personal-projects/acp-agenter-max-exp#' .env

sed -i \
  -e 's/^  9router-acp-ui:/  acp-agenter-acp-ui:/' \
  -e 's/container_name: 9router-acp-ui/container_name: acp-agenter-acp-ui/' \
  -e 's/9router-acp-data/acp-agenter-acp-data/g' \
  -e 's#/home/maxim/Projects/personal-projects/9router-max-exp#${ACPAGENTER_REPO_DIR}#g' \
  -e 's/NINEROUTER_TRUSTED_PEERS/ACPAGENTER_TRUSTED_PEERS/' \
  -e 's/полный 9router/полный acp-agenter/' \
  docker-compose.yml

sed -i \
  -e 's/^  9router-acp-ui:/  acp-agenter-acp-ui:/' \
  -e 's/9router VPN/acp-agenter VPN/' \
  docker-compose.vpn.yml docker-compose.vpn-hiddify.yml

# enable-скрипты: подхватить .env и не хардкодить путь
for f in enable-vpn.sh enable-hiddify.sh; do
  sed -i \
    -e 's#^cd /home/maxim/vpn$#cd /home/maxim/vpn\nset -a; . ./.env; set +a#' \
    -e 's#/home/maxim/Projects/personal-projects/9router-max-exp#$ACPAGENTER_REPO_DIR#g' \
    -e 's/9router-acp-ui/acp-agenter-acp-ui/g' \
    -e 's/9router и koda-proxy/acp-agenter и koda-proxy/g' \
    -e 's/код 9router/код acp-agenter/g' \
    "$f"
done

# проверка синтаксиса и итоговой конфигурации
bash -n enable-vpn.sh && bash -n enable-hiddify.sh
docker compose -p vpn -f docker-compose.yml -f docker-compose.vpn.yml config --services
```

В `config --services` должны быть `acp-agenter-acp-ui` и `koda-proxy`
(и `gluetun` для этого канала).

### 4. Переключить overlay-файлы в репозитории

Пока хост не мигрирован, в репозитории стоят переходные имена
`9router-acp-ui` (чтобы Koda не отвалилась). После шага 3 их надо
переключить:

```bash
cd ~/Projects/personal-projects/acp-agenter-max-exp
sed -i 's/^  9router-acp-ui:/  acp-agenter-acp-ui:/' \
  host-runner/docker-compose.hostrunner.yml \
  host-runner/docker-compose.koda-proxy.yml
# убрать комментарии про «transitional»
git diff -- host-runner/docker-compose.*.yml
```

Затем закоммитить вместе с правками этого документа.

### 5. Восстановить HostRunner

```bash
cd ~/Projects/personal-projects/acp-agenter-max-exp

# root-owned каталоги от Docker: вернуть владельца (или удалить и создать заново)
sudo chown -R "$USER:$USER" ~/.aag-host-runner
mkdir -p ~/.aag-host-runner/{in,out}
chmod 700 ~/.aag-host-runner ~/.aag-host-runner/in ~/.aag-host-runner/out

# шаблон whitelist → ~/.aag-host-runner/tools.json (пути уже новые)
./host-runner/hostrunner-ctl init

# ключ, производный от пароля дашборда (один раз / после смены пароля)
./host-runner/hostrunner-ctl set-password

# systemd user unit
mkdir -p ~/.config/systemd/user
cp host-runner/systemd/aag-host-runner.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now aag-host-runner
systemctl --user disable --now 9r-host-runner 2>/dev/null || true
rm -f ~/.config/systemd/user/9r-host-runner.service

systemctl --user status aag-host-runner --no-pager
```

После этого `~/.aag-host-runner/tools.json` — живой whitelist, а
`~/.aag-host-runner/in|out` доступны контейнеру на запись.

### 6. Обновить конфиг opencode (hostrunner MCP)

Файл: `~/.config/opencode/opencode.json` (в контейнере он же
`/home/node/.config/opencode/opencode.json`).

```bash
python3 - <<'PY'
import json, pathlib, shutil
p = pathlib.Path.home()/".config/opencode/opencode.json"
shutil.copy2(p, str(p)+".bak")
d = json.loads(p.read_text())
srv = d["mcp"]["servers"]["hostrunner"]
srv["command"] = [c.replace("/9router-max-exp/", "/acp-agenter-max-exp/") for c in srv["command"]]
env = srv["environment"]
for k in ("HOST_RUNNER_IN_DIR", "HOST_RUNNER_OUT_DIR"):
    env[k] = env[k].replace("/.9r-host-runner/", "/.aag-host-runner/")
p.write_text(json.dumps(d, indent=2, ensure_ascii=False) + "\n")
print("updated:", srv["command"], env)
PY
```

Перезапустить opencode (сессия в старом каталоге всё равно должна быть
переоткрыта после `mv`).

### 7. acp-bridge / Zed

```bash
cd ~/Projects/personal-projects/acp-agenter-max-exp/acp-bridge
dart compile exe bin/acp_bridge.dart -o dist/acp-agenter-acp-bridge
rm -f dist/9router-acp-bridge
```

Если Zed на хосте запускает старый `9router-acp-bridge` — поправить путь в
`~/.config/zed/settings.json` (он не примонтирован в контейнер, поэтому
проверить/поправить вручную).

### 8. Пересборка и запуск

```bash
cd ~/Projects/personal-projects/acp-agenter-max-exp
env -u __NEXT_PRIVATE_STANDALONE_CONFIG npm run build

cd ~/vpn
./enable-vpn.sh --build          # или ./enable-hiddify.sh --build
```

Если образ пересобирать не нужно — без `--build`.

### 9. Проверка

```bash
# git
git -C ~/Projects/personal-projects/acp-agenter-max worktree list

# compose имена
docker ps --format '{{.Names}}' | grep acp-agenter

# volume на месте
docker inspect -f '{{range .Mounts}}{{.Name}} -> {{.Destination}}{{"\n"}}{{end}}' acp-agenter-acp-ui

# Koda-auth тома применяются (иначе Anonymous tier / 403)
docker inspect -f '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}' acp-agenter-acp-ui | grep -E 'koda|kodacli'

# hostrunner
systemctl --user is-active aag-host-runner
ls -l ~/.aag-host-runner/tools.json ~/.aag-host-runner/in

# HTTP smoke
curl -fsS http://127.0.0.1:20130/api/version
```

Затем в дашборде: `/dashboard`, `/v1/models`, ACP WebSocket `/api/acp/ws`,
и один реальный промпт через Koda.

## Откат

1. `cd ~/vpn && ./enable-vpn.sh` (или hiddify) — поднимет уже новое имя;
   при откате вернуть старые compose-файлы из `~/rebrand-host-backup-*.tgz`
   и поднять стек.
2. Каталоги: `mv acp-agenter-max 9router-max` и
   `mv acp-agenter-max-exp 9router-max-exp`, затем вернуть `.git`-файл и
   `gitdir` на старые пути (или `git worktree repair`).
3. Volume: старый `9router-acp-data` не удаляется до проверки, поэтому
   достаточно вернуть его имя в compose.
4. `~/.aag-host-runner` можно оставить — он не конфликтует со старым
   `~/.9r-host-runner`.

## Почему не автоматизировано одним скриптом

Переименование затрагивает живой worktree, Docker-volume и systemd-unit.
Ошибка в скрипте оставит и репозиторий, и стек в нерабочем состоянии, а
Docker-команд из контейнера агента нет. Пошаговый прогон с проверками после
каждого шага безопаснее; шаги 3–6 идемпотентны и легко откатываются.
