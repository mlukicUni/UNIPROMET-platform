import { getDb } from '../../db/sqlite';
import { graphGet } from '../graphService';
import { listRemoteModelIds } from './providers/anthropicAdapter';
import { notifyModelsDeprecated } from './notify';
import { RETENTION_DAYS, removeSessionData } from './unaiSessions';

/**
 * ==========================================================================
 * NOĆNO ODRŽAVANJE AI PLATFORME (F6, poglavlja 2 i 5 plana)
 *   čuvanje: razgovori 180 dana od poslednje aktivnosti (zvezdica izuzima), ai_runs 90 dana (mesečni zbirovi
 *   ostaju zauvek), sadržaj servisnih zadataka 30 dana, rezultati provere dokumenata 90 dana, privremeni prilozi 24 h
 *   odlazak korisnika: nalog isključen ili obrisan (Microsoft Graph) → posle 30 dana brišu se razgovori i memorija
 *   provera modela: model kojeg provajder više ne nudi označava se kao zastareo (posle dve uzastopne noći)
 * Probni režim (dryRun) samo broji šta bi bilo obrisano. Svaki korak je zaseban: greška jednog ne zaustavlja ostale.
 * ==========================================================================
 */

const DAY = 86_400_000;
export const RUN_RETENTION_DAYS = 90;
export const SERVICE_TASK_DAYS = 30;
export const DEPARTED_GRACE_DAYS = 30;
const OLD_LOG_DAYS = 180;
const MAX_USERS_PER_RUN = 300;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const iso = (offsetDays = 0) => new Date(Date.now() - offsetDays * DAY).toISOString();
const now = () => new Date().toISOString();

export interface MaintenanceReport {
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  sessions: number;
  runs: number;
  serviceTasks: number;
  serviceSessions: number;
  documentChecks: number;
  attachments: number;
  findings: number;
  improvementRuns: number;
  alerts: number;
  monthsRebuilt: string[];
  models: { checked: number; missing: string[]; marked: string[]; skipped: string };
  users: { checked: number; active: number; departed: number; purged: number; purgedSessions: number; errors: number; skipped: string };
  errors: string[];
}

function setting(key: string): string | null {
  const r = getDb().prepare('SELECT value FROM ai_settings WHERE key = ?').get(key) as { value: string } | undefined;
  return r ? r.value : null;
}

function putSetting(key: string, value: string): void {
  getDb().prepare('INSERT INTO ai_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, value, now());
}

/* ==========================================================================
   ČIŠĆENJE PO ROKOVIMA
   ========================================================================== */
function count(sql: string, ...p: unknown[]): number {
  return (getDb().prepare(sql).get(...p) as { n: number }).n;
}

function purgeSessions(dryRun: boolean): number {
  const cutoff = iso(RETENTION_DAYS);
  const rows = getDb().prepare("SELECT id, user_id FROM ai_sessions WHERE kind = 'user' AND starred = 0 AND last_activity_at < ?").all(cutoff) as { id: string; user_id: string }[];
  if (!dryRun) for (const r of rows) removeSessionData(r.id, r.user_id);
  return rows.length;
}

/** Mesec bez zbira (npr. poziv je upisan mimo recordRun) se pre brisanja poziva ponovo sabira iz ai_runs */
function rebuildMissingMonths(dryRun: boolean): string[] {
  const db = getDb();
  const months = (db.prepare("SELECT DISTINCT strftime('%Y-%m', created_at, 'localtime') AS m FROM ai_runs WHERE created_at < ?").all(iso(RUN_RETENTION_DAYS)) as { m: string }[]).map(r => r.m);
  const have = new Set((db.prepare("SELECT DISTINCT month FROM ai_usage_monthly WHERE dimension = 'model'").all() as { month: string }[]).map(r => r.month));
  const missing = months.filter(m => m && !have.has(m));
  if (dryRun || !missing.length) return missing;
  const dims: [string, string][] = [['user', 'user_id'], ['section', 'section_id'], ['agent', 'agent_id'], ['model', 'model']];
  db.transaction(() => {
    for (const m of missing) {
      for (const [dim, col] of dims) {
        db.prepare(`
          INSERT INTO ai_usage_monthly (month, dimension, dimension_key, runs, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_usd)
          SELECT ?, ?, CAST(${col} AS TEXT), COUNT(*), SUM(input_tokens), SUM(cache_write_tokens), SUM(cache_read_tokens), SUM(output_tokens), SUM(cost_usd)
          FROM ai_runs WHERE strftime('%Y-%m', created_at, 'localtime') = ? AND status <> 'budget_blocked' AND ${col} IS NOT NULL AND ${col} <> ''
          GROUP BY ${col}
          ON CONFLICT (month, dimension, dimension_key) DO NOTHING
        `).run(m, dim, m);
      }
    }
  })();
  return missing;
}

function purgeByAge(report: MaintenanceReport): void {
  const db = getDb();
  const dry = report.dryRun;
  const del = (table: string, where: string, ...p: unknown[]): number => {
    const n = count(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...p);
    if (!dry && n) db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...p);
    return n;
  };
  report.runs = count('SELECT COUNT(*) AS n FROM ai_runs WHERE created_at < ?', iso(RUN_RETENTION_DAYS));
  if (!dry && report.runs) db.prepare('DELETE FROM ai_runs WHERE created_at < ?').run(iso(RUN_RETENTION_DAYS));
  report.serviceTasks = del('ai_service_tasks', 'expires_at < ?', now());
  report.serviceSessions = del('ai_sessions', "kind = 'service' AND created_at < ?", iso(SERVICE_TASK_DAYS));
  report.documentChecks = del('ai_document_checks', 'expires_at < ?', now());
  report.attachments = 0;
  const att = db.prepare('SELECT id, path FROM ai_attachments WHERE expires_at < ?').all(now()) as { id: string; path: string }[];
  report.attachments = att.length;
  if (!dry) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs');
    for (const a of att) { try { fs.rmSync(a.path, { force: true }); } catch { /* sledeće noći */ } db.prepare('DELETE FROM ai_attachments WHERE id = ?').run(a.id); }
  }
  report.findings = del('ai_findings', 'valid_until IS NOT NULL AND valid_until < ?', now());
  report.improvementRuns = del('ai_improvement_runs', "status <> 'running' AND started_at < ?", iso(OLD_LOG_DAYS));
  report.alerts = del('ai_alerts', 'sent_at < ?', iso(OLD_LOG_DAYS));
}

/* ==========================================================================
   MODELI: da li ih provajder još nudi
   ========================================================================== */
async function checkModels(report: MaintenanceReport): Promise<void> {
  const db = getDb();
  const providers = db.prepare("SELECT * FROM ai_providers WHERE type = 'anthropic' AND active = 1").all() as { id: number; name: string; api_key_env: string; base_url: string }[];
  const marked: { name: string; modelId: string; provider: string }[] = [];
  for (const p of providers) {
    if (!(process.env[p.api_key_env] || '').trim()) { report.models.skipped = 'ključ nije podešen'; continue; }
    let ids: string[];
    try { ids = await listRemoteModelIds({ apiKeyEnv: p.api_key_env, baseUrl: p.base_url || undefined }); }
    catch (err) { report.models.skipped = `spisak modela nije dostupan (${(err as Error).message.slice(0, 80)})`; continue; }
    // zaštita od praznog ili čudnog odgovora: bez bar tri modela se ništa ne zaključuje
    if (ids.length < 3) { report.models.skipped = 'provajder je vratio premalo modela'; continue; }
    const models = db.prepare("SELECT * FROM ai_models WHERE provider_id = ? AND status = 'aktivan'").all(p.id) as { id: number; model_id: string; display_name: string }[];
    for (const m of models) {
      report.models.checked++;
      const present = ids.some(id => id === m.model_id || id.startsWith(`${m.model_id}-`));
      const key = `modelcheck_absent:${m.id}`;
      if (present) { if (!report.dryRun) db.prepare('DELETE FROM ai_settings WHERE key = ?').run(key); continue; }
      report.models.missing.push(m.model_id);
      // označava se tek ako ga nema dve uzastopne noći
      const seen = Number(setting(key) || 0) + 1;
      if (report.dryRun) continue;
      if (seen >= 2) {
        db.prepare("UPDATE ai_models SET status = 'zastareo', updated_at = ? WHERE id = ?").run(now(), m.id);
        db.prepare('DELETE FROM ai_settings WHERE key = ?').run(key);
        report.models.marked.push(m.model_id);
        marked.push({ name: m.display_name, modelId: m.model_id, provider: p.name });
      } else putSetting(key, String(seen));
    }
  }
  if (marked.length) notifyModelsDeprecated(marked);
}

/* ==========================================================================
   ODLAZAK KORISNIKA (Microsoft Graph)
   ========================================================================== */
type GraphState = 'ok' | 'odsutan' | 'obrisano' | 'error' | 'auth';

async function graphUserState(userId: string, email: string): Promise<GraphState> {
  const look = async (key: string): Promise<GraphState> => {
    try {
      const u = await graphGet<{ accountEnabled?: boolean | null }>(`/users/${encodeURIComponent(key)}?$select=id,accountEnabled`);
      return u.accountEnabled === false ? 'odsutan' : 'ok';
    } catch (err) {
      const code = Number(/Graph (\d+)/.exec((err as Error).message)?.[1] || 0);
      if (code === 404) return 'obrisano';
      if (code === 401 || code === 403) return 'auth';
      return 'error';
    }
  };
  const byId = await look(userId);
  if (byId !== 'obrisano' || !email) return byId;
  // Identifikator iz prijave ne mora biti ID objekta u Entra ID-u: pre zaključka da je nalog obrisan proveri i po adresi
  const byMail = await look(email);
  return byMail === 'error' || byMail === 'auth' ? byMail : byMail === 'obrisano' ? 'obrisano' : byMail;
}

function userIds(): { id: string; email: string }[] {
  const db = getDb();
  const ids = (db.prepare(`
    SELECT user_id AS id FROM ai_sessions WHERE kind = 'user' AND user_id <> ''
    UNION SELECT user_id FROM ai_user_memory WHERE user_id <> ''
    UNION SELECT user_id FROM ai_feedback WHERE user_id <> ''
  `).all() as { id: string }[]).map(r => r.id).filter(id => GUID_RE.test(id));
  return ids.slice(0, MAX_USERS_PER_RUN).map(id => {
    const k = db.prepare('SELECT email FROM known_users WHERE id = ?').get(id) as { email: string } | undefined;
    const s = db.prepare("SELECT user_email FROM ai_sessions WHERE user_id = ? AND user_email <> '' LIMIT 1").get(id) as { user_email: string } | undefined;
    return { id, email: k?.email || s?.user_email || '' };
  });
}

/** Trajno briše razgovore, memoriju, nepodeljene povratne informacije i budžet korisnika; podeljeni primeri se samo anonimizuju */
export function purgeUserData(userId: string): number {
  const db = getDb();
  const sessions = db.prepare("SELECT id FROM ai_sessions WHERE user_id = ? AND kind = 'user'").all(userId) as { id: string }[];
  for (const s of sessions) removeSessionData(s.id, userId);
  db.prepare('DELETE FROM ai_user_memory WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM ai_feedback WHERE user_id = ? AND shared = 0').run(userId);
  db.prepare("UPDATE ai_feedback SET user_id = '' WHERE user_id = ?").run(userId);
  db.prepare("DELETE FROM ai_budgets WHERE scope = 'user' AND scope_id = ?").run(userId);
  return sessions.length;
}

async function checkDepartedUsers(report: MaintenanceReport): Promise<void> {
  const db = getDb();
  const users = userIds();
  if (!users.length) { report.users.skipped = 'nema korisnika sa razgovorima ili memorijom'; return; }
  if (!(process.env.AZURE_CLIENT_SECRET || '').trim()) { report.users.skipped = 'Microsoft Graph nije podešen (AZURE_CLIENT_SECRET)'; return; }

  // prvi poziv proverava dozvole: ako Graph odbija aplikaciju, ništa se ne zaključuje i ništa se ne briše
  const results = new Map<string, GraphState>();
  const first = users[0];
  results.set(first.id, await graphUserState(first.id, first.email));
  if (results.get(first.id) === 'auth') { report.users.skipped = 'Graph odbija pristup (dozvola User.Read.All)'; return; }
  const rest = users.slice(1);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, rest.length) }, async () => {
    while (next < rest.length) { const u = rest[next++]; results.set(u.id, await graphUserState(u.id, u.email)); }
  }));

  for (const u of users) {
    const state = results.get(u.id) as GraphState;
    report.users.checked++;
    if (state === 'error' || state === 'auth') { report.users.errors++; continue; } // nepoznato: stanje se ne menja
    const row = db.prepare('SELECT * FROM ai_user_status WHERE user_id = ?').get(u.id) as { state: string; departed_since: string | null } | undefined;
    if (state === 'ok') {
      report.users.active++;
      if (!report.dryRun) {
        db.prepare("INSERT INTO ai_user_status (user_id, state, reason, departed_since, last_checked) VALUES (?, 'ok', '', NULL, ?) ON CONFLICT(user_id) DO UPDATE SET state = 'ok', reason = '', departed_since = NULL, last_checked = excluded.last_checked, purged_at = NULL")
          .run(u.id, now());
      }
      continue;
    }
    report.users.departed++;
    const since = row?.departed_since || now();
    const reason = state === 'obrisano' ? 'nalog je obrisan' : 'nalog je isključen';
    const graceOver = new Date(since).getTime() <= Date.now() - DEPARTED_GRACE_DAYS * DAY;
    if (report.dryRun) { if (graceOver) { report.users.purged++; report.users.purgedSessions += count("SELECT COUNT(*) AS n FROM ai_sessions WHERE user_id = ? AND kind = 'user'", u.id); } continue; }
    if (graceOver) {
      report.users.purgedSessions += purgeUserData(u.id);
      report.users.purged++;
      db.prepare("INSERT INTO ai_user_status (user_id, state, reason, departed_since, last_checked, purged_at) VALUES (?, 'obrisano', ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET state = 'obrisano', reason = excluded.reason, last_checked = excluded.last_checked, purged_at = excluded.purged_at")
        .run(u.id, reason, since, now(), now());
    } else {
      db.prepare("INSERT INTO ai_user_status (user_id, state, reason, departed_since, last_checked) VALUES (?, 'odsutan', ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET state = 'odsutan', reason = excluded.reason, departed_since = COALESCE(ai_user_status.departed_since, excluded.departed_since), last_checked = excluded.last_checked")
        .run(u.id, reason, since, now());
    }
  }
}

/* ==========================================================================
   POKRETANJE
   ========================================================================== */
let running = false;

export async function runMaintenance(opts: { dryRun?: boolean } = {}): Promise<MaintenanceReport> {
  if (running) throw new Error('Održavanje je već u toku.');
  running = true;
  const report: MaintenanceReport = {
    startedAt: now(), finishedAt: '', dryRun: !!opts.dryRun,
    sessions: 0, runs: 0, serviceTasks: 0, serviceSessions: 0, documentChecks: 0, attachments: 0, findings: 0, improvementRuns: 0, alerts: 0,
    monthsRebuilt: [],
    models: { checked: 0, missing: [], marked: [], skipped: '' },
    users: { checked: 0, active: 0, departed: 0, purged: 0, purgedSessions: 0, errors: 0, skipped: '' },
    errors: []
  };
  const step = async (name: string, fn: () => unknown | Promise<unknown>) => {
    try { await fn(); } catch (err) { report.errors.push(`${name}: ${(err as Error)?.message || err}`); console.warn(`[AI održavanje] ${name}:`, (err as Error)?.message); }
  };
  try {
    // redosled je bitan: zbirovi se dopunjuju pre brisanja poziva
    await step('mesečni zbirovi', () => { report.monthsRebuilt = rebuildMissingMonths(report.dryRun); });
    await step('razgovori', () => { report.sessions = purgeSessions(report.dryRun); });
    await step('čišćenje po rokovima', () => purgeByAge(report));
    await step('provera modela', () => checkModels(report));
    await step('odlazak korisnika', () => checkDepartedUsers(report));
    report.finishedAt = now();
    if (!report.dryRun) putSetting('maintenance_last', JSON.stringify(report));
    else putSetting('maintenance_last_dry', JSON.stringify(report));
    return report;
  } finally {
    running = false;
  }
}

export function summarize(r: MaintenanceReport): string {
  const parts = [
    `razgovora ${r.sessions}`, `poziva ${r.runs}`, `servisnih zadataka ${r.serviceTasks}`, `provera dokumenata ${r.documentChecks}`,
    `korisnika koji su otišli ${r.users.departed}${r.users.purged ? ` (obrisano ${r.users.purged})` : ''}`
  ];
  if (r.models.marked.length) parts.push(`zastareli modeli: ${r.models.marked.join(', ')}`);
  if (r.errors.length) parts.push(`greške: ${r.errors.length}`);
  return `${r.dryRun ? 'Probno: bilo bi obrisano' : 'Obrisano'}: ${parts.join('; ')}.`;
}

/** Za zakazani servis (noću u 02:30) */
export async function runScheduledMaintenance(): Promise<{ message: string; report: MaintenanceReport }> {
  const report = await runMaintenance({ dryRun: false });
  return { message: summarize(report), report };
}

export function getMaintenanceOverview() {
  const db = getDb();
  const parse = (k: string) => { try { return JSON.parse(setting(k) || 'null'); } catch { return null; } };
  const departed = db.prepare(`
    SELECT s.user_id, s.state, s.reason, s.departed_since, s.last_checked, s.purged_at, k.name, k.email,
      (SELECT COUNT(*) FROM ai_sessions x WHERE x.user_id = s.user_id AND x.kind = 'user') AS sessions
    FROM ai_user_status s LEFT JOIN known_users k ON k.id = s.user_id
    WHERE s.state <> 'ok' ORDER BY s.departed_since DESC LIMIT 100
  `).all() as any[];
  return {
    last: parse('maintenance_last'),
    lastDry: parse('maintenance_last_dry'),
    retention: { sessionsDays: RETENTION_DAYS, runsDays: RUN_RETENTION_DAYS, serviceTaskDays: SERVICE_TASK_DAYS, departedGraceDays: DEPARTED_GRACE_DAYS },
    departed: departed.map(d => ({
      ...d,
      daysLeft: d.state === 'odsutan' && d.departed_since ? Math.max(Math.ceil(DEPARTED_GRACE_DAYS - (Date.now() - new Date(d.departed_since).getTime()) / DAY), 0) : null
    }))
  };
}
