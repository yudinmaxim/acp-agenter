// Installable agent skills managed by the dashboard and ACP prompt bridge.
// Remote sources are fixed to this repository; the API never accepts arbitrary URLs.
const REPO = "yudinmaxim/acp-agenter";
const BRANCH = "max";
const RAW_BASE = `https://raw.githubusercontent.com/${REPO}/refs/heads/${BRANCH}/skills`;

export const SKILLS_REPO_URL = `https://github.com/${REPO}`;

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
    description: "Объясняет, как выполнять команды на хосте из контейнера через hostrunner: Docker/Compose, read-only exec, тесты, а также подъём и проверку изолированного E2E-стека science-to-regions.",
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

export function getSkillSourceUrl(id) {
  return SKILLS.find((skill) => skill.id === id)?.source || null;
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
