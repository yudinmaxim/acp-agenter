// Quality filter for auto-harvested dialogue turns.
//
// Every completed ACP prompt used to become a `turn` memory row. That filled
// project memory and the injected digest with continuations and bare
// acknowledgements ("давай", "продолжай", "кидай коммит") that carry no
// durable information. The heuristic is deliberately conservative: a prompt is
// skipped only when *all* of its tokens are filler/continuation words, so a
// real request that happens to start with "давай" is still harvested.

const LOW_VALUE_TOKENS = new Set([
  // Russian acknowledgements / particles
  "да", "ага", "угу", "ок", "окей", "окай", "хорошо", "ладно", "понял",
  "понятно", "ясно", "принято", "спасибо", "благодарю", "спс", "отлично",
  "супер", "круто", "норм", "нормально", "пожалуйста", "плиз", "плз",
  "ну", "же", "и", "а", "уже", "можно", "ещё", "еще", "привет",
  // Russian continuations / minimal commands
  "давай", "давайте", "продолжай", "продолжи", "продолжим", "продолжаем", "продолжать",
  "дальше", "далее", "едем", "идем", "идём", "погнали", "поехали", "го",
  "пошли", "вперед", "вперёд", "делай", "делаем", "делать", "сделай",
  "сделаем", "сделать", "выполняй", "действуй", "работай", "жги", "кидай",
  "кинь", "дай", "пуш", "пушь", "пушни", "запушь", "запуш", "коммит",
  "коммить", "закоммить", "закоммитай", "закоммитим", "сверь", "проверь",
  "посмотри", "глянь", "смотри", "см", "тест", "тесты", "тестирую",
  "проверка", "ping",
  // English equivalents
  "ok", "okay", "k", "yes", "yeah", "yep", "yup", "sure", "fine", "good",
  "great", "cool", "nice", "thanks", "thank", "you", "thx", "ty", "got",
  "it", "understood", "alright", "right", "continue", "proceed", "go", "on",
  "ahead", "next", "keep", "going", "carry", "lets", "let", "us", "please",
  "pls", "plz", "do", "commit", "push", "now", "more", "again", "then",
  "and", "hi", "hello", "test",
]);

// QWERTY → ЙЦУКЕН: catches commands typed with the wrong keyboard layout
// ("ltkfq rjvvbn" = "кидай коммит").
const LAYOUT_MAP = {
  q: "й", w: "ц", e: "у", r: "к", t: "е", y: "н", u: "г", i: "ш", o: "щ",
  p: "з", "[": "х", "]": "ъ", a: "ф", s: "ы", d: "в", f: "а", g: "п",
  h: "р", j: "о", k: "л", l: "д", ";": "ж", "'": "э", z: "я", x: "ч",
  c: "с", v: "м", b: "и", n: "т", m: "ь", ",": "б", ".": "ю", "/": ".",
  "`": "ё",
};

/** Lowercase, strip punctuation/emoji/digits, collapse whitespace. */
export function normalizePromptText(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[\p{P}\p{S}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function translateLayout(text) {
  return String(text || "")
    .toLowerCase()
    .split("")
    .map((ch) => LAYOUT_MAP[ch] ?? ch)
    .join("");
}

function withinOneEdit(a, b) {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    const diffs = [];
    for (let i = 0; i < la; i += 1) {
      if (a[i] !== b[i]) {
        diffs.push(i);
        if (diffs.length > 2) return false;
      }
    }
    if (diffs.length === 1) return true; // one substitution
    // one adjacent transposition ("адвай" → "давай", "длай" vs "делай" is insert)
    return diffs.length === 2
      && diffs[1] === diffs[0] + 1
      && a[diffs[0]] === b[diffs[1]]
      && a[diffs[1]] === b[diffs[0]];
  }
  // One insertion/deletion.
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < la && j < lb) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    if (skipped) return false;
    skipped = true;
    if (la > lb) i += 1;
    else j += 1;
  }
  return true;
}

function isFillerToken(token) {
  if (LOW_VALUE_TOKENS.has(token)) return true;
  if (token.length < 4) return false;
  // Tolerate one typo/transposition on longer words: "длай", "адвай",
  // "комиты" should still count as the filler they obviously are.
  for (const filler of LOW_VALUE_TOKENS) {
    if (filler.length < 4 || Math.abs(filler.length - token.length) > 1) continue;
    if (withinOneEdit(token, filler)) return true;
  }
  return false;
}

function tokensAllFiller(tokens) {
  return tokens.length > 0 && tokens.every(isFillerToken);
}

/**
 * True when a user prompt is only filler/continuation (or empty).
 * Such a turn is not worth remembering as recent work.
 */
export function isLowValuePrompt(text) {
  const tokens = normalizePromptText(text).split(" ").filter(Boolean);
  if (!tokens.length) return true;
  if (tokensAllFiller(tokens)) return true;
  // Retry as if typed in the other keyboard layout.
  const relayout = normalizePromptText(translateLayout(text)).split(" ").filter(Boolean);
  return tokensAllFiller(relayout);
}

/** Extract the original user text from a harvested turn row. */
export function turnUserText(row) {
  const content = typeof row?.content === "string" ? row.content : "";
  const match = content.match(/^User:\s*([\s\S]*?)(?:\nAssistant:|$)/);
  if (match && match[1].trim()) return match[1].trim();
  return typeof row?.title === "string" ? row.title : "";
}

/** True when a stored row is an auto-harvested turn with a low-value prompt. */
export function isLowValueTurnRow(row) {
  if (!row || row.kind !== "turn" || row.scope !== "thread") return false;
  return isLowValuePrompt(turnUserText(row));
}
