import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../../../db/sqlite';
import { estimateTokens } from '../pricing';
import { chunkSections } from './chunk';
import { MAX_FILE_BYTES, ParseError, ParsedDoc, Section, extOf, parseDocument } from './parse';
import { searchNorm } from './normalize';

/**
 * ==========================================================================
 * BAZA ZNANJA - čuvanje: stavke, verzije, delovi (FTS5 trigram), originalni fajlovi na disku
 * Originali: data/files/ai-knowledge/<id>/v<verzija>/<fajl>; u bazi su samo tekst, delovi i putanja.
 * ==========================================================================
 */
export const KNOWLEDGE_DIR = path.join(process.cwd(), 'data', 'files', 'ai-knowledge');

export class KnowledgeError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); }
}

const now = () => new Date().toISOString();

/** Tekst za pretragu: naslov + mesto + (kontekst-rečenica) + tekst, svedeno na isto pismo */
function searchText(title: string, label: string, context: string, text: string): string {
  return searchNorm(`${title} ${label} ${context} ${text}`);
}

/** Deli teksta po Markdown naslovima (za tekstualne stavke znanja) */
export function sectionsFromText(text: string): Section[] {
  const sections: Section[] = [];
  let label = '';
  let buf: string[] = [];
  const flush = () => { const t = buf.join('\n').trim(); if (t) sections.push({ label, text: t }); buf = []; };
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const h = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { flush(); label = h[2]; }
    buf.push(line);
  }
  flush();
  return sections.length ? sections : [{ label: '', text: text.trim() }];
}

/** Briše stare delove te verzije i upisuje nove (FTS se održava okidačima) */
export function indexVersion(knowledgeId: number, version: number, sections: Section[], title: string): number {
  const db = getDb();
  const chunks = chunkSections(sections);
  db.transaction(() => {
    db.prepare('DELETE FROM ai_knowledge_chunks WHERE knowledge_id = ? AND version = ?').run(knowledgeId, version);
    const ins = db.prepare('INSERT INTO ai_knowledge_chunks (knowledge_id, version, chunk_no, text, context_sentence, page_label, search_text) VALUES (?, ?, ?, ?, ?, ?, ?)');
    chunks.forEach((c, i) => ins.run(knowledgeId, version, i + 1, c.text, '', c.label, searchText(title, c.label, '', c.text)));
  })();
  return chunks.length;
}

/** Posle promene naslova ili kontekst-rečenica: ponovo se gradi tekst za pretragu objavljene verzije */
export function reindexSearchText(knowledgeId: number): void {
  const db = getDb();
  const k = db.prepare('SELECT title, published_version FROM ai_knowledge WHERE id = ?').get(knowledgeId) as { title: string; published_version: number } | undefined;
  if (!k) return;
  const rows = db.prepare('SELECT id, text, context_sentence, page_label FROM ai_knowledge_chunks WHERE knowledge_id = ? AND version = ?').all(knowledgeId, k.published_version) as any[];
  const upd = db.prepare('UPDATE ai_knowledge_chunks SET search_text = ? WHERE id = ?');
  db.transaction(() => { for (const r of rows) upd.run(searchText(k.title, r.page_label, r.context_sentence, r.text), r.id); })();
}

export function setContextSentence(chunkId: number, sentence: string): void {
  const db = getDb();
  const c = db.prepare('SELECT c.id, c.text, c.page_label, k.title FROM ai_knowledge_chunks c JOIN ai_knowledge k ON k.id = c.knowledge_id WHERE c.id = ?').get(chunkId) as any;
  if (!c) return;
  const s = sentence.trim().slice(0, 400);
  db.prepare('UPDATE ai_knowledge_chunks SET context_sentence = ?, search_text = ? WHERE id = ?').run(s, searchText(c.title, c.page_label, s, c.text), chunkId);
}

/** Pri pokretanju: objavljene verzije bez delova (stari podaci iz F2) dobijaju delove */
export function ensureKnowledgeIndexed(): void {
  const db = getDb();
  const rows = db.prepare(`
    SELECT k.id, k.title, k.published_version AS v, ver.content
    FROM ai_knowledge k JOIN ai_knowledge_versions ver ON ver.knowledge_id = k.id AND ver.version = k.published_version
    WHERE k.published_version > 0 AND NOT EXISTS (SELECT 1 FROM ai_knowledge_chunks c WHERE c.knowledge_id = k.id AND c.version = k.published_version)
  `).all() as { id: number; title: string; v: number; content: string }[];
  for (const r of rows) if (r.content.trim()) indexVersion(r.id, r.v, sectionsFromText(r.content), r.title);
}

export function setKnowledgeLinks(id: number, links: { type: string; id: number }[], valid: { section: (n: number) => boolean; agent: (n: number) => boolean }): void {
  const db = getDb();
  db.prepare('DELETE FROM ai_knowledge_links WHERE knowledge_id = ?').run(id);
  const ins = db.prepare('INSERT OR IGNORE INTO ai_knowledge_links (knowledge_id, target_type, target_id) VALUES (?, ?, ?)');
  for (const l of links) {
    if (l.type === 'section' && valid.section(Number(l.id))) ins.run(id, 'section', Number(l.id));
    else if (l.type === 'agent' && valid.agent(Number(l.id))) ins.run(id, 'agent', Number(l.id));
  }
}

/* ==========================================================================
   UVOZ DOKUMENTA
   ========================================================================== */
export interface ImportOptions {
  title: string;
  filename: string;
  buf: Buffer;
  /** Nova verzija postojećeg dokumenta */
  knowledgeId?: number;
  links?: { type: string; id: number }[];
  validFrom?: string;
  actor: string;
  onProgress?: (done: number, total: number) => void;
}

export interface ImportResult { id: number; version: number; chunks: number; pages: number | null; ocr: boolean; title: string }

function safeName(name: string): string {
  return name.replace(/[^\p{L}\p{N}._ -]+/gu, '_').replace(/^\.+/, '').slice(0, 120) || 'dokument';
}

export function originalFile(knowledgeId: number, version: number): { file: string; name: string } | null {
  const row = getDb().prepare('SELECT original_path FROM ai_knowledge_versions WHERE knowledge_id = ? AND version = ?').get(knowledgeId, version) as { original_path: string } | undefined;
  if (!row || !row.original_path) return null;
  const file = path.join(process.cwd(), row.original_path);
  // putanja mora ostati unutar foldera sa originalima
  if (!path.resolve(file).startsWith(path.resolve(KNOWLEDGE_DIR) + path.sep) || !fs.existsSync(file)) return null;
  return { file, name: path.basename(file) };
}

export async function importDocument(opts: ImportOptions): Promise<ImportResult> {
  const title = opts.title.trim().slice(0, 160);
  if (!title) throw new KnowledgeError('Naslov je obavezan.');
  if (opts.buf.length > MAX_FILE_BYTES) throw new KnowledgeError('Fajl je prevelik (najviše 25 MB).');
  const db = getDb();
  if (opts.knowledgeId) {
    const k = db.prepare('SELECT id, type FROM ai_knowledge WHERE id = ?').get(opts.knowledgeId) as { id: number; type: string } | undefined;
    if (!k) throw new KnowledgeError('Dokument ne postoji.', 404);
    if (k.type !== 'dokument') throw new KnowledgeError('Nova verzija fajla može samo za dokument.');
  }
  let doc: ParsedDoc;
  try { doc = await parseDocument(opts.filename, opts.buf, opts.onProgress); } catch (err) {
    if (err instanceof ParseError) throw new KnowledgeError(err.message);
    throw err;
  }
  const validFrom = opts.validFrom && /^\d{4}-\d{2}-\d{2}$/.test(opts.validFrom) ? opts.validFrom : null;

  const result = db.transaction(() => {
    let kid = opts.knowledgeId ?? 0;
    if (!kid) {
      const info = db.prepare(`INSERT INTO ai_knowledge (title, type, source, published_version, valid_from, always_in_context, created_at) VALUES (?, 'dokument', ?, 0, ?, 0, ?)`)
        .run(title, opts.filename.slice(0, 200), validFrom, now());
      kid = Number(info.lastInsertRowid);
    }
    const version = ((db.prepare('SELECT MAX(version) AS v FROM ai_knowledge_versions WHERE knowledge_id = ?').get(kid) as { v: number | null }).v || 0) + 1;
    const dir = path.join(KNOWLEDGE_DIR, String(kid), `v${version}`);
    fs.mkdirSync(dir, { recursive: true });
    const stored = path.join(dir, safeName(opts.filename));
    fs.writeFileSync(stored, opts.buf);
    const rel = path.relative(process.cwd(), stored).split(path.sep).join('/');

    db.prepare("UPDATE ai_knowledge_versions SET status = 'arhivirano' WHERE knowledge_id = ? AND status = 'objavljeno'").run(kid);
    db.prepare(`INSERT INTO ai_knowledge_versions (knowledge_id, version, content, original_path, status, created_by, created_at) VALUES (?, ?, ?, ?, 'objavljeno', ?, ?)`)
      .run(kid, version, doc.text, rel, opts.actor, now());
    db.prepare(`UPDATE ai_knowledge SET title = ?, source = ?, original_path = ?, published_version = ?, token_estimate = ?, valid_from = COALESCE(?, valid_from), updated_at = ? WHERE id = ?`)
      .run(title, opts.filename.slice(0, 200), rel, version, estimateTokens(doc.text), validFrom, now(), kid);
    const chunks = indexVersion(kid, version, doc.sections, title);
    return { id: kid, version, chunks };
  })();

  if (opts.links && opts.links.length) {
    setKnowledgeLinks(result.id, opts.links, {
      section: n => !!db.prepare('SELECT 1 FROM ai_sections WHERE id = ?').get(n),
      agent: n => !!db.prepare('SELECT 1 FROM ai_agents WHERE id = ?').get(n)
    });
  }
  // Naslov je deo teksta za pretragu: ako se promenio kod nove verzije, ažuriraju se i delovi
  reindexSearchText(result.id);
  return { ...result, pages: doc.pageCount ?? null, ocr: doc.ocr, title };
}

/* ==========================================================================
   POSLOVI UVOZA (OCR skeniranog PDF-a može da traje minutima)
   ========================================================================== */
export interface ImportJob {
  id: string; state: 'radi' | 'gotovo' | 'greska'; progress: { done: number; total: number } | null;
  result?: ImportResult; error?: string; startedAt: string; filename: string;
}
const jobs = new Map<string, ImportJob>();

export function startImportJob(opts: Omit<ImportOptions, 'onProgress'>): string {
  const id = crypto.randomUUID();
  const job: ImportJob = { id, state: 'radi', progress: null, startedAt: now(), filename: opts.filename };
  jobs.set(id, job);
  // zadržava se najviše 30 poslednjih poslova
  while (jobs.size > 30) jobs.delete(jobs.keys().next().value as string);
  importDocument({ ...opts, onProgress: (done, total) => { job.progress = { done, total }; } })
    .then(r => { job.state = 'gotovo'; job.result = r; })
    .catch(err => { job.state = 'greska'; job.error = err instanceof KnowledgeError ? err.message : `Uvoz nije uspeo: ${(err as Error).message}`; });
  return id;
}

export function getImportJob(id: string): ImportJob | undefined { return jobs.get(id); }

export { extOf };
