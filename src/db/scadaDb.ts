import { getDb } from './sqlite';

/**
 * ==========================================================================
 * SCADA potrošnja po mašinama: baza (docs/SCADA_POTROSNJA_PLAN.md, odeljak 6, S2)
 *  - scada_devices  uređaji iz PowerStudio-a, sa rasporedom po EPS brojilima (podešava se na ekranu)
 *  - scada_records  zapisi na 15 min; vreme je UTC, a lokalni dan i četvrt sata (Europe/Belgrade) su zapisani uz njega
 *  - scada_state    stanje povlačenja i veze
 * Trenutne vrednosti se ne čuvaju: čitaju se samo dok je ekran „Mašine uživo“ otvoren.
 * ==========================================================================
 */

/**
 * Početni raspored iz mejla kolega od 16.12.2026. Nepotvrđeni su označeni; menja se na ekranu.
 * Pakerica i Profilirka 1 su dva brojila iste linije.
 */
const START_DEVICES: { name: string; label: string; plant: string; line?: string; meter: string; unconfirmed?: boolean; note?: string }[] = [
  { name: 'Laser-1', label: 'Laser 1', plant: 'Laseri', meter: '60005333' },
  { name: 'Laser-2', label: 'Laser 2', plant: 'Laseri', meter: '60005333' },
  { name: 'Laser-Penta', label: 'Laser Penta', plant: 'Laseri', meter: '60005333' },
  { name: 'Laser-Presa1', label: 'Laser presa 1', plant: 'Laseri', meter: '60005333', unconfirmed: true, note: 'Verovatno Abkant 1 u P3; čeka potvrdu kolega' },
  { name: 'Laser-Presa2', label: 'Laser presa 2', plant: 'Laseri', meter: '60005333', unconfirmed: true, note: 'Verovatno Abkant 2 u P3; čeka potvrdu kolega' },
  { name: 'Pogon1-Pakerica', label: 'Pakerica', plant: 'Pogon 1', line: 'Linija Profilirka 1', meter: '60005333' },
  { name: 'Pogon1-Profilirka 1', label: 'Profilirka 1', plant: 'Pogon 1', line: 'Linija Profilirka 1', meter: '60005333' },
  { name: 'Pogon1-Profilirka 2', label: 'Profilirka 2', plant: 'Pogon 1', meter: '60005333' },
  { name: 'Pogon1-Profilirka 3', label: 'Profilirka 3', plant: 'Pogon 1', meter: '60005333' },
  { name: 'Pogon1-Sliter', label: 'Sliter', plant: 'Pogon 1', meter: '60005333' },
  { name: 'Pogon2-LTP', label: 'LTP', plant: 'Pogon 2', meter: '60005333' },
  { name: 'Pogon2-Abkant 3m', label: 'Abkant 3 m', plant: 'Pogon 2', meter: '60005333' },
  { name: 'Pogon2-Pojas', label: 'Pojas', plant: 'Pogon 2', meter: '60005333' },
  { name: 'Pogon5-Farbara', label: 'Farbara', plant: 'Pogon 5', meter: '60007209' },
  { name: 'Pogon5-Gasparini', label: 'Gasparini', plant: 'Pogon 5', meter: '60007209' },
  { name: 'Pogon5-Trovalni', label: 'Trovalni', plant: 'Pogon 5', meter: '60007209' },
  { name: 'Pogon5-LKP', label: 'LKP', plant: 'Pogon 5', meter: '60007209', unconfirmed: true, note: 'Verovatno Kutijasti; čeka potvrdu kolega' },
  { name: 'Pogon8-Bugarska', label: 'Bugarska', plant: 'Pogon 8', meter: '60007209' }
];

/** Varijable koje se čuvaju (Conf_* i DO* se nikad ne čitaju: upisive su) */
export const RECORD_VARS = ['AE', 'AEB', 'AEE', 'API', 'MDI', 'IE', 'CE', 'VAE', 'PFI'] as const;

let ready = false;
export function initScadaDb(): void {
  if (ready) return;
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS scada_devices (
      name TEXT PRIMARY KEY,                       -- ime u PowerStudio-u (ne menja se)
      label TEXT NOT NULL,                         -- prikazni naziv
      plant TEXT NOT NULL DEFAULT '',              -- pogon
      line TEXT NOT NULL DEFAULT '',               -- linija, kad više brojila meri jednu mašinu
      meter_no TEXT,                               -- EPS brojilo (eps_meters.meter_no); prazno = nije raspoređena
      unconfirmed INTEGER NOT NULL DEFAULT 0,      -- raspored nije potvrđen
      active INTEGER NOT NULL DEFAULT 1,
      note TEXT NOT NULL DEFAULT '',
      in_source INTEGER NOT NULL DEFAULT 1,        -- postoji u poslednjem spisku iz PowerStudio-a
      created_at TEXT NOT NULL,
      updated_at TEXT, updated_by TEXT
    );
    CREATE TABLE IF NOT EXISTS scada_records (
      device TEXT NOT NULL,
      ts INTEGER NOT NULL,                         -- početak četvrt sata, UTC sekunde
      day TEXT NOT NULL,                           -- lokalni dan GGGG-MM-DD
      slot INTEGER NOT NULL,                       -- lokalna četvrt sata u danu, 0-95
      ae REAL, aeb REAL, aee REAL, api REAL, mdi REAL, ie REAL, ce REAL, vae REAL, pfi REAL,
      PRIMARY KEY (device, ts)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS ix_scada_records_day ON scada_records(day);
    CREATE TABLE IF NOT EXISTS scada_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  if (!db.prepare('SELECT 1 FROM scada_devices LIMIT 1').get()) {
    const now = new Date().toISOString();
    const ins = db.prepare('INSERT INTO scada_devices (name, label, plant, line, meter_no, unconfirmed, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    db.transaction(() => { for (const d of START_DEVICES) ins.run(d.name, d.label, d.plant, d.line || '', d.meter, d.unconfirmed ? 1 : 0, d.note || '', now); })();
  }
  ready = true;
}

export interface ScadaDevice {
  name: string; label: string; plant: string; line: string; meter_no: string | null; unconfirmed: number; active: number; note: string; in_source: number;
  updated_at: string | null; updated_by: string | null;
}

export function listDevices(): ScadaDevice[] {
  initScadaDb();
  return getDb().prepare('SELECT name, label, plant, line, meter_no, unconfirmed, active, note, in_source, updated_at, updated_by FROM scada_devices ORDER BY plant, label').all() as ScadaDevice[];
}

/** Spisak iz PowerStudio-a: novi uređaji se dodaju (neraspoređeni), nestali se samo označe */
export function mergeSourceDevices(names: string[]): string[] {
  initScadaDb();
  const db = getDb(), now = new Date().toISOString();
  const known = new Set((db.prepare('SELECT name FROM scada_devices').all() as { name: string }[]).map(r => r.name));
  const added = names.filter(n => !known.has(n));
  db.transaction(() => {
    db.prepare('UPDATE scada_devices SET in_source = 0').run();
    const mark = db.prepare('UPDATE scada_devices SET in_source = 1 WHERE name = ?');
    for (const n of names) mark.run(n);
    const ins = db.prepare("INSERT INTO scada_devices (name, label, plant, created_at, note) VALUES (?, ?, ?, ?, 'Nov uređaj u PowerStudio-u: rasporedite ga po brojilu')");
    for (const n of added) { const [plant, ...rest] = n.split('-'); ins.run(n, rest.join('-') || n, rest.length ? plant.replace(/^Pogon(\d)/, 'Pogon $1') : '', now); }
  })();
  return added;
}

export function updateDevice(name: string, f: { label: string; plant: string; line: string; meter_no: string | null; unconfirmed: boolean; active: boolean; note: string }, by: string): void {
  initScadaDb();
  const r = getDb().prepare(`UPDATE scada_devices SET label = ?, plant = ?, line = ?, meter_no = ?, unconfirmed = ?, active = ?, note = ?, updated_at = ?, updated_by = ? WHERE name = ?`)
    .run(f.label, f.plant, f.line, f.meter_no, f.unconfirmed ? 1 : 0, f.active ? 1 : 0, f.note, new Date().toISOString(), by, name);
  if (!r.changes) throw new Error('Uređaj ne postoji.');
}

/* ---------- Lokalno vreme (Europe/Belgrade) ---------- */
const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Belgrade', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function localParts(ts: number): { day: string; slot: number } {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ts * 1000)).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, slot: Number(p.hour) * 4 + Math.floor(Number(p.minute) / 15) };
}
/** Početak lokalnog dana „GGGG-MM-DD“ u UTC sekundama */
export function localDayStart(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  let guess = Date.UTC(y, m - 1, d) / 1000 - 3600;
  for (let i = 0; i < 3; i++) {
    const p = localParts(guess);
    const diff = (Date.UTC(y, m - 1, d) - Date.UTC(+p.day.slice(0, 4), +p.day.slice(5, 7) - 1, +p.day.slice(8, 10))) / 1000 - p.slot * 900;
    if (!diff) break;
    guess += diff;
  }
  return guess;
}

export interface RecordRow { device: string; ts: number; ae: number | null; aeb: number | null; aee: number | null; api: number | null; mdi: number | null; ie: number | null; ce: number | null; vae: number | null; pfi: number | null }

export function upsertRecords(rows: RecordRow[]): number {
  initScadaDb();
  const db = getDb();
  const st = db.prepare(`INSERT INTO scada_records (device, ts, day, slot, ae, aeb, aee, api, mdi, ie, ce, vae, pfi)
                         VALUES (@device, @ts, @day, @slot, @ae, @aeb, @aee, @api, @mdi, @ie, @ce, @vae, @pfi)
                         ON CONFLICT(device, ts) DO UPDATE SET ae = excluded.ae, aeb = excluded.aeb, aee = excluded.aee, api = excluded.api, mdi = excluded.mdi,
                           ie = excluded.ie, ce = excluded.ce, vae = excluded.vae, pfi = excluded.pfi`);
  db.transaction(() => { for (const r of rows) st.run({ ...r, ...localParts(r.ts) }); })();
  return rows.length;
}

export function getState<T>(key: string): T | null {
  initScadaDb();
  const r = getDb().prepare('SELECT value FROM scada_state WHERE key = ?').get(key) as { value: string } | undefined;
  try { return r ? JSON.parse(r.value) as T : null; } catch { return null; }
}
export function setState(key: string, value: unknown): void {
  initScadaDb();
  getDb().prepare('INSERT INTO scada_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}
