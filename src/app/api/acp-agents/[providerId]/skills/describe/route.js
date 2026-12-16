import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

function stripTags(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#(?:0*(\d+)|0*x([0-9a-f]+));/gi, (_, dec, hex) =>
      String.fromCodePoint(Number.parseInt(dec || hex, dec ? 10 : 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * GET /api/acp-agents/<id>/skills/describe?name=...&description=...
 *
 * Best-effort web lookup for a skill name. Uses DuckDuckGo HTML endpoint (no API
 * key) and returns extracted snippets so the operator can understand what an
 * unfamiliar skill does without leaving the dashboard.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const name = String(searchParams.get("name") || "").trim().slice(0, 120);
  const description = String(searchParams.get("description") || "").trim().slice(0, 200);
  if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });

  const q = `${name} ${description} agent skill`.trim();
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;

  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9,ru;q=0.8",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return NextResponse.json({ error: `Search failed (HTTP ${res.status})`, results: [] });
    }
    const html = await res.text();

    const results = [];
    // DDG HTML results: <a class="result__a" href="...">title</a> ... <a class="result__snippet">snippet</a>
    const blockRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>)/gi;
    let m;
    while ((m = blockRe.exec(html)) && results.length < 5) {
      const href = stripTags(m[1]);
      const title = stripTags(m[2]);
      const snippet = stripTags(m[3] || m[4] || "");
      if (!title && !snippet) continue;
      // DDG wraps redirect URLs; keep as-is (safe to show).
      results.push({ title, snippet, url: href });
    }

    return NextResponse.json({ query: q, results });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Search failed", results: [] });
  }
}
