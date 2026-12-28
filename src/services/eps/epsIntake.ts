import crypto from 'crypto';
import fs from 'fs';
import { getDb } from '../../db/sqlite';
import {
  bookInvoice, deleteDocument, documentFile, EpsDocument, getDocument, getKnownSites, missingMonths, receiveDocument, updateDocument
} from '../../db/epsDb';
import { CheckIssue, parseSr, RawInvoice } from './epsChecks';
import { readInvoice } from './epsReader';
import path from 'path';
import { dmsConfigured, DmsError, fetchFromDms, nextMissingMonth } from './epsDmsSource';

/**
 * ==========================================================================
 * EPS RAČUNI: prijem i obrada (docs/EPS_POTROSNJA_PLAN.md, poglavlje 3)
 *   izvor → PDF na disk → AI čitanje → provere → proknjižen ILI za proveru
 * Obrađuje se jedan po jedan račun. Čitanje traje oko minut, pa ide u pozadini, a ekran prati stanje.
 * ==========================================================================
 */

export class EpsError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); }
}

/** Izvor računa je DMS (src/services/eps/epsDmsSource.ts): daje račun za sledeći mesec koji platformi fali */
export function sourceKind(): 'dms' | null {
  return dmsConfigured() ? 'dms' : null;
}

/* ---------- DMS: preuzimanje traje 10–60 s (pregledač u pozadini), pa se prati stanje ---------- */
interface DmsStep { at: string; text: string }
interface DmsRun { running: boolean; startedAt: string | null; finishedAt: string | null; ok: boolean | null; message: string | null; steps: DmsStep[] }
const dmsRun: DmsRun = { running: false, startedAt: null, finishedAt: null, ok: null, message: null, steps: [] };
const MONTH_NAMES = ['januar', 'februar', 'mart', 'april', 'maj', 'jun', 'jul', 'avgust', 'septembar', 'oktobar', 'novembar', 'decembar'];
const monthLabel = (y: number, m: number) => `${MONTH_NAMES[m - 1]} ${y}.`;

async function fetchFromDmsSource(by: string): Promise<ReceiveResult> {
  const target = nextMissingMonth();
  Object.assign(dmsRun, { running: true, startedAt: new Date().toISOString(), finishedAt: null, ok: null, message: null, steps: [] });
  // Na ekran idu samo glavni koraci; tehnički detalji (red počinje razmakom) samo u log servera
  const log = (line: string) => {
    if (/^\s/.test(line)) { if (/trajanje:/.test(line)) console.log('[EPS] DMS' + line.replace(/\s+/, ' ')); return; }
    dmsRun.steps.push({ at: new Date().toISOString(), text: line.trim() });
    if (dmsRun.steps.length > 40) dmsRun.steps.shift();
  };
  try {
    const inv = await fetchFromDms({ target, log, debugDir: path.join(process.cwd(), 'data', 'dms-proba') });
    if (!inv) {
      const message = `U DMS-u još nema računa za ${monthLabel(target.year, target.month)}`;
      Object.assign(dmsRun, { ok: true, message });
      return { documentId: 0, started: false, message };
    }
    log('Račun je predat na čitanje i proveru');
    const r = receiveAndStart('dms', `eps_${inv.year}-${String(inv.month).padStart(2, '0')}_${inv.number}.pdf`, inv.pdf, by, inv.dmsName);
    Object.assign(dmsRun, { ok: true, message: `Preuzet račun za ${monthLabel(inv.year, inv.month)} (${inv.number}). ${r.message}` });
    return { ...r, message: r.started ? `Iz DMS-a je preuzet račun za ${monthLabel(inv.year, inv.month)} i čita se. To traje oko minut.` : r.message };
  } catch (err) {
    const message = err instanceof DmsError ? err.message : 'Preuzimanje iz DMS-a nije uspelo: ' + (err as Error).message;
    Object.assign(dmsRun, { ok: false, message });
    console.warn('[EPS] DMS:', message);
    throw new EpsError(message, 502);
  } finally {
    Object.assign(dmsRun, { running: false, finishedAt: new Date().toISOString() });
  }
}

type Reader = typeof readInvoice;
let active: number | null = null;
/** Čitanje koje je u toku (ili poslednje); servis posle njega šalje mail */
let processing: Promise<void> = Promise.resolve();

/** Dokument čije je čitanje prekinulo gašenje servera ostao bi zauvek „čita se“ */
function recoverInterrupted(): void {
  getDb().prepare("UPDATE eps_documents SET status = 'primljen', error = 'Čitanje je prekinuto. Pokrenite ga ponovo.' WHERE status = 'cita_se' AND id IS NOT ?").run(active);
}

const isPdf = (b: Buffer) => b.length > 1000 && b.subarray(0, 5).toString('latin1') === '%PDF-';

/** Pokreće čitanje u pozadini; vraća promise zbog testiranja */
export function startProcessing(id: number, by: string, reader: Reader = readInvoice): Promise<void> {
  if (active !== null) throw new EpsError('Jedan račun se već čita. Sačekajte da se završi.', 409);
  const doc = getDocument(id);
  if (!doc) throw new EpsError('Dokument ne postoji.', 404);
  if (doc.status !== 'primljen' && doc.status !== 'za_proveru') throw new EpsError('Ovaj račun je već obrađen.', 409);
  active = id;
  updateDocument(id, { status: 'cita_se', started_at: new Date().toISOString(), error: null });
  processing = processDocument(doc, by, reader)
    .catch(err => {
      console.error('[EPS] Obrada računa nije uspela:', err);
      updateDocument(id, { status: 'primljen', error: `Obrada nije uspela: ${(err as Error).message}` });
    })
    .finally(() => { active = null; });
  return processing;
}

/**
 * Račun dodat naknadno, kad je sledeći mesec već proknjižen: njegova nova stanja moraju da budu
 * prethodna stanja sledećeg meseca. Vraća spisak neslaganja.
 */
function mismatchWithNextMonth(data: RawInvoice): string[] {
  const { godina, mesec } = data.racun;
  const [y, m] = mesec === 12 ? [godina + 1, 1] : [godina, mesec + 1];
  const rows = getDb().prepare(`SELECT b.site_no, r.unit, r.prev_vt, r.prev_nt FROM eps_readings r JOIN eps_bills b ON b.id = r.bill_id JOIN eps_invoices i ON i.id = b.invoice_id
                                WHERE i.year = ? AND i.month = ?`).all(y, m) as { site_no: string; unit: string; prev_vt: number; prev_nt: number }[];
  return rows.flatMap(r => {
    const s = data.obracuni.find(b => b.broj_mesta_merenja === r.site_no)?.stanja.find(x => x.jedinica === r.unit);
    return !s || (parseSr(s.novo_vt) === r.prev_vt && parseSr(s.novo_nt) === r.prev_nt) ? []
      : [`Merno mesto ${r.site_no}: novo stanje ${r.unit} (${s.novo_vt} / ${s.novo_nt}) ne slaže se sa prethodnim stanjem na računu za ${m}/${y}`];
  });
}

/** Posle naknadnog dodavanja računa upozorenje „nedostaje mesec“ na kasnijim računima više ne važi */
function refreshMissingWarnings(): void {
  const rows = getDb().prepare("SELECT d.id, d.check_json, i.year, i.month FROM eps_documents d JOIN eps_invoices i ON i.document_id = d.id WHERE d.check_json LIKE '%nedostaje_mesec%'").all() as { id: number; check_json: string; year: number; month: number }[];
  for (const r of rows) {
    if (missingMonths(r.year, r.month).length) continue;
    const check = JSON.parse(r.check_json);
    check.issues = check.issues.filter((i: CheckIssue) => i.code !== 'nedostaje_mesec');
    updateDocument(r.id, { check_json: JSON.stringify(check) });
  }
}

async function processDocument(doc: EpsDocument, by: string, reader: Reader): Promise<void> {
  const r = await reader(fs.readFileSync(documentFile(doc)), getKnownSites, `eps: ${doc.file_name}`);
  const result = {
    read_by: r.attempts.map(a => a.model || '?').join(' → '),
    cost_usd: doc.cost_usd + r.costUsd,
    duration_ms: r.attempts.reduce((s, a) => s + a.durationMs, 0)
  };
  if (!r.data || !r.check) {
    updateDocument(doc.id, { ...result, status: 'primljen', error: `AI nije pročitao račun: ${r.attempts[r.attempts.length - 1].error || 'nepoznata greška'}` });
    return;
  }
  const check = r.check;
  const add = (level: CheckIssue['level'], code: string, message: string) => { check.issues.push({ level, code, message }); if (level === 'greska') check.ok = false; };
  const { godina, mesec } = r.data.racun;
  const missing = missingMonths(godina, mesec);
  if (missing.length) add('upozorenje', 'nedostaje_mesec', `Nedostaje račun za ${missing.join(', ')}. Nastavak stanja brojila nije mogao da se proveri.`);
  for (const text of mismatchWithNextMonth(r.data)) add('greska', 'prekid_stanja', text);
  if (check.ok) {
    try {
      bookInvoice({ documentId: doc.id, data: r.data, check, readBy: result.read_by, costUsd: result.cost_usd, durationMs: result.duration_ms, bookedBy: by });
      refreshMissingWarnings();
      return;
    } catch (err) {
      // Npr. isti mesec je već proknjižen drugim računom
      add('greska', 'knjizenje', (err as Error).message);
    }
  }
  updateDocument(doc.id, {
    ...result, status: 'za_proveru', raw_json: JSON.stringify(r.data), check_json: JSON.stringify(check), processed_at: new Date().toISOString(), processed_by: by
  });
}

export interface ReceiveResult { documentId: number; started: boolean; message: string }

function receiveAndStart(source: 'dms' | 'otpremanje', fileName: string, pdf: Buffer, by: string, ref?: string): ReceiveResult {
  if (!isPdf(pdf)) throw new EpsError('Fajl nije ispravan PDF.');
  if (active !== null) throw new EpsError('Jedan račun se već čita. Sačekajte da se završi.', 409);
  const { document, duplicate } = receiveDocument({ source, sourceRef: ref, fileName, pdf });
  if (duplicate && document.status !== 'primljen') {
    return { documentId: document.id, started: false, message: document.status === 'proknjizen' ? 'Ovaj račun je već proknjižen. Novog računa nema.' : 'Ovaj račun je već primljen i čeka proveru.' };
  }
  void startProcessing(document.id, by);
  return { documentId: document.id, started: true, message: 'Račun je preuzet i čita se. To traje oko minut.' };
}

/** Pokreće preuzimanje sledećeg računa iz DMS-a; posle preuzimanja račun se odmah čita i knjiži */
export async function fetchLatest(by: string): Promise<ReceiveResult> {
  if (active !== null) throw new EpsError('Jedan račun se već čita. Sačekajte da se završi.', 409);
  if (sourceKind() !== 'dms') throw new EpsError('Izvor računa (DMS nalog) nije podešen na ovom serveru.', 503);
  // Traje 10–60 s, a proxy ispred servera ne čeka toliko: radi u pozadini, ekran prati stanje preko sourceState()
  if (dmsRun.running) throw new EpsError('Preuzimanje iz DMS-a je već u toku. Sačekajte da se završi.', 409);
  void fetchFromDmsSource(by).catch(() => {});
  const next = nextMissingMonth();
  return { documentId: 0, started: false, message: `Pokrenuto je preuzimanje računa za ${monthLabel(next.year, next.month)} iz DMS-a. To traje do minut.` };
}

export function uploadInvoice(fileName: string, pdf: Buffer, by: string): ReceiveResult {
  return receiveAndStart('otpremanje', fileName, pdf, by);
}

export function removeDocument(id: number): EpsDocument {
  if (active === id) throw new EpsError('Račun se trenutno čita.', 409);
  const doc = getDocument(id);
  if (!doc) throw new EpsError('Dokument ne postoji.', 404);
  if (doc.status !== 'primljen' && doc.status !== 'za_proveru') throw new EpsError('Proknjižen račun ne može da se obriše.', 409);
  deleteDocument(id);
  return doc;
}

const parse = (s: string | null) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

/** Spisak za ekran: svi dokumenti, uz zbirne podatke proknjiženog računa */
export function listDocuments() {
  getDocument(0); // pravi tabele ako ih nema
  recoverInterrupted();
  const rows = getDb().prepare(`
    SELECT d.id, d.source, d.file_name, d.status, d.read_by, d.cost_usd, d.duration_ms, d.received_at, d.started_at, d.processed_at, d.processed_by, d.error, d.raw_json, d.check_json,
           i.invoice_no, i.year, i.month, i.simulated, i.issued_on, i.due_on, i.ukupno,
           (SELECT SUM(b.kwh_vt + b.kwh_nt) FROM eps_bills b WHERE b.invoice_id = i.id) AS kwh
    FROM eps_documents d LEFT JOIN eps_invoices i ON i.document_id = d.id
  `).all() as any[];
  return rows.map(({ raw_json, check_json, ...r }) => {
    const raw = r.invoice_no ? null : parse(raw_json), check = parse(check_json);
    const count = (l: string) => (check?.issues || []).filter((i: CheckIssue) => i.level === l && i.code !== 'napomena').length;
    return {
      ...r,
      invoice_no: r.invoice_no ?? raw?.racun?.broj_racuna ?? null, year: r.year ?? raw?.racun?.godina ?? null, month: r.month ?? raw?.racun?.mesec ?? null,
      simulated: r.simulated ?? (raw?.simuliran ? 1 : 0), errors: count('greska'), warnings: count('upozorenje'), checks: check?.performed ?? 0
    };
  }).sort((a, b) => (b.year ?? 9999) - (a.year ?? 9999) || (b.month ?? 99) - (a.month ?? 99) || b.id - a.id);
}

export function documentDetail(id: number) {
  const doc = getDocument(id);
  if (!doc) throw new EpsError('Dokument ne postoji.', 404);
  const { raw_json, check_json, file_path, sha256, ...rest } = doc;
  const sites = getDb().prepare('SELECT site_no, name, grp FROM eps_sites').all();
  return { document: rest, data: parse(raw_json), check: parse(check_json), sites };
}

export function sourceState() {
  if (sourceKind() !== 'dms') return null;
  return { kind: 'dms', next: nextMissingMonth(), run: { ...dmsRun, steps: dmsRun.steps.slice(-8) } };
}

/* ---------- Automatski servis (Sistem → Automatski servisi): od 14. u mesecu dok se ne preuzme novi račun ---------- */

/** Dan u mesecu od kog servis traži novi račun */
const DMS_CYCLE_DAY = 14;

/** Početak tekućeg ciklusa: poslednji 14. u mesecu (danas ili prošlog meseca), u 00:00 */
export function dmsCycleStart(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth() - (now.getDate() >= DMS_CYCLE_DAY ? 0 : 1), DMS_CYCLE_DAY);
}

const dateSr = (d: Date) => d.toLocaleDateString('sr-Latn-RS', { day: 'numeric', month: 'numeric', year: 'numeric' });

/**
 * Pokreće se u 06:00 i 12:00 svakog dana. Radi samo ako u tekućem ciklusu (od poslednjeg 14.) još nije preuzet
 * račun iz DMS-a (ni ručno ni automatski); čim se preuzme, miruje do sledećeg 14. Ručno pokretanje ide uvek.
 * quiet = nema ničeg novog, pa automatski termin ne ostavlja nikakvu poruku. processed = kraj čitanja novog računa.
 */
export interface ScheduledFetchResult { skipped: boolean; quiet: boolean; status: string; message: string; documentId?: number; processed?: Promise<void> }
export async function runScheduledDmsFetch(manual: boolean): Promise<ScheduledFetchResult> {
  const skip = (message: string): ScheduledFetchResult => ({ skipped: true, quiet: !manual, status: 'Preskočeno', message });
  if (sourceKind() !== 'dms') return skip('DMS nalog (DMS_USER / DMS_PASS) nije podešen na ovom serveru.');
  const from = dmsCycleStart();
  const nextCycle = new Date(from.getFullYear(), from.getMonth() + 1, DMS_CYCLE_DAY);
  const got = getDb().prepare("SELECT received_at, file_name FROM eps_documents WHERE source = 'dms' AND received_at >= ? ORDER BY received_at DESC LIMIT 1")
    .get(from.toISOString()) as { received_at: string; file_name: string } | undefined;
  if (!manual && got) {
    return skip(`Račun za ovaj ciklus je već preuzet ${dateSr(new Date(got.received_at))} Sledeće traženje počinje ${dateSr(nextCycle)} u 06:00.`);
  }
  if (!manual && new Date() < from) return skip(`Traženje počinje ${dateSr(from)}`);
  if (dmsRun.running) return skip('Preuzimanje iz DMS-a je već u toku.');
  if (active !== null) return skip('Jedan račun se upravo čita; sledeći pokušaj je u narednom terminu.');
  const r = await fetchFromDmsSource('Automatski servis');
  if (r.documentId) {
    return {
      skipped: false, quiet: false, status: 'Račun preuzet', message: `${r.message} Sledeće traženje počinje ${dateSr(nextCycle)} u 06:00.`,
      ...(r.started ? { documentId: r.documentId, processed: processing } : {})
    };
  }
  // Automatska provera bez računa ne ostavlja poruku ni na ekranu Računi za struju
  if (!manual) Object.assign(dmsRun, { startedAt: null, finishedAt: null, ok: null, message: null, steps: [] });
  return { skipped: false, quiet: !manual, status: 'Nema novog računa', message: `${r.message.replace(/\.$/, "")}. Ponovo se traži u sledećem terminu (06:00 ili 12:00).` };
}
