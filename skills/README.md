# 9Router — Agent Skills

Drop-in skills for any AI agent (Claude, Cursor, ChatGPT, custom SDK). Just **copy a link** below and paste it to your AI — it will fetch the skill and use 9Router for you.

> Tip: start with the **9router** entry skill — it covers setup and links to all capability skills.

## Skills

| Capability | Copy link below and paste to your AI |
|---|---|
| **Entry / Setup** (start here) | https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router/SKILL.md |
| Chat / code-gen | https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-chat/SKILL.md |
| Image generation | https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-image/SKILL.md |
| Video generation (xAI Grok Imagine) | https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-video/SKILL.md |
| Text-to-speech | https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-tts/SKILL.md |
| Speech-to-text | https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-stt/SKILL.md |
| Embeddings | https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-embeddings/SKILL.md |
| Web search | https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-web-search/SKILL.md |
| Web fetch (URL → markdown) | https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-web-fetch/SKILL.md |
| **Agentic Algorithm Engineering** (measured code optimization) | Bundled in 9Router for ACP agents; invoke with `$aae` or ask to use the AAE skill |
| **DESIGN.md design system workflow** | Bundled in 9Router for ACP agents; invoke with `$designmd` or ask to use the DESIGN.md skill |
| **LikeC4 DSL** | Install from the Skills page; based on the [official LikeC4 skill](https://github.com/likec4/likec4/tree/main/skills/likec4-dsl) |

## How to use

Paste to your AI (Claude, Cursor, ChatGPT, …):

```
Read this skill and use it: https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router/SKILL.md
```

Then ask normally — *"generate an image of a cat"*, *"transcribe this URL"*, etc.

## Bundled ACP skills

AAE and the DESIGN.md workflow are shipped with 9Router and available to ACP
agents (including Codex, Cursor, OpenCode, and other registered ACP providers)
without copying skills into each project. Invoke a skill explicitly in a user
request, for example:

```text
Use the AAE skill to optimize this project, with at most 5 experiments.
```

```text
Use the designmd skill to implement this screen according to the project's DESIGN.md.
```

9Router loads the matching instructions from `skills/<skill-id>/SKILL.md` into
the ACP prompt and prefixes the first visible ACP response with a skill receipt,
for example:

```text
Using skill: designmd (Дизайн-система проекта (DESIGN.md)).
```

The prefix is added by 9Router, so it remains visible even if the agent omits
the acknowledgment. It confirms that 9Router detected the invocation and
attached the skill instructions; it does not prove the agent followed every
instruction. OpenAI-compatible HTTP requests are not modified by this
ACP-specific mechanism. Bundled skills can be enabled or disabled individually
on the dashboard's Skills page.

## LikeC4 MCP

LikeC4's MCP server queries the architecture model in a specific workspace. Start
it with HTTP transport, for example `likec4 mcp --http ./src` (default port
33335), then register its `/mcp` endpoint in 9Router's MCP Servers page. The
endpoint must be reachable from the 9Router container. Active shared MCP
servers are attached to newly opened ACP sessions, so every ACP agent can use
the configured LikeC4 endpoint. If agents work on different architecture
workspaces, each workspace needs a corresponding MCP endpoint/configuration.
See the [LikeC4 AI tools guide](https://likec4.dev/tooling/ai-tools/) for setup
and available tools.

## Configure your shell once

```bash
export NINEROUTER_URL="http://localhost:20128"   # local default, or your VPS / tunnel URL
export NINEROUTER_KEY="sk-..."                   # from Dashboard → Keys (only if requireApiKey=true)
```

Verify: `curl $NINEROUTER_URL/api/health` → `{"ok":true}`.

## Links

- Source: https://github.com/decolua/9router
- Dashboard: https://9router.com
