import { describe, it, expect } from "vitest";
import { renderMarkdown, sanitizeMarkdownHref } from "../../src/shared/utils/markdown.js";

describe("dialogue Markdown renderer", () => {
  it("renders headings, lists, code, tables and soft line breaks", () => {
    const html = renderMarkdown([
      "## Заголовок",
      "",
      "- один",
      "- два",
      "",
      "```js",
      "const x = 1;",
      "```",
      "",
      "| a | b |",
      "| - | - |",
      "| 1 | 2 |",
      "",
      "line1",
      "line2",
    ].join("\n"));

    expect(html).toContain("<h2>Заголовок</h2>");
    expect(html).toContain("<ul>");
    expect(html).toContain("<li>один</li>");
    expect(html).toContain('<code class="language-js">const x = 1;');
    expect(html).toContain("<table>");
    expect(html).toContain("line1<br>line2");
  });

  it("escapes raw HTML instead of injecting it", () => {
    const html = renderMarkdown('<img src=x onerror="alert(1)">\n\n<script>alert(2)</script>');
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img");
    expect(html).toContain("&lt;script");
  });

  it("strips dangerous links and images but keeps safe links", () => {
    const html = renderMarkdown("[bad](javascript:alert(1)) [ok](https://example.com) ![bad](data:image/svg+xml,x)");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:image");
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">ok</a>');
    expect(html).toContain("bad");
  });

  it("validates link schemes conservatively", () => {
    expect(sanitizeMarkdownHref("https://example.com/a")).toBe("https://example.com/a");
    expect(sanitizeMarkdownHref("mailto:a@example.com")).toBe("mailto:a@example.com");
    expect(sanitizeMarkdownHref("/dashboard/dialogues")).toBe("/dashboard/dialogues");
    expect(sanitizeMarkdownHref("#section")).toBe("#section");
    expect(sanitizeMarkdownHref("javascript:alert(1)")).toBeNull();
    expect(sanitizeMarkdownHref("  java\nscript:alert(1)")).toBeNull();
    expect(sanitizeMarkdownHref("java&#x73;cript:alert(1)")).toBeNull();
    expect(sanitizeMarkdownHref("data:text/html,<script>")).toBeNull();
    expect(sanitizeMarkdownHref("")).toBeNull();
  });
});
