import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../../../db/sqlite';

/**
 * ==========================================================================
 * AI - fajlovi koje agent napravi u razgovoru (Excel, PDF)
 * Čuvaju se u data/files/ai-attachments (tabela ai_attachments) 7 dana; korisnik ih preuzima dugmetom
 * ispod odgovora. Vezuju se za odgovor posle upisa, a brišu ako odgovor ne uspe (discardFiles).
 * ==========================================================================
 */

/** Vrste u ai_attachments za fajlove koje je napravio agent (ne šalju se kao prilog korisnika) */
export const GENERATED_KINDS = ['excel', 'pdf_out'] as const;
export type GeneratedKind = typeof GENERATED_KINDS[number];
export const GENERATED_SQL_LIST = GENERATED_KINDS.map(k => `'${k}'`).join(', ');
export const GENERATED_TTL_DAYS = 7;

export interface GeneratedFile { id: string; name: string; kind: 'excel' | 'pdf'; size: number; rows?: number; pages?: number }

const DIR = path.join(process.cwd(), 'data', 'files', 'ai-attachments');

export function saveGenerated(o: { userId: string; sessionId: string; kind: GeneratedKind; name: string; mime: string; ext: string; buf: Buffer }): string {
  const id = crypto.randomUUID();
  fs.mkdirSync(DIR, { recursive: true });
  const file = path.join(DIR, `${id}.${o.ext}`);
  fs.writeFileSync(file, o.buf);
  const now = new Date();
  getDb().prepare(`INSERT INTO ai_attachments (id, user_id, session_id, kind, name, mime, size, hash, path, created_at, expires_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, o.userId, o.sessionId, o.kind, o.name, o.mime, o.buf.length, crypto.createHash('sha256').update(o.buf).digest('hex'), file,
      now.toISOString(), new Date(now.getTime() + GENERATED_TTL_DAYS * 86_400_000).toISOString());
  return id;
}

/** Briše fajlove koji nisu vezani za odgovor (npr. odgovor nije uspeo) */
export function discardFiles(ids: string[]): void {
  for (const id of ids) {
    const r = getDb().prepare('SELECT path FROM ai_attachments WHERE id = ?').get(id) as { path: string } | undefined;
    if (r) { try { fs.rmSync(r.path, { force: true }); } catch { /* noćno čišćenje */ } }
    getDb().prepare('DELETE FROM ai_attachments WHERE id = ?').run(id);
  }
}

/** Naziv fajla: bez nedozvoljenih znakova, sa zadatom ekstenzijom */
export function cleanFileName(raw: unknown, ext: string, fallback: string): string {
  const re = new RegExp(`\\.${ext}$`, 'i');
  const n = String(raw ?? '').replace(re, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${n || fallback + ' ' + new Date().toISOString().slice(0, 10)}.${ext}`;
}
