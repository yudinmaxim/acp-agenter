// ACP `mcpServers` shape normalization.
//
// devin's bundled agent-client-protocol-schema treats `args` and `env` as
// required on the stdio variant. A `{name, command}` entry therefore fails the
// untagged `McpServer` union with -32602 and kills the whole session. These
// tests pin the additive normalizer that runs at the child boundary.

import { describe, it, expect } from "vitest";
import { normalizeAcpMcpServers } from "@/lib/mcp/acpServers";

describe("normalizeAcpMcpServers", () => {
  it("returns an empty array for missing or malformed input", () => {
    expect(normalizeAcpMcpServers(undefined)).toEqual([]);
    expect(normalizeAcpMcpServers(null)).toEqual([]);
    expect(normalizeAcpMcpServers("nope")).toEqual([]);
    expect(normalizeAcpMcpServers({ name: "x" })).toEqual([]);
  });

  it("fills args and env on a bare stdio entry", () => {
    const [out] = normalizeAcpMcpServers([{ name: "sqlang", command: "/usr/bin/sqlang" }]);
    expect(out).toEqual({ name: "sqlang", command: "/usr/bin/sqlang", args: [], env: [] });
  });

  it("keeps existing args and env untouched", () => {
    const input = {
      name: "hostrunner",
      command: "/usr/bin/node",
      args: ["plugin.mjs"],
      env: [{ name: "A", value: "1" }],
    };
    expect(normalizeAcpMcpServers([input])[0]).toEqual(input);
  });

  it("translates an env object map into the ACP sequence shape", () => {
    const [out] = normalizeAcpMcpServers([
      { name: "x", command: "/bin/x", env: { FOO: "bar", NUM: 2 } },
    ]);
    expect(out.env).toEqual([
      { name: "FOO", value: "bar" },
      { name: "NUM", value: "2" },
    ]);
  });

  it("translates NAME=VALUE strings and coerces values to strings", () => {
    const [out] = normalizeAcpMcpServers([
      { name: "x", command: "/bin/x", env: ["FOO=bar=baz", "FLAG", { name: "N", value: 3 }] },
    ]);
    expect(out.env).toEqual([
      { name: "FOO", value: "bar=baz" },
      { name: "FLAG", value: "" },
      { name: "N", value: "3" },
    ]);
  });

  it("normalizes an explicit stdio type but leaves http/sse entries alone", () => {
    const http = { type: "http", name: "mem", url: "http://x/mcp", headers: [] };
    const explicit = { type: "stdio", name: "x", command: "/bin/x" };
    const out = normalizeAcpMcpServers([http, explicit]);
    expect(out[0]).toBe(http);
    expect(out[1]).toEqual({ type: "stdio", name: "x", command: "/bin/x", args: [], env: [] });
  });

  it("does not invent fields for entries it cannot classify", () => {
    const weird = { name: "bad", type: "something" };
    expect(normalizeAcpMcpServers([weird])[0]).toBe(weird);
  });
});
