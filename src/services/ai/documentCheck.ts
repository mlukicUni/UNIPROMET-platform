import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../../db/sqlite';
import { getAiAgentByKey, getAiModel, getAiSection } from '../../db/aiDb';
import { DOCUMENT_CHECK_KEY } from '../../db/aiSeedDocuments';
import { findPdfSignatures, verifyOne } from '../dms/signatureService';
import { callService } from './service';
import type { AiBlock } from './types';

/**
 * ==========================================================================
 * PROVERA DOKUMENATA: PEČAT I POTPIS (F5b, poglavlje 5 plana)
 * Dva sloja, jasno razdvojena u rezultatu:
 *   1. KOD čita ugrađene digitalne potpise u PDF-u (PKCS#7, DMS signatureService): izvor istine za „digitalni potpis“.
 *   2. AI (Claude, vizuelno) procenjuje ono što se vidi: svojeručne potpise, pečate, vidljiva polja potpisa.
 * Slika dokumenta se ne može maskirati: provera radi samo za sekciju kojoj je Super admin uključio slanje
 * dokumenata provajderu, uz potvrdu pri svakom slanju. Fajl se čuva privremeno (najviše 24 h, a ovde se
 * briše odmah po završetku); u bazi ostaje samo rezultat provere 90 dana, bez sadržaja dokumenta.
 * ==========================================================================
 */

export class DocumentCheckError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); }
}

export const MAX_FILE_BYTES = 20 * 1024 * 1024; // base64 uvećava ~33%, a API prima do 32 MB po zahtevu
export const MAX_PAGES = 50;
export const RESULT_RETENTION_DAYS = 90;
const ATTACHMENT_TTL_MS = 24 * 3_600_000;
const ATTACH_DIR = path.join(process.cwd(), 'data', 'files', 'ai-attachments');

/** Granice za automatsku eskalaciju na jači model */
const LOW_CONFIDENCE = 0.75;

const now = () => new Date().toISOString();

/* ==========================================================================
   TIP I VELIČINA FAJLA
   ========================================================================== */
export function detectType(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length < 12) return null;
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return { mime: 'image/gif', ext: 'gif' };
  return null;
}

export async function pdfPageCount(buf: Buffer): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const pdfParse = require('pdf-parse/lib/pdf-parse.js');
  try {
    const data = await pdfParse(buf, { max: 1 });
    return Number(data.numpages) || 0;
  } catch (err) {
    throw new DocumentCheckError(`PDF fajl se ne može pročitati: ${(err as Error).message}`);
  }
}

/* ==========================================================================
   DIGITALNI POTPISI (kod)
   ========================================================================== */
export interface CodeSignature {
  valid: boolean;
  signer: string | null;
  issuer: string | null;
  signingTime: string | null;
  certValidTo: string | null;
  certExpired: boolean | null;
  coversWholeFile: boolean;
  unsignedBytes: number;
  isTimestamp: boolean;
  error: string | null;
}

function codeSignatures(buf: Buffer): CodeSignature[] {
  try {
    return (findPdfSignatures(buf) as any[]).map(sig => {
      const v = verifyOne(buf, sig);
      return {
        valid: !!v.valid, signer: v.signer, issuer: v.issuer,
        signingTime: v.signingTime ? new Date(v.signingTime).toISOString() : null,
        certValidTo: v.certValidTo ? new Date(v.certValidTo).toISOString() : null,
        certExpired: v.certExpired, coversWholeFile: v.coversWholeFile, unsignedBytes: v.unsignedBytes, isTimestamp: !!v.isTimestamp, error: v.error
      };
    });
  } catch (err) {
    return [{ valid: false, signer: null, issuer: null, signingTime: null, certValidTo: null, certExpired: null, coversWholeFile: false, unsignedBytes: 0, isTimestamp: false, error: `Provera potpisa nije uspela: ${(err as Error).message}` }];
  }
}

/* ==========================================================================
   PROVERA
   ========================================================================== */
export interface CheckOptions {
  buf: Buffer;
  name: string;
  sectionId: number;
  /** Korisnik koji je pokrenuo proveru (ceo trošak ide njemu). Prazno = poziv iz koda sekcije (servis, masovna provera): tada se navodi caller. */
  user?: { id: string; email?: string; name?: string };
  /** Oznaka pozivaoca iz koda, npr. „dms: ugovori“ (za evidenciju i logove) */
  caller?: string;
  expectedSignatures?: string[];
  expectedStamps?: string[];
  pages?: string;
  note?: string;
  templateId?: number | null;
  /** Korisnik je potvrdio da se dokument šalje spoljnom provajderu */
  confirmed: boolean;
  signal?: AbortSignal;
}

interface AiFinding {
  ukupno?: { ima_potpis?: boolean; ima_pecat?: boolean; sve_ocekivano_prisutno?: string; sigurnost?: number };
  strane?: { broj: number; potpisi: { sigurnost?: number }[]; pecati: { sigurnost?: number }[]; napomene?: string }[];
  nedostaje?: string[];
  upozorenja?: string[];
}

function cleanList(v: unknown, max = 20, len = 160): string[] {
  return (Array.isArray(v) ? v : []).map(x => String(x ?? '').trim().slice(0, len)).filter(Boolean).slice(0, max);
}

/** Da li rezultat Haiku-a treba potvrditi jačim modelom (plan: niska sigurnost, nedostajuće mesto, loš kvalitet, bledi nalazi) */
export function needsEscalation(ai: AiFinding | undefined): string | null {
  if (!ai || !ai.ukupno) return 'rezultat nije potpun';
  if ((ai.ukupno.sigurnost ?? 0) < LOW_CONFIDENCE) return 'niska ukupna sigurnost';
  if ((ai.nedostaje || []).length) return 'nedostaje očekivano mesto (potvrđuje jači model)';
  if ((ai.upozorenja || []).some(w => /kvalitet|slab|bled|nečitk|necitk|nejasn|odseč|odsec/i.test(w))) return 'upozorenje o kvalitetu';
  const weak = (ai.strane || []).some(s => [...(s.potpisi || []), ...(s.pecati || [])].some(f => (f.sigurnost ?? 1) < 0.6));
  if (weak) return 'nalaz sa niskom sigurnošću';
  return null;
}

export async function checkDocument(o: CheckOptions) {
  if (!o.confirmed) throw new DocumentCheckError('Potvrdite da se dokument šalje spoljnom AI provajderu.');
  const section = getAiSection(o.sectionId);
  if (!section) throw new DocumentCheckError('Sekcija ne postoji.', 404);
  if (!section.active) throw new DocumentCheckError('Sekcija nije aktivna.');
  if (!section.allow_documents) throw new DocumentCheckError(`Za sekciju „${section.name}“ slanje dokumenata provajderu nije uključeno (AI sekcije → podešavanja).`, 403);
  const agent = getAiAgentByKey(DOCUMENT_CHECK_KEY);
  if (!agent || !agent.active) throw new DocumentCheckError('Agent za proveru dokumenata nije dostupan.', 503);

  if (!o.buf.length) throw new DocumentCheckError('Fajl je prazan.');
  if (o.buf.length > MAX_FILE_BYTES) throw new DocumentCheckError(`Fajl je prevelik (najviše ${MAX_FILE_BYTES / 1024 / 1024} MB). Smanjite sken ili ga podelite.`);
  const type = detectType(o.buf);
  if (!type) throw new DocumentCheckError('Podržani su PDF i slike (JPEG, PNG, WEBP, GIF).');
  const pages = type.mime === 'application/pdf' ? await pdfPageCount(o.buf) : 1;
  if (!pages) throw new DocumentCheckError('PDF nema nijednu stranu.');
  if (pages > MAX_PAGES) throw new DocumentCheckError(`Dokument ima ${pages} strana; najviše je ${MAX_PAGES} po proveri. Podelite ga na delove.`);

  const db = getDb();
  // korisnik ili oznaka koda koji je pokrenuo proveru
  const actorId = o.user?.id || `service:${(o.caller || 'kod').slice(0, 80)}`;
  const hash = crypto.createHash('sha256').update(o.buf).digest('hex');
  const safeName = (o.name || `dokument.${type.ext}`).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 160);

  // Privremeni prilog (briše se čim provera završi; sweep briše zaostale posle 24 h)
  const attachmentId = crypto.randomUUID();
  fs.mkdirSync(ATTACH_DIR, { recursive: true });
  const filePath = path.join(ATTACH_DIR, `${attachmentId}.${type.ext}`);
  fs.writeFileSync(filePath, o.buf);
  db.prepare('INSERT INTO ai_attachments (id, user_id, section_id, name, mime, size, hash, path, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(attachmentId, actorId, section.id, safeName, type.mime, o.buf.length, hash, filePath, now(), new Date(Date.now() + ATTACHMENT_TTL_MS).toISOString());

  const started = Date.now();
  try {
    // 1. Kod: ugrađeni digitalni potpisi (samo PDF)
    const kod = type.mime === 'application/pdf' ? codeSignatures(o.buf) : [];

    // 2. AI: vizuelna provera
    const block: AiBlock = type.mime === 'application/pdf'
      ? { type: 'document', mediaType: 'application/pdf', data: o.buf.toString('base64'), title: 'Dokument' }
      : { type: 'image', mediaType: type.mime, data: o.buf.toString('base64') };
    const input = {
      ocekivani_potpisi: cleanList(o.expectedSignatures),
      ocekivani_pecati: cleanList(o.expectedStamps),
      strane: (o.pages || 'sve').slice(0, 40),
      napomena: (o.note || '').slice(0, 500)
    };
    const base = { caller: { userId: o.user?.id, userEmail: o.user?.email, label: `provera dokumenta (${o.user ? (o.user.email || o.user.id) : actorId})` }, origin: (o.user ? 'user' : 'service') as 'user' | 'service', sectionId: section.id, attachments: [block], allowReserve: false, signal: o.signal, keepContent: false, timeoutMs: 180_000 };

    let r = await callService(DOCUMENT_CHECK_KEY, input, base);
    let cost = r.costUsd;
    let modelId = r.runId ? ((db.prepare('SELECT model FROM ai_runs WHERE id = ?').get(r.runId) as { model: string } | undefined)?.model || '') : '';
    let escalated = false;
    let escalationNote = '';
    if (!r.ok) {
      throw new DocumentCheckError(r.userMessage || 'Provera dokumenta trenutno nije dostupna.', r.status === 'budget_blocked' ? 429 : 502);
    }
    let ai = r.output as AiFinding;
    const why = needsEscalation(ai);
    if (why) {
      const sonnet = db.prepare("SELECT m.id FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id WHERE m.tier = 'sonnet' AND m.status = 'aktivan' AND p.type = 'anthropic' ORDER BY m.id DESC LIMIT 1").get() as { id: number } | undefined;
      const cur = agent.model_id ? getAiModel(agent.model_id) : undefined;
      if (sonnet && cur?.tier !== 'sonnet') {
        const r2 = await callService(DOCUMENT_CHECK_KEY, input, { ...base, modelRowId: sonnet.id, effort: 'medium', maxTokens: 16000 });
        cost += r2.costUsd;
        if (r2.ok) {
          r = r2; ai = r2.output as AiFinding; escalated = true; escalationNote = why;
          modelId = (db.prepare('SELECT model FROM ai_runs WHERE id = ?').get(r2.runId) as { model: string } | undefined)?.model || modelId;
        } else {
          escalationNote = `Potvrda jačim modelom nije uspela (${why}).`;
        }
      }
    }

    const result = {
      izvor_napomena: 'Digitalni potpisi: proverio kod platforme. Svojeručni potpisi i pečati: procena AI na osnovu onoga što se vidi (nije pravna izjava).',
      digitalni_potpisi_kod: kod,
      ai,
      eskalacija: escalated ? { razlog: escalationNote } : (escalationNote ? { razlog: escalationNote, izvrsena: false } : null),
      ocekivano: { potpisi: input.ocekivani_potpisi, pecati: input.ocekivani_pecati, strane: input.strane }
    };
    const expires = new Date(Date.now() + RESULT_RETENTION_DAYS * 86_400_000).toISOString();
    const info = db.prepare(`INSERT INTO ai_document_checks (run_id, root_run_id, section_id, user_id, file_name, file_hash, file_size, pages, model, escalated, template_id, result, cost_usd, duration_ms, status, created_at, expires_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)`)
      .run(r.runId ?? null, r.rootRunId ?? null, section.id, actorId, safeName, hash, o.buf.length, pages, modelId, escalated ? 1 : 0, o.templateId ?? null, JSON.stringify(result), cost, Date.now() - started, now(), expires);
    return { id: Number(info.lastInsertRowid), fileName: safeName, pages, model: modelId, escalated, costUsd: cost, durationMs: Date.now() - started, result };
  } finally {
    // Prilog se briše odmah; izuzetak ne sme da zadrži fajl
    try { fs.rmSync(filePath, { force: true }); } catch { /* sweep će ga obrisati */ }
    db.prepare('DELETE FROM ai_attachments WHERE id = ?').run(attachmentId);
  }
}

/* ==========================================================================
   ČIŠĆENJE, ISTORIJA, ŠABLONI, OCENE
   ========================================================================== */
/** Briše privremene priloge čiji je rok istekao (poziva se pri pokretanju i noćnim održavanjem u F6) */
export function purgeExpiredAttachments(): number {
  const db = getDb();
  const rows = db.prepare('SELECT id, path FROM ai_attachments WHERE expires_at < ?').all(now()) as { id: string; path: string }[];
  for (const r of rows) {
    try { fs.rmSync(r.path, { force: true }); } catch { /* nastavi */ }
    db.prepare('DELETE FROM ai_attachments WHERE id = ?').run(r.id);
  }
  return rows.length;
}

/** Briše rezultate provere stare 90 dana */
export function purgeExpiredChecks(): number {
  return getDb().prepare('DELETE FROM ai_document_checks WHERE expires_at < ?').run(now()).changes;
}

export function listChecks(sectionId?: number, limit = 50) {
  const rows = getDb().prepare(`
    SELECT c.id, c.section_id, s.name AS section_name, c.user_id, c.file_name, c.pages, c.model, c.escalated, c.cost_usd, c.duration_ms,
           c.review, c.review_note, c.created_at, c.expires_at, c.result, k.name AS template_name
    FROM ai_document_checks c LEFT JOIN ai_sections s ON s.id = c.section_id LEFT JOIN ai_document_templates k ON k.id = c.template_id
    ${sectionId ? 'WHERE c.section_id = ?' : ''} ORDER BY c.id DESC LIMIT ?
  `).all(...(sectionId ? [sectionId, limit] : [limit])) as any[];
  return rows.map(r => {
    let result: any = {}; try { result = JSON.parse(r.result); } catch { /* prazno */ }
    return { ...r, result };
  });
}

export function reviewCheck(id: number, review: string, note: string): void {
  if (!['', 'tacno', 'delimicno', 'netacno'].includes(review)) throw new DocumentCheckError('Ocena mora biti tačno, delimično ili netačno.');
  const r = getDb().prepare('UPDATE ai_document_checks SET review = ?, review_note = ? WHERE id = ?').run(review, String(note || '').slice(0, 500), id);
  if (!r.changes) throw new DocumentCheckError('Provera ne postoji.', 404);
}

/** Tačnost po modelu na osnovu ocena Super admina (bez čuvanja dokumenata): mera pre uvođenja drugim korisnicima */
export function accuracyByModel() {
  return getDb().prepare(`
    SELECT model, escalated, COUNT(*) AS total, SUM(review <> '') AS reviewed,
      SUM(review = 'tacno') AS correct, SUM(review = 'delimicno') AS partial, SUM(review = 'netacno') AS wrong,
      ROUND(AVG(cost_usd), 5) AS avg_cost, ROUND(AVG(pages), 1) AS avg_pages, ROUND(AVG(duration_ms)) AS avg_ms
    FROM ai_document_checks GROUP BY model, escalated ORDER BY model, escalated
  `).all();
}

export function listTemplates(sectionId?: number) {
  const rows = getDb().prepare(`SELECT * FROM ai_document_templates ${sectionId ? 'WHERE section_id = ?' : ''} ORDER BY name COLLATE NOCASE`).all(...(sectionId ? [sectionId] : [])) as any[];
  return rows.map(r => ({ ...r, expected_signatures: JSON.parse(r.expected_signatures || '[]'), expected_stamps: JSON.parse(r.expected_stamps || '[]') }));
}

export function saveTemplate(id: number | null, body: any, actor: string): number {
  const sectionId = Number(body.sectionId);
  if (!getAiSection(sectionId)) throw new DocumentCheckError('Sekcija ne postoji.');
  const name = String(body.name ?? '').trim();
  if (!name || name.length > 120) throw new DocumentCheckError('Naziv šablona je obavezan (najviše 120 znakova).');
  const sig = JSON.stringify(cleanList(body.expectedSignatures));
  const stamp = JSON.stringify(cleanList(body.expectedStamps));
  const desc = String(body.description ?? '').trim().slice(0, 500);
  const db = getDb();
  if (id === null) {
    return Number(db.prepare('INSERT INTO ai_document_templates (section_id, name, description, expected_signatures, expected_stamps, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sectionId, name, desc, sig, stamp, actor, now()).lastInsertRowid);
  }
  const r = db.prepare('UPDATE ai_document_templates SET section_id = ?, name = ?, description = ?, expected_signatures = ?, expected_stamps = ?, updated_at = ? WHERE id = ?')
    .run(sectionId, name, desc, sig, stamp, now(), id);
  if (!r.changes) throw new DocumentCheckError('Šablon ne postoji.', 404);
  return id;
}

export function deleteTemplate(id: number): void {
  if (!getDb().prepare('DELETE FROM ai_document_templates WHERE id = ?').run(id).changes) throw new DocumentCheckError('Šablon ne postoji.', 404);
}
