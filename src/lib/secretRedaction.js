// Shared best-effort secret redaction for text that crosses trust boundaries
// (ACP cross-provider replay, project-memory storage/search results).
// NOT a guarantee: exotic secret formats still pass through. Callers that
// need stronger guarantees must apply their own policy.

const SECRET_REDACTIONS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted:private-key]"],
  [/\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|glpat|npm|xox[baprs])-[A-Za-z0-9_-]{8,}\b/g, "[redacted:token]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted:aws-key]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{10,}/g, "Bearer [redacted:token]"],
  [/((?:api[_-]?key|apikey|secret|token|password|passwd|pwd)\s*[:=]\s*["']?)[^\s"']{6,}/gi, "$1[redacted]"],
];

export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return text;
  let out = text;
  for (const [pattern, replacement] of SECRET_REDACTIONS) out = out.replace(pattern, replacement);
  return out;
}
