import crypto from 'crypto';
import fs from 'fs';
import { getDb } from '../../db/sqlite';
import { estimateTokens } from './pricing';
import { resolveNames, tokensIn } from './masking';

/**
 * ==========================================================================
 * UNI AI - razgovori, memorija i povratne informacije korisnika (F3)
 * Svaki korisnik vidi isključivo svoje razgovore. Razgovori se čuvaju sa tokenima (Z-n),
 * nikad sa imenima ili matičnim brojevima. Brisanje od strane korisnika je odmah i trajno.
 * ==========================================================================
 */
export class UniAiError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); }
}

export const MAX_SESSIONS_PER_USER = 200;
export const RETENTION_DAYS = 180;
export const EXPIRY_WARNING_DAYS = 14;
export const MAX_MESSAGE_LENGTH = 4000;

const now = () => new Date().toISOString();

export interface SessionRow {
  id: string; kind: string; user_id: string; user_email: string; agent_id: number | null; title: string;
  provider_id: number | null; model_id: number | null; starred: number; status: string;
  created_at: string; last_activity_at: string; context_tokens: number; context_window: number; rules_versions: string;
}

export function getOwnSession(userId: string, sessionId: string): SessionRow {
  const s = getDb().prepare("SELECT * FROM ai_sessions WHERE id = ? AND kind = 'user'").get(sessionId) as SessionRow | undefined;
  if (!s || s.user_id !== userId) throw new UniAiError('Razgovor ne postoji.', 404);
  return s;
}

function daysLeft(lastActivity: string): number {
  const ageDays = (Date.now() - new Date(lastActivity).getTime()) / 86_400_000;
  return Math.max(Math.ceil(RETENTION_DAYS - ageDays), 0);
}

export function listSessions(userId: string) {
  const rows = getDb().prepare(`
    SELECT s.*, a.name AS agent_name, a.kind AS agent_kind FROM ai_sessions s LEFT JOIN ai_agents a ON a.id = s.agent_id
    WHERE s.user_id = ? AND s.kind = 'user' ORDER BY s.starred DESC, s.last_activity_at DESC
  `).all(userId) as (SessionRow & { agent_name: string | null; agent_kind: string | null })[];
  return rows.map(s => {
    const left = daysLeft(s.last_activity_at);
    return {
      id: s.id, title: s.title, starred: !!s.starred, lastActivityAt: s.last_activity_at, createdAt: s.created_at,
      agentId: s.agent_id, agentName: s.agent_name, direct: s.agent_kind === 'section',
      // „ističe za X dana“ samo u poslednjih 14 dana i samo za razgovore bez zvezdice
      expiresInDays: !s.starred && left <= EXPIRY_WARNING_DAYS ? left : null
    };
  });
}

export function createSession(userId: string, email: string, agentId: number, title = ''): string {
  const db = getDb();
  const n = (db.prepare("SELECT COUNT(*) AS n FROM ai_sessions WHERE user_id = ? AND kind = 'user'").get(userId) as { n: number }).n;
  if (n >= MAX_SESSIONS_PER_USER) {
    throw new UniAiError(`Imate najviše ${MAX_SESSIONS_PER_USER} razgovora. Obrišite neki od starih da biste otvorili novi.`);
  }
  const agent = db.prepare('SELECT id, model_id FROM ai_agents WHERE id = ? AND active = 1').get(agentId) as { id: number; model_id: number | null } | undefined;
  if (!agent) throw new UniAiError('Agent ne postoji ili nije aktivan.');
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO ai_sessions (id, kind, user_id, user_email, agent_id, title, model_id, starred, status, created_at, last_activity_at, rules_versions)
              VALUES (?, 'user', ?, ?, ?, ?, ?, 0, 'aktivna', ?, ?, '{}')`).run(id, userId, email, agentId, title.slice(0, 80), agent.model_id, now(), now());
  return id;
}

export function updateSession(userId: string, sessionId: string, body: { title?: unknown; starred?: unknown }) {
  getOwnSession(userId, sessionId);
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (body.title !== undefined) {
    const t = String(body.title).trim().slice(0, 80);
    if (!t) throw new UniAiError('Naziv razgovora ne sme biti prazan.');
    sets.push('title = ?'); vals.push(t);
  }
  if (body.starred !== undefined) { sets.push('starred = ?'); vals.push(body.starred ? 1 : 0); }
  if (sets.length) getDb().prepare(`UPDATE ai_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...vals, sessionId);
}

/** Briše sve što pripada razgovoru: poruke i oznake (kaskadno), stanje provajdera, memoriju razgovora i nepodeljene povratne informacije */
export function removeSessionData(sessionId: string, userId: string): void {
  const db = getDb();
  db.transaction(() => {
    const runIds = (db.prepare('SELECT id FROM ai_runs WHERE session_id = ?').all(sessionId) as { id: string }[]).map(r => r.id);
    for (const id of runIds) db.prepare('DELETE FROM ai_feedback WHERE run_id = ? AND shared = 0').run(id);
    // Memorija razgovora ide sa razgovorom; lična i sekcijska ostaju
    db.prepare("DELETE FROM ai_user_memory WHERE level = 'session' AND scope_id = ? AND user_id = ?").run(sessionId, userId);
    db.prepare('DELETE FROM ai_provider_state WHERE session_id = ?').run(sessionId);
    // Prilozi razgovora (fajlovi se čuvaju najviše 24 h, a sa razgovorom odlaze odmah)
    for (const a of db.prepare('SELECT id, path FROM ai_attachments WHERE session_id = ?').all(sessionId) as { id: string; path: string }[]) {
      try { fs.rmSync(a.path, { force: true }); } catch { /* sledeće noćno čišćenje */ }
    }
    db.prepare('DELETE FROM ai_attachments WHERE session_id = ?').run(sessionId);
    db.prepare('UPDATE ai_runs SET session_id = NULL WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM ai_sessions WHERE id = ?').run(sessionId);
  })();
}

/** Odmah i trajno: razgovor, poruke, oznake (pseudonimi), stanje provajdera i nepodeljene povratne informacije */
export function deleteSession(userId: string, sessionId: string) {
  getOwnSession(userId, sessionId);
  removeSessionData(sessionId, userId);
}

/** Poruke razgovora za prikaz + mapa oznaka → ime (samo ako korisnik sme da vidi imena) */
export async function getMessages(userId: string, sessionId: string, canSeeNames: boolean) {
  const s = getOwnSession(userId, sessionId);
  const rows = getDb().prepare('SELECT id, role, content, agent_id, run_id, created_at, meta FROM ai_session_messages WHERE session_id = ? ORDER BY id').all(sessionId) as any[];
  const alive = new Set<string>();
  const attIds: string[] = [];
  const parsed = rows.map(r => {
    let meta: any = {}; try { meta = JSON.parse(r.meta || '{}'); } catch { /* prazno */ }
    for (const a of [...(meta.attachments || []), ...(meta.files || [])]) attIds.push(String(a.id));
    return { r, meta };
  });
  if (attIds.length) {
    const found = getDb().prepare(`SELECT id FROM ai_attachments WHERE expires_at > ? AND id IN (${attIds.map(() => '?').join(',')})`).all(new Date().toISOString(), ...attIds) as { id: string }[];
    for (const f of found) alive.add(f.id);
  }
  const messages = parsed.map(({ r, meta }) => {
    // Prilog je dostupan za prikaz samo dok traje (24 h); posle toga ostaje samo naziv
    if (meta.attachments) meta.attachments = meta.attachments.map((a: any) => ({ ...a, available: alive.has(String(a.id)) }));
    // Excel iz odgovora agenta se čuva 7 dana
    if (meta.files) meta.files = meta.files.map((a: any) => ({ ...a, available: alive.has(String(a.id)) }));
    return { id: r.id, role: r.role, text: r.content, runId: r.run_id, createdAt: r.created_at, meta };
  });
  const tokens = [...new Set([...messages.flatMap(m => tokensIn(m.text)), ...tokensIn(s.title)])];
  const names = canSeeNames ? await resolveNames(sessionId, tokens) : {};
  const fb = getDb().prepare('SELECT message_id, rating, shared FROM ai_feedback WHERE user_id = ? AND message_id IN (SELECT id FROM ai_session_messages WHERE session_id = ?)').all(userId, sessionId) as any[];
  return {
    session: { id: s.id, title: s.title, agentId: s.agent_id, starred: !!s.starred, contextTokens: s.context_tokens, contextWindow: s.context_window },
    messages: messages.map(m => ({ ...m, feedback: fb.find(f => f.message_id === m.id) || null })),
    names
  };
}

/* ==========================================================================
   MEMORIJA KORISNIKA (lična / sekcijska / konverzacijska)
   ========================================================================== */
export type MemoryLevel = 'personal' | 'section' | 'session';
/** Najveća veličina po nivou (procena tokena) */
export const MEMORY_CAP_TOKENS: Record<MemoryLevel, number> = { personal: 2000, section: 1500, session: 1000 };
const MAX_MEMORY_ITEM_CHARS = 1500;
const MAX_FILE_CHARS = 20_000;

export function listMemory(userId: string) {
  const rows = getDb().prepare('SELECT * FROM ai_user_memory WHERE user_id = ? ORDER BY level, id').all(userId) as any[];
  const sections = getDb().prepare('SELECT id, name FROM ai_sections').all() as { id: number; name: string }[];
  const sessions = getDb().prepare("SELECT id, title FROM ai_sessions WHERE user_id = ? AND kind = 'user'").all(userId) as { id: string; title: string }[];
  const usage = (level: MemoryLevel) => rows.filter(r => r.level === level).reduce((a, r) => a + r.token_estimate, 0);
  return {
    items: rows.map(r => ({
      id: r.id, level: r.level as MemoryLevel, scopeId: r.scope_id, content: r.content, source: r.source, tokens: r.token_estimate, createdAt: r.created_at,
      scopeName: r.level === 'section' ? (sections.find(s => String(s.id) === r.scope_id)?.name || '') : r.level === 'session' ? (sessions.find(s => s.id === r.scope_id)?.title || '(obrisan razgovor)') : ''
    })),
    usage: { personal: usage('personal'), section: usage('section'), session: usage('session') },
    caps: MEMORY_CAP_TOKENS
  };
}

export function addMemory(userId: string, body: { level?: unknown; scopeId?: unknown; content?: unknown; source?: unknown }, opts: { allowedSectionIds: number[] }) {
  const level = String(body.level) as MemoryLevel;
  if (!['personal', 'section', 'session'].includes(level)) throw new UniAiError('Nepoznat nivo memorije.');
  const content = String(body.content ?? '').trim();
  if (!content) throw new UniAiError('Sadržaj memorije ne sme biti prazan.');
  if (content.length > MAX_MEMORY_ITEM_CHARS) throw new UniAiError(`Stavka memorije je predugačka (najviše ${MAX_MEMORY_ITEM_CHARS} znakova).`);
  let scopeId = '';
  if (level === 'section') {
    scopeId = String(body.scopeId ?? '');
    if (!opts.allowedSectionIds.includes(Number(scopeId))) throw new UniAiError('Nemate pristup toj sekciji.');
  } else if (level === 'session') {
    scopeId = String(body.scopeId ?? '');
    getOwnSession(userId, scopeId);
  }
  const source = ['manual', 'file', 'agent'].includes(String(body.source)) ? String(body.source) : 'manual';
  const tokens = estimateTokens(content);
  const used = (getDb().prepare('SELECT COALESCE(SUM(token_estimate), 0) AS t FROM ai_user_memory WHERE user_id = ? AND level = ? AND scope_id = ?').get(userId, level, scopeId) as { t: number }).t;
  if (used + tokens > MEMORY_CAP_TOKENS[level]) {
    throw new UniAiError(`Memorija tog nivoa je puna (najviše ≈${MEMORY_CAP_TOKENS[level]} tokena). Obrišite neku stavku.`);
  }
  const info = getDb().prepare('INSERT INTO ai_user_memory (user_id, level, scope_id, content, source, token_estimate, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(userId, level, scopeId, content, source, tokens, now());
  return Number(info.lastInsertRowid);
}

export function deleteMemory(userId: string, id: number) {
  const r = getDb().prepare('DELETE FROM ai_user_memory WHERE id = ? AND user_id = ?').run(id, userId);
  if (!r.changes) throw new UniAiError('Stavka memorije ne postoji.', 404);
}

export function updateMemory(userId: string, id: number, content: unknown) {
  const text = String(content ?? '').trim();
  if (!text) throw new UniAiError('Sadržaj memorije ne sme biti prazan.');
  if (text.length > MAX_MEMORY_ITEM_CHARS) throw new UniAiError(`Stavka memorije je predugačka (najviše ${MAX_MEMORY_ITEM_CHARS} znakova).`);
  const row = getDb().prepare('SELECT * FROM ai_user_memory WHERE id = ? AND user_id = ?').get(id, userId) as any;
  if (!row) throw new UniAiError('Stavka memorije ne postoji.', 404);
  const tokens = estimateTokens(text);
  const used = (getDb().prepare('SELECT COALESCE(SUM(token_estimate), 0) AS t FROM ai_user_memory WHERE user_id = ? AND level = ? AND scope_id = ? AND id <> ?').get(userId, row.level, row.scope_id, id) as { t: number }).t;
  if (used + tokens > MEMORY_CAP_TOKENS[row.level as MemoryLevel]) throw new UniAiError('Memorija tog nivoa bi prešla dozvoljenu veličinu.');
  getDb().prepare('UPDATE ai_user_memory SET content = ?, token_estimate = ? WHERE id = ?').run(text, tokens, id);
}

/** Tekstualni fajl (.md / .txt) postaje jedna stavka memorije (izvor: fajl) */
export function addMemoryFromFile(userId: string, body: { name?: unknown; text?: unknown; level?: unknown; scopeId?: unknown }, opts: { allowedSectionIds: number[] }) {
  const name = String(body.name ?? '').trim();
  if (!/\.(md|txt)$/i.test(name)) throw new UniAiError('Dozvoljeni su samo fajlovi .md i .txt.');
  const text = String(body.text ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new UniAiError('Fajl je prazan.');
  if (text.length > MAX_FILE_CHARS) throw new UniAiError(`Fajl je predugačak (najviše ${MAX_FILE_CHARS} znakova).`);
  return addMemory(userId, { level: body.level || 'personal', scopeId: body.scopeId, content: text.slice(0, MAX_MEMORY_ITEM_CHARS), source: 'file' }, opts);
}

/** Tekst memorije za sistemski deo agenta (najniži prioritet; pravila iznad uvek pobeđuju) */
export function memoryText(userId: string, opts: { sectionId?: number | null; sessionId?: string | null; personal?: boolean }): string {
  const parts: string[] = [];
  const get = (level: MemoryLevel, scope: string) =>
    (getDb().prepare('SELECT content FROM ai_user_memory WHERE user_id = ? AND level = ? AND scope_id = ? ORDER BY id').all(userId, level, scope) as { content: string }[]).map(r => `- ${r.content.replace(/\n+/g, ' ')}`);
  if (opts.personal !== false) { const l = get('personal', ''); if (l.length) parts.push('Lično:\n' + l.join('\n')); }
  if (opts.sectionId) { const l = get('section', String(opts.sectionId)); if (l.length) parts.push('Za ovu oblast:\n' + l.join('\n')); }
  if (opts.sessionId) { const l = get('session', opts.sessionId); if (l.length) parts.push('Za ovaj razgovor:\n' + l.join('\n')); }
  return parts.join('\n\n');
}

/** Predlog agenta iz poruke: korisnik potvrđuje (upis u memoriju) ili odbacuje */
export function resolveProposal(userId: string, sessionId: string, messageId: number, idx: number, action: string, opts: { allowedSectionIds: number[] }) {
  getOwnSession(userId, sessionId);
  const msg = getDb().prepare("SELECT id, meta FROM ai_session_messages WHERE id = ? AND session_id = ? AND role = 'assistant'").get(messageId, sessionId) as { id: number; meta: string } | undefined;
  if (!msg) throw new UniAiError('Poruka ne postoji.', 404);
  let meta: any = {};
  try { meta = JSON.parse(msg.meta || '{}'); } catch { /* prazno */ }
  const p = Array.isArray(meta.proposals) ? meta.proposals[idx] : null;
  if (!p) throw new UniAiError('Predlog ne postoji.', 404);
  if (p.status) throw new UniAiError('Predlog je već obrađen.');
  if (action === 'accept') {
    addMemory(userId, { level: p.level, scopeId: p.scopeId, content: p.text, source: 'agent' }, opts);
    p.status = 'saved';
  } else if (action === 'dismiss') {
    p.status = 'dismissed';
  } else throw new UniAiError('Nepoznata radnja.');
  getDb().prepare('UPDATE ai_session_messages SET meta = ? WHERE id = ?').run(JSON.stringify(meta), msg.id);
}

/* ==========================================================================
   POVRATNE INFORMACIJE
   ========================================================================== */
/**
 * 👍/👎 + „Ispravi“ + „Podeli ovaj primer radi unapređenja“. Samo podeljeni primeri sadrže pitanje i odgovor
 * (već maskirane); ostalo je samo ocena uz ID poziva.
 */
export function saveFeedback(userId: string, sessionId: string, body: { messageId?: unknown; rating?: unknown; reason?: unknown; correction?: unknown; shared?: unknown }) {
  getOwnSession(userId, sessionId);
  const msgId = Number(body.messageId);
  const msg = getDb().prepare("SELECT id, run_id, content FROM ai_session_messages WHERE id = ? AND session_id = ? AND role = 'assistant'").get(msgId, sessionId) as { id: number; run_id: string | null; content: string } | undefined;
  if (!msg) throw new UniAiError('Odgovor ne postoji.', 404);
  const rating = ['up', 'down'].includes(String(body.rating)) ? String(body.rating) : '';
  const shared = body.shared ? 1 : 0;
  let question = '';
  if (shared) {
    const q = getDb().prepare("SELECT content FROM ai_session_messages WHERE session_id = ? AND role = 'user' AND id < ? ORDER BY id DESC LIMIT 1").get(sessionId, msgId) as { content: string } | undefined;
    question = q?.content || '';
  }
  const db = getDb();
  const existing = db.prepare('SELECT id FROM ai_feedback WHERE message_id = ? AND user_id = ?').get(msgId, userId) as { id: number } | undefined;
  const vals = [msg.run_id || '', rating, String(body.reason ?? '').slice(0, 500), String(body.correction ?? '').slice(0, 1500), shared, question, shared ? msg.content : ''] as const;
  if (existing) {
    db.prepare('UPDATE ai_feedback SET run_id = ?, rating = ?, reason = ?, correction = ?, shared = ?, example_question = ?, example_answer = ? WHERE id = ?').run(...vals, existing.id);
  } else {
    db.prepare('INSERT INTO ai_feedback (run_id, user_id, rating, reason, correction, shared, example_question, example_answer, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(vals[0], userId, ...vals.slice(1), msgId, now());
  }
}
