import crypto from 'crypto';
import { getDb } from '../../db/sqlite';

/**
 * ==========================================================================
 * AI JEZGRO - potrošnja: upis poziva (ai_runs, bez sadržaja), mesečni zbirovi,
 * provera budžeta PRE poziva i statistika keša.
 * ==========================================================================
 */

export type RunStatus = 'ok' | 'partial' | 'error' | 'timeout' | 'refused' | 'stopped' | 'budget_blocked';

export interface RunRecord {
  id: string;
  rootRunId: string;
  parentRunId?: string | null;
  sessionId?: string | null;
  userId?: string;
  origin: 'user' | 'service' | 'code';
  agentId?: number | null;
  sectionId?: number | null;
  providerId?: number | null;
  modelRowId?: number | null;
  model: string;
  effort?: string;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
  status: RunStatus;
  stopReason?: string;
  error?: string;
  rulesVersions?: Record<string, number>;
  knowledgeChunkIds?: number[];
  providerRequestId?: string;
  /** ID provajdera sa kojeg se prešlo na ovaj (poziv na rezervi) */
  fallbackFrom?: number | null;
}

export function newRunId(): string {
  return crypto.randomUUID();
}

/** Početak današnjeg dana i tekućeg meseca po vremenu servera, kao ISO (created_at se čuva u UTC) */
function periodStarts(now = new Date()): { day: string; month: string } {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const month = new Date(now.getFullYear(), now.getMonth(), 1);
  return { day: day.toISOString(), month: month.toISOString() };
}

function monthKey(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

/** Upisuje poziv i ažurira mesečne zbirove (trajni, ostaju i posle čišćenja ai_runs) */
export function recordRun(r: RunRecord): void {
  const db = getDb();
  const now = new Date();
  db.transaction(() => {
    db.prepare(`
      INSERT INTO ai_runs (id, root_run_id, parent_run_id, session_id, user_id, origin, agent_id, section_id,
        provider_id, model_row_id, model, effort, input_tokens, cache_write_tokens, cache_write_1h_tokens,
        cache_read_tokens, output_tokens, cost_usd, duration_ms, status, stop_reason, error, rules_versions,
        knowledge_chunk_ids, provider_request_id, fallback_from, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      r.id, r.rootRunId, r.parentRunId ?? null, r.sessionId ?? null, r.userId || '', r.origin,
      r.agentId ?? null, r.sectionId ?? null, r.providerId ?? null, r.modelRowId ?? null, r.model, r.effort || '',
      r.inputTokens, r.cacheWriteTokens, r.cacheWrite1hTokens, r.cacheReadTokens, r.outputTokens,
      r.costUsd, r.durationMs, r.status, r.stopReason || '', (r.error || '').slice(0, 500),
      JSON.stringify(r.rulesVersions || {}), JSON.stringify(r.knowledgeChunkIds || []),
      r.providerRequestId || '', r.fallbackFrom ?? null, now.toISOString()
    );

    if (r.status === 'budget_blocked') return;
    const upsert = db.prepare(`
      INSERT INTO ai_usage_monthly (month, dimension, dimension_key, runs, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_usd)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT (month, dimension, dimension_key) DO UPDATE SET
        runs = runs + 1,
        input_tokens = input_tokens + excluded.input_tokens,
        cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        cost_usd = cost_usd + excluded.cost_usd
    `);
    const month = monthKey(now);
    const add = (dimension: string, key: string | number | null | undefined) => {
      if (key === null || key === undefined || key === '') return;
      upsert.run(month, dimension, String(key), r.inputTokens, r.cacheWriteTokens, r.cacheReadTokens, r.outputTokens, r.costUsd);
    };
    add('user', r.userId);
    add('section', r.sectionId);
    add('agent', r.agentId);
    add('model', r.model);
  })();
}

/* ==========================================================================
   BUDŽETI (provera pre poziva)
   ========================================================================== */
interface BudgetRow {
  id: number;
  scope: 'global' | 'section' | 'agent' | 'user';
  scope_id: string;
  period: 'day' | 'month';
  limit_usd: number;
  warn_pct: number;
  action: 'warn' | 'block';
}

export interface BudgetWarning {
  scope: string;
  scopeId: string;
  period: 'day' | 'month';
  spentUsd: number;
  limitUsd: number;
  pct: number;
  blocked: boolean;
}

export interface BudgetCheck {
  allowed: boolean;
  /** Poruka za korisnika: bez iznosa u dolarima */
  userMessage?: string;
  /** Detalj za Super admina i logove (sa iznosima) */
  adminDetail?: string;
  warnings: BudgetWarning[];
}

export interface BudgetSubject {
  userId?: string;
  sectionId?: number | null;
  agentId?: number | null;
}

function spent(sinceIso: string, column: 'user_id' | 'section_id' | 'agent_id' | null, value?: string | number): number {
  const sql = column
    ? `SELECT COALESCE(SUM(cost_usd), 0) AS s FROM ai_runs WHERE created_at >= ? AND ${column} = ?`
    : 'SELECT COALESCE(SUM(cost_usd), 0) AS s FROM ai_runs WHERE created_at >= ?';
  const row = (column ? getDb().prepare(sql).get(sinceIso, value) : getDb().prepare(sql).get(sinceIso)) as { s: number };
  return row.s;
}

/** Budžeti koji važe za pozivaoca: globalni, sekcije, agenta i korisnika (red za korisnika zamenjuje podrazumevani '*') */
function applicableBudgets(subject: BudgetSubject): BudgetRow[] {
  const db = getDb();
  const out: BudgetRow[] = [];
  const fetch = (scope: string, scopeId: string) =>
    db.prepare('SELECT * FROM ai_budgets WHERE scope = ? AND scope_id = ?').all(scope, scopeId) as BudgetRow[];

  out.push(...fetch('global', ''));
  if (subject.sectionId) out.push(...fetch('section', String(subject.sectionId)));
  if (subject.agentId) out.push(...fetch('agent', String(subject.agentId)));
  if (subject.userId) {
    const own = fetch('user', subject.userId);
    const defaults = fetch('user', '*');
    for (const period of ['day', 'month'] as const) {
      const row = own.find(b => b.period === period) || defaults.find(b => b.period === period);
      if (row) out.push(row);
    }
  }
  return out;
}

function spentFor(b: BudgetRow, subject: BudgetSubject, starts: { day: string; month: string }): number {
  const since = b.period === 'day' ? starts.day : starts.month;
  switch (b.scope) {
    case 'global': return spent(since, null);
    case 'section': return spent(since, 'section_id', Number(b.scope_id));
    case 'agent': return spent(since, 'agent_id', Number(b.scope_id));
    default: return spent(since, 'user_id', subject.userId || '');
  }
}

/** Proverava sve budžete koji važe; poziv se odbija ako je neki sa akcijom 'block' dostignut (>= 100 %) */
export function checkBudgets(subject: BudgetSubject): BudgetCheck {
  const starts = periodStarts();
  const warnings: BudgetWarning[] = [];
  let blocked: BudgetWarning | null = null;

  for (const b of applicableBudgets(subject)) {
    if (!(b.limit_usd > 0)) continue;
    const s = spentFor(b, subject, starts);
    const pct = Math.round((s / b.limit_usd) * 100);
    if (pct < b.warn_pct) continue;
    const isBlocking = pct >= 100 && b.action === 'block';
    const w: BudgetWarning = { scope: b.scope, scopeId: b.scope_id, period: b.period, spentUsd: s, limitUsd: b.limit_usd, pct, blocked: isBlocking };
    warnings.push(w);
    if (isBlocking && !blocked) blocked = w;
  }

  if (!blocked) return { allowed: true, warnings };

  const period = blocked.period === 'day' ? 'dnevni' : 'mesečni';
  const userMessage = blocked.scope === 'user'
    ? `Dostignut je vaš ${period} limit korišćenja AI-ja. Pokušajte ponovo ${blocked.period === 'day' ? 'sutra' : 'sledećeg meseca'}.`
    : 'AI je trenutno nedostupan jer je dostignut dozvoljeni budžet. Obratite se administratoru.';
  const adminDetail = `Budžet ${blocked.scope}${blocked.scopeId ? ` ${blocked.scopeId}` : ''} (${blocked.period}): `
    + `potrošeno ${blocked.spentUsd.toFixed(4)} $ od ${blocked.limitUsd.toFixed(2)} $`;
  return { allowed: false, userMessage, adminDetail, warnings };
}

export interface BudgetStatusRow {
  id: number;
  scope: string;
  scopeId: string;
  period: 'day' | 'month';
  limitUsd: number;
  warnPct: number;
  action: 'warn' | 'block';
  /** Potrošeno u tekućem periodu; za podrazumevani limit korisnika ('*') nema smisla pa je null */
  spentUsd: number | null;
  pct: number | null;
}

/** Svi budžeti sa tekućom potrošnjom (za AI administraciju) */
export function listBudgetStatus(): BudgetStatusRow[] {
  const starts = periodStarts();
  const rows = getDb().prepare('SELECT * FROM ai_budgets ORDER BY scope, scope_id, period').all() as BudgetRow[];
  return rows.map(b => {
    const isDefault = b.scope === 'user' && b.scope_id === '*';
    const spentUsd = isDefault ? null : spentFor(b, { userId: b.scope === 'user' ? b.scope_id : undefined }, starts);
    return {
      id: b.id, scope: b.scope, scopeId: b.scope_id, period: b.period, limitUsd: b.limit_usd, warnPct: b.warn_pct, action: b.action,
      spentUsd, pct: spentUsd === null || !(b.limit_usd > 0) ? null : Math.round((spentUsd / b.limit_usd) * 100)
    };
  });
}

/** Najveći procenat iskorišćenosti ličnog limita (dan/mesec): jedino što korisnik vidi o potrošnji */
export function userLimitPercent(userId: string): number {
  const starts = periodStarts();
  let max = 0;
  for (const b of applicableBudgets({ userId })) {
    if (b.scope !== 'user' || !(b.limit_usd > 0)) continue;
    max = Math.max(max, Math.round((spentFor(b, { userId }, starts) / b.limit_usd) * 100));
  }
  return Math.min(max, 100);
}

/* ==========================================================================
   STATISTIKA KEŠA (higijena konteksta)
   ========================================================================== */
export interface CacheStats {
  runs: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  /** Udeo ulaza pročitanog iz keša: read / (običan + upis + čitanje) */
  hitRate: number;
}

export function getCacheStats(sinceIso: string, sectionId?: number): CacheStats {
  const row = getDb().prepare(`
    SELECT COUNT(*) AS runs, COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(cache_write_tokens), 0) AS w,
           COALESCE(SUM(cache_read_tokens), 0) AS r
    FROM ai_runs WHERE created_at >= ? AND status IN ('ok', 'partial') ${sectionId ? 'AND section_id = ?' : ''}
  `).get(...(sectionId ? [sinceIso, sectionId] : [sinceIso])) as { runs: number; i: number; w: number; r: number };
  const total = row.i + row.w + row.r;
  return {
    runs: row.runs,
    inputTokens: row.i,
    cacheWriteTokens: row.w,
    cacheReadTokens: row.r,
    hitRate: total > 0 ? row.r / total : 0
  };
}
