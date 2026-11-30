import { getDb } from '../db/sqlite';
import { initUsageSchema, USAGE_MODES, USAGE_RETENTION_DAYS, UsageMode } from './cameraUsageService';

/**
 * ==========================================================================
 * KORIŠĆENJE KAMERA - upiti za preglede (Pregled, Po korisniku, Po kameri, Dnevnik sesija) i izvoz
 * Podrazumevano se računaju načini „pojedinačno“, „tab“ i „snimci“; „lista“ (sličice u listi kamera) samo kad se izričito traži.
 * Sesije kraće od praga (podrazumevano 3 s) ne ulaze u preglede.
 * ==========================================================================
 */
export interface UsageFilter {
  from: string;          // YYYY-MM-DD (lokalni dan, uključen)
  to: string;            // YYYY-MM-DD (lokalni dan, uključen)
  modes: UsageMode[];
  location?: string;
  recorder?: string;
  minSec: number;
  userKeys?: string[];
  cameraIds?: string[];
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseUsageFilter(q: Record<string, any>): UsageFilter {
  const today = new Date();
  const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const from = DAY_RE.test(String(q.from || '')) ? String(q.from) : ymd(new Date(today.getTime() - 6 * 86400000));
  const to = DAY_RE.test(String(q.to || '')) ? String(q.to) : ymd(today);
  const modesRaw = String(q.modes === undefined ? 'single,tab,playback' : q.modes).split(',').map(s => s.trim()) as UsageMode[];
  const modes = modesRaw.filter(m => USAGE_MODES.includes(m));
  const csv = (v: any) => String(v || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 500);
  return {
    from, to,
    modes: modes.length ? modes : ['single', 'tab', 'playback'],
    location: q.location ? String(q.location) : undefined,
    recorder: q.recorder ? String(q.recorder) : undefined,
    minSec: Math.max(0, Math.min(Number(q.minSec === undefined ? 3 : q.minSec) || 0, 3600)),
    userKeys: csv(q.users).map(s => s.toLowerCase()),
    cameraIds: csv(q.cameras)
  };
}

/** Lokalni dani [from, to] u UTC opseg [start, endExclusive) */
function dayRange(f: UsageFilter): { start: string; end: string } {
  const start = new Date(`${f.from}T00:00:00`);
  const end = new Date(`${f.to}T00:00:00`);
  end.setDate(end.getDate() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

function whereOf(f: UsageFilter, withModes = true): { sql: string; params: any[] } {
  const { start, end } = dayRange(f);
  const parts = ['s.started_at >= ?', 's.started_at < ?', 's.duration_sec >= ?'];
  const params: any[] = [start, end, f.minSec];
  if (withModes) {
    parts.push(`s.mode IN (${f.modes.map(() => '?').join(',')})`);
    params.push(...f.modes);
  }
  if (f.location) { parts.push('s.location = ?'); params.push(f.location); }
  if (f.recorder) { parts.push('s.recorder = ?'); params.push(f.recorder); }
  if (f.userKeys && f.userKeys.length) { parts.push(`s.user_key IN (${f.userKeys.map(() => '?').join(',')})`); params.push(...f.userKeys); }
  if (f.cameraIds && f.cameraIds.length) { parts.push(`s.camera_id IN (${f.cameraIds.map(() => '?').join(',')})`); params.push(...f.cameraIds); }
  return { sql: parts.join(' AND '), params };
}

const modeSums = `
  COALESCE(SUM(CASE WHEN s.mode = 'single' THEN s.duration_sec END), 0) AS single_sec,
  COALESCE(SUM(CASE WHEN s.mode = 'tab' THEN s.duration_sec END), 0) AS tab_sec,
  COALESCE(SUM(CASE WHEN s.mode = 'playback' THEN s.duration_sec END), 0) AS playback_sec,
  COALESCE(SUM(CASE WHEN s.mode = 'list' THEN s.duration_sec END), 0) AS list_sec`;

export function usageSummary(f: UsageFilter) {
  initUsageSchema();
  const db = getDb();
  const w = whereOf(f);
  const wAll = whereOf(f, false);

  const totals = db.prepare(`
    SELECT COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions,
           COUNT(DISTINCT s.user_key) AS users, COUNT(DISTINCT s.camera_ip) AS cameras
      FROM camera_view_sessions s WHERE ${w.sql}`).get(...w.params) as any;

  const byMode = db.prepare(`
    SELECT s.mode AS mode, COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions
      FROM camera_view_sessions s WHERE ${wAll.sql} GROUP BY s.mode`).all(...wAll.params) as any[];

  const topCameras = db.prepare(`
    SELECT s.camera_id AS id, s.camera_ip AS ip, MAX(s.camera_name) AS name, MAX(s.location) AS location,
           COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions, COUNT(DISTINCT s.user_key) AS users
      FROM camera_view_sessions s WHERE ${w.sql} GROUP BY s.camera_ip ORDER BY seconds DESC LIMIT 10`).all(...w.params);

  const topUsers = db.prepare(`
    SELECT s.user_key AS key, MAX(s.user_name) AS name, MAX(s.user_email) AS email,
           COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions, COUNT(DISTINCT s.camera_ip) AS cameras
      FROM camera_view_sessions s WHERE ${w.sql} GROUP BY s.user_key ORDER BY seconds DESC LIMIT 10`).all(...w.params);

  const hourRows = db.prepare(`
    SELECT CAST(strftime('%H', s.started_at, 'localtime') AS INTEGER) AS hour, COALESCE(SUM(s.duration_sec), 0) AS seconds
      FROM camera_view_sessions s WHERE ${w.sql} GROUP BY hour`).all(...w.params) as { hour: number; seconds: number }[];
  const byHour = new Array(24).fill(0);
  hourRows.forEach(r => { byHour[r.hour] = r.seconds; });

  const byDay = db.prepare(`
    SELECT date(s.started_at, 'localtime') AS day, COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions,
           COUNT(DISTINCT s.user_key) AS users
      FROM camera_view_sessions s WHERE ${w.sql} GROUP BY day ORDER BY day`).all(...w.params);

  return { totals, byMode, topCameras, topUsers, byHour, byDay };
}

export function usageUsers(f: UsageFilter) {
  initUsageSchema();
  const w = whereOf(f);
  return getDb().prepare(`
    SELECT s.user_key AS key, MAX(s.user_name) AS name, MAX(s.user_email) AS email,
           ${modeSums},
           COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions, COUNT(DISTINCT s.camera_ip) AS cameras,
           MAX(s.last_seen_at) AS last_seen
      FROM camera_view_sessions s WHERE ${w.sql}
     GROUP BY s.user_key ORDER BY seconds DESC`).all(...w.params) as any[];
}

export function usageUserDetail(userKey: string, f: UsageFilter) {
  initUsageSchema();
  const w = whereOf({ ...f, userKeys: [userKey.toLowerCase()] });
  const db = getDb();
  const cameras = db.prepare(`
    SELECT s.camera_id AS id, s.camera_ip AS ip, MAX(s.camera_name) AS name, MAX(s.location) AS location, MAX(s.recorder) AS recorder,
           ${modeSums},
           COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions, MAX(s.last_seen_at) AS last_seen
      FROM camera_view_sessions s WHERE ${w.sql} GROUP BY s.camera_ip ORDER BY seconds DESC`).all(...w.params);
  const days = db.prepare(`
    SELECT date(s.started_at, 'localtime') AS day, COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions,
           COUNT(DISTINCT s.camera_ip) AS cameras
      FROM camera_view_sessions s WHERE ${w.sql} GROUP BY day ORDER BY day DESC`).all(...w.params);
  return { cameras, days };
}

/** Sve kamere (i one koje niko nije gledao u periodu) */
export function usageCameras(f: UsageFilter) {
  initUsageSchema();
  const w = whereOf(f);
  const db = getDb();
  const stats = db.prepare(`
    SELECT s.camera_id AS id, ${modeSums},
           COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions, COUNT(DISTINCT s.user_key) AS users,
           MAX(s.last_seen_at) AS last_seen
      FROM camera_view_sessions s WHERE ${w.sql} AND s.camera_id IS NOT NULL GROUP BY s.camera_id`).all(...w.params) as any[];
  const byId = new Map(stats.map(r => [r.id, r]));
  const cams = db.prepare(`
    SELECT id, ip, COALESCE(NULLIF(position, ''), name) AS name, COALESCE(location, '') AS location, COALESCE(recorder, '') AS recorder, COALESCE(type, '') AS type
      FROM cameras WHERE COALESCE(is_reserved, 0) = 0 ORDER BY location COLLATE NOCASE, recorder COLLATE NOCASE, name COLLATE NOCASE`).all() as any[];
  return cams
    .filter(c => (!f.location || c.location === f.location) && (!f.recorder || c.recorder === f.recorder) && (!f.cameraIds || !f.cameraIds.length || f.cameraIds.includes(c.id)))
    .map(c => {
      const s = byId.get(c.id);
      return {
        id: c.id, ip: c.ip, name: c.name, location: c.location, recorder: c.recorder, type: c.type,
        single_sec: s ? s.single_sec : 0, tab_sec: s ? s.tab_sec : 0, playback_sec: s ? s.playback_sec : 0, list_sec: s ? s.list_sec : 0,
        seconds: s ? s.seconds : 0, sessions: s ? s.sessions : 0, users: s ? s.users : 0, last_seen: s ? s.last_seen : null
      };
    });
}

export function usageCameraDetail(cameraId: string, f: UsageFilter) {
  initUsageSchema();
  const w = whereOf({ ...f, cameraIds: [cameraId] });
  const db = getDb();
  const users = db.prepare(`
    SELECT s.user_key AS key, MAX(s.user_name) AS name, MAX(s.user_email) AS email,
           ${modeSums},
           COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions, MAX(s.last_seen_at) AS last_seen
      FROM camera_view_sessions s WHERE ${w.sql} GROUP BY s.user_key ORDER BY seconds DESC`).all(...w.params);
  const days = db.prepare(`
    SELECT date(s.started_at, 'localtime') AS day, COALESCE(SUM(s.duration_sec), 0) AS seconds, COUNT(*) AS sessions,
           COUNT(DISTINCT s.user_key) AS users
      FROM camera_view_sessions s WHERE ${w.sql} GROUP BY day ORDER BY day DESC`).all(...w.params);
  return { users, days };
}

const SESSION_COLS = `s.id, s.user_key, s.user_name, s.user_email, s.camera_id, s.camera_ip, s.camera_name, s.location, s.recorder,
           s.mode, s.source, s.quality, s.client_ip, s.started_at, s.last_seen_at, s.ended_at, s.duration_sec`;

export function usageSessions(f: UsageFilter, limit = 100, offset = 0) {
  initUsageSchema();
  const w = whereOf(f);
  const db = getDb();
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM camera_view_sessions s WHERE ${w.sql}`).get(...w.params) as { c: number }).c;
  const items = db.prepare(`
    SELECT ${SESSION_COLS} FROM camera_view_sessions s WHERE ${w.sql}
     ORDER BY s.started_at DESC LIMIT ? OFFSET ?`).all(...w.params, Math.max(1, Math.min(limit, 500)), Math.max(0, offset));
  return { total, items };
}

/** Sve sesije za izvoz (do 20 000 redova) */
export function usageSessionsForExport(f: UsageFilter): any[] {
  initUsageSchema();
  const w = whereOf(f);
  return getDb().prepare(`
    SELECT ${SESSION_COLS} FROM camera_view_sessions s WHERE ${w.sql}
     ORDER BY s.started_at DESC LIMIT 20000`).all(...w.params) as any[];
}

export function usageMeta() {
  initUsageSchema();
  const db = getDb();
  return {
    retentionDays: USAGE_RETENTION_DAYS,
    locations: (db.prepare("SELECT DISTINCT location AS v FROM camera_view_sessions WHERE location <> '' ORDER BY v COLLATE NOCASE").all() as { v: string }[]).map(r => r.v),
    recorders: (db.prepare("SELECT DISTINCT recorder AS v FROM camera_view_sessions WHERE recorder <> '' ORDER BY v COLLATE NOCASE").all() as { v: string }[]).map(r => r.v),
    users: db.prepare('SELECT user_key AS key, MAX(user_name) AS name, MAX(user_email) AS email FROM camera_view_sessions GROUP BY user_key ORDER BY name COLLATE NOCASE').all(),
    firstSession: (db.prepare('SELECT MIN(started_at) AS v FROM camera_view_sessions').get() as { v: string | null }).v
  };
}
