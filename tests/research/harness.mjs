// Research harness for §13.0a — ACP context-sync scenarios.
// Isolated diagnostic artifact, NOT a product test: all children are fake,
// DATA_DIR points at a temp dir, no real agent binaries or network.
//
// The fake child records every session/prompt payload verbatim so tests can
// diff "what the child actually received" against "what the dialogue stored".

export const CWD = "/tmp/acp-research-project";

// A scripted fake ACP child. Behaviour knobs:
//   - autoReply: text emitted as agent_message_chunk before the result
//   - failNext: next session/prompt answers with an RPC error
//   - partialThenFail: emit autoReply chunks, then answer with an error
//   - resumeOk: when opened with resumeSessionId, mark resumed=true (native
//     session/load supported); otherwise resumed=false (fresh session/new)
//   - silent: never answer the prompt result (tests timeouts externally)
//   - hangUpdates: emit updates but withhold the final result until released
export function makeChild({ provider, autoReply = `reply-${provider}`, failNext = false, partialThenFail = false, resumeOk = true, resumed = false, silent = false } = {}) {
  const prompts = [];
  const state = {
    provider,
    sessionId: `${provider}-sess-${Math.random().toString(36).slice(2, 8)}`,
    catalog: [],
    currentModel: "model-x",
    resumed,
    // Pretend the agent supports a native execution mode so the server does
    // not prepend the "[AcpAgenter execution mode]" instruction block —
    // keeps prompt payloads clean for diffing.
    sessionMode: { values: { development: "dev", planning: "plan" } },
    prompts,
    pendingRelease: null,
    failArmed: failNext,
    partialArmed: partialThenFail,
  };

  let listener = null;
  let nextId = 1;

  const emit = (msg) => listener?.(msg);

  state.sendRpc = (method, params) => {
    const id = nextId++;
    if (method === "session/prompt") {
      prompts.push(JSON.parse(JSON.stringify(params.prompt)));
      const replyText = typeof autoReply === "function" ? autoReply(params) : autoReply;
      setTimeout(() => {
        if (state.failArmed) {
          state.failArmed = false;
          emit({ id, error: { code: -32000, message: `scripted failure for ${provider}` } });
          return;
        }
        if (replyText) {
          // chunk the reply into a few updates like a real agent
          for (const part of String(replyText).match(/.{1,20}/gs) || []) {
            emit({
              method: "session/update",
              params: {
                sessionId: state.sessionId,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } },
              },
            });
          }
        }
        if (state.partialArmed) {
          state.partialArmed = false;
          emit({ id, error: { code: -32000, message: `died mid-turn for ${provider}` } });
          return;
        }
        if (silent) return; // never resolve — caller must cancel/timeout
        emit({ id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
      }, 1);
    } else {
      setTimeout(() => emit({ id, result: {} }), 1);
    }
    return id;
  };

  state.sendRpcRaw = (msg) => {
    // notifications and client-bound requests from the child
    return true;
  };

  state.onMessage = (fn) => {
    listener = fn;
    return () => { if (listener === fn) listener = null; };
  };

  state.dispose = () => {};

  state.release = () => state.pendingRelease?.();
  return state;
}

// openChild factory: keeps a registry of children per provider, honours
// resumeSessionId (marks resumed when the provider "supports" it), and
// records every open for assertions.
export function makeOpenChild(registry, { resumeOkProviders = null } = {}) {
  const opens = [];
  return async ({ model, resumeSessionId, cwd }) => {
    const provider = String(model || "prov-a").split(/[/:]/)[0];
    opens.push({ provider, model, resumeSessionId, cwd });
    const canResume = resumeOkProviders ? resumeOkProviders.has(provider) : true;
    if (!registry.has(provider)) {
      registry.set(provider, makeChild({ provider }));
    }
    const child = registry.get(provider);
    // A natively-resumed child gets a fresh RPC session id space but keeps
    // provider identity; `resumed` tells the server to seed awareness from
    // the persisted watermark instead of 0.
    child.resumed = Boolean(resumeSessionId && canResume);
    if (resumeSessionId && canResume) child.sessionId = resumeSessionId;
    return child;
  };
}

export function harness({ openChild, modelCatalog, dataDir } = {}) {
  const out = [];
  // server.js is imported lazily by callers AFTER DATA_DIR is set; this
  // factory assumes createAcpServer is passed in or imported dynamically.
  throw new Error("use harnessFor(serverModule) — see research test files");
}

export async function buildServer(createAcpServer, { openChild, modelCatalog } = {}) {
  const out = [];
  const registry = new Map();
  const server = createAcpServer({
    write: (frame) => out.push(frame),
    openChild: openChild ?? makeOpenChild(registry),
    modelCatalog: modelCatalog ?? (() => [
      { modelId: "prov-a/model-a", name: "A" },
      { modelId: "prov-b/model-b", name: "B" },
      { modelId: "prov-c/model-c", name: "C" },
    ]),
    log: () => {},
    clientInfo: { name: "research", version: "0" },
  });
  return { server, out, registry };
}

export const req = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
export const textOf = (prompt) =>
  (Array.isArray(prompt) ? prompt : [])
    .map((b) => (b?.type === "text" ? b.text : `[non-text:${b?.type}]`))
    .join("\n");

export function extractPrefix(prompt) {
  const blocks = Array.isArray(prompt) ? prompt : [];
  // The context prefix is merged ahead of the real request, but it is not
  // guaranteed to be block 0: environment notes / project memory are
  // prepended before it. Find the block, don't assume its position.
  const block = blocks.find((b) => b?.type === "text" && b.text?.includes("[Context update]"));
  if (!block) return null;
  const end = block.text.lastIndexOf("[End of update]");
  return end === -1 ? block.text : block.text.slice(0, end + "[End of update]".length);
}

export function extractUserText(prompt) {
  const blocks = Array.isArray(prompt) ? prompt : [];
  // last text block is the user's actual request (prefix/skill/mode blocks precede it)
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]?.type === "text") return blocks[i].text;
  }
  return "";
}
