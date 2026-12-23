import fs from 'fs';
import path from 'path';
import { getDb } from './sqlite';
import { seedAiDefaults } from './aiSeed';

/**
 * ==========================================================================
 * UNIPROMET IT ADMIN - AI PLATFORMA (Uni AI + AI administracija)
 * Šema AI jezgra (poglavlje 4 plana: docs/AI_PLATFORMA_PLAN.md).
 *
 * Baza je jedini izvor istine: razgovori, pravila, znanje i potrošnja žive ovde,
 * a provajder (Anthropic API, Claude CLI, kasnije lokalni LLM) je samo adapter.
 * Ključevi provajdera se NE čuvaju u bazi - samo naziv promenljive iz .env.
 * Kolone za vektore (sqlite-vec) dolaze tek u F4b.
 * ==========================================================================
 */

/**
 * F0: uklanjanje NOLEKO prototipa „AI agent prototip" (jednom, na svakom serveru).
 * Brišu se njegove tabele, prava u rolama i prazan radni folder CLI-ja.
 * Nove AI tabele namerno nemaju imena ai_conversations / ai_messages.
 */
function removeNolekoPrototype(): void {
  const db = getDb();
  db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS ai_messages');
    db.exec('DROP TABLE IF EXISTS ai_conversations');
    db.prepare("DELETE FROM role_permissions WHERE permission_key = 'noleko.agent_prototip'").run();
  })();
  try {
    fs.rmSync(path.join(process.cwd(), 'data', 'ai-agent-workspace'), { recursive: true, force: true });
  } catch { /* folder je zauzet ili ne postoji - nije bitno */ }
}

const SCHEMA = `
  /* ---------- Provajderi i modeli ---------- */
  CREATE TABLE IF NOT EXISTS ai_providers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL CHECK (type IN ('anthropic', 'claude_cli', 'openai_compat')),
    name TEXT NOT NULL UNIQUE,
    base_url TEXT NOT NULL DEFAULT '',
    api_key_env TEXT NOT NULL DEFAULT '',
    local INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL DEFAULT 'primary' CHECK (role IN ('primary', 'reserve')),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS ai_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider_id INTEGER NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    tier TEXT NOT NULL DEFAULT '',
    context_window INTEGER NOT NULL DEFAULT 0,
    max_output INTEGER NOT NULL DEFAULT 0,
    price_input REAL NOT NULL DEFAULT 0,
    price_output REAL NOT NULL DEFAULT 0,
    price_cache_write REAL NOT NULL DEFAULT 0,
    price_cache_write_1h REAL NOT NULL DEFAULT 0,
    price_cache_read REAL NOT NULL DEFAULT 0,
    long_prompt_threshold INTEGER NOT NULL DEFAULT 0,
    long_prompt_multiplier REAL NOT NULL DEFAULT 1,
    capabilities TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'aktivan' CHECK (status IN ('aktivan', 'zastareo')),
    created_at TEXT NOT NULL,
    updated_at TEXT,
    UNIQUE (provider_id, model_id)
  );

  /* ---------- Struktura: sekcije i agenti ---------- */
  CREATE TABLE IF NOT EXISTS ai_sections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    permission_key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    sensitive INTEGER NOT NULL DEFAULT 0,
    allowed_providers TEXT NOT NULL DEFAULT '[]',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS ai_section_models (
    section_id INTEGER NOT NULL REFERENCES ai_sections(id) ON DELETE CASCADE,
    model_id INTEGER NOT NULL REFERENCES ai_models(id) ON DELETE CASCADE,
    is_default INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (section_id, model_id)
  );

  CREATE TABLE IF NOT EXISTS ai_agents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('master', 'section', 'service', 'improvement')),
    agent_key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    section_id INTEGER REFERENCES ai_sections(id) ON DELETE SET NULL,
    model_id INTEGER REFERENCES ai_models(id) ON DELETE SET NULL,
    effort TEXT NOT NULL DEFAULT 'medium',
    max_tokens INTEGER NOT NULL DEFAULT 4096,
    memory_mode TEXT NOT NULL DEFAULT 'trajna' CHECK (memory_mode IN ('trajna', 'bez_pamcenja')),
    cache_ttl TEXT NOT NULL DEFAULT '5m' CHECK (cache_ttl IN ('5m', '1h')),
    io_schema TEXT NOT NULL DEFAULT '{}',
    capability_card TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS ai_agent_links (
    caller_agent_id INTEGER NOT NULL REFERENCES ai_agents(id) ON DELETE CASCADE,
    callee_agent_id INTEGER NOT NULL REFERENCES ai_agents(id) ON DELETE CASCADE,
    PRIMARY KEY (caller_agent_id, callee_agent_id)
  );

  /* ---------- Pravila (verzionisana: nacrt -> objavljeno -> arhivirano) ---------- */
  CREATE TABLE IF NOT EXISTS ai_instructions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL CHECK (level IN ('global', 'master', 'section', 'agent')),
    scope_id INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    published_version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS ai_instruction_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    instruction_id INTEGER NOT NULL REFERENCES ai_instructions(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'nacrt' CHECK (status IN ('nacrt', 'objavljeno', 'arhivirano')),
    token_estimate INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE (instruction_id, version)
  );

  /* ---------- Znanje (pretraga: FTS5 trigram; vektori tek u F4b) ---------- */
  CREATE TABLE IF NOT EXISTS ai_knowledge (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'tekst' CHECK (type IN ('tekst', 'dokument', 'generisano')),
    source TEXT NOT NULL DEFAULT '',
    original_path TEXT NOT NULL DEFAULT '',
    published_version INTEGER NOT NULL DEFAULT 0,
    valid_from TEXT,
    always_in_context INTEGER NOT NULL DEFAULT 0,
    token_estimate INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS ai_knowledge_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    knowledge_id INTEGER NOT NULL REFERENCES ai_knowledge(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    original_path TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'nacrt' CHECK (status IN ('nacrt', 'objavljeno', 'arhivirano')),
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE (knowledge_id, version)
  );

  CREATE TABLE IF NOT EXISTS ai_knowledge_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    knowledge_id INTEGER NOT NULL REFERENCES ai_knowledge(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    chunk_no INTEGER NOT NULL,
    text TEXT NOT NULL,
    context_sentence TEXT NOT NULL DEFAULT '',
    page_label TEXT NOT NULL DEFAULT '',
    UNIQUE (knowledge_id, version, chunk_no)
  );

  CREATE TABLE IF NOT EXISTS ai_knowledge_links (
    knowledge_id INTEGER NOT NULL REFERENCES ai_knowledge(id) ON DELETE CASCADE,
    target_type TEXT NOT NULL CHECK (target_type IN ('section', 'agent')),
    target_id INTEGER NOT NULL,
    PRIMARY KEY (knowledge_id, target_type, target_id)
  );

  /* ---------- Razgovori ---------- */
  CREATE TABLE IF NOT EXISTS ai_sessions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'service')),
    user_id TEXT NOT NULL DEFAULT '',
    user_email TEXT NOT NULL DEFAULT '',
    agent_id INTEGER REFERENCES ai_agents(id) ON DELETE SET NULL,
    title TEXT NOT NULL DEFAULT '',
    provider_id INTEGER REFERENCES ai_providers(id) ON DELETE SET NULL,
    model_id INTEGER REFERENCES ai_models(id) ON DELETE SET NULL,
    starred INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'aktivna',
    created_at TEXT NOT NULL,
    last_activity_at TEXT NOT NULL,
    context_tokens INTEGER NOT NULL DEFAULT 0,
    context_window INTEGER NOT NULL DEFAULT 0,
    rules_versions TEXT NOT NULL DEFAULT '{}'
  );

  CREATE TABLE IF NOT EXISTS ai_session_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content TEXT NOT NULL,
    agent_id INTEGER,
    run_id TEXT,
    created_at TEXT NOT NULL
  );

  /* Maskiranje: veza token -> matični broj ostaje lokalna, nikad ne ide provajderu */
  CREATE TABLE IF NOT EXISTS ai_pseudonyms (
    session_id TEXT NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'employee',
    local_ref TEXT NOT NULL,
    PRIMARY KEY (session_id, token),
    UNIQUE (session_id, kind, local_ref)
  );

  /* ---------- Memorija korisnika ---------- */
  CREATE TABLE IF NOT EXISTS ai_user_memory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('personal', 'section', 'session')),
    scope_id TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'file', 'agent')),
    token_estimate INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  /* ---------- Unapređenje ---------- */
  CREATE TABLE IF NOT EXISTS ai_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    user_id TEXT NOT NULL DEFAULT '',
    rating TEXT NOT NULL DEFAULT '' CHECK (rating IN ('', 'up', 'down')),
    reason TEXT NOT NULL DEFAULT '',
    correction TEXT NOT NULL DEFAULT '',
    shared INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_test_cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    section_id INTEGER NOT NULL REFERENCES ai_sections(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'obican' CHECK (kind IN ('obican', 'napadni')),
    question TEXT NOT NULL,
    expected TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT '',
    expected_source TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_test_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    config_version TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT '',
    cost_usd REAL NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_proposals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER REFERENCES ai_agents(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('znanje', 'pravilo', 'model', 'alat', 'kartica')),
    content TEXT NOT NULL,
    test_result TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'na_cekanju' CHECK (status IN ('na_cekanju', 'odobren', 'odbijen')),
    created_at TEXT NOT NULL,
    decided_by TEXT NOT NULL DEFAULT '',
    decided_at TEXT,
    section_id INTEGER,
    title TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL DEFAULT '{}',
    test_details TEXT NOT NULL DEFAULT '{}',
    improvement_run_id INTEGER,
    applied_note TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS ai_findings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content TEXT NOT NULL,
    source_agent_id INTEGER REFERENCES ai_agents(id) ON DELETE SET NULL,
    section_id INTEGER REFERENCES ai_sections(id) ON DELETE CASCADE,
    valid_until TEXT,
    created_at TEXT NOT NULL
  );

  /* ---------- Potrošnja (ai_runs je bez sadržaja) ---------- */
  CREATE TABLE IF NOT EXISTS ai_runs (
    id TEXT PRIMARY KEY,
    root_run_id TEXT NOT NULL,
    parent_run_id TEXT,
    session_id TEXT,
    user_id TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user', 'service', 'code')),
    agent_id INTEGER,
    section_id INTEGER,
    provider_id INTEGER,
    model_row_id INTEGER,
    model TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    stop_reason TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    rules_versions TEXT NOT NULL DEFAULT '{}',
    knowledge_chunk_ids TEXT NOT NULL DEFAULT '[]',
    provider_request_id TEXT NOT NULL DEFAULT '',
    fallback_from INTEGER,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_usage_monthly (
    month TEXT NOT NULL,
    dimension TEXT NOT NULL CHECK (dimension IN ('user', 'section', 'agent', 'model')),
    dimension_key TEXT NOT NULL,
    runs INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (month, dimension, dimension_key)
  );

  /* scope_id '*' kod korisnika = podrazumevani limit za sve; red za konkretnog korisnika ga zamenjuje */
  CREATE TABLE IF NOT EXISTS ai_budgets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL CHECK (scope IN ('global', 'section', 'agent', 'user')),
    scope_id TEXT NOT NULL DEFAULT '',
    period TEXT NOT NULL CHECK (period IN ('day', 'month')),
    limit_usd REAL NOT NULL,
    warn_pct INTEGER NOT NULL DEFAULT 80,
    action TEXT NOT NULL DEFAULT 'block' CHECK (action IN ('warn', 'block')),
    updated_at TEXT,
    UNIQUE (scope, scope_id, period)
  );

  /* Podaci samog provajdera (npr. ID CLI sesije): keš, sme se obrisati u svakom trenutku */
  CREATE TABLE IF NOT EXISTS ai_provider_state (
    session_id TEXT NOT NULL,
    provider_id INTEGER NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (session_id, provider_id)
  );

  /* Podešavanja AI administracije (npr. ručno uneto stanje kredita i datum) */
  CREATE TABLE IF NOT EXISTS ai_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  /* ---------- F5: jednokratni servisni zadaci (sadržaj 30 dana) i pokretanja agenata za unapređenje ---------- */
  CREATE TABLE IF NOT EXISTS ai_service_tasks (
    id TEXT PRIMARY KEY,
    agent_id INTEGER,
    run_id TEXT,
    root_run_id TEXT,
    caller TEXT NOT NULL DEFAULT '',
    input TEXT NOT NULL DEFAULT '',
    output TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ok',
    session_id TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_improvement_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trigger TEXT NOT NULL DEFAULT 'manual',
    section_id INTEGER,
    status TEXT NOT NULL DEFAULT 'running',
    started_at TEXT NOT NULL,
    finished_at TEXT,
    since TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT '',
    log TEXT NOT NULL DEFAULT '[]',
    started_by TEXT NOT NULL DEFAULT ''
  );

  /* ---------- F5b: provera dokumenata (pečat i potpis). Sadržaj dokumenta se ne čuva; rezultat 90 dana ---------- */
  CREATE TABLE IF NOT EXISTS ai_attachments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL DEFAULT '',
    section_id INTEGER,
    name TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    hash TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_document_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    section_id INTEGER NOT NULL REFERENCES ai_sections(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    expected_signatures TEXT NOT NULL DEFAULT '[]',
    expected_stamps TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS ai_document_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT,
    root_run_id TEXT,
    section_id INTEGER,
    user_id TEXT NOT NULL DEFAULT '',
    file_name TEXT NOT NULL DEFAULT '',
    file_hash TEXT NOT NULL DEFAULT '',
    file_size INTEGER NOT NULL DEFAULT 0,
    pages INTEGER NOT NULL DEFAULT 0,
    model TEXT NOT NULL DEFAULT '',
    escalated INTEGER NOT NULL DEFAULT 0,
    template_id INTEGER,
    result TEXT NOT NULL DEFAULT '{}',
    cost_usd REAL NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    review TEXT NOT NULL DEFAULT '',
    review_note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  /* ---------- F6: obaveštenja Super adminu (mejl) i praćenje korisnika koji su otišli ---------- */
  CREATE TABLE IF NOT EXISTS ai_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    dedupe_key TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT '{}',
    recipients TEXT NOT NULL DEFAULT '',
    success INTEGER NOT NULL DEFAULT 1,
    error TEXT NOT NULL DEFAULT '',
    sent_at TEXT NOT NULL
  );

  /* Korisnik čiji je nalog isključen ili obrisan: posle 30 dana brišu se njegovi razgovori i memorija */
  CREATE TABLE IF NOT EXISTS ai_user_status (
    user_id TEXT PRIMARY KEY,
    state TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'odsutan', 'obrisano')),
    reason TEXT NOT NULL DEFAULT '',
    departed_since TEXT,
    last_checked TEXT NOT NULL,
    purged_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_ai_alerts_key ON ai_alerts(dedupe_key, sent_at);
  CREATE INDEX IF NOT EXISTS idx_ai_attachments_exp ON ai_attachments(expires_at);
  CREATE INDEX IF NOT EXISTS idx_ai_document_checks_created ON ai_document_checks(created_at);
  CREATE INDEX IF NOT EXISTS idx_ai_runs_created ON ai_runs(created_at);
  CREATE INDEX IF NOT EXISTS idx_ai_service_tasks_exp ON ai_service_tasks(expires_at);
  CREATE INDEX IF NOT EXISTS idx_ai_proposals_status ON ai_proposals(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_ai_runs_user ON ai_runs(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_ai_runs_root ON ai_runs(root_run_id);
  CREATE INDEX IF NOT EXISTS idx_ai_runs_section ON ai_runs(section_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_ai_runs_agent ON ai_runs(agent_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_ai_sessions_user ON ai_sessions(user_id, last_activity_at);
  CREATE INDEX IF NOT EXISTS idx_ai_session_messages_session ON ai_session_messages(session_id, id);
  CREATE INDEX IF NOT EXISTS idx_ai_user_memory_user ON ai_user_memory(user_id, level);
  CREATE INDEX IF NOT EXISTS idx_ai_knowledge_chunks_k ON ai_knowledge_chunks(knowledge_id, version);
  CREATE INDEX IF NOT EXISTS idx_ai_feedback_run ON ai_feedback(run_id);
`;

let schemaReady = false;

/**
 * Indeks za pretragu znanja. Kolona search_text u delovima čuva tekst svedeno na isto pismo; FTS5 (trigram) je
 * indeks nad tom kolonom, a okidači ga drže usklađenim. Stari indeks iz F1 (nad originalnim tekstom) se zamenjuje.
 */
function migrateKnowledgeIndex(): void {
  const db = getDb();
  const cols = db.prepare('PRAGMA table_info(ai_knowledge_chunks)').all() as { name: string }[];
  if (!cols.some(c => c.name === 'search_text')) db.exec("ALTER TABLE ai_knowledge_chunks ADD COLUMN search_text TEXT NOT NULL DEFAULT ''");
  try {
    const fts = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'ai_knowledge_fts'").get() as { sql: string } | undefined;
    if (fts && !/search_text/.test(fts.sql)) {
      db.exec('DROP TRIGGER IF EXISTS ai_knowledge_chunks_ai; DROP TRIGGER IF EXISTS ai_knowledge_chunks_ad; DROP TRIGGER IF EXISTS ai_knowledge_chunks_au;');
      db.exec('DROP TABLE ai_knowledge_fts');
    }
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ai_knowledge_fts USING fts5(
      search_text, content='ai_knowledge_chunks', content_rowid='id', tokenize='trigram')`);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ai_knowledge_chunks_ai AFTER INSERT ON ai_knowledge_chunks BEGIN
        INSERT INTO ai_knowledge_fts(rowid, search_text) VALUES (new.id, new.search_text);
      END;
      CREATE TRIGGER IF NOT EXISTS ai_knowledge_chunks_ad AFTER DELETE ON ai_knowledge_chunks BEGIN
        INSERT INTO ai_knowledge_fts(ai_knowledge_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
      END;
      CREATE TRIGGER IF NOT EXISTS ai_knowledge_chunks_au AFTER UPDATE OF search_text ON ai_knowledge_chunks BEGIN
        INSERT INTO ai_knowledge_fts(ai_knowledge_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
        INSERT INTO ai_knowledge_fts(rowid, search_text) VALUES (new.id, new.search_text);
      END;
    `);
    if (!fts || !/search_text/.test(fts.sql)) db.exec("INSERT INTO ai_knowledge_fts(ai_knowledge_fts) VALUES ('rebuild')");
  } catch (err) {
    console.warn('[AI] FTS5 (trigram) nije dostupan:', (err as Error)?.message);
  }
}


/** F5: ai_proposals dobija vrstu „kartica“ i nove kolone; stara tabela se prepisuje (SQLite ne menja CHECK) */
function proposalsPre(): boolean {
  const db = getDb();
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_proposals'").get() as { sql: string } | undefined;
  if (!row || /kartica/.test(row.sql)) return false;
  db.exec('DROP TABLE IF EXISTS ai_proposals_old');
  db.exec('ALTER TABLE ai_proposals RENAME TO ai_proposals_old');
  return true;
}

function proposalsPost(renamed: boolean): void {
  if (!renamed) return;
  const db = getDb();
  db.exec(`INSERT INTO ai_proposals (id, agent_id, kind, content, test_result, status, created_at, decided_by, decided_at)
           SELECT id, agent_id, kind, content, test_result, status, created_at, decided_by, decided_at FROM ai_proposals_old`);
  db.exec('DROP TABLE ai_proposals_old');
}

function ensureColumn(table: string, column: string, ddl: string): void {
  const db = getDb();
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

export function initAiSchema(): void {
  if (schemaReady) return;
  removeNolekoPrototype();
  const db = getDb();
  const proposalsRenamed = proposalsPre();
  db.exec(SCHEMA);
  proposalsPost(proposalsRenamed);

  // Pretraga znanja (F4): FTS5 sa trigramima nad svedenim tekstom (latinica, mala slova, bez dijakritika)
  migrateKnowledgeIndex();

  // Kolone dodate posle prvog izdanja šeme (F3)
  ensureColumn('ai_session_messages', 'meta', "TEXT NOT NULL DEFAULT '{}'");
  // F7: alati i limiti po agentu (podešavaju se iz AI administracije)
  ensureColumn('ai_agents', 'tool_settings', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn('ai_feedback', 'example_question', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('ai_feedback', 'example_answer', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('ai_feedback', 'message_id', 'INTEGER');
  // F5: tabla nalaza
  ensureColumn('ai_findings', 'title', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('ai_findings', 'category', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('ai_findings', 'improvement_run_id', 'INTEGER');
  // F5b: sekcija sme da šalje slike dokumenata provajderu (podrazumevano ne; uključuje Super admin)
  ensureColumn('ai_sections', 'allow_documents', 'INTEGER NOT NULL DEFAULT 0');
  // Prilozi u Uni AI razgovoru (isti privremeni prostor kao provera dokumenata)
  ensureColumn('ai_attachments', 'session_id', 'TEXT');
  ensureColumn('ai_attachments', 'message_id', 'INTEGER');
  ensureColumn('ai_attachments', 'kind', "TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_ai_attachments_session ON ai_attachments(session_id)');
  // Pokretanje koje je bilo u toku kad je server stao više ne traje
  db.prepare("UPDATE ai_improvement_runs SET status = 'prekinut', finished_at = ? WHERE status = 'running'").run(new Date().toISOString());

  seedAiDefaults();
  // Stare tekstualne stavke znanja (F2) dobijaju delove za pretragu
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require('../services/ai/knowledge/store').ensureKnowledgeIndexed();
  // F5/F5b: istekli privremeni prilozi (24 h), rezultati provere dokumenata (90 dana) i sadržaj servisnih zadataka (30 dana)
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const dc = require('../services/ai/documentCheck');
    dc.purgeExpiredAttachments();
    dc.purgeExpiredChecks();
    db.prepare('DELETE FROM ai_service_tasks WHERE expires_at < ?').run(new Date().toISOString());
  } catch (err) {
    console.warn('[AI] Čišćenje isteklih zapisa nije uspelo:', (err as Error)?.message);
  }
  schemaReady = true;
}

/* ==========================================================================
   ČITANJE (korišćeno iz AI jezgra)
   ========================================================================== */
export interface AiProviderRow {
  id: number;
  type: 'anthropic' | 'claude_cli' | 'openai_compat';
  name: string;
  base_url: string;
  api_key_env: string;
  local: number;
  role: 'primary' | 'reserve';
  active: number;
}

export interface AiModelRow {
  id: number;
  provider_id: number;
  model_id: string;
  display_name: string;
  tier: string;
  context_window: number;
  max_output: number;
  price_input: number;
  price_output: number;
  price_cache_write: number;
  price_cache_write_1h: number;
  price_cache_read: number;
  long_prompt_threshold: number;
  long_prompt_multiplier: number;
  capabilities: string;
  status: 'aktivan' | 'zastareo';
}

export interface AiAgentRow {
  id: number;
  description: string;
  capability_card: string;
  io_schema: string;
  kind: 'master' | 'section' | 'service' | 'improvement';
  agent_key: string;
  name: string;
  section_id: number | null;
  model_id: number | null;
  effort: string;
  max_tokens: number;
  memory_mode: 'trajna' | 'bez_pamcenja';
  cache_ttl: '5m' | '1h';
  active: number;
  /** F7: alati i limiti agenta (JSON, vidi services/ai/agentTools.ts) */
  tool_settings: string;
}

export interface AiSectionRow {
  id: number;
  permission_key: string;
  name: string;
  sensitive: number;
  allowed_providers: string;
  active: number;
  allow_documents?: number;
}

export function getAiProvider(id: number): AiProviderRow | undefined {
  return getDb().prepare('SELECT * FROM ai_providers WHERE id = ?').get(id) as AiProviderRow | undefined;
}

export function getAiModel(id: number): AiModelRow | undefined {
  return getDb().prepare('SELECT * FROM ai_models WHERE id = ?').get(id) as AiModelRow | undefined;
}

/** Aktivan provajder sa zadatom ulogom (primary / reserve) */
export function getActiveProviderByRole(role: 'primary' | 'reserve'): AiProviderRow | undefined {
  return getDb()
    .prepare('SELECT * FROM ai_providers WHERE role = ? AND active = 1 ORDER BY id LIMIT 1')
    .get(role) as AiProviderRow | undefined;
}

/** Najnoviji aktivan model rezervnog provajdera istog nivoa (haiku/sonnet/opus) kao zadati model */
export function findModelByTier(providerId: number, tier: string): AiModelRow | undefined {
  if (!tier) return undefined;
  return getDb()
    .prepare("SELECT * FROM ai_models WHERE provider_id = ? AND tier = ? AND status = 'aktivan' ORDER BY id DESC LIMIT 1")
    .get(providerId, tier) as AiModelRow | undefined;
}

export function getAiAgentByKey(key: string): AiAgentRow | undefined {
  return getDb().prepare('SELECT * FROM ai_agents WHERE agent_key = ?').get(key) as AiAgentRow | undefined;
}

export function getAiAgent(id: number): AiAgentRow | undefined {
  return getDb().prepare('SELECT * FROM ai_agents WHERE id = ?').get(id) as AiAgentRow | undefined;
}

export function getAiSection(id: number): AiSectionRow | undefined {
  return getDb().prepare('SELECT * FROM ai_sections WHERE id = ?').get(id) as AiSectionRow | undefined;
}

export interface PublishedInstruction {
  instructionId: number;
  title: string;
  version: number;
  content: string;
}

/** Objavljena pravila za zadati nivo (global / master / section / agent) */
export function getPublishedInstructions(level: 'global' | 'master' | 'section' | 'agent', scopeId = 0): PublishedInstruction[] {
  return getDb().prepare(`
    SELECT i.id AS instructionId, i.title AS title, v.version AS version, v.content AS content
    FROM ai_instructions i
    JOIN ai_instruction_versions v ON v.instruction_id = i.id AND v.version = i.published_version AND v.status = 'objavljeno'
    WHERE i.level = ? AND i.scope_id = ?
    ORDER BY i.id
  `).all(level, scopeId) as PublishedInstruction[];
}
