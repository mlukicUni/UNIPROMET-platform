import crypto from 'crypto';
import { getDb } from '../../../db/sqlite';
import { estimateTokens } from '../pricing';
import { indexVersion, reindexSearchText, sectionsFromText } from './store';

/**
 * ==========================================================================
 * BAZA ZNANJA - automatski generisano „živo znanje“ Evidencije (F4): šifarnici (kategorije, statusi, lokacije,
 * zgrade, sobe), BEZ brojeva stavki. Brojeve agent uvek dobija iz alata (broji_opremu), jer bi ovde kasnili do
 * sledećeg osvežavanja. Nastaje iz baze, osvežava se noću (zakazani servis) i ručno iz AI administracije;
 * nova verzija se pravi samo kad se sadržaj promenio (novi ili preimenovan naziv). MTS kategorija je izuzeta.
 * ==========================================================================
 */
export const LIVE_SOURCE = 'evidencija-sifarnici';
export const LIVE_TITLE = 'Evidencija: šifarnici (automatski)';

export function buildEvidencijaText(): string {
  const db = getDb();
  const lines: string[] = [];
  lines.push('## Šifarnici evidencije', 'Samo nazivi za tačne filtere. Broj stavki se uvek dobija iz alata broji_opremu.', '');

  const cats = db.prepare(`SELECT name, is_network AS net FROM equipment_categories WHERE id <> 46 ORDER BY name`).all() as any[];
  lines.push('## Kategorije opreme', ...cats.map(c => `- ${c.name}${c.net ? ' (mrežna oprema)' : ''}`), '');

  const st = db.prepare(`SELECT name FROM equipment_statuses ORDER BY id`).all() as any[];
  lines.push('## Statusi opreme', ...st.map(s => `- ${s.name}`), '');

  const loc = db.prepare(`SELECT name FROM equipment_locations ORDER BY name`).all() as any[];
  lines.push('## Lokacije', ...loc.map(l => `- ${l.name}`), '');

  const bld = db.prepare(`SELECT b.name, b.code, l.name AS loc, substr(b.description, 1, 140) AS d, (SELECT COUNT(*) FROM equipment_rooms r WHERE r.building = b.id) AS rooms FROM equipment_buildings b LEFT JOIN equipment_locations l ON l.id = b.location_id ORDER BY l.name, b.name`).all() as any[];
  lines.push('## Zgrade', ...bld.map(b => `- ${b.name} (šifra ${b.code || '-'}, lokacija ${b.loc || '-'}, soba: ${b.rooms})${b.d ? ': ' + b.d : ''}`), '');

  const rooms = db.prepare(`SELECT r.code, r.floor, r.short_desc AS d, b.name AS bn FROM equipment_rooms r LEFT JOIN equipment_buildings b ON b.id = r.building ORDER BY b.name, r.code`).all() as any[];
  let current = '';
  lines.push('## Sobe po zgradama');
  for (const r of rooms) {
    if (r.bn !== current) { current = r.bn; lines.push(`### ${current || '(bez zgrade)'}`); }
    lines.push(`- soba ${r.code}${r.floor !== null && r.floor !== '' ? `, sprat ${r.floor}` : ''}: ${r.d || '(bez opisa)'}`);
  }
  return lines.join('\n');
}

/** Osvežava živo znanje; vraća da li je nastala nova verzija */
export function refreshLiveKnowledge(): { id: number; version: number; changed: boolean; chunks: number } {
  const db = getDb();
  const text = buildEvidencijaText();
  const hash = crypto.createHash('sha1').update(text).digest('hex');
  const now = new Date().toISOString();
  const sec = db.prepare("SELECT id FROM ai_sections WHERE permission_key = 'evidencija'").get() as { id: number } | undefined;

  return db.transaction(() => {
    let k = db.prepare("SELECT id, published_version FROM ai_knowledge WHERE type = 'generisano' AND source = ?").get(LIVE_SOURCE) as { id: number; published_version: number } | undefined;
    if (!k) {
      const info = db.prepare("INSERT INTO ai_knowledge (title, type, source, published_version, always_in_context, created_at) VALUES (?, 'generisano', ?, 0, 0, ?)").run(LIVE_TITLE, LIVE_SOURCE, now);
      k = { id: Number(info.lastInsertRowid), published_version: 0 };
      if (sec) db.prepare("INSERT OR IGNORE INTO ai_knowledge_links (knowledge_id, target_type, target_id) VALUES (?, 'section', ?)").run(k.id, sec.id);
    }
    const cur = k.published_version
      ? db.prepare('SELECT content FROM ai_knowledge_versions WHERE knowledge_id = ? AND version = ?').get(k.id, k.published_version) as { content: string } | undefined
      : undefined;
    if (cur && crypto.createHash('sha1').update(cur.content).digest('hex') === hash) {
      return { id: k.id, version: k.published_version, changed: false, chunks: 0 };
    }
    const version = k.published_version + 1;
    db.prepare("UPDATE ai_knowledge_versions SET status = 'arhivirano' WHERE knowledge_id = ? AND status = 'objavljeno'").run(k.id);
    db.prepare("INSERT INTO ai_knowledge_versions (knowledge_id, version, content, status, created_by, created_at) VALUES (?, ?, ?, 'objavljeno', 'sistem', ?)").run(k.id, version, text, now);
    db.prepare('UPDATE ai_knowledge SET title = ?, published_version = ?, token_estimate = ?, updated_at = ? WHERE id = ?').run(LIVE_TITLE, version, estimateTokens(text), now, k.id);
    const chunks = indexVersion(k.id, version, sectionsFromText(text), LIVE_TITLE);
    reindexSearchText(k.id);
    return { id: k.id, version, changed: true, chunks };
  })();
}
