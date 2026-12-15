import { Marked } from "marked";

const ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ESCAPE_MAP[char]);
}

/**
 * Allow only http(s), mailto, tel and same-origin/relative links. Reject
 * javascript:/data:/vbscript: and entity-obfuscated schemes.
 */
export function sanitizeMarkdownHref(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const compact = raw.replace(/[\u0000-\u0020\u007f]+/g, "");
  if (!compact) return null;
  if (/^(https?|mailto|tel):/i.test(compact)) return raw;
  // Any non-whitelisted colon (including entity-obfuscated `java&#x73;cript:`)
  // is treated as an unsafe scheme; bare relative links have no colon.
  if (compact.includes(":")) return null;
  return raw;
}

// marked copies own enumerable properties from the renderer override object,
// so use a plain object instead of class prototype methods.
const safeRenderer = {
  html({ text }) {
    // Never pass raw HTML from an agent through; show it as literal text.
    return escapeHtml(text);
  },

  link(token) {
    const label = this.parser.parseInline(token.tokens);
    const href = sanitizeMarkdownHref(token.href);
    if (!href) return label;
    const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
    const external = /^https?:/i.test(href);
    const rel = external ? ' target="_blank" rel="noopener noreferrer"' : "";
    return `<a href="${escapeHtml(href)}"${title}${rel}>${label}</a>`;
  },

  image(token) {
    const alt = escapeHtml(token.text || token.src || "");
    const src = sanitizeMarkdownHref(token.src);
    if (!src || /^(mailto|tel):/i.test(src)) return alt;
    const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
    return `<img src="${escapeHtml(src)}" alt="${alt}"${title} loading="lazy" decoding="async" />`;
  },
};

const markdown = new Marked();
markdown.use({
  gfm: true,
  breaks: true,
  renderer: safeRenderer,
});

/** Render agent Markdown to sanitized HTML. */
export function renderMarkdown(value) {
  const text = String(value ?? "");
  if (!text.trim()) return "";
  return markdown.parse(text, { async: false });
}
