import { getDb } from '../../db/sqlite';
import { listAudit } from '../../db/rolesDb';
import { AdminError, getSetting, setSetting } from './admin';
import { getCacheStats, listBudgetStatus } from './usage';

/**
 * ==========================================================================
 * AI ADMINISTRACIJA - logovi, potrošnja i budžeti (F2, "AI logovi")
 * Iz ai_runs (poziv po poziv, bez sadržaja, 90 dana) i ai_usage_monthly (trajno).
 * ==========================================================================
 */
export type Range = '24h' | '7d' | '30d' | 'month';

function rangeStart(range: string): string {
  const now = new Date();
  switch (range) {
    case '24h': return new Date(now.getTime() - 24 * 3600e3).toISOString();
    case '7d': return new Date(now.getTime() - 7 * 24 * 3600e3).toISOString();
    case '30d': return new Date(now.getTime() - 30 * 24 * 3600e3).toISOString();
    default: return new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  }
}

/* ==========================================================================
   BUDŽETI
   ========================================================================== */
export { listBudgetStatus };

export function upsertBudget(body: any) {
  const scope = String(body.scope || '');
  if (!['global', 'section', 'agent', 'user'].includes(scope)) throw new AdminError('Nepoznat opseg budžeta.');
  const period = String(body.period || '');
  if (!['day', 'month'].includes(period)) throw new AdminError('Period mora biti dan ili mesec.');
  const limit = Number(body.limitUsd);
  if (!Number.isFinite(limit) || limit <= 0 || limit > 100_000) throw new AdminError('Limit mora biti iznos veći od 0 ($).');
  const warn = Math.round(Number(body.warnPct ?? 80));
  if (!Number.isFinite(warn) || warn < 1 || warn > 100) throw new AdminError('Prag upozorenja mora biti od 1 do 100 %.');
  const action = body.action === 'warn' ? 'warn' : 'block';
  const scopeId = scope === 'global' ? '' : String(body.scopeId ?? '').trim();
  if (scope !== 'global' && !scopeId) throw new AdminError('Nedostaje na šta se budžet odnosi.');
  if (scope === 'section' && !getDb().prepare('SELECT id FROM ai_sections WHERE id = ?').get(Number(scopeId))) throw new AdminError('Sekcija ne postoji.');
  if (scope === 'agent' && !getDb().prepare('SELECT id FROM ai_agents WHERE id = ?').get(Number(scopeId))) throw new AdminError('Agent ne postoji.');
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO ai_budgets (scope, scope_id, period, limit_usd, warn_pct, action, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (scope, scope_id, period) DO UPDATE SET limit_usd = excluded.limit_usd, warn_pct = excluded.warn_pct, action = excluded.action, updated_at = excluded.updated_at
  `).run(scope, scopeId, period, limit, warn, action, now);
  return (getDb().prepare('SELECT id FROM ai_budgets WHERE scope = ? AND scope_id = ? AND period = ?').get(scope, scopeId, period) as { id: number }).id;
}

export function deleteBudget(id: number) {
  const row = getDb().prepare('SELECT scope FROM ai_budgets WHERE id = ?').get(id) as { scope: string } | undefined;
  if (!row) throw new AdminError('Budžet ne postoji.', 404);
  if (row.scope === 'global') throw new AdminError('Globalni budžet se ne briše; promenite mu iznos.');
  getDb().prepare('DELETE FROM ai_budgets WHERE id = ?').run(id);
}

/* ==========================================================================
   POZIVI
   ========================================================================== */
const RUN_SELECT = `
  SELECT r.*, COALESCE(u.name, '') AS user_name, COALESCE(u.email, '') AS user_email,
         COALESCE(a.name, '') AS agent_name, COALESCE(s.name, '') AS section_name, COALESCE(p.name, '') AS provider_name
  FROM ai_runs r
  LEFT JOIN known_users u ON u.id = r.user_id AND r.user_id <> ''
  LEFT JOIN ai_agents a ON a.id = r.agent_id
  LEFT JOIN ai_sections s ON s.id = r.section_id
  LEFT JOIN ai_providers p ON p.id = r.provider_id
`;

export function listRuns(q: Record<string, any>) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.status === 'errors') where.push("r.status NOT IN ('ok')");
  else if (q.status) { where.push('r.status = ?'); params.push(String(q.status)); }
  if (q.userId) { where.push('r.user_id = ?'); params.push(String(q.userId)); }
  if (q.sectionId) { where.push('r.section_id = ?'); params.push(Number(q.sectionId)); }
  if (q.agentId) { where.push('r.agent_id = ?'); params.push(Number(q.agentId)); }
  if (q.model) { where.push('r.model = ?'); params.push(String(q.model)); }
  if (q.origin) { where.push('r.origin = ?'); params.push(String(q.origin)); }
  if (q.range) { where.push('r.created_at >= ?'); params.push(rangeStart(String(q.range))); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (getDb().prepare(`SELECT COUNT(*) AS n FROM ai_runs r ${w}`).get(...params) as { n: number }).n;
  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
  const offset = Math.max(Number(q.offset) || 0, 0);
  const items = getDb().prepare(`${RUN_SELECT} ${w} ORDER BY r.created_at DESC, r.rowid DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { total, items };
}

/** Svi pozivi jednog lanca (master → sekcija → servis); stablo se slaže u pregledaču po parent_run_id */
export function getChain(rootRunId: string) {
  const items = getDb().prepare(`${RUN_SELECT} WHERE r.root_run_id = ? ORDER BY r.created_at, r.rowid`).all(rootRunId);
  if (!items.length) throw new AdminError('Lanac poziva ne postoji.', 404);
  return items;
}

/* ==========================================================================
   POTROŠNJA
   ========================================================================== */
function cacheEffect(since: string) {
  const r = getDb().prepare(`
    SELECT
      COALESCE(SUM(r.cache_read_tokens * (m.price_input - m.price_cache_read)), 0) / 1e6 AS gross,
      COALESCE(SUM((r.cache_write_tokens - r.cache_write_1h_tokens) * (m.price_cache_write - m.price_input)
                 + r.cache_write_1h_tokens * (m.price_cache_write_1h - m.price_input)), 0) / 1e6 AS premium
    FROM ai_runs r JOIN ai_models m ON m.id = r.model_row_id
    WHERE r.created_at >= ? AND r.status IN ('ok', 'partial')
  `).get(since) as { gross: number; premium: number };
  return { grossSavingUsd: r.gross, writePremiumUsd: r.premium, netSavingUsd: r.gross - r.premium };
}

export function getSummary(range: string) {
  const since = rangeStart(range);
  const db = getDb();
  const t = db.prepare(`
    SELECT COUNT(*) AS runs,
      COALESCE(SUM(CASE WHEN status IN ('ok') THEN 0 ELSE 1 END), 0) AS problems,
      COALESCE(SUM(CASE WHEN status = 'budget_blocked' THEN 1 ELSE 0 END), 0) AS blocked,
      COALESCE(SUM(CASE WHEN fallback_from IS NOT NULL THEN 1 ELSE 0 END), 0) AS fallbacks,
      COALESCE(SUM(cost_usd), 0) AS cost, COALESCE(SUM(input_tokens), 0) AS input,
      COALESCE(SUM(cache_write_tokens), 0) AS cache_write, COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
      COALESCE(SUM(output_tokens), 0) AS output, COALESCE(AVG(NULLIF(duration_ms, 0)), 0) AS avg_ms
    FROM ai_runs WHERE created_at >= ?
  `).get(since) as any;

  const by = (col: string, label: string) => db.prepare(`
    SELECT ${col} AS key, ${label} AS label, COUNT(*) AS runs, COALESCE(SUM(cost_usd), 0) AS cost,
           COALESCE(SUM(input_tokens + cache_write_tokens + cache_read_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output
    FROM ai_runs r
    LEFT JOIN known_users u ON u.id = r.user_id AND r.user_id <> ''
    LEFT JOIN ai_agents a ON a.id = r.agent_id
    LEFT JOIN ai_sections s ON s.id = r.section_id
    WHERE r.created_at >= ? AND r.status <> 'budget_blocked'
    GROUP BY ${col} ORDER BY cost DESC, runs DESC LIMIT 20
  `).all(since);

  return {
    range, since,
    totals: {
      runs: t.runs, problems: t.problems, blocked: t.blocked, fallbacks: t.fallbacks, costUsd: t.cost,
      inputTokens: t.input, cacheWriteTokens: t.cache_write, cacheReadTokens: t.cache_read, outputTokens: t.output, avgMs: Math.round(t.avg_ms)
    },
    cache: { ...getCacheStats(since), ...cacheEffect(since) },
    byUser: by("NULLIF(r.user_id, '')", "COALESCE(NULLIF(u.name, ''), NULLIF(r.user_id, ''), '(servis / kod)')"),
    bySection: by('r.section_id', "COALESCE(s.name, '(bez sekcije)')"),
    byAgent: by('r.agent_id', "COALESCE(a.name, '(bez agenta)')"),
    byModel: by('r.model', 'r.model')
  };
}

/** Trajni mesečni zbirovi: ukupno po mesecu (po modelu) i raspodela izabranog meseca */
export function getMonthly(month?: string) {
  const db = getDb();
  const months = db.prepare(`
    SELECT month, SUM(cost_usd) AS cost, SUM(runs) AS runs FROM ai_usage_monthly WHERE dimension = 'model' GROUP BY month ORDER BY month DESC LIMIT 24
  `).all() as { month: string; cost: number; runs: number }[];
  const chosen = month && /^\d{4}-\d{2}$/.test(month) ? month : months[0]?.month;
  if (!chosen) return { months, month: null, user: [], section: [], agent: [], model: [] };
  const rows = (dim: string, nameSql: string, join: string) => db.prepare(`
    SELECT m.dimension_key AS key, ${nameSql} AS label, m.runs, m.cost_usd AS cost, m.input_tokens + m.cache_write_tokens + m.cache_read_tokens AS input, m.output_tokens AS output
    FROM ai_usage_monthly m ${join} WHERE m.month = ? AND m.dimension = '${dim}' ORDER BY m.cost_usd DESC LIMIT 50
  `).all(chosen);
  return {
    months, month: chosen,
    user: rows('user', "COALESCE(NULLIF(u.name, ''), m.dimension_key)", 'LEFT JOIN known_users u ON u.id = m.dimension_key'),
    section: rows('section', 'COALESCE(s.name, m.dimension_key)', 'LEFT JOIN ai_sections s ON CAST(s.id AS TEXT) = m.dimension_key'),
    agent: rows('agent', 'COALESCE(a.name, m.dimension_key)', 'LEFT JOIN ai_agents a ON CAST(a.id AS TEXT) = m.dimension_key'),
    model: rows('model', 'm.dimension_key', '')
  };
}

/** Najskuplji lanci poziva (zbir po korenu lanca) */
export function getExpensive(range: string, limit = 15) {
  return getDb().prepare(`
    SELECT r.root_run_id AS rootRunId, COUNT(*) AS runs, SUM(r.cost_usd) AS cost, MIN(r.created_at) AS createdAt,
           SUM(r.duration_ms) AS durationMs, MAX(CASE WHEN r.status <> 'ok' THEN 1 ELSE 0 END) AS hasProblem,
           COALESCE(NULLIF(MAX(u.name), ''), NULLIF(MAX(r.user_id), ''), '(servis / kod)') AS userLabel,
           COALESCE(MAX(a.name), '') AS agentLabel
    FROM ai_runs r
    LEFT JOIN known_users u ON u.id = r.user_id AND r.user_id <> ''
    LEFT JOIN ai_agents a ON a.id = r.agent_id AND r.root_run_id = r.id
    WHERE r.created_at >= ?
    GROUP BY r.root_run_id ORDER BY cost DESC LIMIT ?
  `).all(rangeStart(range), Math.min(Math.max(limit, 1), 100));
}

/* ==========================================================================
   PROCENA PREOSTALOG KREDITA (ručno uneto stanje i datum)
   ========================================================================== */
export function getCredit() {
  const amount = Number(getSetting('credit_balance_usd'));
  const at = getSetting('credit_balance_at');
  if (!at || !Number.isFinite(amount)) return { set: false as const };
  const spent = (getDb().prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM ai_runs WHERE created_at >= ?').get(at) as { s: number }).s;
  return {
    set: true as const, balanceUsd: amount, at, spentSinceUsd: spent, estimateUsd: Math.max(amount - spent, 0),
    note: 'Procena: ključ je isti na dev-u i prod-u, a svaki server broji samo svoju potrošnju od unetog datuma.'
  };
}

export function setCredit(body: any) {
  const amount = Number(body.balanceUsd);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) throw new AdminError('Iznos mora biti broj ≥ 0.');
  const at = body.at ? new Date(String(body.at)) : new Date();
  if (isNaN(at.getTime())) throw new AdminError('Datum nije ispravan.');
  setSetting('credit_balance_usd', String(amount));
  setSetting('credit_balance_at', at.toISOString());
}

/* ==========================================================================
   DNEVNIK IZMENA KONFIGURACIJE (audit_log, akcije ai.*)
   ========================================================================== */
export function getConfigAudit(q: { limit?: number; offset?: number; q?: string }) {
  return listAudit({ action: 'ai.', limit: q.limit, offset: q.offset, q: q.q });
}

/** Korisnici koji se pojavljuju u pozivima (za filter) */
export function listRunUsers() {
  return getDb().prepare(`
    SELECT r.user_id AS id, COALESCE(NULLIF(u.name, ''), r.user_id) AS name, COUNT(*) AS runs
    FROM ai_runs r LEFT JOIN known_users u ON u.id = r.user_id
    WHERE r.user_id <> '' GROUP BY r.user_id ORDER BY runs DESC LIMIT 100
  `).all();
}
