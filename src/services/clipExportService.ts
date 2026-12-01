import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync, ChildProcess } from 'child_process';
import { getDb } from '../db/sqlite';
import { getCameraPlaybackInfo } from './playbackService';

/**
 * Brzi izvoz isečaka snimka: ISAPI preuzimanje sa snimača (brzinom mreže) + ffmpeg (sečenje i MP4 bez ponovnog kodiranja).
 *
 * Snimač uvek šalje CEO fajl snimka u Hikvision formatu (MPEG-PS), ne samo traženi deo. Zato se fajl čita od početka
 * i kroz ffmpeg (stdin) preskače do traženog početka, a čim ffmpeg ispiše traženo trajanje, preuzimanje se prekida.
 * Ako ffmpeg ili ISAPI nisu dostupni, ili je ovako sporije od reprodukcije, pozivalac koristi stari izvoz (go2rtc, u realnom vremenu).
 */

const PASS_1 = process.env.CAMERA_PASS_1 || process.env.CAMERA_PASS || '';
const PASS_2 = process.env.CAMERA_PASS_2 || '';

const CLIP_DIR = path.join(process.cwd(), 'data', 'clip_exports');
const MAX_CLIP_MIN = Math.max(5, Number(process.env.CLIP_MAX_MINUTES) || 240);   // najduži isečak brzog izvoza
const KEEP_HOURS = Math.max(1, Number(process.env.CLIP_KEEP_HOURS) || 24);       // koliko se čuva gotov fajl
const MAX_PARALLEL = 3;                                                          // ukupno istovremenih izvoza
const PER_RECORDER = 1;                                                          // po snimaču
const ASSUMED_MBIT = 60;                                                         // procena brzine preuzimanja za izbor načina
const MIN_FREE_BYTES = 500 * 1024 * 1024;

export type ClipStatus = 'queued' | 'running' | 'done' | 'error' | 'canceled' | 'expired';

export interface ClipJob {
  id: string;
  userKey: string;
  userName: string;
  cameraIp: string;
  cameraId: string | null;
  cameraName: string;
  recorderName: string;
  startTime: string;
  endTime: string;
  status: ClipStatus;
  method: 'fast';
  bytesDone: number;
  bytesTotal: number;
  fileName: string;
  fileSize: number;
  note: string;
  error: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/* ------------------------------ baza ------------------------------ */
let schemaReady = false;
function initSchema(): void {
  if (schemaReady) return;
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS clip_exports (
      id TEXT PRIMARY KEY,
      user_key TEXT NOT NULL,
      user_name TEXT NOT NULL DEFAULT '',
      camera_ip TEXT NOT NULL,
      camera_id TEXT,
      camera_name TEXT NOT NULL DEFAULT '',
      recorder_name TEXT NOT NULL DEFAULT '',
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      status TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT 'fast',
      bytes_done INTEGER NOT NULL DEFAULT 0,
      bytes_total INTEGER NOT NULL DEFAULT 0,
      file_name TEXT NOT NULL DEFAULT '',
      file_size INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_clip_exports_user ON clip_exports(user_key, created_at);
  `);
  schemaReady = true;
}

const rowToJob = (r: any): ClipJob => ({
  id: r.id, userKey: r.user_key, userName: r.user_name, cameraIp: r.camera_ip, cameraId: r.camera_id, cameraName: r.camera_name,
  recorderName: r.recorder_name, startTime: r.start_time, endTime: r.end_time, status: r.status, method: 'fast',
  bytesDone: r.bytes_done, bytesTotal: r.bytes_total, fileName: r.file_name, fileSize: r.file_size, note: r.note, error: r.error,
  createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at
});

const filePathOf = (id: string) => path.join(CLIP_DIR, `${id}.mp4`);
const nowIso = () => new Date().toISOString();

/* ------------------------------ ffmpeg ------------------------------ */
let ffmpegCache: string | null | undefined;
export function ffmpegPath(): string | null {
  if (ffmpegCache !== undefined) return ffmpegCache;
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [process.env.FFMPEG_PATH, path.join(process.cwd(), 'bin', exe), 'ffmpeg'].filter(Boolean) as string[];
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['-version'], { timeout: 5000, windowsHide: true });
      if (r.status === 0) { ffmpegCache = c; return c; }
    } catch { /* sledeći kandidat */ }
  }
  ffmpegCache = null;
  return null;
}

/* ------------------------------ ISAPI (samo čitanje i preuzimanje) ------------------------------ */
const md5 = (s: string) => crypto.createHash('md5').update(s).digest('hex');

interface Isapi { host: string; port: number; pass: string; challenge: string; nc: number }

function authHeader(c: Isapi, method: string, uri: string): string {
  const f = (k: string) => (new RegExp(k + '="?([^",]+)"?').exec(c.challenge) || [])[1] || '';
  c.nc++;
  const nc = String(c.nc).padStart(8, '0');
  const cnonce = crypto.randomBytes(8).toString('hex');
  const ha1 = md5(`admin:${f('realm')}:${c.pass}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = f('qop');
  const resp = qop ? md5(`${ha1}:${f('nonce')}:${nc}:${cnonce}:auth:${ha2}`) : md5(`${ha1}:${f('nonce')}:${ha2}`);
  return `Digest username="admin", realm="${f('realm')}", nonce="${f('nonce')}", uri="${uri}", ${qop ? `qop=auth, nc=${nc}, cnonce="${cnonce}", ` : ''}response="${resp}"`;
}

function rawRequest(c: Isapi, method: string, uri: string, body: string, auth: string | null, timeout: number): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const buf = Buffer.from(body, 'utf8');
    const headers: Record<string, string | number> = { 'Content-Type': 'application/xml', 'Content-Length': buf.byteLength };
    if (auth) headers.Authorization = auth;
    const req = http.request({ host: c.host, port: c.port, path: uri, method, headers, timeout }, resolve);
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Snimač ne odgovara (vreme isteklo)')));
    req.end(buf);
  });
}

/** Jedan digest izazov po sesiji sa snimačem; svaki sledeći zahtev ide sa rastućim brojačem (bez novih neuspelih prijava) */
async function isapiOpen(host: string, port: number, pass: string): Promise<Isapi> {
  const c: Isapi = { host, port, pass, challenge: '', nc: 0 };
  const res = await rawRequest(c, 'GET', '/ISAPI/System/deviceInfo', '', null, 8000);
  res.resume();
  const ch = res.headers['www-authenticate'];
  if (!ch || !/digest/i.test(String(ch))) throw new Error(`Snimač nije vratio Digest izazov (status ${res.statusCode})`);
  c.challenge = String(ch);
  return c;
}

async function isapiCall(c: Isapi, method: string, uri: string, body: string, timeout = 15000): Promise<http.IncomingMessage> {
  const res = await rawRequest(c, method, uri, body, authHeader(c, method, uri), timeout);
  if (res.statusCode === 401) { res.resume(); throw new Error('Snimač je odbio prijavu (zaustavljeno, bez ponavljanja)'); }
  return res;
}

const readAll = (s: http.IncomingMessage): Promise<string> => new Promise((ok) => { let b = ''; s.on('data', d => (b += d)); s.on('end', () => ok(b)); s.on('error', () => ok(b)); });

export interface RecSegment { start: Date; end: Date; uri: string; size: number }

/** Fajlovi snimka koji pokrivaju traženi period (sa pravim početkom i krajem fajla) */
async function searchSegments(c: Isapi, trackId: string, from: Date, to: Date): Promise<RecSegment[]> {
  const iso = (d: Date) => d.toISOString().slice(0, 19) + 'Z';
  const out: RecSegment[] = [];
  let pos = 0;
  for (let page = 0; page < 6; page++) {
    const xml = `<?xml version="1.0" encoding="utf-8"?><CMSearchDescription><searchID>${crypto.randomUUID()}</searchID><trackList><trackID>${trackId}</trackID></trackList><timeSpanList><timeSpan><startTime>${iso(from)}</startTime><endTime>${iso(to)}</endTime></timeSpan></timeSpanList><maxResults>100</maxResults><searchResultPostion>${pos}</searchResultPostion><metadataList><metadataDescriptor>//recordType.meta.std-cgi.com</metadataDescriptor></metadataList></CMSearchDescription>`;
    const res = await isapiCall(c, 'POST', '/ISAPI/ContentMgmt/search', xml);
    const body = await readAll(res);
    if (res.statusCode !== 200) throw new Error(`Pretraga snimaka nije uspela (status ${res.statusCode})`);
    let n = 0;
    for (const m of body.matchAll(/<searchMatchItem>[\s\S]*?<\/searchMatchItem>/g)) {
      const t = m[0];
      const f = (k: string) => ((new RegExp(`<${k}>([^<]*)<`)).exec(t) || [])[1] || '';
      const uri = f('playbackURI').replace(/&amp;/g, '&');
      const size = Number((/[?&]size=(\d+)/.exec(uri) || [])[1] || 0);
      const s = new Date(f('startTime')), e = new Date(f('endTime'));
      if (uri && !isNaN(s.getTime()) && !isNaN(e.getTime())) { out.push({ start: s, end: e, uri, size }); n++; }
    }
    if (n < 100) break;
    pos += n;
  }
  out.sort((a, b) => a.start.getTime() - b.start.getTime());
  return out;
}

/* ------------------------------ plan izvoza ------------------------------ */
interface Piece { seg: RecSegment; offsetSec: number; durSec: number; estBytes: number }

export interface ClipPlan {
  ok: boolean;
  error?: string;
  pieces: Piece[];
  gapSec: number;
  estBytesRead: number;     // koliko treba pročitati sa snimača
  estOutBytes: number;      // procena veličine MP4 fajla
  fastSec: number;          // procena trajanja brzog izvoza
}

function planPieces(segs: RecSegment[], s: Date, e: Date): { pieces: Piece[]; gapSec: number } {
  const pieces: Piece[] = [];
  let covered = 0;
  for (const seg of segs) {
    const a = Math.max(seg.start.getTime(), s.getTime());
    const b = Math.min(seg.end.getTime(), e.getTime());
    if (b - a < 500) continue;
    const fileSec = Math.max(1, (seg.end.getTime() - seg.start.getTime()) / 1000);
    const offsetSec = (a - seg.start.getTime()) / 1000;
    const durSec = (b - a) / 1000;
    const frac = Math.min(1, (offsetSec + durSec + 3) / fileSec);   // ffmpeg čita do kraja traženog dela
    pieces.push({ seg, offsetSec, durSec, estBytes: Math.round((seg.size || 0) * frac) });
    covered += durSec;
  }
  return { pieces, gapSec: Math.max(0, Math.round((e.getTime() - s.getTime()) / 1000 - covered)) };
}

/** Procena i provera da li je brzi izvoz moguć i vredan (vraća ok=false kad treba koristiti stari izvoz) */
export async function planClip(cameraIp: string, startIso: string, endIso: string): Promise<ClipPlan & { info?: ReturnType<typeof getCameraPlaybackInfo> }> {
  const fail = (error: string): ClipPlan => ({ ok: false, error, pieces: [], gapSec: 0, estBytesRead: 0, estOutBytes: 0, fastSec: 0 });
  if (!ffmpegPath()) return fail('ffmpeg nije instaliran na serveru');
  const info = getCameraPlaybackInfo(cameraIp);
  if (!info.supported || !info.recorderIp || !info.nvrTrackId) return fail(info.error || 'Kamera nema mapiran snimač');
  const s = new Date(startIso), e = new Date(endIso);
  try {
    const c = await isapiOpen(info.recorderIp, 80, info.credProfile === 2 ? PASS_2 : PASS_1);
    const segs = await searchSegments(c, info.nvrTrackId, s, e);
    const { pieces, gapSec } = planPieces(segs, s, e);
    if (!pieces.length) return fail('Za izabrani period nema snimka');
    const estBytesRead = pieces.reduce((a, p) => a + p.estBytes, 0);
    const wholeSec = (e.getTime() - s.getTime()) / 1000;
    const covSec = pieces.reduce((a, p) => a + p.durSec, 0);
    // izlaz je približno srazmeran trajanju; ulaz je ceo fajl do kraja isečka
    const estOutBytes = pieces.reduce((a, p) => a + Math.round((p.seg.size || 0) * (p.durSec / Math.max(1, (p.seg.end.getTime() - p.seg.start.getTime()) / 1000))), 0);
    const fastSec = Math.round((estBytesRead * 8) / (ASSUMED_MBIT * 1e6)) + 3 * pieces.length;
    return { ok: true, pieces, gapSec: gapSec || Math.max(0, Math.round(wholeSec - covSec)), estBytesRead, estOutBytes, fastSec, info };
  } catch (err: any) {
    return fail(err?.message || String(err));
  }
}

/** Brzi izvoz se isplati samo ako je procenjeno brži od reprodukcije u realnom vremenu */
export function fastIsWorthIt(plan: ClipPlan, clipSec: number): boolean {
  return plan.ok && plan.fastSec < clipSec * 0.7;
}

export const maxClipSeconds = () => MAX_CLIP_MIN * 60;
export const legacyMaxSeconds = () => 30 * 60;

/* ------------------------------ red i izvršavanje ------------------------------ */
const running = new Map<string, { proc?: ChildProcess; res?: http.IncomingMessage; canceled: boolean; recorder: string }>();
const queue: string[] = [];
const plans = new Map<string, ClipPlan>();

function setJob(id: string, patch: Record<string, unknown>): void {
  const cols = Object.keys(patch);
  if (!cols.length) return;
  getDb().prepare(`UPDATE clip_exports SET ${cols.map(c => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...patch, id });
}

export function getJob(id: string): ClipJob | null {
  initSchema();
  const r = getDb().prepare('SELECT * FROM clip_exports WHERE id = ?').get(id);
  return r ? rowToJob(r) : null;
}

export function listJobs(userKey: string, limit = 30): ClipJob[] {
  initSchema();
  return (getDb().prepare('SELECT * FROM clip_exports WHERE user_key = ? ORDER BY created_at DESC LIMIT ?').all(userKey, limit) as any[]).map(rowToJob);
}

export function freeBytes(): number {
  try {
    fs.mkdirSync(CLIP_DIR, { recursive: true });
    const s: any = (fs as any).statfsSync(CLIP_DIR);
    return Number(s.bavail) * Number(s.bsize);
  } catch { return Number.MAX_SAFE_INTEGER; }
}

export function createJob(user: { key: string; name: string }, cameraIp: string, startIso: string, endIso: string, plan: ClipPlan & { info?: any }): ClipJob {
  initSchema();
  const info = plan.info || getCameraPlaybackInfo(cameraIp);
  const cam = getDb().prepare('SELECT id FROM cameras WHERE ip = ?').get(cameraIp) as { id: string } | undefined;
  const id = crypto.randomUUID();
  const sDate = startIso.slice(0, 10), sFrom = startIso.slice(11, 19).replace(/:/g, '-'), sTo = endIso.slice(11, 19).replace(/:/g, '-');
  const safeName = (info.cameraName || 'Kamera').replace(/[^a-zA-Z0-9_-]/g, '_');
  const fileName = `UNIPROMET_${safeName}_${sDate}_${sFrom}_do_${sTo}.mp4`;
  const note = plan.gapSec > 0 ? `U izabranom periodu ima ${plan.gapSec} s bez snimka (snimač nije snimao); ti delovi nisu u fajlu.` : '';
  getDb().prepare(`INSERT INTO clip_exports (id, user_key, user_name, camera_ip, camera_id, camera_name, recorder_name, start_time, end_time, status, bytes_total, file_name, note, created_at)
    VALUES (@id, @user_key, @user_name, @camera_ip, @camera_id, @camera_name, @recorder_name, @start_time, @end_time, 'queued', @bytes_total, @file_name, @note, @created_at)`).run({
    id, user_key: user.key, user_name: user.name, camera_ip: cameraIp, camera_id: cam?.id || null, camera_name: info.cameraName || '',
    recorder_name: info.recorderName || '', start_time: startIso, end_time: endIso, bytes_total: plan.estBytesRead, file_name: fileName, note, created_at: nowIso()
  });
  plans.set(id, plan);
  queue.push(id);
  setImmediate(pump);
  return getJob(id)!;
}

export function cancelJob(id: string): boolean {
  const job = getJob(id);
  if (!job) return false;
  const qi = queue.indexOf(id);
  if (qi >= 0) { queue.splice(qi, 1); setJob(id, { status: 'canceled', finished_at: nowIso() }); plans.delete(id); return true; }
  const r = running.get(id);
  if (r) { r.canceled = true; try { r.res?.destroy(); } catch { /* već zatvoreno */ } try { r.proc?.kill(); } catch { /* već zatvoreno */ } return true; }
  return false;
}

export function removeJob(id: string): void {
  cancelJob(id);
  try { fs.unlinkSync(filePathOf(id)); } catch { /* nema fajla */ }
  getDb().prepare('DELETE FROM clip_exports WHERE id = ?').run(id);
}

export function jobFile(id: string): string | null {
  const job = getJob(id);
  if (!job || job.status !== 'done') return null;
  const p = filePathOf(id);
  return fs.existsSync(p) ? p : null;
}

function pump(): void {
  while (running.size < MAX_PARALLEL) {
    const idx = queue.findIndex(id => {
      const rec = getJob(id)?.recorderName || '';
      let same = 0;
      for (const r of running.values()) if (r.recorder === rec) same++;
      return same < PER_RECORDER;
    });
    if (idx < 0) return;
    const id = queue.splice(idx, 1)[0];
    void runJob(id);
  }
}

/** H.265 u MP4 sa oznakom hev1 ne puštaju Windows/Apple plejeri: prepakuje se sa hvc1 (bez ponovnog kodiranja) */
async function fixHevcTag(file: string, state: { proc?: ChildProcess; canceled: boolean }): Promise<void> {
  const bin = ffmpegPath()!;
  const probe = spawnSync(bin, ['-hide_banner', '-i', file], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (!/Video:\s*hevc/i.test(String(probe.stderr || ''))) return;
  const tmp = file.replace(/\.mp4$/, '_hvc1.mp4');
  await new Promise<void>((resolve) => {
    const p = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-map', '0', '-c', 'copy', '-tag:v', 'hvc1', '-movflags', '+faststart', tmp], { windowsHide: true, stdio: 'ignore' });
    state.proc = p;
    p.on('error', () => resolve());
    p.on('close', (code) => {
      try { if (code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 1024 && !state.canceled) { fs.renameSync(tmp, file); } else { fs.unlinkSync(tmp); } } catch { /* ostaje original */ }
      resolve();
    });
  });
}

function runFfmpegPiece(job: ClipJob, piece: Piece, c: Isapi, outFile: string, state: { proc?: ChildProcess; res?: http.IncomingMessage; canceled: boolean }, onBytes: (n: number) => void): Promise<void> {
  return new Promise(async (resolve, reject) => {
    const bin = ffmpegPath()!;
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'mpeg', '-i', 'pipe:0',
      '-ss', piece.offsetSec.toFixed(2), '-t', piece.durSec.toFixed(2),
      '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', outFile];
    let stderr = '';
    const proc = spawn(bin, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    state.proc = proc;
    proc.stderr.on('data', d => { if (stderr.length < 4000) stderr += d; });
    proc.stdin.on('error', () => { /* ffmpeg je završio čitanje: očekivano */ });
    let done = false;
    const finish = (err?: Error) => { if (done) return; done = true; try { state.res?.destroy(); } catch { /* zatvoreno */ } err ? reject(err) : resolve(); };
    proc.on('error', e => finish(new Error(`ffmpeg: ${e.message}`)));
    proc.on('close', (code) => {
      if (state.canceled) return finish(new Error('Izvoz je otkazan'));
      if (code === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 1024) return finish();
      finish(new Error(`ffmpeg nije uspeo (kod ${code}): ${stderr.trim().slice(0, 300)}`));
    });
    try {
      const uri = '/ISAPI/ContentMgmt/download';
      const body = `<?xml version="1.0" encoding="UTF-8"?><downloadRequest version="1.0" xmlns="http://www.hikvision.com/ver20/XMLSchema"><playbackURI>${piece.seg.uri.replace(/&/g, '&amp;')}</playbackURI></downloadRequest>`;
      const res = await isapiCall(c, 'GET', uri, body, 30000);
      state.res = res;
      if (res.statusCode !== 200) { const t = await readAll(res); return finish(new Error(`Preuzimanje sa snimača nije uspelo (status ${res.statusCode}) ${t.slice(0, 120)}`)); }
      res.on('data', (chunk: Buffer) => onBytes(chunk.length));
      res.on('error', () => { /* prekinuto namerno ili mrežna greška: ffmpeg će javiti rezultat */ });
      res.pipe(proc.stdin);
    } catch (err: any) {
      try { proc.kill(); } catch { /* već završen */ }
      finish(err);
    }
  });
}

async function runJob(id: string): Promise<void> {
  const job = getJob(id);
  const plan = plans.get(id);
  if (!job || !plan) return;
  const state: { proc?: ChildProcess; res?: http.IncomingMessage; canceled: boolean; recorder: string } = { canceled: false, recorder: job.recorderName };
  running.set(id, state);
  setJob(id, { status: 'running', started_at: nowIso() });
  fs.mkdirSync(CLIP_DIR, { recursive: true });
  const tmpFiles: string[] = [];
  try {
    const info = getCameraPlaybackInfo(job.cameraIp);
    if (!info.supported || !info.recorderIp) throw new Error(info.error || 'Kamera nema mapiran snimač');
    const need = Math.max(plan.estOutBytes, plan.estBytesRead) * 2 + MIN_FREE_BYTES;
    if (freeBytes() < need) throw new Error('Nema dovoljno slobodnog prostora na serveru za ovaj isečak');
    const c = await isapiOpen(info.recorderIp, 80, info.credProfile === 2 ? PASS_2 : PASS_1);
    let done = 0, lastSave = 0;
    const onBytes = (n: number) => {
      done += n;
      const t = Date.now();
      if (t - lastSave > 700) { lastSave = t; setJob(id, { bytes_done: done }); }
    };
    const outs: string[] = [];
    for (let i = 0; i < plan.pieces.length; i++) {
      if (state.canceled) throw new Error('Izvoz je otkazan');
      const out = plan.pieces.length === 1 ? filePathOf(id) : path.join(CLIP_DIR, `${id}_${i}.mp4`);
      if (plan.pieces.length > 1) tmpFiles.push(out);
      await runFfmpegPiece(job, plan.pieces[i], c, out, state, onBytes);
      outs.push(out);
    }
    if (outs.length > 1) {
      const list = path.join(CLIP_DIR, `${id}_list.txt`);
      tmpFiles.push(list);
      fs.writeFileSync(list, outs.map(f => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
      await new Promise<void>((resolve, reject) => {
        const p = spawn(ffmpegPath()!, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', filePathOf(id)], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        state.proc = p;
        let err = '';
        p.stderr.on('data', d => { if (err.length < 2000) err += d; });
        p.on('error', e => reject(e));
        p.on('close', code => (code === 0 ? resolve() : reject(new Error(`Spajanje delova nije uspelo: ${err.trim().slice(0, 200)}`))));
      });
    }
    await fixHevcTag(filePathOf(id), state);
    if (state.canceled) throw new Error('Izvoz je otkazan');
    const size = fs.statSync(filePathOf(id)).size;
    setJob(id, { status: 'done', bytes_done: Math.max(done, plan.estBytesRead), file_size: size, finished_at: nowIso() });
  } catch (err: any) {
    const canceled = state.canceled;
    try { fs.unlinkSync(filePathOf(id)); } catch { /* nema fajla */ }
    setJob(id, { status: canceled ? 'canceled' : 'error', error: canceled ? '' : (err?.message || String(err)).slice(0, 400), finished_at: nowIso() });
  } finally {
    for (const f of tmpFiles) { try { fs.unlinkSync(f); } catch { /* već obrisan */ } }
    running.delete(id);
    plans.delete(id);
    setImmediate(pump);
  }
}

/* ------------------------------ održavanje ------------------------------ */
export function purgeOldClips(): void {
  try {
    initSchema();
    const cut = new Date(Date.now() - KEEP_HOURS * 3600 * 1000).toISOString();
    const old = getDb().prepare("SELECT id FROM clip_exports WHERE finished_at IS NOT NULL AND finished_at < ?").all(cut) as { id: string }[];
    for (const o of old) { try { fs.unlinkSync(filePathOf(o.id)); } catch { /* nema fajla */ } }
    getDb().prepare("UPDATE clip_exports SET status = 'expired' WHERE status = 'done' AND finished_at < ?").run(cut);
    getDb().prepare("DELETE FROM clip_exports WHERE created_at < ?").run(new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString());
    // fajlovi bez reda u bazi (npr. posle pada servera)
    if (fs.existsSync(CLIP_DIR)) {
      const known = new Set((getDb().prepare("SELECT id FROM clip_exports WHERE status = 'done'").all() as { id: string }[]).map(r => `${r.id}.mp4`));
      for (const f of fs.readdirSync(CLIP_DIR)) {
        if (known.has(f)) continue;
        const p = path.join(CLIP_DIR, f);
        try { if (Date.now() - fs.statSync(p).mtimeMs > 3600 * 1000 && ![...running.keys()].some(k => f.startsWith(k))) fs.unlinkSync(p); } catch { /* zauzet fajl */ }
      }
    }
  } catch (err: any) { console.warn('[Izvoz isečaka] Čišćenje nije uspelo:', err?.message || err); }
}

export function initClipExports(): void {
  initSchema();
  // Poslovi koji su ostali otvoreni pri restartu servera više ne postoje
  getDb().prepare("UPDATE clip_exports SET status = 'error', error = 'Server je restartovan tokom izvoza', finished_at = ? WHERE status IN ('queued','running')").run(nowIso());
  purgeOldClips();
  setInterval(purgeOldClips, 3600 * 1000).unref();
}
