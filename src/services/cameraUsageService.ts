import { getDb } from '../db/sqlite';
import { EffectiveAccess, canAccessCameraIp } from './accessService';
import { SessionUser } from './authService';

/**
 * ==========================================================================
 * KORIŠĆENJE KAMERA - beleženje sesija gledanja
 * Pregledač (core/view-tracker.js) javlja koje video tokove korisnik trenutno gleda; server proverava
 * prijavu i pravo na kameru, pa vodi sesiju: početak, javljanja (svakih ~30 s) i kraj.
 * WebRTC video ne ide kroz server (veza sa serverom se zatvara čim video krene), zato se trajanje meri
 * javljanjima, a ne trajanjem veze. Ako javljanja prestanu, sesija se zatvara po poslednjem javljanju.
 * ==========================================================================
 */

export type UsageMode = 'single' | 'tab' | 'list' | 'playback';
export const USAGE_MODES: UsageMode[] = ['single', 'tab', 'list', 'playback'];

/** Prekid kraći od ovoga (npr. ponovno povezivanje) nastavlja istu sesiju */
const MERGE_GAP_MS = 30 * 1000;
/** Bez javljanja ovoliko dugo sesija se zatvara (kraj = poslednje javljanje) */
const BEAT_TIMEOUT_MS = 90 * 1000;
/** Pojedinačne sesije se čuvaju ovoliko dana, a dnevni zbir trajno */
export const USAGE_RETENTION_DAYS = 90;

export interface TrackActive { sid: string; ip: string; mode: string; source?: string; quality?: string }
export interface TrackEnd { sid: string; ago?: number }
export interface TrackBody { active?: TrackActive[]; end?: TrackEnd[] }

interface OpenRow {
  rowId: number;
  userKey: string;
  sids: Set<string>;
  lastBeat: number;
}

let schemaReady = false;
const rows = new Map<number, OpenRow>();          // rowId -> otvorena sesija
const sidToRow = new Map<string, number>();        // `${userKey}|${sid}` -> rowId
let timer: NodeJS.Timeout | null = null;

export function initUsageSchema(): void {
  if (schemaReady) return;
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS camera_view_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_key TEXT NOT NULL,
      user_email TEXT,
      user_name TEXT,
      camera_id TEXT,
      camera_ip TEXT NOT NULL,
      camera_name TEXT,
      location TEXT,
      recorder TEXT,
      mode TEXT NOT NULL,
      source TEXT,
      quality TEXT,
      client_ip TEXT,
      started_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      ended_at TEXT,
      duration_sec INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_cvs_started ON camera_view_sessions(started_at);
    CREATE INDEX IF NOT EXISTS idx_cvs_user ON camera_view_sessions(user_key, started_at);
    CREATE INDEX IF NOT EXISTS idx_cvs_camera ON camera_view_sessions(camera_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_cvs_open ON camera_view_sessions(ended_at);

    CREATE TABLE IF NOT EXISTS camera_view_daily (
      day TEXT NOT NULL,
      user_key TEXT NOT NULL,
      user_email TEXT,
      camera_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      sessions INTEGER NOT NULL DEFAULT 0,
      seconds INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, user_key, camera_id, mode)
    );
  `);
  schemaReady = true;
}

const isoNow = () => new Date().toISOString();
const diffSec = (fromIso: string, toIso: string) => Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 1000));

/** Server je bio ugašen: sesije koje su ostale otvorene zatvaraju se po poslednjoj zabeleženoj aktivnosti */
function closeDangling(): void {
  const db = getDb();
  db.exec(`
    UPDATE camera_view_sessions
       SET ended_at = last_seen_at,
           duration_sec = MAX(0, CAST(ROUND((julianday(last_seen_at) - julianday(started_at)) * 86400) AS INTEGER))
     WHERE ended_at IS NULL
  `);
}

function closeRow(rowId: number, endIso: string): void {
  const db = getDb();
  const r = db.prepare('SELECT started_at, last_seen_at FROM camera_view_sessions WHERE id = ?').get(rowId) as { started_at: string; last_seen_at: string } | undefined;
  if (r) {
    const end = Date.parse(endIso) < Date.parse(r.started_at) ? r.started_at : endIso;
    db.prepare('UPDATE camera_view_sessions SET ended_at = ?, last_seen_at = ?, duration_sec = ? WHERE id = ?')
      .run(end, end, diffSec(r.started_at, end), rowId);
  }
  const open = rows.get(rowId);
  if (open) {
    for (const sid of open.sids) sidToRow.delete(`${open.userKey}|${sid}`);
    rows.delete(rowId);
  }
}

function touchRow(rowId: number, nowIso: string): void {
  const db = getDb();
  const r = db.prepare('SELECT started_at FROM camera_view_sessions WHERE id = ?').get(rowId) as { started_at: string } | undefined;
  if (!r) return;
  db.prepare('UPDATE camera_view_sessions SET last_seen_at = ?, duration_sec = ?, ended_at = NULL WHERE id = ?')
    .run(nowIso, diffSec(r.started_at, nowIso), rowId);
}

/** Zatvara sesije bez javljanja i stare zapise prebacuje u dnevni zbir */
function housekeeping(): void {
  const now = Date.now();
  for (const [rowId, row] of [...rows.entries()]) {
    if (now - row.lastBeat > BEAT_TIMEOUT_MS) closeRow(rowId, new Date(row.lastBeat).toISOString());
  }
}

export function purgeOldUsage(): { sessions: number } {
  const db = getDb();
  const cutoff = new Date(Date.now() - USAGE_RETENTION_DAYS * 86400 * 1000).toISOString();
  const res = db.transaction(() => {
    // Dnevni zbir se čuva trajno (zbir po danu, korisniku, kameri i načinu)
    db.prepare(`
      INSERT INTO camera_view_daily (day, user_key, user_email, camera_id, mode, sessions, seconds)
      SELECT date(started_at, 'localtime'), user_key, MAX(user_email), COALESCE(camera_id, camera_ip), mode, COUNT(*), SUM(duration_sec)
        FROM camera_view_sessions
       WHERE started_at < ? AND ended_at IS NOT NULL
       GROUP BY date(started_at, 'localtime'), user_key, COALESCE(camera_id, camera_ip), mode
      ON CONFLICT(day, user_key, camera_id, mode) DO UPDATE SET
        sessions = sessions + excluded.sessions, seconds = seconds + excluded.seconds
    `).run(cutoff);
    return db.prepare('DELETE FROM camera_view_sessions WHERE started_at < ? AND ended_at IS NOT NULL').run(cutoff);
  })();
  return { sessions: res.changes };
}

export function initUsageTracking(): void {
  initUsageSchema();
  closeDangling();
  try {
    const p = purgeOldUsage();
    if (p.sessions) console.log(`[Korišćenje kamera] Obrisano ${p.sessions} sesija starijih od ${USAGE_RETENTION_DAYS} dana (dnevni zbir je sačuvan)`);
  } catch (err: any) {
    console.warn('[Korišćenje kamera] Čišćenje starih sesija nije uspelo:', err?.message || err);
  }
  if (timer) return;
  timer = setInterval(() => {
    try { housekeeping(); } catch (err: any) { console.warn('[Korišćenje kamera]', err?.message || err); }
  }, 20 * 1000);
  // Čišćenje starih zapisa jednom na 6 sati
  setInterval(() => { try { purgeOldUsage(); } catch { /* sledeći pokušaj */ } }, 6 * 3600 * 1000).unref();
  timer.unref();
}

/* ==========================================================================
   PRIJEM JAVLJANJA IZ PREGLEDAČA
   ========================================================================== */
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function userKeyOf(user: SessionUser): string {
  return (user.email || user.id || '').trim().toLowerCase();
}

export function trackUsage(user: SessionUser, access: EffectiveAccess, body: TrackBody, clientIp: string): { active: number } {
  initUsageSchema();
  const db = getDb();
  const userKey = userKeyOf(user);
  if (!userKey) return { active: 0 };
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  db.transaction(() => {
    // Kraj sesije (pregledač javlja koliko sekundi unazad je tok poslednji put bio aktivan)
    for (const e of (body.end || []).slice(0, 200)) {
      if (!e || !SID_RE.test(String(e.sid))) continue;
      const key = `${userKey}|${e.sid}`;
      const rowId = sidToRow.get(key);
      if (rowId === undefined) continue;
      const row = rows.get(rowId);
      sidToRow.delete(key);
      if (!row) continue;
      row.sids.delete(e.sid);
      if (row.sids.size === 0) {
        const ago = Math.max(0, Math.min(Number(e.ago) || 0, 300)) * 1000;
        closeRow(rowId, new Date(now - ago).toISOString());
      }
    }

    // Aktivni tokovi: nepoznata sesija počinje (ili nastavlja skoru), poznata se samo produžava
    const seenRows = new Set<number>();
    for (const a of (body.active || []).slice(0, 128)) {
      if (!a || !SID_RE.test(String(a.sid))) continue;
      const mode = String(a.mode) as UsageMode;
      if (!USAGE_MODES.includes(mode)) continue;
      const ip = String(a.ip || '').trim().slice(0, 64);
      if (!ip) continue;
      const key = `${userKey}|${a.sid}`;
      let rowId = sidToRow.get(key);

      if (rowId === undefined) {
        // Samo prava koja korisnik zaista ima (snimci traže pravo na snimke, ostalo pravo uživo)
        if (!canAccessCameraIp(access, ip, mode === 'playback' ? 'playback' : 'live')) continue;

        // Ista kamera i način već otvoreni (drugi prozor) ili tek zatvoreni: nastavlja se ista sesija
        let found: number | undefined;
        for (const [id, r] of rows) {
          if (r.userKey !== userKey) continue;
          const rec = db.prepare('SELECT camera_ip, mode FROM camera_view_sessions WHERE id = ?').get(id) as { camera_ip: string; mode: string } | undefined;
          if (rec && rec.camera_ip === ip && rec.mode === mode) { found = id; break; }
        }
        if (found === undefined) {
          const recent = db.prepare(`
            SELECT id FROM camera_view_sessions
             WHERE user_key = ? AND camera_ip = ? AND mode = ? AND ended_at IS NOT NULL AND ended_at >= ?
             ORDER BY ended_at DESC LIMIT 1
          `).get(userKey, ip, mode, new Date(now - MERGE_GAP_MS).toISOString()) as { id: number } | undefined;
          if (recent) found = recent.id;
        }

        if (found !== undefined) {
          rowId = found;
          if (!rows.has(rowId)) rows.set(rowId, { rowId, userKey, sids: new Set(), lastBeat: now });
        } else {
          const cam = db.prepare('SELECT id, name, position, location, recorder FROM cameras WHERE ip = ?').get(ip) as
            { id: string; name: string; position: string | null; location: string | null; recorder: string | null } | undefined;
          const info = db.prepare(`
            INSERT INTO camera_view_sessions
              (user_key, user_email, user_name, camera_id, camera_ip, camera_name, location, recorder, mode, source, quality, client_ip, started_at, last_seen_at, ended_at, duration_sec)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)
          `).run(
            userKey, user.email || '', user.name || '', cam ? cam.id : null, ip, cam ? (cam.position || cam.name) : ip,
            cam ? (cam.location || '') : '', cam ? (cam.recorder || '') : '', mode,
            String(a.source || '').slice(0, 120), a.quality === 'main' ? 'main' : 'sub', String(clientIp || '').slice(0, 64), nowIso, nowIso
          );
          rowId = Number(info.lastInsertRowid);
          rows.set(rowId, { rowId, userKey, sids: new Set(), lastBeat: now });
        }
        sidToRow.set(key, rowId);
        rows.get(rowId)!.sids.add(a.sid);
      }

      const row = rows.get(rowId);
      if (!row) { sidToRow.delete(key); continue; }
      row.lastBeat = now;
      if (!seenRows.has(rowId)) {
        seenRows.add(rowId);
        touchRow(rowId, nowIso);
      }
    }
  })();

  return { active: rows.size };
}

/* ==========================================================================
   TRENUTNO GLEDANJE (živa lista)
   ========================================================================== */
export interface LiveSession {
  id: number;
  userKey: string;
  userName: string;
  userEmail: string;
  cameraId: string | null;
  cameraIp: string;
  cameraName: string;
  location: string;
  recorder: string;
  mode: UsageMode;
  source: string;
  quality: string;
  startedAt: string;
  seconds: number;
}

export function getLiveSessions(): LiveSession[] {
  initUsageSchema();
  housekeeping();
  const db = getDb();
  const ids = [...rows.keys()];
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  const list = db.prepare(`SELECT * FROM camera_view_sessions WHERE id IN (${marks}) ORDER BY started_at`).all(...ids) as any[];
  const now = Date.now();
  return list.map(r => ({
    id: r.id,
    userKey: r.user_key,
    userName: r.user_name || r.user_email || r.user_key,
    userEmail: r.user_email || '',
    cameraId: r.camera_id,
    cameraIp: r.camera_ip,
    cameraName: r.camera_name || r.camera_ip,
    location: r.location || '',
    recorder: r.recorder || '',
    mode: r.mode,
    source: r.source || '',
    quality: r.quality || 'sub',
    startedAt: r.started_at,
    seconds: Math.max(0, Math.round((now - Date.parse(r.started_at)) / 1000))
  }));
}
