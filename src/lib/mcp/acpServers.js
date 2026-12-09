// Shape normalization for ACP `mcpServers` entries.
//
// The ACP schema (agent-client-protocol-schema 1.x) makes `args` and `env`
// required on the stdio variant. A stdio entry that omits them — even when the
// server simply has no arguments or environment — fails the untagged
// `McpServer` union with:
//
//   -32602 Invalid params: data did not match any variant of untagged enum McpServer
//
// and takes the entire session down, not just that one MCP server. devin's
// bundled schema is strict about this; cursor-agent happened to tolerate the
// missing field, which is why the bug only showed up on devin.
//
// Normalization is additive: existing values are preserved and http/sse/acp
// entries are returned untouched. That makes it safe to run on servers we did
// not build ourselves (Zed forwards its own list through acp-agenter).

function normalizeEnv(env) {
  if (Array.isArray(env)) {
    return env.map((entry) => {
      if (typeof entry === "string") {
        const eq = entry.indexOf("=");
        return eq === -1
          ? { name: entry, value: "" }
          : { name: entry.slice(0, eq), value: entry.slice(eq + 1) };
      }
      if (entry && typeof entry === "object" && typeof entry.name === "string") {
        return { ...entry, value: entry.value == null ? "" : String(entry.value) };
      }
      return entry;
    });
  }
  // Some clients (and devin's own config.json) express the environment as an
  // object map. ACP wants the sequence form, so translate instead of rejecting.
  if (env && typeof env === "object") {
    return Object.entries(env).map(([name, value]) => ({
      name,
      value: value == null ? "" : String(value),
    }));
  }
  return [];
}

/**
 * Return a copy of `servers` where every stdio entry has array `args`/`env`.
 *
 * @param {unknown} servers  ACP `mcpServers` value (may be missing/malformed)
 * @returns {Array<object>}  a new array; never throws
 */
export function normalizeAcpMcpServers(servers) {
  if (!Array.isArray(servers)) return [];
  return servers.map((server) => {
    if (!server || typeof server !== "object") return server;
    const isStdio =
      (server.type === undefined || server.type === "stdio") &&
      typeof server.command === "string";
    if (!isStdio) return server;
    return {
      ...server,
      args: Array.isArray(server.args) ? server.args : [],
      env: normalizeEnv(server.env),
    };
  });
}
