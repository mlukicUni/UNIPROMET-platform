import { isEnabled } from '../../utils/appConfig';
import { getState, initScadaDb, listDevices, localDayStart, localParts, mergeSourceDevices, RECORD_VARS, RecordRow, setState, upsertRecords } from '../../db/scadaDb';
import { getDb } from '../../db/sqlite';
import { correctionsPending, fillCorrections } from './scadaCorrection';
import { SCADA_ERROR_TEXT, ScadaError, scadaConfigured, scadaDevices, scadaRecords, scadaValues } from './scadaClient';

/**
 * ==========================================================================
 * SCADA: povlačenje podataka (docs/SCADA_POTROSNJA_PLAN.md, odeljak 6, S1)
 *  - istorija na 15 min u :07, :22, :37 i :52 (van termina agenta eksterne firme), od poslednjeg zapisa − 1 h
 *  - noćna provera u 02:30: poslednja 3 dana ponovo i osvežen spisak uređaja
 *  - jednokratni uvoz od 1.7.2026, u delovima od po 3 dana sa pauzom
 *  - jednokratna procena za merače koji su bili pogrešno povezani (scadaCorrection.ts)
 *  - trenutne vrednosti samo na zahtev ekrana „Mašine uživo“, najviše jednom u 50 s
 * Povlači samo server na kome je veza podešena i SCADA_SYNC_ENABLED nije „false“ (podaci se ne vuku sa dva servera).
 * Ne koristi zajednički raspored servisa, jer je on na dev-u isključen, a ovaj ritam je na 15 minuta.
 * ==========================================================================
 */

const IMPORT_FROM = '2026-07-01';
const CHUNK_DAYS = 3;
const HISTORY_MINUTES = [7, 22, 37, 52];

export interface ConnectionState { ok: boolean; checkedAt: string; lastOkAt: string | null; kind: string | null; error: string | null }
export interface HistoryState { lastTs: number | null; lastRunAt: string | null; lastOkAt: string | null; lastRows: number; error: string | null; running: string | null }
export interface ImportState { done: boolean; startedAt: string | null; finishedAt: string | null; reachedDay: string | null; error: string | null }

export const syncEnabled = () => scadaConfigured() && isEnabled('SCADA_SYNC_ENABLED', true);

let busy: string | null = null;
let timer: NodeJS.Timeout | null = null;
const firedKeys = new Set<string>();

/** Zapisuje ishod svakog poziva, za prikaz stanja veze */
function noteConnection(err: unknown): void {
  const prev = getState<ConnectionState>('veza');
  const now = new Date().toISOString();
  if (!err) { setState('veza', { ok: true, checkedAt: now, lastOkAt: now, kind: null, error: null }); return; }
  const kind = err instanceof ScadaError ? err.kind : 'odgovor';
  setState('veza', { ok: false, checkedAt: now, lastOkAt: prev?.lastOkAt ?? null, kind, error: (err as Error).message });
}

/** Snaga jedne mašine preko 1.000 kW nije moguća (cela trafostanica ima odobrenih najviše 500): takva vrednost je greška brojila */
const POWER_VARS = new Set(['API', 'MDI']);
const MAX_KW = 1000;

const toRow = (r: { device: string; ts: number; values: Record<string, number> }): RecordRow => {
  // Brojila Farbare i Bugarske povremeno vrate negativnu snagu kao neoznačen 32-bitni broj (≈ 4.294.967): to nije podatak
  const v = (k: string) => (k in r.values && r.values[k] < 1e6 && !(POWER_VARS.has(k) && Math.abs(r.values[k]) >= MAX_KW) ? r.values[k] : null);
  return { device: r.device, ts: r.ts, ae: v('AE'), aeb: v('AEB'), aee: v('AEE'), api: v('API'), mdi: v('MDI'), ie: v('IE'), ce: v('CE'), vae: v('VAE'), pfi: v('PFI') };
};

const sourceNames = () => listDevices().filter(d => d.in_source).map(d => d.name);

/** Povlači istoriju za period (UTC sekunde), u delovima od po CHUNK_DAYS dana */
async function pullRange(fromTs: number, toTs: number, pauseMs = 0, onChunk?: (endTs: number) => void): Promise<number> {
  const names = sourceNames();
  if (!names.length) return 0;
  let rows = 0;
  for (let a = fromTs; a < toTs; a += CHUNK_DAYS * 86400) {
    const b = Math.min(toTs, a + CHUNK_DAYS * 86400);
    const recs = await scadaRecords(names, [...RECORD_VARS], new Date(a * 1000), new Date(b * 1000));
    rows += upsertRecords(recs.map(toRow));
    onChunk?.(b);
    if (pauseMs && b < toTs) await new Promise(r => setTimeout(r, pauseMs));
  }
  return rows;
}

const maxTs = () => (getDb().prepare('SELECT MAX(ts) AS t FROM scada_records').get() as { t: number | null }).t;

async function exclusive<T>(what: string, fn: () => Promise<T>): Promise<T> {
  if (busy) throw new Error(`SCADA: već radi „${busy}“. Pokušajte posle.`);
  busy = what;
  const hist = getState<HistoryState>('istorija');
  setState('istorija', { ...(hist || { lastTs: null, lastRunAt: null, lastOkAt: null, lastRows: 0, error: null }), running: what });
  try { return await fn(); } finally {
    busy = null;
    const h = getState<HistoryState>('istorija');
    if (h) setState('istorija', { ...h, running: null });
  }
}

/** Redovno povlačenje: od poslednjeg zapisa − 1 h do sada */
export async function syncHistory(reason = 'redovno'): Promise<number> {
  return exclusive(reason, async () => {
    initScadaDb();
    const now = Math.floor(Date.now() / 1000), last = maxTs();
    const from = last ? last - 3600 : localDayStart(localParts(now).day);
    const started = new Date().toISOString();
    try {
      const rows = await pullRange(from, now + 900);
      noteConnection(null);
      setState('istorija', { lastTs: maxTs(), lastRunAt: started, lastOkAt: new Date().toISOString(), lastRows: rows, error: null, running: reason });
      return rows;
    } catch (err) {
      noteConnection(err);
      const h = getState<HistoryState>('istorija');
      setState('istorija', { ...(h || { lastTs: null, lastOkAt: null, lastRows: 0 }), lastRunAt: started, error: (err as Error).message, running: reason });
      throw err;
    }
  });
}

/** Noćna provera: spisak uređaja i poslednja 3 dana ponovo */
export async function nightlyCheck(): Promise<void> {
  await exclusive('noćna provera', async () => {
    try {
      const added = mergeSourceDevices(await scadaDevices());
      if (added.length) console.log(`[SCADA] Novi uređaji u PowerStudio-u: ${added.join(', ')}`);
      const now = Math.floor(Date.now() / 1000);
      await pullRange(now - 3 * 86400, now + 900, 2000);
      noteConnection(null);
      setState('noc', { at: new Date().toISOString(), added });
    } catch (err) {
      noteConnection(err);
      setState('noc', { at: new Date().toISOString(), error: (err as Error).message });
    }
  });
}

/** Jednokratni uvoz istorije; nastavlja od mesta gde je stao */
export async function importHistory(): Promise<void> {
  const st = getState<ImportState>('uvoz');
  if (st?.done) return;
  await exclusive('uvoz istorije', async () => {
    const start = st?.reachedDay ? localDayStart(st.reachedDay) : localDayStart(IMPORT_FROM);
    setState('uvoz', { done: false, startedAt: st?.startedAt || new Date().toISOString(), finishedAt: null, reachedDay: st?.reachedDay || IMPORT_FROM, error: null });
    try {
      mergeSourceDevices(await scadaDevices());
      const rows = await pullRange(start, Math.floor(Date.now() / 1000) + 900, 2000, end => {
        const s = getState<ImportState>('uvoz')!;
        setState('uvoz', { ...s, reachedDay: localParts(end - 1).day });
      });
      noteConnection(null);
      setState('uvoz', { ...getState<ImportState>('uvoz')!, done: true, finishedAt: new Date().toISOString() });
      setState('istorija', { lastTs: maxTs(), lastRunAt: new Date().toISOString(), lastOkAt: new Date().toISOString(), lastRows: rows, error: null, running: null });
      console.log(`[SCADA] Uvoz istorije završen: ${rows} zapisa`);
    } catch (err) {
      noteConnection(err);
      setState('uvoz', { ...getState<ImportState>('uvoz')!, error: (err as Error).message });
      throw err;
    }
  });
}

/** Procena stare potrošnje (jednom; kad je gotova, ne radi ništa) */
export async function applyCorrections(): Promise<void> {
  if (!correctionsPending()) return;
  await exclusive('ispravka starih zapisa', async () => {
    const rows = await fillCorrections();
    if (rows) console.log(`[SCADA] Ispravka starih zapisa završena: ${rows} zapisa`);
  });
}

/* ---------- Trenutne vrednosti (samo na zahtev ekrana) ---------- */
const LIVE_VARS = ['API', 'STATUS', 'VDTTM', 'PFI', 'AE', 'MDI'];
let liveCache: { at: number; data: Map<string, number> } | null = null;
let livePending: Promise<Map<string, number>> | null = null;

export async function liveValues(): Promise<{ at: number; values: Map<string, number> }> {
  if (liveCache && Date.now() - liveCache.at < 50_000) return { at: liveCache.at, values: liveCache.data };
  if (!livePending) {
    livePending = scadaValues(sourceNames(), LIVE_VARS)
      .then(v => { liveCache = { at: Date.now(), data: v }; noteConnection(null); return v; })
      .catch(err => { noteConnection(err); throw err; })
      .finally(() => { livePending = null; });
  }
  const values = await livePending;
  return { at: liveCache!.at, values };
}

/* ---------- Stanje za ekran ---------- */
export function syncStatus() {
  initScadaDb();
  const conn = getState<ConnectionState>('veza'), hist = getState<HistoryState>('istorija'), imp = getState<ImportState>('uvoz');
  const range = getDb().prepare('SELECT MIN(day) AS first, MAX(day) AS last, COUNT(*) AS n FROM scada_records').get() as { first: string | null; last: string | null; n: number };
  return {
    configured: scadaConfigured(), pulling: syncEnabled(), running: busy,
    connection: conn ? { ...conn, text: conn.kind ? SCADA_ERROR_TEXT[conn.kind as keyof typeof SCADA_ERROR_TEXT] : null } : null,
    history: hist, import: imp, data: range
  };
}

/* ---------- Raspored ---------- */
const run = (what: string, fn: () => Promise<unknown>) => { fn().catch(err => console.warn(`[SCADA] ${what} nije uspelo:`, (err as Error).message)); };

export function initScadaSync(): void {
  initScadaDb();
  if (!scadaConfigured()) { console.log('[SCADA] Veza nije podešena (SCADA_PROXY_URL / SCADA_PROXY_TOKEN): povlačenje je isključeno'); return; }
  if (!syncEnabled()) { console.log('[SCADA] Povlačenje je isključeno na ovom serveru (SCADA_SYNC_ENABLED=false)'); return; }
  if (timer) clearInterval(timer);
  console.log('[SCADA] Povlačenje podataka uključeno (:07, :22, :37, :52 i noćna provera u 02:30)');
  // Prvo uvoz istorije (ako nije završen), zatim redovni ritam
  setTimeout(() => run('Uvoz istorije', async () => { await importHistory(); await syncHistory('posle pokretanja'); await applyCorrections(); }), 20_000).unref();
  timer = setInterval(() => {
    const now = new Date();
    const { slot } = localParts(Math.floor(now.getTime() / 1000));
    const h = Math.floor(slot / 4), m = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Belgrade', minute: '2-digit' }).format(now);
    const minute = Number(m), key = `${now.toISOString().slice(0, 13)}:${minute}`;
    if (firedKeys.has(key)) return;
    if (h === 2 && minute === 30) { firedKeys.add(key); run('Noćna provera', nightlyCheck); }
    else if (HISTORY_MINUTES.includes(minute) && !busy) {
      firedKeys.add(key);
      // Uvoz koji je ranije prekinut (npr. SCADA računar je bio ugašen) nastavlja se pre redovnog povlačenja
      run('Povlačenje istorije', async () => { if (!getState<ImportState>('uvoz')?.done) await importHistory(); await syncHistory(); await applyCorrections(); });
    }
    if (firedKeys.size > 50) firedKeys.clear();
  }, 20_000);
  timer.unref();
}
