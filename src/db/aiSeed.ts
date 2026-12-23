import { getDb } from './sqlite';
import { instanceRole } from '../utils/appConfig';
import { GLOBAL_RULES, MASTER_RULES_V1, seedEvidencija } from './aiSeedEvidencija';
import { seedImprovementAgents } from './aiSeedImprovement';
import { seedDocumentCheckAgent } from './aiSeedDocuments';
import { seedEpsReaderAgent } from './aiSeedEps';
import { seedEpsSection } from './aiSeedEpsSection';

/**
 * ==========================================================================
 * AI platforma: početni podaci (F1, poglavlje 5 plana)
 * Svaki red se upisuje samo ako ne postoji, pa izmene Super admina (cene,
 * budžeti, pravila) ostaju sačuvane pri sledećem pokretanju servera.
 * ==========================================================================
 */

/** Procena tokena iz teksta (srpski latinica ~3 znaka po tokenu); samo za prikaz i upozorenja */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}




export function seedAiDefaults(): void {
  const db = getDb();
  const now = new Date().toISOString();

  db.transaction(() => {
    /* ---------- Provajderi: Anthropic API (glavni), Claude CLI (rezerva) ---------- */
    db.prepare(`INSERT OR IGNORE INTO ai_providers (type, name, base_url, api_key_env, local, role, active, created_at)
                VALUES ('anthropic', 'Anthropic API', '', 'CLAUDE_SERVICE_API_KEY', 0, 'primary', 1, ?)`).run(now);
    db.prepare(`INSERT OR IGNORE INTO ai_providers (type, name, base_url, api_key_env, local, role, active, created_at)
                VALUES ('claude_cli', 'Claude CLI', '', 'CLAUDE_CODE_OAUTH_TOKEN', 0, 'reserve', 1, ?)`).run(now);
    const anthropic = db.prepare("SELECT id FROM ai_providers WHERE name = 'Anthropic API'").get() as { id: number };
    const cli = db.prepare("SELECT id FROM ai_providers WHERE name = 'Claude CLI'").get() as { id: number };

    /* ---------- Modeli (cene u $ za 1M tokena; keš upis 5 min = 1,25x, 1 h = 2x ulaza) ---------- */
    const insertModel = db.prepare(`
      INSERT OR IGNORE INTO ai_models
        (provider_id, model_id, display_name, tier, context_window, max_output,
         price_input, price_output, price_cache_write, price_cache_write_1h, price_cache_read,
         long_prompt_threshold, long_prompt_multiplier, capabilities, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'aktivan', ?)`);
    const caps = JSON.stringify({ tools: true, streaming: true, structured_output: true, vision: true, caching: true });
    // Haiku 5.5: cene važe za upite do 100K tokena; iznad toga 5x (0,50 / 2,50)
    insertModel.run(anthropic.id, 'claude-haiku-5-5', 'Haiku 5.5', 'haiku', 1_000_000, 128_000,
      0.10, 0.50, 0.125, 0.20, 0.01, 100_000, 5, caps, now);
    insertModel.run(anthropic.id, 'claude-sonnet-5-5', 'Sonnet 5.5', 'sonnet', 1_000_000, 128_000,
      2.00, 10.00, 2.50, 4.00, 0.10, 0, 1, caps, now);
    insertModel.run(anthropic.id, 'claude-opus-5-5', 'Opus 5.5', 'opus', 1_000_000, 128_000,
      4.00, 20.00, 5.00, 8.00, 0.20, 0, 1, caps, now);
    // Posle 5.5: kod za nivo (sonnet, opus) uzima najnoviji aktivan model, tj. onaj sa najvećim ID-jem
    insertModel.run(anthropic.id, 'claude-sonnet-5-6', 'Sonnet 5.6', 'sonnet', 1_000_000, 128_000,
      2.00, 10.00, 2.50, 4.00, 0.10, 0, 1, caps, now);
    insertModel.run(anthropic.id, 'claude-opus-5-6', 'Opus 5.6', 'opus', 1_000_000, 128_000,
      4.00, 20.00, 5.00, 8.00, 0.20, 0, 1, caps, now);
    // CLI rezerva radi na pretplati: ne troši API kredit, pa je cena 0; alias vodi na najnoviju verziju nivoa
    const cliCaps = JSON.stringify({ tools: false, streaming: true, structured_output: false, vision: false, caching: false });
    for (const [alias, label] of [['haiku', 'Haiku (CLI)'], ['sonnet', 'Sonnet (CLI)'], ['opus', 'Opus (CLI)']]) {
      insertModel.run(cli.id, alias, label, alias, 200_000, 64_000, 0, 0, 0, 0, 0, 0, 1, cliCaps, now);
    }

    /* ---------- Pravila (objavljena verzija 1) ---------- */
    const seedInstruction = (level: string, title: string, content: string) => {
      const exists = db.prepare('SELECT id FROM ai_instructions WHERE level = ? AND scope_id = 0 AND title = ?').get(level, title);
      if (exists) return;
      const info = db.prepare(`INSERT INTO ai_instructions (level, scope_id, title, published_version, created_at)
                               VALUES (?, 0, ?, 1, ?)`).run(level, title, now);
      db.prepare(`INSERT INTO ai_instruction_versions (instruction_id, version, content, status, token_estimate, created_by, created_at)
                  VALUES (?, 1, ?, 'objavljeno', ?, 'sistem', ?)`).run(info.lastInsertRowid, content, estimateTokens(content), now);
    };
    seedInstruction('global', 'Globalna pravila platforme', GLOBAL_RULES);
    seedInstruction('master', 'Pravila master agenta', MASTER_RULES_V1);

    /* ---------- Master agent: Haiku 5.5, nizak trud ---------- */
    const haiku = db.prepare('SELECT id FROM ai_models WHERE provider_id = ? AND model_id = ?').get(anthropic.id, 'claude-haiku-5-5') as { id: number };
    db.prepare(`INSERT OR IGNORE INTO ai_agents (kind, agent_key, name, description, model_id, effort, max_tokens, memory_mode, cache_ttl, created_at)
                VALUES ('master', 'master', 'Uni AI master agent', 'Koordinator: poziva sekcijske agente i sastavlja odgovor', ?, 'low', 4096, 'trajna', '5m', ?)`)
      .run(haiku.id, now);

    /* ---------- Sekcija EVIDENCIJA (pravila, agent, test skup) i nova master pravila ---------- */
    seedEvidencija(db, now, anthropic.id);

    /* ---------- Agenti za unapređenje (F5): analitičar, urednik pravila, urednik znanja, optimizator ---------- */
    seedImprovementAgents(db, now, anthropic.id);

    /* ---------- Servisni agent „Provera dokumenata“ (F5b) ---------- */
    seedDocumentCheckAgent(db, now, anthropic.id);

    /* ---------- Servisni agent „EPS čitač računa“ ---------- */
    seedEpsReaderAgent(db, now, anthropic.id);

    /* ---------- Sekcija EPS POTROŠNJA (agent, pravila, stalno znanje, test skup) ---------- */
    seedEpsSection(db, now, anthropic.id);

    /* ---------- Budžeti: globalni (200 $ prod / 20 $ dev), lični 0,50 $ dnevno i 5 $ mesečno ---------- */
    const globalMonth = instanceRole() === 'production' ? 200 : 20;
    const insertBudget = db.prepare(`INSERT OR IGNORE INTO ai_budgets (scope, scope_id, period, limit_usd, warn_pct, action, updated_at)
                                     VALUES (?, ?, ?, ?, 80, 'block', ?)`);
    insertBudget.run('global', '', 'month', globalMonth, now);
    insertBudget.run('user', '*', 'day', 0.5, now);
    insertBudget.run('user', '*', 'month', 5, now);
  })();
}
