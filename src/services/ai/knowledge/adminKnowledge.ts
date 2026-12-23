import crypto from 'crypto';
import { getDb } from '../../../db/sqlite';
import { runModel } from '../core';
import { maskText } from '../masking';
import { KnowledgeError, reindexSearchText, setContextSentence } from './store';
import { searchKnowledge, getSearchBackendName } from './search';

/**
 * ==========================================================================
 * BAZA ZNANJA - administracija (F4): delovi dokumenta, probna pretraga, kontekst-rečenice
 * ==========================================================================
 */
export function listChunks(knowledgeId: number, version?: number) {
  const k = getDb().prepare('SELECT id, title, type, published_version FROM ai_knowledge WHERE id = ?').get(knowledgeId) as { id: number; title: string; type: string; published_version: number } | undefined;
  if (!k) throw new KnowledgeError('Stavka znanja ne postoji.', 404);
  const v = version || k.published_version;
  const chunks = getDb().prepare('SELECT id, chunk_no AS no, page_label AS label, text, context_sentence AS context FROM ai_knowledge_chunks WHERE knowledge_id = ? AND version = ? ORDER BY chunk_no').all(knowledgeId, v);
  return { title: k.title, type: k.type, version: v, backend: getSearchBackendName(), chunks };
}

/** Probna pretraga kao što je vidi agent: sekcija (ili sve) + upit */
export function testSearch(query: string, sectionId?: number) {
  const q = String(query || '').trim();
  if (!q) throw new KnowledgeError('Upišite pitanje za probnu pretragu.');
  const t0 = Date.now();
  const hits = sectionId
    ? searchKnowledge(q, { sectionIds: [sectionId] }, 8)
    : searchKnowledge(q, { sectionIds: [], unrestricted: true }, 8);
  return { backend: getSearchBackendName(), ms: Date.now() - t0, hits: hits.map(h => ({ ...h, text: h.text.length > 700 ? h.text.slice(0, 700) + '…' : h.text })) };
}

/* ==========================================================================
   KONTEKST-REČENICE (jeftin model, u pozadini)
   ========================================================================== */
export interface ContextJob { state: 'radi' | 'gotovo' | 'greska'; done: number; total: number; skipped: number; costUsd: number; error?: string }
const jobs = new Map<number, ContextJob>();

export function getContextJob(knowledgeId: number): ContextJob | undefined { return jobs.get(knowledgeId); }

const PROMPT = 'Za deo dokumenta napiši JEDNU kratku rečenicu (najviše 200 znakova) koja kaže o čemu je taj deo i gde se uklapa u dokument, da bi se deo lakše našao pretragom. Samo rečenica, bez navodnika, na jeziku dokumenta.';

/**
 * Za svaki deo bez kontekst-rečenice traži je od Haiku-a. Delovi u kojima se prepoznaju imena ili matični brojevi
 * zaposlenih se preskaču (tekst se ne šalje provajderu). Rečenica ulazi u tekst za pretragu.
 */
export function startContextJob(knowledgeId: number): ContextJob {
  const db = getDb();
  const k = db.prepare('SELECT id, title, published_version FROM ai_knowledge WHERE id = ?').get(knowledgeId) as { id: number; title: string; published_version: number } | undefined;
  if (!k) throw new KnowledgeError('Stavka znanja ne postoji.', 404);
  const running = jobs.get(knowledgeId);
  if (running && running.state === 'radi') return running;
  const model = db.prepare("SELECT id FROM ai_models WHERE tier = 'haiku' AND status = 'aktivan' AND provider_id = (SELECT id FROM ai_providers WHERE type = 'anthropic' ORDER BY id LIMIT 1) LIMIT 1").get() as { id: number } | undefined;
  if (!model) throw new KnowledgeError('Nema aktivnog Haiku modela.');
  const chunks = db.prepare("SELECT id, chunk_no, page_label, text FROM ai_knowledge_chunks WHERE knowledge_id = ? AND version = ? AND context_sentence = '' ORDER BY chunk_no").all(knowledgeId, k.published_version) as any[];
  const job: ContextJob = { state: 'radi', done: 0, total: chunks.length, skipped: 0, costUsd: 0 };
  jobs.set(knowledgeId, job);
  if (!chunks.length) { job.state = 'gotovo'; return job; }

  const tmpSession = crypto.randomUUID();
  db.prepare("INSERT INTO ai_sessions (id, kind, user_id, title, status, created_at, last_activity_at) VALUES (?, 'service', 'ai-knowledge', 'Kontekst-rečenice', 'aktivna', ?, ?)").run(tmpSession, new Date().toISOString(), new Date().toISOString());

  (async () => {
    let next = 0;
    const all = chunks as { id: number; chunk_no: number; page_label: string; text: string }[];
    await Promise.all(Array.from({ length: 3 }, async () => {
      while (next < all.length) {
        const i = next++;
        const c = all[i];
        try {
          const prev = i > 0 ? all[i - 1].text.slice(0, 200) : '';
          const after = i < all.length - 1 ? all[i + 1].text.slice(0, 200) : '';
          const body = `Dokument: ${k.title}\nMesto: ${c.page_label || '-'}\n${prev ? `Prethodni deo (početak): ${prev}\n` : ''}\nDeo:\n${c.text}\n${after ? `\nSledeći deo (početak): ${after}` : ''}`;
          const masked = await maskText(body, tmpSession);
          if (masked !== body) { job.skipped++; continue; } // ime ili matični broj: ne šalje se provajderu
          const r = await runModel({
            modelRowId: model.id, effort: 'low', maxTokens: 1500, timeoutMs: 60_000,
            system: [{ kind: 'global', text: PROMPT }], messages: [{ role: 'user', content: body }],
            context: { origin: 'code' }, allowReserve: false
          });
          job.costUsd += r.costUsd;
          if (r.status === 'ok' && r.text.trim()) setContextSentence(c.id, r.text.replace(/\s+/g, ' ').trim());
          else job.skipped++;
        } catch { job.skipped++; } finally { job.done++; }
      }
    }));
    reindexSearchText(knowledgeId);
    job.state = 'gotovo';
  })().catch(err => { job.state = 'greska'; job.error = (err as Error).message; })
    .finally(() => { try { db.prepare('DELETE FROM ai_sessions WHERE id = ?').run(tmpSession); } catch { /* već obrisano */ } });
  return job;
}
