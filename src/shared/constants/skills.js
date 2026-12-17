// Installable agent skills managed by the dashboard and ACP prompt bridge.
// Remote sources are fixed to this repository; the API never accepts arbitrary URLs.
const REPO = "yudinmaxim/acp-agenter";
const BRANCH = "max";
const RAW_BASE = `https://raw.githubusercontent.com/${REPO}/refs/heads/${BRANCH}/skills`;

export const SKILLS_REPO_URL = `https://github.com/${REPO}`;

// Skills applied as a baseline on every ACP turn, in addition to any skill
// selected explicitly or auto-activated for the request.
//
// Empty by default: no skill is forced on every session. `host-console`
// (hostrunner/Docker/Godot instructions) is still installed and can be picked
// in any of the parallel ACP skill slots, or listed here by a deployment that
// wants it always on.
export const DEFAULT_SKILL_IDS = [];

export const SKILLS = [
  {
    id: "aae",
    name: "Agentic Algorithm Engineering",
    description: "Системно ускоряет существующий код: формулирует проверяемые гипотезы, запускает бенчмарки, проверяет корректность и сохраняет подтверждённые изменения и отчёт.",
    aliases: ["алгоритмическая оптимизация", "оптимизация производительности"],
    source: null,
    icon: "speed",
    bundled: true,
  },
  {
    id: "designmd",
    name: "Дизайн-система проекта (DESIGN.md)",
    description: "Помогает агенту находить, применять, создавать и проверять DESIGN.md: переносить заданные токены и визуальные правила в интерфейс, не выдумывая отсутствующие решения.",
    aliases: ["design.md", "дизайн систему проекта", "дизайн-систему проекта", "дизайн подход", "визуальную систему проекта"],
    source: null,
    icon: "palette",
    bundled: true,
  },
  {
    id: "adversarial-self-reasoning",
    name: "Адверсариальная самопроверка (Five-Lens)",
    description: "Прогоняет ответ через метод пяти линз — исследователь, оппонент, аудитор, экспериментатор, синтезатор — и отделяет факты от допущений, не меняя привычный формат ответа.",
    aliases: ["пять линз", "five-lens", "five lens", "адверсариальная проверка", "адверсариальную проверку", "самопроверка", "adversarial reasoning"],
    source: null,
    icon: "psychology",
    bundled: true,
  },
  {
    id: "host-console",
    name: "Консоль хоста (hostrunner, Docker, E2E)",
    description: "Скилл по умолчанию: всегда подключается к агенту вместе с выбранным скиллом. Объясняет, как выполнять команды на хосте из контейнера через hostrunner: Docker/Compose, read-only exec, тесты, Godot CLI, а также подъём и проверку изолированного E2E-стека science-to-regions.",
    aliases: [
      "хост", "команда на хосте", "команды на хосте", "host console", "hostrunner",
      "docker", "докер", "e2e stack", "e2e-stack", "поднять e2e",
      "изолированный стек", "e2e api",
    ],
    source: null,
    icon: "terminal",
    bundled: true,
  },
  {
    id: "likec4-dsl",
    name: "LikeC4 — язык архитектурных моделей",
    description: "Справочник по DSL LikeC4 для файлов .c4/.likec4: помогает описывать модель, deployment и диаграммы, а затем проверять синтаксис официальной командой validate.",
    aliases: ["likec4", "архитектурная модель likec4", "диаграммы likec4"],
    source: "https://raw.githubusercontent.com/likec4/likec4/main/skills/likec4-dsl/SKILL.md",
    icon: "account_tree",
  },
  {
    id: "acp-agenter",
    name: "AcpAgenter — подключение и обзор",
    description: "Объясняет настройку AcpAgenter, авторизацию, поиск моделей и доступные API-возможности.",
    source: `${RAW_BASE}/acp-agenter/SKILL.md`,
    icon: "hub",
  },
  {
    id: "acp-agenter-chat",
    name: "Чат и генерация кода",
    description: "Показывает, как отправлять запросы к языковым моделям через OpenAI-совместимый чат API, включая потоковые ответы и инструменты.",
    source: `${RAW_BASE}/acp-agenter-chat/SKILL.md`,
    icon: "chat",
  },
  {
    id: "acp-agenter-image",
    name: "Генерация изображений",
    description: "Помогает создавать изображения через подключённые модели и endpoint генерации изображений AcpAgenter.",
    aliases: ["генерации изображений", "создание изображений"],
    source: `${RAW_BASE}/acp-agenter-image/SKILL.md`,
    icon: "image",
  },
  {
    id: "acp-agenter-video",
    name: "Генерация видео",
    description: "Описывает создание видео через доступный в AcpAgenter сервис Grok Imagine.",
    aliases: ["генерации видео", "создание видео"],
    source: `${RAW_BASE}/acp-agenter-video/SKILL.md`,
    icon: "movie",
  },
  {
    id: "acp-agenter-tts",
    name: "Озвучивание текста",
    description: "Показывает, как преобразовать текст в речь и выбрать подключённого провайдера и голос.",
    aliases: ["озвучка текста", "преобразование текста в речь"],
    source: `${RAW_BASE}/acp-agenter-tts/SKILL.md`,
    icon: "record_voice_over",
  },
  {
    id: "acp-agenter-stt",
    name: "Распознавание речи",
    description: "Показывает, как передать аудио на транскрибацию и получить текст через API AcpAgenter.",
    aliases: ["распознавание речи", "транскрибация аудио"],
    source: `${RAW_BASE}/acp-agenter-stt/SKILL.md`,
    icon: "mic",
  },
  {
    id: "acp-agenter-embeddings",
    name: "Векторные представления (embeddings)",
    description: "Объясняет создание векторов текста для семантического поиска, RAG и сравнения содержимого.",
    aliases: ["векторных представлений", "векторизация текста"],
    source: `${RAW_BASE}/acp-agenter-embeddings/SKILL.md`,
    icon: "scatter_plot",
  },
  {
    id: "acp-agenter-web-search",
    name: "Поиск в интернете",
    description: "Показывает, как выполнять веб-поиск через подключённые поисковые сервисы AcpAgenter.",
    aliases: ["поиск в интернете", "поиска в интернете", "веб-поиск"],
    source: `${RAW_BASE}/acp-agenter-web-search/SKILL.md`,
    icon: "search",
  },
  {
    id: "acp-agenter-web-fetch",
    name: "Загрузка и извлечение содержимого страниц",
    description: "Помогает получить текст, Markdown или HTML по URL через подключённые сервисы извлечения страниц.",
    aliases: ["извлечение содержимого страниц", "загрузка веб-страниц"],
    source: `${RAW_BASE}/acp-agenter-web-fetch/SKILL.md`,
    icon: "language",
  },
];

// Versioned skill bundles: an upstream repository that ships one directory per
// skill, pinned to a tag so an install cannot silently drift. Members stay in
// SKILLS so every existing single-skill path (install, toggle, dialogue menu,
// activation) keeps working; the bundle itself is only a group action and a
// metadata card — it is deliberately not repeated as a catalogue row.
//
// Godot 4.7 users need the author's previous tag (v1.1.2); it is intentionally
// not exposed here because this bundle targets Godot 4.8.
export const SKILL_BUNDLES = [
  {
    id: "godot-4.8",
    name: "Godot 4.8 — Godot Agent Skills",
    description:
      "23 проверенных скилла для Godot 4.8: точные API из установленного движка, компиляция GDScript самим Godot, GDScript и C#, 2D/3D, физика, UI, ввод, анимация, шейдеры, звук, сеть, производительность, экспорт, тесты, навигация и AI, процедурная генерация, миграция, нарратив, моды, game feel и аддоны.",
    repo: "EL4CTEO/godot-skills",
    repoUrl: "https://github.com/EL4CTEO/godot-skills",
    ref: "v2.0.0",
    commit: "8da5d1602949421bc4d01958a8382d0a3801976a",
    compatibility: "Godot 4.8+",
    requirements: [
      "Godot 4.8+ (обычная или .NET-сборка)",
      "Python 3.9+ для вспомогательных скриптов скиллов",
      ".NET 10 SDK — только для C#-проектов",
    ],
    archiveUrl:
      "https://codeload.github.com/EL4CTEO/godot-skills/tar.gz/refs/tags/v2.0.0",
    // Skill directories live under <repo>/skills/<id>/ in the tag archive.
    sourceDir: "skills",
    skillIds: [
      "godot-core", "godot-gdscript", "godot-csharp", "godot-architecture",
      "godot-2d", "godot-3d", "godot-physics", "godot-ui", "godot-input",
      "godot-animation", "godot-shaders-vfx", "godot-audio", "godot-networking",
      "godot-performance", "godot-export-platforms", "godot-testing-debug",
      "godot-navigation-ai", "godot-procedural", "godot-migration",
      "godot-narrative", "godot-modding-dlc", "godot-game-feel", "godot-addons",
    ],
  },
];

const GODOT_SKILLS = [
  ["godot-core", "Godot: ядро (4.8)", "Точка входа для любой задачи Godot 4.8: поиск точных API и сигнатур в установленном движке, headless-запуск и импорт, безопасное редактирование сцен, отличия 4.5–4.8 и переход к специализированным godot-* скиллам.", ["godot", "годот"]],
  ["godot-gdscript", "Godot: GDScript", "Статически типизированный GDScript: структура скрипта, типизированные массивы и словари, сигналы и await, сеттеры, @export, лямбды, match, разбор ошибок и компиляция всех .gd самим движком.", ["gdscript"]],
  ["godot-csharp", "Godot: C#/.NET", "C#/.NET в Godot: настройка проекта, сигналы и интероп, сборка и разбор ошибок компиляции .NET.", ["godot c#", "godot csharp"]],
  ["godot-architecture", "Godot: архитектура проекта", "Структура проекта, автолоады, Resources, сохранения и шины событий без лишних глобалов.", ["архитектура godot"]],
  ["godot-2d", "Godot: 2D", "TileMapLayer, Parallax2D, камеры, пиксель-арт и типовые паттерны 2D-уровней.", ["2d в godot"]],
  ["godot-3d", "Godot: 3D", "Рендереры, освещение, GI, материалы, импорт, камеры, GridMap и CSG-уровни.", ["3d в godot"]],
  ["godot-physics", "Godot: физика", "Jolt, контроллеры персонажа, рейкасты, рагдоллы и отладка столкновений.", []],
  ["godot-ui", "Godot: интерфейс", "Меню, темы, звуки интерфейса, навигация геймпадом и локализация.", ["ui в godot"]],
  ["godot-input", "Godot: ввод", "Переназначение клавиш, геймпады, гироскоп, тачпады и сенсорное управление.", []],
  ["godot-animation", "Godot: анимация", "AnimationTree, Tween, root motion и IK.", []],
  ["godot-shaders-vfx", "Godot: шейдеры и VFX", "Шейдеры, частицы, трейлы, пост-эффекты и проверка шейдеров движком.", ["шейдеры godot"]],
  ["godot-audio", "Godot: звук", "Шины, 3D-звук и адаптивная музыка.", ["аудио godot"]],
  ["godot-networking", "Godot: сеть", "Мультиплеер, RPC, репликация и HTTP.", ["мультиплеер godot"]],
  ["godot-performance", "Godot: производительность", "Профилирование, MultiMesh и потоки.", ["оптимизация godot"]],
  ["godot-export-platforms", "Godot: экспорт и платформы", "Пресеты экспорта, подпись, GitHub Actions, поведение мобильных и Web-сборок.", ["экспорт godot"]],
  ["godot-testing-debug", "Godot: тесты и отладка", "GdUnit4, gdUnit4Net и отладочные сценарии.", ["тесты godot"]],
  ["godot-navigation-ai", "Godot: навигация и AI", "Поиск пути, избегание препятствий, враги и behavior trees.", ["ai godot"]],
  ["godot-procedural", "Godot: процедурная генерация", "Шум, подземелья, пещеры, меши рельефа и чанки.", ["процедурная генерация godot"]],
  ["godot-migration", "Godot: миграция", "Перенос с Godot 3 и старых 4.x на 4.8, портирование с Unity, сканер API.", ["миграция godot"]],
  ["godot-narrative", "Godot: нарратив", "Диалоги, выборы, квесты и катсцены.", ["диалоги godot"]],
  ["godot-modding-dlc", "Godot: моды и DLC", "Загрузка модов, PCK-паки, DLC и патчи.", ["моды godot"]],
  ["godot-game-feel", "Godot: game feel", "Тряска экрана, hit-stop, «сочность» и запись трейлеров.", ["game feel godot"]],
  ["godot-addons", "Godot: аддоны", "Проверка и установка аддонов, курируемый список для 4.8, плагины редактора и tool-скрипты.", ["аддоны godot"]],
];

for (const [id, name, description, aliases] of GODOT_SKILLS) {
  SKILLS.push({
    id,
    name,
    description,
    aliases,
    source: null,
    bundle: "godot-4.8",
    icon: "sports_esports",
  });
}

export function getSkillSourceUrl(id) {
  return SKILLS.find((skill) => skill.id === id)?.source || null;
}

export function getSkillBundle(id) {
  return SKILL_BUNDLES.find((bundle) => bundle.id === id) || null;
}

export function getBundleSkills(bundleId) {
  return SKILLS.filter((skill) => skill.bundle === bundleId);
}

export function matchesSkillActivation(userText, skill) {
  if (typeof userText !== "string" || !userText || !skill) return false;
  const escapedId = skill.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedNames = [skill.name, ...(skill.aliases || [])]
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const requestVerb = "(?:use|using|apply|follow|read|используй|использовать|примени|применить|следуй|прочитай)";
  const pattern = new RegExp(`(?:\\$${escapedId}(?![\\w-])|${requestVerb}\\s+(?:(?:the|этот|этого|эту)\\s+)?(?:(?:skill|скилл)\\s+)?(?:${escapedId}|${escapedNames})(?:\\s+(?:skill|скилл))?(?![\\p{L}\\p{N}_])|(?<![\\p{L}\\p{N}_])${escapedId}\\s+(?:skill|скилл)(?![\\p{L}\\p{N}_]))`, "iu");
  return pattern.test(userText);
}
