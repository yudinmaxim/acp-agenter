// ⚠️ AGENT/DEV: Bump this by +1 EVERY TIME you change the schema below
// (add/remove/alter a table, column, or index in TABLES). It drives the
// pre-change safety backup in migrate.js: when the stored version is lower,
// one lightweight DB backup is taken before applying schema changes. Forgetting
// to bump only skips that backup — it does NOT break the additive auto-sync.
export const SCHEMA_VERSION = 8;

export const PRAGMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 30000000;
PRAGMA cache_size = -64000;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`;

// Declarative current schema. Used by syncSchemaFromTables() to
// auto-add missing tables/columns/indexes after versioned migrations.
// For destructive changes (drop/rename/type-change), write a migration file.
export const TABLES = {
  _meta: {
    columns: {
      key: "TEXT PRIMARY KEY",
      value: "TEXT NOT NULL",
    },
  },
  settings: {
    columns: {
      id: "INTEGER PRIMARY KEY CHECK (id = 1)",
      data: "TEXT NOT NULL",
    },
  },
  providerConnections: {
    columns: {
      id: "TEXT PRIMARY KEY",
      provider: "TEXT NOT NULL",
      authType: "TEXT NOT NULL",
      name: "TEXT",
      email: "TEXT",
      priority: "INTEGER",
      isActive: "INTEGER DEFAULT 1",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pc_provider ON providerConnections(provider)",
      "CREATE INDEX IF NOT EXISTS idx_pc_provider_active ON providerConnections(provider, isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pc_priority ON providerConnections(provider, priority)",
    ],
  },
  providerNodes: {
    columns: {
      id: "TEXT PRIMARY KEY",
      type: "TEXT",
      name: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_pn_type ON providerNodes(type)"],
  },
  proxyPools: {
    columns: {
      id: "TEXT PRIMARY KEY",
      isActive: "INTEGER DEFAULT 1",
      testStatus: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pp_active ON proxyPools(isActive)",
      "CREATE INDEX IF NOT EXISTS idx_pp_status ON proxyPools(testStatus)",
    ],
  },

  // MCP servers the router hands to every ACP agent in `session/new`. The
  // credentials live inside `data` sealed by @/lib/secretBox, never in clear.
  mcpServers: {
    columns: {
      id: "TEXT PRIMARY KEY",
      isActive: "INTEGER DEFAULT 1",
      testStatus: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_ms_active ON mcpServers(isActive)",
      "CREATE INDEX IF NOT EXISTS idx_ms_status ON mcpServers(testStatus)",
    ],
  },
  apiKeys: {
    columns: {
      id: "TEXT PRIMARY KEY",
      key: "TEXT UNIQUE NOT NULL",
      name: "TEXT",
      machineId: "TEXT",
      isActive: "INTEGER DEFAULT 1",
      createdAt: "TEXT NOT NULL",
      // Per-key access control. Additive columns, picked up by
      // syncSchemaFromTables() on boot; existing rows read as unrestricted (0).
      accessRestricted: "INTEGER DEFAULT 0",
      accessAllow: "TEXT",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_ak_key ON apiKeys(key)"],
  },
  combos: {
    columns: {
      id: "TEXT PRIMARY KEY",
      name: "TEXT UNIQUE NOT NULL",
      kind: "TEXT",
      models: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: ["CREATE INDEX IF NOT EXISTS idx_combo_name ON combos(name)"],
  },
  // Per-caller step budget. Config and counter live in one row on purpose: a
  // limit that is edited must take effect on the next request, and a fuse that
  // resets when the router restarts is not a fuse. `scope` is `key:<id>`,
  // `provider:<id>` or `global`. The counter is spent in a transaction so
  // parallel requests from one agent cannot pass the ceiling together.
  stepBudgets: {
    columns: {
      scope: "TEXT PRIMARY KEY",
      limitSteps: "INTEGER NOT NULL",
      windowMs: "INTEGER NOT NULL",
      usedSteps: "INTEGER NOT NULL DEFAULT 0",
      resetAt: "INTEGER NOT NULL DEFAULT 0",
      updatedAt: "TEXT NOT NULL",
    },
  },
  kv: {
    columns: {
      scope: "TEXT NOT NULL",
      key: "TEXT NOT NULL",
      value: "TEXT NOT NULL",
    },
    primaryKey: "PRIMARY KEY (scope, key)",
    indexes: ["CREATE INDEX IF NOT EXISTS idx_kv_scope ON kv(scope)"],
  },
  usageHistory: {
    columns: {
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      apiKey: "TEXT",
      endpoint: "TEXT",
      promptTokens: "INTEGER DEFAULT 0",
      completionTokens: "INTEGER DEFAULT 0",
      cost: "REAL DEFAULT 0",
      status: "TEXT",
      tokens: "TEXT",
      meta: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_uh_ts ON usageHistory(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_uh_provider ON usageHistory(provider)",
      "CREATE INDEX IF NOT EXISTS idx_uh_model ON usageHistory(model)",
      "CREATE INDEX IF NOT EXISTS idx_uh_conn ON usageHistory(connectionId)",
    ],
  },
  usageDaily: {
    columns: {
      dateKey: "TEXT PRIMARY KEY",
      data: "TEXT NOT NULL",
    },
  },
  acpDialogues: {
    columns: {
      id: "TEXT PRIMARY KEY",
      cwd: "TEXT",
      provider: "TEXT",
      currentModel: "TEXT",
      data: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_ad_cwd ON acpDialogues(cwd)",
      "CREATE INDEX IF NOT EXISTS idx_ad_updated ON acpDialogues(updatedAt DESC)",
    ],
  },
  projectMemory: {
    columns: {
      // INTEGER PK: the FTS5 index joins on rowid, so memory ids must be
      // numeric. Dedupe of harvested turns uses the unique sourceRef.
      id: "INTEGER PRIMARY KEY AUTOINCREMENT",
      projectRoot: "TEXT NOT NULL",
      zedSessionId: "TEXT",
      scope: "TEXT NOT NULL DEFAULT 'project'",
      kind: "TEXT NOT NULL DEFAULT 'note'",
      title: "TEXT",
      content: "TEXT NOT NULL",
      // Structured extras for typed cards (decision: options/chosen/rationale/
      // consequences; structure: module map). JSON, never indexed for search.
      meta: "TEXT",
      source: "TEXT",
      sourceRef: "TEXT",
      status: "TEXT NOT NULL DEFAULT 'active'",
      revision: "INTEGER DEFAULT 0",
      validFrom: "TEXT",
      validTo: "TEXT",
      // Semantic search (phase C2): the float32 vector of title+content, the
      // model that produced it (a model change invalidates it) and when it was
      // written. Additive columns, picked up by the auto-sync above.
      embedding: "BLOB",
      embeddingModel: "TEXT",
      embeddedAt: "TEXT",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_pm_root_scope ON projectMemory(projectRoot, scope, kind)",
      "CREATE INDEX IF NOT EXISTS idx_pm_session ON projectMemory(zedSessionId, revision)",
      "CREATE INDEX IF NOT EXISTS idx_pm_validto ON projectMemory(validTo)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_pm_sourceref ON projectMemory(sourceRef) WHERE sourceRef IS NOT NULL",
    ],
  },
  // Agent teams (orchestration): a roster of named ACP agents bound to one
  // dialogue. `roster`/`plan` are JSON blobs — member shape and plan steps
  // evolve, so they are not normalized into columns.
  teams: {
    columns: {
      id: "TEXT PRIMARY KEY",
      dialogueId: "TEXT NOT NULL",
      name: "TEXT NOT NULL",
      lead: "TEXT",
      roster: "TEXT NOT NULL",
      plan: "TEXT",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_teams_dialogue ON teams(dialogueId)",
      "CREATE INDEX IF NOT EXISTS idx_teams_name ON teams(name)",
    ],
  },
  // Shared agent-facing blackboard: structured work notes tagged by author.
  // Operational context for the team — durable knowledge belongs in
  // projectMemory instead. expiresAt is reserved for TTL compaction.
  teamBlackboard: {
    columns: {
      id: "TEXT PRIMARY KEY",
      teamId: "TEXT NOT NULL",
      author: "TEXT NOT NULL",
      kind: "TEXT NOT NULL DEFAULT 'note'",
      title: "TEXT",
      body: "TEXT NOT NULL",
      refs: "TEXT",
      status: "TEXT NOT NULL DEFAULT 'open'",
      createdAt: "TEXT NOT NULL",
      expiresAt: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_tbb_team ON teamBlackboard(teamId, createdAt DESC)",
      "CREATE INDEX IF NOT EXISTS idx_tbb_author ON teamBlackboard(teamId, author)",
    ],
  },
  // Addressed mail between team members. `toAgent` is a member name or the
  // literal "all" for broadcasts; "lead" is resolved to the lead's name at
  // send time so reads never need alias handling.
  teamInbox: {
    columns: {
      id: "TEXT PRIMARY KEY",
      teamId: "TEXT NOT NULL",
      toAgent: "TEXT NOT NULL",
      fromAgent: "TEXT NOT NULL",
      kind: "TEXT NOT NULL DEFAULT 'message'",
      body: "TEXT NOT NULL",
      refs: "TEXT",
      status: "TEXT NOT NULL DEFAULT 'pending'",
      createdAt: "TEXT NOT NULL",
      readAt: "TEXT",
      answeredAt: "TEXT",
      // Broadcasts (toAgent='all') stay pending until every roster member has
      // read them; readBy tracks who already has (JSON array of agent names).
      readBy: "TEXT",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_ti_team_to ON teamInbox(teamId, toAgent, status)",
      "CREATE INDEX IF NOT EXISTS idx_ti_team_created ON teamInbox(teamId, createdAt DESC)",
    ],
  },
  // Plan steps created by team_delegate: {agent, brief, deps[]} ordered by
  // creation. Status lifecycle: assigned → done (team_done) / cancelled.
  teamPlanSteps: {
    columns: {
      id: "TEXT PRIMARY KEY",
      teamId: "TEXT NOT NULL",
      agent: "TEXT NOT NULL",
      brief: "TEXT NOT NULL",
      deps: "TEXT",
      status: "TEXT NOT NULL DEFAULT 'assigned'",
      createdBy: "TEXT NOT NULL",
      createdAt: "TEXT NOT NULL",
      updatedAt: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_tps_team ON teamPlanSteps(teamId, createdAt)",
      "CREATE INDEX IF NOT EXISTS idx_tps_agent ON teamPlanSteps(teamId, agent, status)",
    ],
  },
  requestDetails: {
    columns: {
      id: "TEXT PRIMARY KEY",
      timestamp: "TEXT NOT NULL",
      provider: "TEXT",
      model: "TEXT",
      connectionId: "TEXT",
      status: "TEXT",
      data: "TEXT NOT NULL",
    },
    indexes: [
      "CREATE INDEX IF NOT EXISTS idx_rd_ts ON requestDetails(timestamp DESC)",
      "CREATE INDEX IF NOT EXISTS idx_rd_provider ON requestDetails(provider)",
      "CREATE INDEX IF NOT EXISTS idx_rd_model ON requestDetails(model)",
      "CREATE INDEX IF NOT EXISTS idx_rd_conn ON requestDetails(connectionId)",
    ],
  },
};

export function buildCreateTableSql(name, def) {
  const cols = Object.entries(def.columns).map(([k, v]) => `${k} ${v}`);
  if (def.primaryKey) cols.push(def.primaryKey);
  return `CREATE TABLE IF NOT EXISTS ${name} (${cols.join(", ")})`;
}
