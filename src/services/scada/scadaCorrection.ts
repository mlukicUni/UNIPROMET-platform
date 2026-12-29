import { getDb } from '../../db/sqlite';
import { getState, initScadaDb, localDayStart, setState } from '../../db/scadaDb';
import { ScadaRecord, scadaRecords } from './scadaClient';

/**
 * ==========================================================================
 * SCADA: procena stare potrošnje za merače koji su bili pogrešno povezani (docs/SCADA_POTROSNJA_PLAN.md, odeljak 12)
 * Ukršteni krajevi strujnih transformatora popravljeni su 28.12.2026. Faza L1 je na oba merača i ranije merila ispravno.
 *  - Bugarska: L2 i L3 nose samo zbir obrnute L1, pa se računa 3 × L1.
 *  - Farbara: L2 i L3 su zamenjene, a jedna je i obrnuta; prave vrednosti se dobijaju zaokretanjem za 120°.
 * Izvorni zapisi se ne menjaju: procena je u scada_corrections, a računice čitaju pogled scada_records_used.
 * ==========================================================================
 */

interface Correction { device: string; until: number; calc: (v: Record<string, number>) => { kw: number; kvar: number } }

/** Kad se formula ili spisak promeni, povećati: procena se tada računa ponovo */
const VERSION = 1;
const FROM = '2026-07-01';
const VARS = ['API1', 'API2', 'API3', 'IPI1', 'IPI2', 'IPI3', 'CPI1', 'CPI2', 'CPI3'];
const CHUNK_DAYS = 7;

/** Negativna snaga ponekad stigne kao neoznačen 32-bitni broj u hiljaditim delovima */
const signed = (x: number) => (x > 2147483 ? x - 4294967.296 : x);
/** Reaktivna snaga faze: kapacitivna pozitivna, induktivna negativna */
const reactive = (v: Record<string, number>, i: number) => { const l = Math.abs(v[`IPI${i}`]), c = Math.abs(v[`CPI${i}`]); return l > c ? -l : c; };
const COS = -0.5, SIN = Math.sqrt(3) / 2; // 120°

export const CORRECTIONS: Correction[] = [
  { device: 'Pogon8-Bugarska', until: Date.UTC(2026, 11, 28, 17, 30) / 1000, calc: v => ({ kw: 3 * v.API1, kvar: 3 * Math.abs(reactive(v, 1)) }) },
  {
    device: 'Pogon5-Farbara', until: Date.UTC(2026, 11, 28, 17, 0) / 1000,
    calc: v => {
      const q2 = reactive(v, 2), q3 = reactive(v, 3);
      const p3 = v.API2 * COS + q2 * SIN, r3 = -v.API2 * SIN + q2 * COS;       // prava L3 = izmerena L2, zaokrenuta
      const p2 = -(v.API3 * COS - q3 * SIN), r2 = -(v.API3 * SIN + q3 * COS);  // prava L2 = izmerena L3, zaokrenuta i obrnuta
      return { kw: v.API1 + p2 + p3, kvar: Math.abs(reactive(v, 1)) + Math.abs(r2) + Math.abs(r3) };
    }
  }
];

interface CorrectionState { version: number; doneAt: string | null; rows: number; error: string | null }

/** Procena za jedan zapis; null kad neka faza nedostaje ili je nemoguća */
export function correctRecord(r: ScadaRecord): { kw: number; kvar: number } | null {
  const c = CORRECTIONS.find(x => x.device === r.device);
  if (!c || r.ts >= c.until) return null;
  const v: Record<string, number> = {};
  for (const k of VARS) { if (!(k in r.values)) return null; v[k] = signed(r.values[k]); if (Math.abs(v[k]) >= 1000) return null; }
  const { kw, kvar } = c.calc(v);
  return Number.isFinite(kw) && Number.isFinite(kvar) ? { kw: Math.max(0, kw), kvar } : null;
}

export const correctionsPending = (): boolean => { const st = getState<CorrectionState>('ispravka'); return !(st?.version === VERSION && st.doneAt); };

/** Jednokratno: čita snage po fazama i upisuje procenu. Ako ne uspe, ponavlja se pri sledećem povlačenju. */
export async function fillCorrections(pauseMs = 1000): Promise<number> {
  initScadaDb();
  const st = getState<CorrectionState>('ispravka');
  if (!correctionsPending()) return 0;
  const db = getDb();
  try {
    const rows: { device: string; ts: number; kw: number; kvar: number }[] = [];
    const end = Math.max(...CORRECTIONS.map(c => c.until));
    for (let a = localDayStart(FROM); a < end; a += CHUNK_DAYS * 86400) {
      const recs = await scadaRecords(CORRECTIONS.map(c => c.device), VARS, new Date(a * 1000), new Date(Math.min(end, a + CHUNK_DAYS * 86400) * 1000));
      for (const r of recs) { const c = correctRecord(r); if (c) rows.push({ device: r.device, ts: r.ts, ...c }); }
      if (pauseMs) await new Promise(r => setTimeout(r, pauseMs));
    }
    const missing = CORRECTIONS.filter(c => !rows.some(r => r.device === c.device));
    if (missing.length) throw new Error(`nema zapisa po fazama za: ${missing.map(c => c.device).join(', ')}`);
    db.transaction(() => {
      db.prepare('DELETE FROM scada_corrections').run();
      const ins = db.prepare('INSERT OR REPLACE INTO scada_corrections (device, ts, kw, kwh, kvarh) VALUES (?, ?, ?, ?, ?)');
      for (const r of rows) ins.run(r.device, r.ts, r.kw, r.kw / 4, r.kvar / 4);
      setState('ispravka', { version: VERSION, doneAt: new Date().toISOString(), rows: rows.length, error: null });
    })();
    return rows.length;
  } catch (err) {
    setState('ispravka', { version: st?.version ?? 0, doneAt: null, rows: st?.rows ?? 0, error: (err as Error).message });
    throw err;
  }
}
