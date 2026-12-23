import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getDb } from './sqlite';
import { CheckResult, KnownSite, parseSr, RawInvoice, toPara } from '../services/eps/epsChecks';

/**
 * ==========================================================================
 * EPS POTROŠNJA: baza (docs/EPS_POTROSNJA_PLAN.md, poglavlje 6)
 * Iznosi su u parama (ceo broj), da zbirovi budu tačni. Količine i jedinične cene su decimalne.
 * Ključ je broj mesta merenja, a ne brojilo (brojilo može da se zameni).
 * ==========================================================================
 */

const FILES_DIR = path.join(process.cwd(), 'data', 'files', 'eps');

/**
 * Početni šifarnik mernih mesta (nazivi iz ranije evidencije, brojila sa pravih računa za april i maj 2026).
 * Stanovi sa istog računa se ne vode (SKIPPED_SITES u epsChecks.ts).
 * Mora da postoji pre prvog računa: pogrešno prepisan broj brojila vidi se samo poređenjem sa poznatim.
 */
const START_SITES = [
  { site_no: '4016967179', code: '508000060749', name: 'Trafostanica pogon 1', grp: 'Čačak', address: 'Bulevar oslobodilaca Čačka 92/A, Čačak', meter: '60005333' },
  { site_no: '4016967187', code: '508000046374', name: 'Ljubić, proizvodnja i finansije', grp: 'Čačak', address: 'Čačak bb, Čačak', meter: '50036893' },
  { site_no: '4016967195', code: '508000061665', name: 'Trafostanica pogon 5', grp: 'Čačak', address: 'Bulevar oslobodilaca Čačka 92/A, Čačak', meter: '60007209' },
  { site_no: '4016967217', code: '504000056833', name: 'Kraljevo 1', grp: 'Kraljevo', address: 'Ibarska 85, Konarevo', meter: '60006426' },
  { site_no: '4016967225', code: '504000048075', name: 'Kraljevo 2', grp: 'Kraljevo', address: 'Ibarska 85, Konarevo', meter: '60004058' },
  { site_no: '4018018301', code: '508000046116', name: 'Ljubić, srušena hala', grp: 'Čačak', address: 'Ljubić bb, Ljubić', meter: '50032499' }
];

const RECAP = ['energija', 'distribucija', 'oie', 'efikasnost', 'osnovica_akcize', 'akciza', 'osnovica_pdv', 'pdv', 'taksa', 'ukupno'] as const;
const recapColumns = RECAP.map(k => `${k} INTEGER NOT NULL`).join(', ');

let ready = false;
export function initEpsDb(): void {
  if (ready) return;
  const db = getDb();
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS eps_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,                       -- pocetno | simulator | otpremanje | dms
        source_ref TEXT,                            -- oznaka računa kod izvora
        file_name TEXT NOT NULL,
        file_path TEXT NOT NULL,                    -- putanja u odnosu na data/files/eps
        sha256 TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('primljen','cita_se','proknjizen','za_proveru','odbijen','duplikat','zamenjen')),
        raw_json TEXT,                              -- podaci kako su pročitani (brojevi kao tekst)
        check_json TEXT,                            -- ishod provera
        read_by TEXT,                               -- model koji je čitao; 'tacni_podaci' = bez AI čitanja
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        received_at TEXT NOT NULL,
        processed_at TEXT,
        processed_by TEXT,
        started_at TEXT,                            -- početak tekućeg ili poslednjeg čitanja
        error TEXT                                  -- zašto obrada nije završena (poruka za korisnika)
      );
      CREATE TABLE IF NOT EXISTS eps_invoices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_id INTEGER NOT NULL UNIQUE REFERENCES eps_documents(id) ON DELETE CASCADE,
        invoice_no TEXT NOT NULL UNIQUE,
        simulated INTEGER NOT NULL DEFAULT 0,
        year INTEGER NOT NULL, month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
        period_from TEXT NOT NULL, period_to TEXT NOT NULL,
        issued_on TEXT NOT NULL, supply_on TEXT NOT NULL, due_on TEXT NOT NULL,
        contract TEXT, payment_ref TEXT,
        ${recapColumns},
        popust INTEGER NOT NULL DEFAULT 0, avans_osnovica INTEGER NOT NULL DEFAULT 0, avans_pdv INTEGER NOT NULL DEFAULT 0,
        stopa_akcize REAL NOT NULL, stopa_pdv REAL NOT NULL,
        booked_at TEXT NOT NULL, booked_by TEXT NOT NULL,
        UNIQUE (year, month)
      );
      CREATE TABLE IF NOT EXISTS eps_sites (
        site_no TEXT PRIMARY KEY,
        code TEXT,                                  -- šifra mesta (broj od 12 cifara uz „Место мерења“)
        name TEXT NOT NULL, grp TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS eps_meters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        meter_no TEXT NOT NULL,
        site_no TEXT NOT NULL REFERENCES eps_sites(site_no),
        valid_from TEXT,                            -- prazno = od početka evidencije
        valid_to TEXT,                              -- prazno = i dalje je na mestu
        UNIQUE (meter_no, site_no)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_eps_meters_current ON eps_meters(site_no) WHERE valid_to IS NULL;
      CREATE TABLE IF NOT EXISTS eps_bills (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id INTEGER NOT NULL REFERENCES eps_invoices(id) ON DELETE CASCADE,
        site_no TEXT NOT NULL REFERENCES eps_sites(site_no),
        meter_no TEXT NOT NULL,
        bill_no TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL DEFAULT '',
        issued_on TEXT NOT NULL, read_on TEXT NOT NULL,
        approved_kw REAL NOT NULL, achieved_kw REAL,
        kwh_vt REAL NOT NULL, kwh_nt REAL NOT NULL,
        kvarh REAL NOT NULL DEFAULT 0, kvarh_excess REAL NOT NULL DEFAULT 0,
        ${recapColumns},
        UNIQUE (invoice_id, site_no)
      );
      CREATE INDEX IF NOT EXISTS ix_eps_bills_site ON eps_bills(site_no);
      CREATE TABLE IF NOT EXISTS eps_bill_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bill_id INTEGER NOT NULL REFERENCES eps_bills(id) ON DELETE CASCADE,
        grp TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT '',
        quantity REAL NOT NULL, price_eur REAL, rate REAL, price REAL NOT NULL,
        amount INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ix_eps_items_bill ON eps_bill_items(bill_id);
      CREATE TABLE IF NOT EXISTS eps_readings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bill_id INTEGER NOT NULL REFERENCES eps_bills(id) ON DELETE CASCADE,
        unit TEXT NOT NULL CHECK (unit IN ('kWh','kVArh')),
        prev_vt REAL NOT NULL, prev_nt REAL NOT NULL, new_vt REAL NOT NULL, new_nt REAL NOT NULL,
        constant REAL NOT NULL, energy_vt REAL NOT NULL, energy_nt REAL NOT NULL, max_reading REAL,
        UNIQUE (bill_id, unit)
      );
    `);
    const docColumns = new Set((db.pragma('table_info(eps_documents)') as { name: string }[]).map(c => c.name));
    for (const c of ['started_at', 'error']) if (!docColumns.has(c)) db.exec(`ALTER TABLE eps_documents ADD COLUMN ${c} TEXT`);
    if (!db.prepare('SELECT 1 FROM eps_sites LIMIT 1').get()) {
      const now = new Date().toISOString();
      const site = db.prepare('INSERT INTO eps_sites (site_no, code, name, grp, address, created_at) VALUES (@site_no, @code, @name, @grp, @address, @now)');
      const meter = db.prepare('INSERT INTO eps_meters (meter_no, site_no) VALUES (@meter, @site_no)');
      for (const s of START_SITES) { site.run({ ...s, now }); meter.run(s); }
    }
  })();
  ready = true;
}

/** „01.05.2026“ → „2026-05-01“ */
const iso = (d: string) => d.split('.').reverse().join('-');

/**
 * Poznata merna mesta za proveru računa za zadati mesec. Poslednja stanja se vraćaju samo ako je
 * prethodni mesec proknjižen; inače nastavak stanja ne može da se proveri.
 */
export function getKnownSites(year: number, month: number): Map<string, KnownSite> {
  initEpsDb();
  const db = getDb();
  const [py, pm] = month === 1 ? [year - 1, 12] : [year, month - 1];
  const out = new Map<string, KnownSite>();
  for (const m of db.prepare('SELECT s.site_no, m.meter_no FROM eps_sites s JOIN eps_meters m ON m.site_no = s.site_no AND m.valid_to IS NULL WHERE s.active = 1').all() as { site_no: string; meter_no: string }[]) {
    out.set(m.site_no, { meter: m.meter_no });
  }
  const rows = db.prepare(`SELECT b.site_no, r.unit, r.new_vt, r.new_nt FROM eps_readings r JOIN eps_bills b ON b.id = r.bill_id JOIN eps_invoices i ON i.id = b.invoice_id
                           WHERE i.year = ? AND i.month = ?`).all(py, pm) as { site_no: string; unit: 'kWh' | 'kVArh'; new_vt: number; new_nt: number }[];
  for (const r of rows) {
    const k = out.get(r.site_no);
    if (k) k.last = { ...k.last, [r.unit]: { vt: r.new_vt, nt: r.new_nt } };
  }
  return out;
}

export type DocumentSource = 'pocetno' | 'simulator' | 'otpremanje' | 'dms';
export interface EpsDocument {
  id: number; source: DocumentSource; source_ref: string | null; file_name: string; file_path: string; sha256: string;
  status: 'primljen' | 'cita_se' | 'proknjizen' | 'za_proveru' | 'odbijen' | 'duplikat' | 'zamenjen';
  raw_json: string | null; check_json: string | null; read_by: string | null; cost_usd: number; duration_ms: number | null;
  received_at: string; processed_at: string | null; processed_by: string | null; started_at: string | null; error: string | null;
}

export function getDocument(id: number): EpsDocument | undefined {
  initEpsDb();
  return getDb().prepare('SELECT * FROM eps_documents WHERE id = ?').get(id) as EpsDocument | undefined;
}

export function documentFile(doc: EpsDocument): string {
  return path.join(FILES_DIR, doc.file_path);
}

/** Prima PDF. Isti fajl (po otisku) se ne upisuje drugi put: vraća se postojeći dokument. */
export function receiveDocument(o: { source: DocumentSource; sourceRef?: string; fileName: string; pdf: Buffer }): { document: EpsDocument; duplicate: boolean } {
  initEpsDb();
  const sha = crypto.createHash('sha256').update(o.pdf).digest('hex');
  const existing = getDb().prepare('SELECT * FROM eps_documents WHERE sha256 = ?').get(sha) as EpsDocument | undefined;
  if (existing) return { document: existing, duplicate: true };
  const rel = `racuni/${sha.slice(0, 24)}.pdf`;
  fs.mkdirSync(path.join(FILES_DIR, 'racuni'), { recursive: true });
  fs.writeFileSync(path.join(FILES_DIR, rel), o.pdf);
  const id = Number(getDb().prepare("INSERT INTO eps_documents (source, source_ref, file_name, file_path, sha256, status, received_at) VALUES (?, ?, ?, ?, ?, 'primljen', ?)")
    .run(o.source, o.sourceRef ?? null, o.fileName, rel, sha, new Date().toISOString()).lastInsertRowid);
  return { document: getDocument(id)!, duplicate: false };
}

export function updateDocument(id: number, fields: Partial<Omit<EpsDocument, 'id'>>): void {
  const keys = Object.keys(fields);
  getDb().prepare(`UPDATE eps_documents SET ${keys.map(k => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...fields, id });
}

/** Briše neproknjižen dokument i njegov PDF */
export function deleteDocument(id: number): void {
  const doc = getDocument(id);
  if (!doc) throw new Error('Dokument ne postoji.');
  if (getDb().prepare('SELECT 1 FROM eps_invoices WHERE document_id = ?').get(id)) throw new Error('Proknjižen račun ne može da se obriše.');
  getDb().prepare('DELETE FROM eps_documents WHERE id = ?').run(id);
  fs.rmSync(documentFile(doc), { force: true });
}

/** Meseci koji nedostaju između poslednjeg ranijeg proknjiženog računa i zadatog meseca (najviše 12) */
export function missingMonths(year: number, month: number): string[] {
  initEpsDb();
  const last = getDb().prepare('SELECT year, month FROM eps_invoices WHERE year * 12 + month < ? ORDER BY year DESC, month DESC LIMIT 1').get(year * 12 + month) as { year: number; month: number } | undefined;
  const out: string[] = [];
  if (last) for (let n = last.year * 12 + last.month + 1; n < year * 12 + month && out.length < 12; n++) out.push(`${((n - 1) % 12) + 1}/${Math.floor((n - 1) / 12)}`);
  return out;
}

export interface BookInput {
  documentId: number;
  data: RawInvoice;
  check: CheckResult;
  readBy: string;
  costUsd?: number;
  durationMs?: number;
  bookedBy: string;
}

/** Knjiži proveren račun: sve ili ništa. Baca grešku ako provere nisu prošle ili račun već postoji. */
export function bookInvoice(o: BookInput): number {
  initEpsDb();
  if (!o.check.ok) throw new Error('Račun nije prošao provere i ne može da se knjiži.');
  const db = getDb();
  const inv = o.data, h = inv.racun, R = inv.rekapitulacija_racuna;
  if (!getDocument(o.documentId)) throw new Error('Dokument ne postoji.');
  if (db.prepare('SELECT 1 FROM eps_invoices WHERE invoice_no = ?').get(h.broj_racuna)) throw new Error(`Račun ${h.broj_racuna} je već proknjižen.`);
  if (db.prepare('SELECT 1 FROM eps_invoices WHERE year = ? AND month = ?').get(h.godina, h.mesec)) throw new Error(`Za ${h.mesec}/${h.godina} već postoji proknjižen račun.`);

  const num = (s: string) => { const v = parseSr(s); if (v === null) throw new Error(`Neispravan broj „${s}“.`); return v; };
  const para = (s: string) => Math.round(num(s) * 100);
  const numOrNull = (s: string) => (String(s || '').trim() ? num(s) : null);
  const recap = (r: Record<string, string>) => Object.fromEntries(RECAP.map(k => [k, para(r[k])]));
  const rate = (s: string) => num(s.replace('%', ''));
  const insert = (table: string, row: Record<string, unknown>) =>
    Number(db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(k => '@' + k).join(', ')})`).run(row).lastInsertRowid);

  const now = new Date().toISOString();
  return db.transaction(() => {
    updateDocument(o.documentId, {
      status: 'proknjizen', raw_json: JSON.stringify(inv), check_json: JSON.stringify(o.check), read_by: o.readBy,
      cost_usd: o.costUsd ?? 0, duration_ms: o.durationMs ?? null, processed_at: now, processed_by: o.bookedBy, error: null
    });
    const invoiceId = insert('eps_invoices', {
      document_id: o.documentId, invoice_no: h.broj_racuna, simulated: inv.simuliran ? 1 : 0, year: h.godina, month: h.mesec,
      period_from: iso(h.period_od), period_to: iso(h.period_do), issued_on: iso(h.datum_izdavanja), supply_on: iso(h.datum_prometa), due_on: iso(h.datum_dospeca),
      contract: h.ugovor || null, payment_ref: h.poziv_na_broj || null, ...recap(R),
      popust: toPara(R.popust) ?? 0, avans_osnovica: toPara(R.avans_osnovica) ?? 0, avans_pdv: toPara(R.avans_pdv) ?? 0,
      stopa_akcize: rate(R.stopa_akcize), stopa_pdv: rate(R.stopa_pdv), booked_at: now, booked_by: o.bookedBy
    });
    for (const b of inv.obracuni) {
      const qty = (kind: string) => b.stavke.filter(s => s.vrsta === kind).reduce((a, s) => a + num(s.kolicina), 0);
      const main = b.stanja.find(s => s.jedinica === 'kWh');
      const billId = insert('eps_bills', {
        invoice_id: invoiceId, site_no: b.broj_mesta_merenja, meter_no: b.brojilo, bill_no: b.broj_obracuna, category: b.kategorija,
        issued_on: iso(b.datum_izdavanja), read_on: iso(b.datum_ocitavanja), approved_kw: num(b.odobrena_snaga), achieved_kw: numOrNull(main?.ostvarena_snaga ?? ''),
        kwh_vt: qty('energija_vt'), kwh_nt: qty('energija_nt'), kvarh: qty('reaktivna') + qty('prekomerna_reaktivna'), kvarh_excess: qty('prekomerna_reaktivna'),
        ...recap(b.rekapitulacija)
      });
      for (const s of b.stavke) {
        insert('eps_bill_items', { bill_id: billId, grp: s.grupa, kind: s.vrsta, name: s.naziv, unit: s.jedinica, quantity: num(s.kolicina), price_eur: numOrNull(s.cena_eur), rate: numOrNull(s.kurs), price: num(s.cena), amount: para(s.iznos) });
      }
      for (const s of b.stanja) {
        insert('eps_readings', {
          bill_id: billId, unit: s.jedinica, prev_vt: num(s.prethodno_vt), prev_nt: num(s.prethodno_nt), new_vt: num(s.novo_vt), new_nt: num(s.novo_nt),
          constant: num(s.konstanta), energy_vt: num(s.energija_vt), energy_nt: num(s.energija_nt), max_reading: numOrNull(s.stanje_maksigrafa)
        });
      }
    }
    return invoiceId;
  })();
}
