import crypto from 'crypto';
import { getDb } from '../../db/sqlite';
import { AiAgentRow, AiSectionRow, getAiAgent, getAiAgentByKey, getAiModel, getAiSection, getPublishedInstructions } from '../../db/aiDb';
import * as admin from './admin';
import { AdminError, Actor } from './admin';
import { ensureDirectory, maskText } from './masking';
import { callService } from './service';
import type { LayerOverride } from './layers';
import type { AiEffort } from './types';

/**
 * ==========================================================================
 * AGENTI ZA UNAPREĐENJE (F5, poglavlje 5 plana)
 * Jednom nedeljno (zakazani servis) i ručno. Za svaku sekciju kod sastavi paket podataka:
 * statistika poziva (bez sadržaja), PODELJENI primeri korisnika (nepodeljeni nikad ne idu agentima),
 * neuspeli slučajevi test skupa, trenutna pravila i kartica. Zatim redom rade:
 *   analitičar kvaliteta → nalazi (ai_findings) i problemi,
 *   urednik pravila → predlog novog teksta pravila,
 *   urednik znanja → nove stavke znanja i ažurirana kartica sposobnosti (primeri rutiranja),
 *   optimizator → model / trud / keš / alat koji nedostaje.
 * Svaki predlog se odmah proba na delu test skupa sekcije (tačnost, cena, vreme u odnosu na trenutno stanje)
 * i čeka odluku Super admina. Pravila se nikad ne objavljuju automatski: odobrenje pravi samo nacrt.
 * ==========================================================================
 */

const now = () => new Date().toISOString();
const DAY = 86_400_000;

/** Najviše test slučajeva po probi predloga (osnova i predlog rade isti podskup) */
const AUTOTEST_CASES = 8;
/** Najveća cena jednog pokretanja unapređenja ($): kad se pređe, preostale sekcije se preskaču */
const MAX_RUN_COST_USD = 3;
const FINDING_VALID_DAYS = 60;

export interface ImprovementOptions { trigger: 'manual' | 'scheduled'; sectionId?: number; actor: string }

/* ==========================================================================
   ŠEME ODGOVORA AGENATA
   ========================================================================== */
const str = (d?: string) => ({ type: 'string', ...(d ? { description: d } : {}) });

const ANALYST_SCHEMA = {
  type: 'object',
  properties: {
    nalazi: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          naslov: str('Kratak naslov nalaza'),
          opis: str('Šta je uočeno i na kom podatku počiva'),
          kategorija: { type: 'string', enum: ['kvalitet', 'znanje', 'trosak', 'sigurnost', 'ostalo'] },
          vaznost: { type: 'string', enum: ['niska', 'srednja', 'visoka'] }
        }
      }
    },
    problemi: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          vrsta: { type: 'string', enum: ['pravilo', 'znanje', 'model', 'alat', 'kartica'] },
          opis: str('Problem koji vredi rešiti'),
          dokaz: str('Konkretan podatak iz paketa na koji se oslanja')
        }
      }
    },
    napomena: str('Napomena (npr. premalo podataka)')
  }
};

const RULES_SCHEMA = {
  type: 'object',
  properties: {
    predlozi: {
      type: 'array',
      items: { type: 'object', properties: { naslov: str(), obrazlozenje: str(), novi_tekst: str('Kompletan novi tekst pravila') } }
    }
  }
};

const KNOWLEDGE_SCHEMA = {
  type: 'object',
  properties: {
    znanje: { type: 'array', items: { type: 'object', properties: { naslov: str(), tekst: str(), obrazlozenje: str() } } },
    kartica: { type: 'array', items: { type: 'object', properties: { tekst: str('Nova kartica sposobnosti sa primerima pitanja'), obrazlozenje: str() } } }
  }
};

const OPTIMIZER_SCHEMA = {
  type: 'object',
  properties: {
    predlozi: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          vrsta: { type: 'string', enum: ['model', 'alat'] },
          agent_kljuc: str('Ključ agenta na koga se predlog odnosi'),
          model_id: str('Tačan model_id iz spiska ili prazno'),
          trud: { type: 'string', enum: ['', 'low', 'medium', 'high', 'xhigh', 'max'] },
          rok_kesa: { type: 'string', enum: ['', '5m', '1h'] },
          naslov: str(),
          obrazlozenje: str()
        }
      }
    }
  }
};

/* ==========================================================================
   PAKET PODATAKA
   ========================================================================== */
interface SharedExample { rating: string; reason: string; correction: string; question: string; answer: string }
interface FailedCase { id: number; question: string; expected: string; answer: string; why: string }

function clip(s: unknown, n: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** Slobodan tekst korisnika (razlog, ispravka) prolazi kroz maskiranje; ako ono nije dostupno, tekst se izostavlja */
async function maskFree(texts: string[]): Promise<string[]> {
  const nonEmpty = texts.some(t => t && t.trim());
  if (!nonEmpty) return texts;
  const sid = crypto.randomUUID();
  const db = getDb();
  db.prepare("INSERT INTO ai_sessions (id, kind, user_id, title, status, created_at, last_activity_at) VALUES (?, 'service', 'ai-improve', 'Unapređenje: maskiranje', 'aktivna', ?, ?)").run(sid, now(), now());
  try {
    await ensureDirectory();
    const out: string[] = [];
    for (const t of texts) out.push(t && t.trim() ? await maskText(t, sid) : t);
    return out;
  } catch {
    return texts.map(() => '');
  } finally {
    db.prepare('DELETE FROM ai_sessions WHERE id = ?').run(sid);
  }
}

function sectionAgents(section: AiSectionRow): AiAgentRow[] {
  const db = getDb();
  const own = db.prepare("SELECT * FROM ai_agents WHERE section_id = ? AND kind = 'section' AND active = 1 ORDER BY id").all(section.id) as AiAgentRow[];
  const linked = own.length
    ? db.prepare(`SELECT a.* FROM ai_agent_links l JOIN ai_agents a ON a.id = l.callee_agent_id WHERE l.caller_agent_id IN (${own.map(() => '?').join(',')}) AND a.active = 1`).all(...own.map(a => a.id)) as AiAgentRow[]
    : [];
  return [...own, ...linked];
}

function runStats(section: AiSectionRow, sinceIso: string) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT agent_id, model, COUNT(*) AS n,
      SUM(status = 'ok') AS ok, SUM(status = 'error') AS err, SUM(status = 'timeout') AS timeouts, SUM(status = 'refused') AS refused, SUM(status = 'partial') AS partial,
      COALESCE(SUM(cost_usd), 0) AS cost, COALESCE(AVG(duration_ms), 0) AS avg_ms,
      COALESCE(SUM(input_tokens), 0) AS inp, COALESCE(SUM(cache_read_tokens), 0) AS cache_read, COALESCE(SUM(cache_write_tokens), 0) AS cache_write,
      COALESCE(AVG(output_tokens), 0) AS avg_out
    FROM ai_runs WHERE section_id = ? AND created_at >= ? AND origin <> 'service' GROUP BY agent_id, model
  `).all(section.id, sinceIso) as any[];
  const agents = new Map(sectionAgents(section).map(a => [a.id, a]));
  const items = rows.map(r => ({
    agent: agents.get(r.agent_id)?.agent_key || `agent_${r.agent_id}`,
    model: r.model, pozivi: r.n, uspesno: r.ok, greske: r.err, istekao_rok: r.timeouts, odbijeno: r.refused, delimicno: r.partial,
    cena_usd: Number(r.cost.toFixed(4)), prosek_ms: Math.round(r.avg_ms), prosek_izlaz_tokena: Math.round(r.avg_out),
    keš_pogodaka_pct: r.inp + r.cache_read + r.cache_write > 0 ? Math.round((r.cache_read / (r.inp + r.cache_read + r.cache_write)) * 100) : 0
  }));
  return { ukupno_poziva: items.reduce((a, b) => a + b.pozivi, 0), po_agentu: items };
}

function feedbackCounts(sectionId: number, sinceIso: string) {
  const r = getDb().prepare(`
    SELECT SUM(f.rating = 'up') AS up, SUM(f.rating = 'down') AS down, COUNT(*) AS n FROM ai_feedback f
    WHERE f.created_at >= ? AND EXISTS (SELECT 1 FROM ai_runs r WHERE r.root_run_id = f.run_id AND r.section_id = ?)
  `).get(sinceIso, sectionId) as { up: number | null; down: number | null; n: number };
  return { ocena_pozitivna: r.up || 0, ocena_negativna: r.down || 0, ocena_ukupno: r.n || 0 };
}

async function sharedExamples(sectionId: number, sinceIso: string): Promise<SharedExample[]> {
  const rows = getDb().prepare(`
    SELECT f.rating, f.reason, f.correction, f.example_question, f.example_answer FROM ai_feedback f
    WHERE f.shared = 1 AND f.created_at >= ? AND EXISTS (SELECT 1 FROM ai_runs r WHERE r.root_run_id = f.run_id AND r.section_id = ?)
    ORDER BY f.id DESC LIMIT 25
  `).all(sinceIso, sectionId) as { rating: string; reason: string; correction: string; example_question: string; example_answer: string }[];
  const masked = await maskFree(rows.flatMap(r => [r.reason, r.correction]));
  return rows.map((r, i) => ({
    rating: r.rating || '', reason: clip(masked[i * 2], 400), correction: clip(masked[i * 2 + 1], 800),
    question: clip(r.example_question, 500), answer: clip(r.example_answer, 900)
  }));
}

function latestFailedCases(sectionId: number): { failed: FailedCase[]; runId: number | null } {
  const runs = getDb().prepare('SELECT id, details FROM ai_test_runs ORDER BY id DESC LIMIT 40').all() as { id: number; details: string }[];
  for (const r of runs) {
    let d: any; try { d = JSON.parse(r.details); } catch { continue; }
    if (d.sectionId !== sectionId || !Array.isArray(d.results)) continue;
    const failed = d.results.filter((x: any) => x.pass === false).slice(0, 10)
      .map((x: any) => ({ id: x.id, question: clip(x.question, 300), expected: clip(x.expected, 300), answer: clip(x.answer, 500), why: clip(x.why, 300) }));
    return { failed, runId: r.id };
  }
  return { failed: [], runId: null };
}

interface Pack {
  section: AiSectionRow;
  stats: ReturnType<typeof runStats>;
  feedback: ReturnType<typeof feedbackCounts>;
  examples: SharedExample[];
  failed: FailedCase[];
  rule: { instructionId: number; version: number; title: string; text: string } | null;
  card: string;
  findings: string[];
  knowledgeTitles: string[];
  agents: AiAgentRow[];
}

async function buildPack(section: AiSectionRow, sinceIso: string): Promise<Pack> {
  const db = getDb();
  const rule = getPublishedInstructions('section', section.id)[0];
  const agents = sectionAgents(section);
  const sectionAgent = agents.find(a => a.kind === 'section');
  const findings = db.prepare('SELECT title, content FROM ai_findings WHERE section_id = ? AND (valid_until IS NULL OR valid_until >= ?) ORDER BY id DESC LIMIT 15').all(section.id, now()) as { title: string; content: string }[];
  const titles = db.prepare(`
    SELECT DISTINCT k.title FROM ai_knowledge k JOIN ai_knowledge_links l ON l.knowledge_id = k.id
    WHERE (l.target_type = 'section' AND l.target_id = ?) OR (l.target_type = 'agent' AND l.target_id IN (${agents.map(() => '?').join(',') || 'NULL'}))
    ORDER BY k.title LIMIT 60
  `).all(section.id, ...agents.map(a => a.id)) as { title: string }[];
  return {
    section,
    stats: runStats(section, sinceIso),
    feedback: feedbackCounts(section.id, sinceIso),
    examples: await sharedExamples(section.id, sinceIso),
    failed: latestFailedCases(section.id).failed,
    rule: rule ? { instructionId: rule.instructionId, version: rule.version, title: rule.title, text: rule.content } : null,
    card: sectionAgent?.capability_card || '',
    findings: findings.map(f => `${f.title}: ${clip(f.content, 200)}`),
    knowledgeTitles: titles.map(t => t.title),
    agents
  };
}

/* ==========================================================================
   PROBA PREDLOGA NA TEST SKUPU
   ========================================================================== */
interface TestSummary { summary: string; passed: number; graded: number; costUsd: number; avgMs: number; runId: number; cases: number }

function summarize(r: Awaited<ReturnType<typeof admin.runTestCases>>): TestSummary {
  const graded = r.results.filter(x => x.pass !== null);
  return {
    summary: r.summary, passed: graded.filter(x => x.pass).length, graded: graded.length, costUsd: r.costUsd,
    avgMs: r.results.length ? Math.round(r.results.reduce((a, b) => a + (b.ms || 0), 0) / r.results.length) : 0, runId: r.id, cases: r.results.length
  };
}

function pickCases(sectionId: number, failedIds: number[]): number[] {
  const all = (getDb().prepare('SELECT id, kind FROM ai_test_cases WHERE section_id = ? ORDER BY id').all(sectionId) as { id: number; kind: string }[]);
  const chosen = new Set<number>(failedIds.filter(id => all.some(c => c.id === id)));
  // dopuna ravnomerno iz celog skupa (običnih i napadnih), da proba ne zavisi samo od neuspelih slučajeva
  const rest = all.filter(c => !chosen.has(c.id));
  const step = Math.max(1, Math.floor(rest.length / Math.max(1, AUTOTEST_CASES - chosen.size)));
  for (let i = 0; i < rest.length && chosen.size < AUTOTEST_CASES; i += step) chosen.add(rest[i].id);
  return [...chosen].slice(0, AUTOTEST_CASES);
}

const fmtUsd = (n: number) => (n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(3)}`);

function compare(base: TestSummary, cand: TestSummary) {
  const verdict = cand.passed > base.passed ? 'bolje' : cand.passed < base.passed ? 'gore' : 'isto';
  const perCase = (t: TestSummary) => (t.cases ? t.costUsd / t.cases : 0);
  const text = `Prolazi ${cand.passed}/${cand.graded} (osnova ${base.passed}/${base.graded}); cena po slučaju ${fmtUsd(perCase(cand))} (osnova ${fmtUsd(perCase(base))}); `
    + `vreme ${(cand.avgMs / 1000).toFixed(1)} s (osnova ${(base.avgMs / 1000).toFixed(1)} s)`;
  return { verdict, text };
}

/* ==========================================================================
   PREDLOZI I NALAZI (upis)
   ========================================================================== */
interface NewProposal {
  agent: AiAgentRow;
  kind: 'znanje' | 'pravilo' | 'model' | 'alat' | 'kartica';
  section: AiSectionRow;
  title: string;
  content: string;
  payload: Record<string, unknown>;
  runId: number;
}

function insertProposal(p: NewProposal): number | null {
  const db = getDb();
  const hash = crypto.createHash('sha1').update(`${p.kind}|${p.section.id}|${JSON.stringify(p.payload)}`).digest('hex').slice(0, 16);
  const pending = db.prepare("SELECT payload FROM ai_proposals WHERE status = 'na_cekanju' AND kind = ? AND section_id = ?").all(p.kind, p.section.id) as { payload: string }[];
  if (pending.some(x => { try { return JSON.parse(x.payload).hash === hash; } catch { return false; } })) return null;
  const info = db.prepare(`INSERT INTO ai_proposals (agent_id, kind, content, status, created_at, section_id, title, payload, improvement_run_id)
                           VALUES (?, ?, ?, 'na_cekanju', ?, ?, ?, ?, ?)`)
    .run(p.agent.id, p.kind, p.content, now(), p.section.id, p.title, JSON.stringify({ ...p.payload, hash }), p.runId);
  return Number(info.lastInsertRowid);
}

function insertFindings(agent: AiAgentRow, section: AiSectionRow, runId: number, list: any[]): number {
  const db = getDb();
  const existing = (db.prepare('SELECT title FROM ai_findings WHERE section_id = ? AND (valid_until IS NULL OR valid_until >= ?)').all(section.id, now()) as { title: string }[]).map(f => f.title.toLowerCase());
  const until = new Date(Date.now() + FINDING_VALID_DAYS * DAY).toISOString();
  let n = 0;
  for (const f of list) {
    const title = clip(f.naslov, 160);
    const text = clip(`${f.opis || ''}${f.vaznost ? ` (važnost: ${f.vaznost})` : ''}`, 1500);
    if (!title || !text || existing.includes(title.toLowerCase())) continue;
    db.prepare('INSERT INTO ai_findings (content, source_agent_id, section_id, valid_until, created_at, title, category, improvement_run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(text, agent.id, section.id, until, now(), title, String(f.kategorija || 'ostalo'), runId);
    existing.push(title.toLowerCase());
    n++;
  }
  return n;
}

/* ==========================================================================
   POKRETANJE
   ========================================================================== */
function logLine(runId: number, line: string): void {
  const db = getDb();
  const row = db.prepare('SELECT log FROM ai_improvement_runs WHERE id = ?').get(runId) as { log: string } | undefined;
  let arr: string[] = []; try { arr = JSON.parse(row?.log || '[]'); } catch { /* prazno */ }
  arr.push(`${new Date().toLocaleTimeString('sr-RS')} ${line}`);
  db.prepare('UPDATE ai_improvement_runs SET log = ? WHERE id = ?').run(JSON.stringify(arr.slice(-200)), runId);
}

function addCost(runId: number, usd: number): number {
  getDb().prepare('UPDATE ai_improvement_runs SET cost_usd = cost_usd + ? WHERE id = ?').run(usd, runId);
  return (getDb().prepare('SELECT cost_usd FROM ai_improvement_runs WHERE id = ?').get(runId) as { cost_usd: number }).cost_usd;
}

export function startImprovementRun(opts: ImprovementOptions): number {
  const db = getDb();
  if (db.prepare("SELECT 1 FROM ai_improvement_runs WHERE status = 'running'").get()) throw new AdminError('Unapređenje je već u toku.', 409);
  if (opts.sectionId && !getAiSection(opts.sectionId)) throw new AdminError('Sekcija ne postoji.', 404);
  for (const k of ['improvement_analyst', 'improvement_rules', 'improvement_knowledge', 'improvement_optimizer']) {
    const a = getAiAgentByKey(k);
    if (!a) throw new AdminError('Agenti za unapređenje nisu napravljeni.', 500);
  }
  const days = opts.trigger === 'scheduled' ? 8 : 30;
  const since = new Date(Date.now() - days * DAY).toISOString();
  const info = db.prepare("INSERT INTO ai_improvement_runs (trigger, section_id, status, started_at, since, started_by) VALUES (?, ?, 'running', ?, ?, ?)")
    .run(opts.trigger, opts.sectionId ?? null, now(), since, opts.actor);
  const runId = Number(info.lastInsertRowid);
  // radi u pozadini; ishod se upisuje u ai_improvement_runs
  void executeImprovement(runId, opts, since).catch(err => {
    console.error('[AI] Unapređenje nije uspelo:', err);
    db.prepare("UPDATE ai_improvement_runs SET status = 'greska', finished_at = ?, summary = ? WHERE id = ?").run(now(), clip((err as Error)?.message || 'Greška', 300), runId);
  });
  return runId;
}

async function ask(runId: number, key: string, input: unknown, schema: Record<string, any>) {
  const r = await callService(key, input, { caller: { label: 'unapređenje' }, origin: 'service', mask: false, outputSchema: schema, allowReserve: false });
  const total = addCost(runId, r.costUsd);
  return { r, total };
}

async function executeImprovement(runId: number, opts: ImprovementOptions, since: string): Promise<void> {
  const db = getDb();
  const sections = (db.prepare('SELECT * FROM ai_sections WHERE active = 1 ORDER BY name COLLATE NOCASE').all() as AiSectionRow[])
    .filter(s => !opts.sectionId || s.id === opts.sectionId);
  const analyst = getAiAgentByKey('improvement_analyst')!;
  const rulesEd = getAiAgentByKey('improvement_rules')!;
  const knowEd = getAiAgentByKey('improvement_knowledge')!;
  const optim = getAiAgentByKey('improvement_optimizer')!;
  const tally = { findings: 0, proposals: 0, sections: 0 };
  const notes: string[] = [];

  for (const section of sections) {
    if ((db.prepare('SELECT cost_usd FROM ai_improvement_runs WHERE id = ?').get(runId) as { cost_usd: number }).cost_usd >= MAX_RUN_COST_USD) {
      logLine(runId, `Preskočeno: ${section.name} (dostignut najveći trošak jednog pokretanja)`);
      notes.push(`${section.name}: preskočeno zbog troška`);
      continue;
    }
    const sectionAgent = db.prepare("SELECT * FROM ai_agents WHERE section_id = ? AND kind = 'section' AND active = 1 ORDER BY id LIMIT 1").get(section.id) as AiAgentRow | undefined;
    if (!sectionAgent) { logLine(runId, `Preskočeno: ${section.name} (nema aktivnog agenta)`); continue; }

    logLine(runId, `Sekcija ${section.name}: sastavljam paket podataka`);
    const pack = await buildPack(section, since);
    const hasData = pack.stats.ukupno_poziva >= 5 || pack.examples.length > 0 || pack.failed.length > 0;
    if (!hasData) { logLine(runId, `Sekcija ${section.name}: premalo podataka, preskačem`); notes.push(`${section.name}: premalo podataka`); continue; }
    tally.sections++;

    const base = {
      sekcija: section.name,
      period_od: since.slice(0, 10),
      statistika: pack.stats,
      ocene: pack.feedback,
      podeljeni_primeri: pack.examples,
      neuspeli_testovi: pack.failed,
      kartica_sposobnosti: pack.card,
      postojeci_nalazi: pack.findings
    };

    // 1. Analitičar kvaliteta
    logLine(runId, `Sekcija ${section.name}: analitičar kvaliteta`);
    const a = await ask(runId, 'improvement_analyst', base, ANALYST_SCHEMA);
    if (!a.r.ok) { logLine(runId, `Analitičar nije uspeo (${a.r.userMessage || a.r.status})`); notes.push(`${section.name}: analiza nije uspela`); continue; }
    const analysis = a.r.output as { nalazi: any[]; problemi: { vrsta: string; opis: string; dokaz: string }[]; napomena: string };
    tally.findings += insertFindings(analyst, section, runId, analysis.nalazi || []);
    const problems = (kind: string) => (analysis.problemi || []).filter(p => p.vrsta === kind);

    // osnova za probe (jednom po sekciji, samo ako ima šta da se proba)
    const failedIds = pack.failed.map(f => f.id);
    let baseline: TestSummary | null = null;
    let caseIds: number[] = [];
    const ensureBaseline = async (): Promise<TestSummary | null> => {
      if (baseline) return baseline;
      try {
        caseIds = pickCases(section.id, failedIds);
        if (!caseIds.length) return null;
        logLine(runId, `Sekcija ${section.name}: merim osnovu na ${caseIds.length} test slučajeva`);
        const r = await admin.runTestCases(section.id, { caseIds, label: `osnova (unapređenje #${runId})` });
        addCost(runId, r.costUsd);
        baseline = summarize(r);
        return baseline;
      } catch (err) {
        logLine(runId, `Osnova nije izmerena: ${(err as Error).message}`);
        return null;
      }
    };
    const proveri = async (label: string, extra: { override?: LayerOverride; modelRowId?: number; effort?: AiEffort }) => {
      const base0 = await ensureBaseline();
      if (!base0) return { text: 'Proba na test skupu nije moguća (nema test slučajeva ili alata).', details: {} };
      try {
        logLine(runId, `Sekcija ${section.name}: proba predloga (${label})`);
        const r = await admin.runTestCases(section.id, { caseIds, label: `predlog ${label} (unapređenje #${runId})`, ...extra });
        addCost(runId, r.costUsd);
        const cand = summarize(r);
        const cmp = compare(base0, cand);
        return { text: cmp.text, details: { caseIds, baseline: base0, candidate: cand, verdict: cmp.verdict } };
      } catch (err) {
        return { text: `Proba nije uspela: ${(err as Error).message}`, details: {} };
      }
    };
    const saveTest = (pid: number | null, t: { text: string; details: object }) => {
      if (pid) getDb().prepare('UPDATE ai_proposals SET test_result = ?, test_details = ? WHERE id = ?').run(t.text, JSON.stringify(t.details), pid);
    };

    // 2. Urednik pravila
    if (pack.rule && (problems('pravilo').length || pack.failed.length || pack.examples.some(e => e.rating === 'down' || e.correction))) {
      logLine(runId, `Sekcija ${section.name}: urednik pravila`);
      const rr = await ask(runId, 'improvement_rules', {
        sekcija: section.name,
        trenutno_pravilo: { naslov: pack.rule.title, tekst: pack.rule.text },
        problemi: problems('pravilo'),
        neuspeli_testovi: pack.failed,
        losi_primeri: pack.examples.filter(e => e.rating === 'down' || e.correction)
      }, RULES_SCHEMA);
      const p = rr.r.ok ? ((rr.r.output as any).predlozi || [])[0] : null;
      const text = typeof p?.novi_tekst === 'string' ? p.novi_tekst.trim() : '';
      if (p && text.length >= 200 && text.length <= 30_000 && text !== pack.rule.text.trim()) {
        const pid = insertProposal({
          agent: rulesEd, kind: 'pravilo', section, title: clip(p.naslov, 160) || 'Izmena pravila sekcije', runId,
          content: clip(p.obrazlozenje, 1500),
          payload: { instructionId: pack.rule.instructionId, baseVersion: pack.rule.version, text }
        });
        if (pid) {
          tally.proposals++;
          saveTest(pid, await proveri(`pravilo #${pid}`, { override: { instructionId: pack.rule.instructionId, content: text, version: 0 } }));
        }
      }
    }

    // 3. Urednik znanja (nove stavke + kartica sposobnosti)
    if (pack.examples.some(e => e.correction) || problems('znanje').length || problems('kartica').length) {
      logLine(runId, `Sekcija ${section.name}: urednik znanja`);
      const kr = await ask(runId, 'improvement_knowledge', {
        sekcija: section.name,
        podeljeni_primeri: pack.examples,
        problemi: [...problems('znanje'), ...problems('kartica')],
        postojece_znanje_naslovi: pack.knowledgeTitles,
        trenutna_kartica: pack.card
      }, KNOWLEDGE_SCHEMA);
      if (kr.r.ok) {
        const out = kr.r.output as { znanje: any[]; kartica: any[] };
        for (const z of (out.znanje || []).slice(0, 3)) {
          const text = String(z.tekst || '').trim();
          if (!text || !z.naslov) continue;
          const pid = insertProposal({
            agent: knowEd, kind: 'znanje', section, title: clip(z.naslov, 160), runId, content: clip(z.obrazlozenje, 1500),
            payload: { title: clip(z.naslov, 160), text: text.slice(0, 20_000), sectionId: section.id }
          });
          if (pid) { tally.proposals++; saveTest(pid, { text: 'Znanje se ne proba automatski: efekat se vidi tek kad se objavi (test skup sa očekivanim izvorom).', details: {} }); }
        }
        const k = (out.kartica || [])[0];
        const cardText = String(k?.tekst || '').trim();
        if (k && cardText && cardText.length <= 2000 && cardText !== pack.card.trim()) {
          const pid = insertProposal({
            agent: knowEd, kind: 'kartica', section, title: 'Nova kartica sposobnosti', runId, content: clip(k.obrazlozenje, 1500),
            payload: { agentId: sectionAgent.id, text: cardText, before: pack.card }
          });
          if (pid) { tally.proposals++; saveTest(pid, { text: 'Kartica utiče na rutiranje master agenta i ne proba se na test skupu sekcije.', details: {} }); }
        }
      }
    }

    // 4. Optimizator (model, trud, keš, alat)
    if (pack.stats.ukupno_poziva >= 20 || problems('model').length || problems('alat').length) {
      logLine(runId, `Sekcija ${section.name}: optimizator`);
      const models = db.prepare("SELECT m.model_id, m.display_name, m.tier, m.price_input, m.price_output FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id WHERE m.status = 'aktivan' AND p.type = 'anthropic' ORDER BY m.price_input").all();
      const orr = await ask(runId, 'improvement_optimizer', {
        sekcija: section.name,
        statistika: pack.stats,
        ocene: pack.feedback,
        konfiguracija: pack.agents.map(g => ({ agent_kljuc: g.agent_key, vrsta: g.kind, model: getAiModel(g.model_id || 0)?.model_id || '', trud: g.effort, rok_kesa: g.cache_ttl })),
        dostupni_modeli_cena_po_1m: models,
        problemi: [...problems('model'), ...problems('alat')]
      }, OPTIMIZER_SCHEMA);
      if (orr.r.ok) {
        for (const p of ((orr.r.output as any).predlozi || []).slice(0, 3)) {
          const target = pack.agents.find(g => g.agent_key === p.agent_kljuc);
          if (p.vrsta === 'alat') {
            const pid = insertProposal({ agent: optim, kind: 'alat', section, title: clip(p.naslov, 160) || 'Alat koji nedostaje', runId, content: clip(p.obrazlozenje, 1500), payload: { text: clip(p.obrazlozenje, 1500) } });
            if (pid) { tally.proposals++; saveTest(pid, { text: 'Predlog za razvoj: ne primenjuje se automatski i ne proba se.', details: {} }); }
            continue;
          }
          const model = p.model_id ? db.prepare("SELECT * FROM ai_models WHERE model_id = ? AND status = 'aktivan' ORDER BY id LIMIT 1").get(p.model_id) as any : null;
          const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(p.trud) ? p.trud : null;
          const ttl = ['5m', '1h'].includes(p.rok_kesa) ? p.rok_kesa : null;
          if (!target || (!model && !effort && !ttl)) continue;
          const changes = {
            modelId: model && model.id !== target.model_id ? model.id : null,
            effort: effort && effort !== target.effort ? effort : null,
            cacheTtl: ttl && ttl !== target.cache_ttl ? ttl : null
          };
          if (!changes.modelId && !changes.effort && !changes.cacheTtl) continue;
          const pid = insertProposal({
            agent: optim, kind: 'model', section, title: clip(p.naslov, 160) || `Podešavanje agenta ${target.name}`, runId, content: clip(p.obrazlozenje, 1500),
            payload: { agentId: target.id, agentName: target.name, ...changes, modelName: model?.display_name || null }
          });
          if (pid) {
            tally.proposals++;
            // proba samo za agenta sekcije (servisni agenti nemaju test skup)
            if (target.id === sectionAgent.id && (changes.modelId || changes.effort)) {
              saveTest(pid, await proveri(`model/trud #${pid}`, { modelRowId: changes.modelId ?? undefined, effort: (changes.effort as AiEffort) ?? undefined }));
            } else saveTest(pid, { text: 'Promena roka keša ili agenta bez test skupa: ne proba se automatski (vidi cenu i keš u logovima).', details: {} });
          }
        }
      }
    }
  }

  const row = db.prepare('SELECT cost_usd FROM ai_improvement_runs WHERE id = ?').get(runId) as { cost_usd: number };
  const summary = `Sekcija: ${tally.sections}, nalaza: ${tally.findings}, predloga: ${tally.proposals}, trošak ${fmtUsd(row.cost_usd)}${notes.length ? '. ' + notes.join('; ') : ''}`;
  db.prepare("UPDATE ai_improvement_runs SET status = 'gotovo', finished_at = ?, summary = ? WHERE id = ?").run(now(), summary, runId);
  logLine(runId, `Gotovo. ${summary}`);
}

/** Za zakazani servis (nedeljno): vraća poruku; ručno pokretanje ide odmah, automatsko samo nedeljom */
export function runScheduledImprovement(manual: boolean): { skipped: boolean; message: string } {
  if (!manual && new Date().getDay() !== 0) return { skipped: true, message: 'Danas nije dan za unapređenje AI-ja (nedelja).' };
  if (getDb().prepare("SELECT 1 FROM ai_improvement_runs WHERE status = 'running'").get()) return { skipped: true, message: 'Unapređenje je već u toku.' };
  const id = startImprovementRun({ trigger: manual ? 'manual' : 'scheduled', actor: manual ? 'zakazani servis (ručno)' : 'zakazani servis' });
  return { skipped: false, message: `Unapređenje je pokrenuto (posao #${id}); rezultat je u AI agent menadžment → Predlozi i Nalazi.` };
}

export function listImprovementRuns(limit = 10) {
  return getDb().prepare('SELECT id, trigger, section_id, status, started_at, finished_at, since, cost_usd, summary, started_by FROM ai_improvement_runs ORDER BY id DESC LIMIT ?').all(limit);
}

export function getImprovementRun(id: number) {
  const r = getDb().prepare('SELECT * FROM ai_improvement_runs WHERE id = ?').get(id) as any;
  if (!r) throw new AdminError('Pokretanje ne postoji.', 404);
  let log: string[] = []; try { log = JSON.parse(r.log); } catch { /* prazno */ }
  return { ...r, log };
}

/* ==========================================================================
   PREDLOZI: pregled, odluka i primena
   ========================================================================== */
export function listProposals(status?: string) {
  const rows = getDb().prepare(`
    SELECT p.*, a.name AS agent_name, s.name AS section_name FROM ai_proposals p
    LEFT JOIN ai_agents a ON a.id = p.agent_id LEFT JOIN ai_sections s ON s.id = p.section_id
    ${status ? 'WHERE p.status = ?' : ''} ORDER BY (p.status = 'na_cekanju') DESC, p.id DESC LIMIT 200
  `).all(...(status ? [status] : [])) as any[];
  return rows.map(r => {
    let payload: any = {}, details: any = {};
    try { payload = JSON.parse(r.payload); } catch { /* prazno */ }
    try { details = JSON.parse(r.test_details); } catch { /* prazno */ }
    // lista ne nosi ceo tekst predloga: samo detalj (getProposal)
    const { text: _t, before: _b, ...light } = payload;
    return { ...r, payload: light, verdict: details.verdict || '' };
  });
}

export function getProposal(id: number) {
  const r = getDb().prepare(`
    SELECT p.*, a.name AS agent_name, s.name AS section_name FROM ai_proposals p
    LEFT JOIN ai_agents a ON a.id = p.agent_id LEFT JOIN ai_sections s ON s.id = p.section_id WHERE p.id = ?
  `).get(id) as any;
  if (!r) throw new AdminError('Predlog ne postoji.', 404);
  let payload: any = {}, details: any = {};
  try { payload = JSON.parse(r.payload); } catch { /* prazno */ }
  try { details = JSON.parse(r.test_details); } catch { /* prazno */ }
  const out: any = { ...r, payload, details };
  if (r.kind === 'pravilo' && payload.instructionId) {
    const cur = getPublishedInstructions('section', r.section_id)[0];
    out.currentRule = cur ? { version: cur.version, text: cur.content } : null;
  }
  return out;
}

function applyProposal(p: any, actor: Actor): string {
  const db = getDb();
  const payload = (() => { try { return JSON.parse(p.payload); } catch { return {}; } })();
  switch (p.kind) {
    case 'pravilo': {
      const draft = db.prepare("SELECT 1 FROM ai_instruction_versions WHERE instruction_id = ? AND status = 'nacrt'").get(payload.instructionId);
      if (draft) throw new AdminError('Pravilo već ima nacrt. Objavite ili odbacite taj nacrt pa ponovo odobrite predlog.', 409);
      const v = admin.saveDraft(Number(payload.instructionId), { content: String(payload.text || '') }, actor);
      const cur = getPublishedInstructions('section', p.section_id)[0];
      const changed = cur && cur.version !== payload.baseVersion ? ' Pravilo je u međuvremenu menjano: proverite razlike pre objave.' : '';
      return `Napravljen je nacrt pravila (verzija ${v}). Objavite ga u AI sekcije → Pravila posle probnog upita.${changed}`;
    }
    case 'znanje': {
      const id = admin.saveKnowledge(null, { title: payload.title, content: payload.text, links: [{ type: 'section', id: Number(payload.sectionId) }] }, actor);
      return `Napravljena je i objavljena stavka znanja #${id} povezana sa sekcijom.`;
    }
    case 'kartica': {
      db.prepare('UPDATE ai_agents SET capability_card = ?, updated_at = ? WHERE id = ?').run(String(payload.text || '').slice(0, 2000), now(), Number(payload.agentId));
      return 'Kartica sposobnosti agenta sekcije je ažurirana (master agent je koristi odmah).';
    }
    case 'model': {
      const agent = getAiAgent(Number(payload.agentId));
      if (!agent) throw new AdminError('Agent više ne postoji.', 404);
      admin.updateAgent(agent.id, {
        ...(payload.modelId ? { modelId: payload.modelId } : {}), ...(payload.effort ? { effort: payload.effort } : {}), ...(payload.cacheTtl ? { cacheTtl: payload.cacheTtl } : {})
      });
      return `Podešavanje agenta ${agent.name} je promenjeno.`;
    }
    default:
      return 'Predlog za razvoj alata je zabeležen; ne primenjuje se automatski.';
  }
}

export function decideProposal(id: number, decision: string, actor: Actor): { note: string } {
  if (!['odobren', 'odbijen'].includes(decision)) throw new AdminError('Odluka mora biti „odobren" ili „odbijen".');
  const p = getDb().prepare("SELECT * FROM ai_proposals WHERE id = ? AND status = 'na_cekanju'").get(id) as any;
  if (!p) throw new AdminError('Predlog ne postoji ili je već obrađen.', 404);
  const note = decision === 'odobren' ? applyProposal(p, actor) : 'Predlog je odbijen.';
  getDb().prepare('UPDATE ai_proposals SET status = ?, decided_by = ?, decided_at = ?, applied_note = ? WHERE id = ?')
    .run(decision, actor.email || actor.name || actor.id || 'nepoznat', now(), note, id);
  return { note };
}

/* ==========================================================================
   NALAZI (tabla nalaza)
   ========================================================================== */
export function listFindings(sectionId?: number) {
  return getDb().prepare(`
    SELECT f.id, f.title, f.content, f.category, f.section_id, s.name AS section_name, f.valid_until, f.created_at, a.name AS agent_name
    FROM ai_findings f LEFT JOIN ai_sections s ON s.id = f.section_id LEFT JOIN ai_agents a ON a.id = f.source_agent_id
    WHERE (f.valid_until IS NULL OR f.valid_until >= ?) ${sectionId ? 'AND f.section_id = ?' : ''} ORDER BY f.id DESC LIMIT 200
  `).all(...(sectionId ? [now(), sectionId] : [now()]));
}

export function deleteFinding(id: number): void {
  if (!getDb().prepare('DELETE FROM ai_findings WHERE id = ?').run(id).changes) throw new AdminError('Nalaz ne postoji.', 404);
}
