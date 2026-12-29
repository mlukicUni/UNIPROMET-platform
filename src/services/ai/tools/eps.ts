import { getDb } from '../../../db/sqlite';
import { initEpsDb } from '../../../db/epsDb';
import { initScadaDb, listDevices } from '../../../db/scadaDb';
import { normSearchText } from '../../../utils/searchMatch';
import { buildAnalysis } from '../../eps/epsAnalysis';
import { machineUsage, machinesLive, machinesVsInvoices, ScadaInputError } from '../../scada/scadaAnalysis';
import { DataTool, ToolEnv, ToolInputError } from './types';

/**
 * ==========================================================================
 * AI alati sekcije EPS POTROŠNJA (samo čitanje)
 *   - računi za struju po mesecima, po mernom mestu, stavke računa i analiza (isto kao ekran Analiza potrošnje)
 *   - SCADA: spisak mašina, potrošnja mašina (po mašini, danu, satu, brojilu), mašine i računi, mašine uživo
 *   - iznosi se vraćaju u dinarima (u bazi su u parama); broj ugovora i poziv na broj se ne vraćaju
 *   - svaki alat vraća glavni spisak kao prvi niz u rezultatu, pa ga Excel i PDF (izvor) upisuju ceo
 * ==========================================================================
 */

const MAX_ROWS = 50;
const DEFAULT_ROWS = 20;
const limitOf = (v: unknown, env: ToolEnv): number => env.exportRows ? env.exportRows : Math.min(Math.max(Math.round(Number(v) || DEFAULT_ROWS), 1), env.maxRows || MAX_ROWS);

/** Koliko redova staje u odgovor alata: petlja seče rezultat na ovoliko znakova (resultChars u agentTools.ts), pa se redovi smanjuju ovde, uz napomenu */
function fitRows<T>(rows: T[], env: ToolEnv): T[] {
  if (env.exportRows) return rows;
  const max = Math.max(16_000, (env.maxRows || MAX_ROWS) * 400) - 4000;
  let used = 0, n = 0;
  for (const x of rows) { used += JSON.stringify(x).length + 1; if (used > max) break; n++; }
  return rows.slice(0, n);
}

const INVOICES = ['eps.racuni', 'eps.analize'];
const MACHINES = ['eps.masine', 'eps.masine_racuni'];

const rsd = (para: number | null | undefined) => (para === null || para === undefined ? null : Math.round(para) / 100);
const r = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const words = (v: unknown): string[] => normSearchText(String(v ?? '')).split(/\s+/).filter(Boolean).slice(0, 6);
const hasWords = (text: string, ws: string[]) => { const t = normSearchText(text); return ws.every(w => t.includes(w)); };
const localTime = (ts: number | null | undefined) => (ts ? new Date(ts * 1000).toLocaleString('sv-SE', { timeZone: 'Europe/Belgrade' }).slice(0, 16) : null);

/** „2026-05“, „2026-05-12“, „05.2026“, „5/2026“ → „2026-05“ */
function monthOf(v: unknown, label: string): string | undefined {
  const s = String(v ?? '').trim();
  if (!s) return undefined;
  let m = s.match(/^(\d{4})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[./](\d{4})/);
  if (m) return `${m[2]}-${m[1].padStart(2, '0')}`;
  throw new ToolInputError(`${label}: zadaj mesec kao GGGG-MM (npr. 2026-05).`);
}

/** Dan za SCADA: „2026-08-14“; mesec „2026-08“ = prvi (od) ili poslednji (do) dan meseca */
function dayOf(v: unknown, end: boolean, label: string): string | undefined {
  const s = String(v ?? '').trim();
  if (!s) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = monthOf(s, label)!;
  if (!end) return `${m}-01`;
  const [y, mo] = m.split('-').map(Number);
  return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`;
}

interface SiteRow { site_no: string; code: string | null; name: string; grp: string; address: string; active: number }
const sites = (): SiteRow[] => { initEpsDb(); return getDb().prepare('SELECT site_no, code, name, grp, address, active FROM eps_sites ORDER BY site_no').all() as SiteRow[]; };
const metersOf = (site: string) => getDb().prepare('SELECT meter_no, valid_from, valid_to FROM eps_meters WHERE site_no = ? ORDER BY valid_to IS NULL, valid_from').all(site) as { meter_no: string; valid_from: string | null; valid_to: string | null }[];

/** Merno mesto po nazivu (reči), broju mesta merenja, šifri mesta, brojilu ili grupi (Čačak, Kraljevo) */
function resolveSites(v: unknown): SiteRow[] | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const all = sites();
  const digits = s.replace(/\s/g, '');
  if (/^\d{5,}$/.test(digits)) {
    const bySite = all.filter(x => x.site_no === digits || x.code === digits);
    if (bySite.length) return bySite;
    const meter = getDb().prepare('SELECT DISTINCT site_no FROM eps_meters WHERE meter_no = ?').all(digits) as { site_no: string }[];
    if (meter.length) return all.filter(x => meter.some(m => m.site_no === x.site_no));
  }
  // Bez ovoga bi reč „stan“ pogodila „Trafostanica“
  if (/(^|\s)stan(a|u|om|ovi|ova|ove|ovima)?(\s|$|,)/i.test(s)) throw new ToolInputError('Stanovi se ne vode u evidenciji: postoje samo podaci za pogone.');
  const ws = words(s);
  const found = all.filter(x => hasWords(`${x.name} ${x.grp}`, ws));
  if (!found.length) throw new ToolInputError(`Nema mernog mesta „${s.slice(0, 40)}“. Mesta: ${all.map(x => x.name).join(', ')}.`);
  return found;
}

/** Brojilo za SCADA alate iz mesta ili broja brojila */
function resolveMeter(v: unknown): string | undefined {
  const s = String(v ?? '').trim();
  if (!s) return undefined;
  if (listDevices().some(d => d.meter_no === s)) return s;
  const found = resolveSites(s) || [];
  const meters = found.flatMap(x => metersOf(x.site_no).filter(m => !m.valid_to).map(m => m.meter_no)).filter(m => listDevices().some(d => d.meter_no === m));
  if (!meters.length) throw new ToolInputError(`Na mestu „${s.slice(0, 40)}“ nema mašina iz SCADA. Mašine postoje samo na brojilima: ${[...new Set(listDevices().map(d => d.meter_no).filter(Boolean))].join(', ')}.`);
  if (meters.length > 1) throw new ToolInputError(`„${s.slice(0, 40)}“ obuhvata više brojila sa mašinama (${meters.join(', ')}); zadaj jedno.`);
  return meters[0];
}

function scadaGuard<T>(fn: () => T): T {
  try { return fn(); } catch (err) { if (err instanceof ScadaInputError) throw new ToolInputError(err.message); throw err; }
}

/* ---------- račun po mernom mestu (red baze → red za model) ---------- */
interface BillDb { id: number; invoice_id: number; site_no: string; meter_no: string; category: string; read_on: string; approved_kw: number; achieved_kw: number | null; kwh_vt: number; kwh_nt: number; kvarh: number; kvarh_excess: number;
  energija: number; distribucija: number; oie: number; efikasnost: number; akciza: number; pdv: number; taksa: number; ukupno: number; ym: string; days: number; stopa_akcize: number; stopa_pdv: number }

function loadBills(from?: string, to?: string, siteNos?: string[]): BillDb[] {
  initEpsDb();
  const where: string[] = [], args: unknown[] = [];
  if (from) { where.push("printf('%04d-%02d', i.year, i.month) >= ?"); args.push(from); }
  if (to) { where.push("printf('%04d-%02d', i.year, i.month) <= ?"); args.push(to); }
  if (siteNos) { where.push(`b.site_no IN (${siteNos.map(() => '?').join(',')})`); args.push(...siteNos); }
  return getDb().prepare(`SELECT b.*, printf('%04d-%02d', i.year, i.month) AS ym, CAST(julianday(i.period_to) - julianday(i.period_from) + 1 AS INTEGER) AS days, i.stopa_akcize, i.stopa_pdv
                          FROM eps_bills b JOIN eps_invoices i ON i.id = b.invoice_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY i.year, i.month, b.site_no`).all(...args) as BillDb[];
}

const excessOf = (billId: number) => getDb().prepare("SELECT COALESCE(SUM(CASE WHEN kind = 'prekomerna_reaktivna' THEN amount END), 0) AS reaktivna, COALESCE(SUM(CASE WHEN kind = 'prekomerna_snaga' THEN amount END), 0) AS snaga FROM eps_bill_items WHERE bill_id = ?").get(billId) as { reaktivna: number; snaga: number };

/** Prekomerna snaga i reaktivna energija: bez poreza (kako piše u stavkama) i sa akcizom i PDV-om. Akciza ide na celu distribuciju, pa i na ove stavke. */
function excessTotals(bills: BillDb[]) {
  const out = { snaga: 0, snagaSve: 0, reaktivna: 0, reaktivnaSve: 0 };
  for (const b of bills) {
    const x = excessOf(b.id), k = (1 + b.stopa_akcize / 100) * (1 + b.stopa_pdv / 100);
    out.snaga += x.snaga; out.snagaSve += x.snaga * k; out.reaktivna += x.reaktivna; out.reaktivnaSve += x.reaktivna * k;
  }
  return {
    prekomerna_snaga: { bez_akcize_i_pdv_rsd: rsd(out.snaga), sa_akcizom_i_pdv_rsd: rsd(out.snagaSve) },
    prekomerna_reaktivna: { bez_akcize_i_pdv_rsd: rsd(out.reaktivna), sa_akcizom_i_pdv_rsd: rsd(out.reaktivnaSve) }
  };
}

/** Red sa najvećom i najmanjom vrednošću, da ih model ne traži sam po tabeli */
function extremes<T extends { mesec: string }>(rows: T[], key: keyof T) {
  const list = rows.filter(x => typeof x[key] === 'number').sort((a, b) => (b[key] as number) - (a[key] as number));
  if (!list.length) return null;
  const one = (x: T) => ({ mesec: x.mesec, vrednost: x[key] as number });
  return { najvise: one(list[0]), drugo_po_redu: list.length > 2 ? one(list[1]) : undefined, najmanje: one(list[list.length - 1]) };
}

function billRow(b: BillDb, names: Map<string, SiteRow>) {
  const kwh = b.kwh_vt + b.kwh_nt, ex = excessOf(b.id), excess = ex.reaktivna + ex.snaga, s = names.get(b.site_no);
  return {
    mesec: b.ym, mesto: s?.name ?? b.site_no, grupa: s?.grp ?? '', mesto_merenja: b.site_no, brojilo: b.meter_no, kategorija: b.category,
    odobrena_snaga_kw: b.approved_kw, ostvarena_snaga_kw: b.achieved_kw,
    kwh_vt: r(b.kwh_vt), kwh_nt: r(b.kwh_nt), kwh: r(kwh), kwh_po_danu: r(kwh / (b.days || 1), 1), udeo_nt: kwh ? r(b.kwh_nt / kwh, 3) : null,
    kvarh: r(b.kvarh), kvarh_prekomerna: r(b.kvarh_excess), cos_fi: kwh && b.kvarh ? r(kwh / Math.hypot(kwh, b.kvarh), 3) : null,
    energija_rsd: rsd(b.energija), distribucija_rsd: rsd(b.distribucija - excess), prekomerna_reaktivna_rsd: rsd(ex.reaktivna), prekomerna_snaga_rsd: rsd(ex.snaga), naknade_rsd: rsd(b.oie + b.efikasnost),
    akciza_rsd: rsd(b.akciza), pdv_i_taksa_rsd: rsd(b.pdv + b.taksa), ukupno_rsd: rsd(b.ukupno), cena_kwh_rsd: kwh ? r(b.ukupno / 100 / kwh) : null
  };
}
type BillOut = ReturnType<typeof billRow>;
const SUM_KEYS: (keyof BillOut)[] = ['kwh_vt', 'kwh_nt', 'kwh', 'kvarh', 'kvarh_prekomerna', 'energija_rsd', 'distribucija_rsd', 'prekomerna_reaktivna_rsd', 'prekomerna_snaga_rsd', 'naknade_rsd', 'akciza_rsd', 'pdv_i_taksa_rsd', 'ukupno_rsd'];

const tools: DataTool[] = [];

/* ---------- merna mesta ---------- */
tools.push({
  anyOf: [...INVOICES, ...MACHINES], label: 'Čitam merna mesta',
  def: {
    name: 'eps_mesta',
    description: 'Merna mesta EPS-a: naziv, grupa (grad), broj mesta merenja (10 cifara), šifra mesta (12 cifara), sadašnje i ranija brojila, odobrena snaga sa poslednjeg računa i koliko mašina iz SCADA meri to brojilo. Koristi za pitanja o mestima i brojilima i da nađeš tačan naziv mesta.',
    inputSchema: { type: 'object', properties: { mesto: { type: 'string', description: 'Naziv (reči), grupa, broj mesta merenja, šifra mesta ili brojilo; prazno = sva' } }, additionalProperties: false }
  },
  async run(input) {
    const list = resolveSites(input.mesto) || sites();
    initScadaDb();
    const devices = listDevices().filter(d => d.active);
    const mesta = list.map(s => {
      const meters = metersOf(s.site_no), cur = meters.find(m => !m.valid_to);
      const last = getDb().prepare('SELECT b.approved_kw FROM eps_bills b JOIN eps_invoices i ON i.id = b.invoice_id WHERE b.site_no = ? ORDER BY i.year DESC, i.month DESC LIMIT 1').get(s.site_no) as { approved_kw: number } | undefined;
      return {
        naziv: s.name, grupa: s.grp, mesto_merenja: s.site_no, sifra_mesta: s.code, aktivno: !!s.active,
        brojilo: cur?.meter_no ?? null, ranija_brojila: meters.filter(m => m.valid_to).map(m => `${m.meter_no} (do ${m.valid_to})`).join(', ') || null,
        odobrena_snaga_kw: last?.approved_kw ?? null, masina_na_brojilu: cur ? devices.filter(d => d.meter_no === cur.meter_no).length : 0
      };
    });
    return { mesta };
  }
});

/* ---------- računi po mesecima ---------- */
tools.push({
  anyOf: INVOICES, label: 'Čitam račune za struju',
  def: {
    name: 'eps_racuni',
    description: 'Mesečni zbirni računi EPS-a (jedan račun mesečno; iznosi su samo za pogone, bez stanova, pa su manji od iznosa za uplatu na PDF-u): period, broj računa, datumi, kWh VT/NT, kvarh i iznosi po delovima u dinarima (energija, distribucija, prekomerna reaktivna energija i prekomerna snaga posebno, naknade, akciza, PDV i taksa, ukupno) i prosečna cena kWh. Vraća i zbir i prosek za ceo izabrani period, mesece sa najvećom i najmanjom potrošnjom i iznosom (krajnosti), prekomernu snagu i reaktivnu energiju bez poreza i sa akcizom i PDV-om, i spisak meseci koji nedostaju. Ove vrednosti prepiši, ne računaj ih sam.',
    inputSchema: {
      type: 'object',
      properties: { od: { type: 'string', description: 'Od meseca GGGG-MM' }, do: { type: 'string', description: 'Do meseca GGGG-MM' } },
      additionalProperties: false
    }
  },
  async run(input) {
    initEpsDb();
    const from = monthOf(input.od, 'od'), to = monthOf(input.do, 'do');
    const invoices = getDb().prepare(`SELECT *, printf('%04d-%02d', year, month) AS ym FROM eps_invoices ORDER BY year, month`).all() as any[];
    const bills = loadBills(from, to);
    const list = invoices.filter(i => (!from || i.ym >= from) && (!to || i.ym <= to));
    const meseci = list.map(i => {
      const bs = bills.filter(b => b.invoice_id === i.id), vt = bs.reduce((a, b) => a + b.kwh_vt, 0), nt = bs.reduce((a, b) => a + b.kwh_nt, 0);
      const exs = bs.map(b => excessOf(b.id)), reak = exs.reduce((a, x) => a + x.reaktivna, 0), snaga = exs.reduce((a, x) => a + x.snaga, 0);
      return {
        mesec: i.ym, period_od: i.period_from, period_do: i.period_to, broj_racuna: i.invoice_no, izdat: i.issued_on, rok_placanja: i.due_on,
        mernih_mesta: bs.length, kwh_vt: r(vt), kwh_nt: r(nt), kwh: r(vt + nt), kvarh: r(bs.reduce((a, b) => a + b.kvarh, 0)),
        energija_rsd: rsd(i.energija), distribucija_rsd: rsd(i.distribucija - reak - snaga), prekomerna_reaktivna_rsd: rsd(reak), prekomerna_snaga_rsd: rsd(snaga), naknade_rsd: rsd(i.oie + i.efikasnost),
        akciza_rsd: rsd(i.akciza), pdv_i_taksa_rsd: rsd(i.pdv + i.taksa), popust_rsd: rsd(i.popust), ukupno_rsd: rsd(i.ukupno),
        cena_kwh_rsd: vt + nt ? r(i.ukupno / 100 / (vt + nt)) : null, stopa_akcize: i.stopa_akcize, stopa_pdv: i.stopa_pdv, simuliran: !!i.simulated
      };
    });
    const zbir: Record<string, number | null> = {};
    for (const k of ['kwh_vt', 'kwh_nt', 'kwh', 'kvarh', 'energija_rsd', 'distribucija_rsd', 'prekomerna_reaktivna_rsd', 'prekomerna_snaga_rsd', 'naknade_rsd', 'akciza_rsd', 'pdv_i_taksa_rsd', 'ukupno_rsd'] as const) zbir[k] = r(meseci.reduce((a, m) => a + ((m as any)[k] || 0), 0));
    const yms = invoices.map(i => i.ym as string);
    const missing: string[] = [];
    if (yms.length) for (let y = Number(yms[0].slice(0, 4)), mo = Number(yms[0].slice(5)); `${y}-${String(mo).padStart(2, '0')}` <= yms[yms.length - 1]; mo === 12 ? (y++, mo = 1) : mo++) { const k = `${y}-${String(mo).padStart(2, '0')}`; if (!yms.includes(k)) missing.push(k); }
    const n = meseci.length || 1;
    return {
      meseci, zbir, mesecni_prosek: { kwh: r(zbir.kwh! / n), ukupno_rsd: r(zbir.ukupno_rsd! / n), broj_meseci: meseci.length },
      krajnosti: { kwh: extremes(meseci, 'kwh'), ukupno_rsd: extremes(meseci, 'ukupno_rsd'), cena_kwh_rsd: extremes(meseci, 'cena_kwh_rsd') },
      prekoracenja_ukupno: excessTotals(bills), u_bazi_od: yms[0] ?? null, u_bazi_do: yms[yms.length - 1] ?? null, nedostaju_meseci: missing
    };
  }
});

/* ---------- potrošnja po mernom mestu ---------- */
tools.push({
  anyOf: INVOICES, label: 'Čitam potrošnju po mernim mestima',
  def: {
    name: 'eps_potrosnja_mesta',
    description: 'Računi po mernom mestu i mesecu: odobrena i ostvarena (izmerena) snaga, kWh VT/NT, kWh po danu, udeo NT, reaktivna i prekomerna reaktivna energija, cos φ, iznosi po delovima u dinarima i cena kWh sa svim troškovima. Uz grupisi_po vraća zbir po mestu, mesecu ili grupi (gradu). Vraća ukupan broj redova i do 50 redova (granica se podešava po agentu). Bez grupisanja vraća i krajnosti po mestu (najveći i najmanji mesec za kWh, snagu i cos φ) za SVE račune iz perioda, i kad je spisak skraćen; prepiši ih, ne traži ih sam.',
    inputSchema: {
      type: 'object',
      properties: {
        mesto: { type: 'string', description: 'Naziv (reči), grupa (Čačak, Kraljevo), broj mesta merenja, šifra mesta ili brojilo' },
        od: { type: 'string', description: 'Od meseca GGGG-MM' }, do: { type: 'string', description: 'Do meseca GGGG-MM' },
        samo: { type: 'string', enum: ['prekoracenje_snage', 'prekomerna_reaktivna'], description: 'Samo računi na kojima je ostvarena snaga veća od odobrene, odnosno na kojima ima prekomerne reaktivne energije. Kratki redovi; pregledaju se svi računi iz perioda. Koristi za sva pitanja o prekoračenju.' },
        grupisi_po: { type: 'string', enum: ['mesto', 'mesec', 'grupa'], description: 'Zbir po mestu, mesecu ili grupi umesto pojedinačnih računa' },
        sortiraj: { type: 'string', enum: ['mesec', 'kwh', 'ukupno_rsd', 'cena_kwh_rsd'], description: 'Redosled (brojevi od najvećeg)' },
        limit: { type: 'integer', description: 'Najviše redova (podrazumevano 20; najviše koliko dozvoli podešavanje agenta, obično 50)' }
      },
      additionalProperties: false
    }
  },
  async run(input, env) {
    const found = resolveSites(input.mesto);
    const names = new Map(sites().map(s => [s.site_no, s]));
    const bills = loadBills(monthOf(input.od, 'od'), monthOf(input.do, 'do'), found?.map(s => s.site_no));
    const rows = bills.map(b => billRow(b, names));
    const sortBy = (list: any[]) => (input.sortiraj && input.sortiraj !== 'mesec' ? list.sort((a, b) => (b[input.sortiraj] ?? -1) - (a[input.sortiraj] ?? -1)) : list);
    if (input.samo) {
      const power = input.samo === 'prekoracenje_snage';
      const hits = rows.filter(x => (power ? (x.ostvarena_snaga_kw ?? 0) > x.odobrena_snaga_kw : (x.kvarh_prekomerna ?? 0) > 0));
      const short = hits.map(x => power
        ? { mesec: x.mesec, mesto: x.mesto, brojilo: x.brojilo, odobrena_snaga_kw: x.odobrena_snaga_kw, ostvarena_snaga_kw: x.ostvarena_snaga_kw, prekoracenje_kw: r(x.ostvarena_snaga_kw! - x.odobrena_snaga_kw), prekoracenje_procenat: r((x.ostvarena_snaga_kw! / x.odobrena_snaga_kw - 1) * 100), prekomerna_snaga_rsd: x.prekomerna_snaga_rsd, kwh: x.kwh }
        : { mesec: x.mesec, mesto: x.mesto, brojilo: x.brojilo, kwh: x.kwh, kvarh: x.kvarh, kvarh_prekomerna: x.kvarh_prekomerna, cos_fi: x.cos_fi, prekomerna_reaktivna_rsd: x.prekomerna_reaktivna_rsd });
      const shown = fitRows(sortBy(short).slice(0, env.exportRows || env.maxRows || MAX_ROWS), env);
      const months = [...new Set(rows.map(x => x.mesec))];
      const sumOf = (list: BillDb[]) => { const e = excessTotals(list); return power ? e.prekomerna_snaga : e.prekomerna_reaktivna; };
      const hitSites = [...new Set(hits.map(x => x.mesto_merenja))];
      return {
        napomena: `Pregledani su svi računi iz perioda: ${rows.length} (${months.length} meseci: ${months.join(', ') || 'nema'}). Mesec ili mesto kog nema u spisku nema prekoračenje; podatak ne nedostaje.${shown.length < hits.length ? ` Prikazano je ${shown.length} od ${hits.length} redova; zbir je za sve.` : ''} Iznosi u redovima su BEZ akcize i PDV-a; zbir je dat na oba načina.`,
        racuni: shown, ukupno: hits.length, zbir: sumOf(bills),
        zbir_po_mestu: hitSites.map(s => ({ mesto: names.get(s)?.name ?? s, meseci_sa_prekoracenjem: hits.filter(x => x.mesto_merenja === s).length, ...sumOf(bills.filter(b => b.site_no === s)), ...(power ? {} : { najnizi_cos_fi: extremes(rows.filter(x => x.mesto_merenja === s), 'cos_fi')?.najmanje }) }))
          .sort((a, b) => (b.bez_akcize_i_pdv_rsd || 0) - (a.bez_akcize_i_pdv_rsd || 0))
      };
    }
    if (input.grupisi_po) {
      const key = input.grupisi_po === 'mesto' ? 'mesto' : input.grupisi_po === 'grupa' ? 'grupa' : 'mesec';
      const groups = new Map<string, BillOut[]>();
      for (const x of rows) { const k = String((x as any)[key]); if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(x); }
      const grupe = [...groups.entries()].map(([k, list]) => {
        const out: Record<string, unknown> = { [key]: k, racuna: list.length };
        for (const s of SUM_KEYS) out[s] = r(list.reduce((a, x) => a + ((x[s] as number) || 0), 0));
        out.cena_kwh_rsd = (out.kwh as number) ? r((out.ukupno_rsd as number) / (out.kwh as number)) : null;
        if (key !== 'mesec') out.najveca_ostvarena_snaga_kw = Math.max(0, ...list.map(x => x.ostvarena_snaga_kw || 0)) || null;
        return out;
      });
      return { grupe: sortBy(grupe), ukupno_grupa: grupe.length };
    }
    const limit = limitOf(input.limit, env);
    const shown = fitRows(sortBy(rows).slice(0, limit), env);
    const cut = shown.length < rows.length && !env.exportRows;
    return {
      ...(cut ? { napomena: `SPISAK JE SKRAĆEN: prikazano je ${shown.length} od ${rows.length} računa. Ostali računi POSTOJE u bazi; ne piši da podaci nedostaju. Za ostatak suzi mesto ili period, ili koristi samo / grupisi_po.` } : {}),
      racuni: shown, ukupno: rows.length,
      ...(env.exportRows ? {} : { krajnosti_po_mestu: [...new Set(rows.map(x => x.mesto))].map(m => {
        const list = rows.filter(x => x.mesto === m);
        return { mesto: m, kwh: extremes(list, 'kwh'), ostvarena_snaga_kw: extremes(list, 'ostvarena_snaga_kw'), cos_fi: extremes(list, 'cos_fi') };
      }).filter(() => new Set(rows.map(x => x.mesec)).size > 1) })
    };
  }
});

/* ---------- stavke računa ---------- */
tools.push({
  anyOf: INVOICES, label: 'Čitam stavke računa',
  def: {
    name: 'eps_stavke_racuna',
    description: 'Stavke računa za merno mesto: energija VT/NT, viša i niža tarifa distribucije, odobrena snaga, prekomerna snaga, reaktivna i prekomerna reaktivna energija, naknade (OIE, efikasnost), sa količinom, jedinicom, cenom i iznosom u dinarima; i očitavanja brojila (stara i nova stanja VT/NT, konstanta). Koristi za pitanja o ceni, tarifama, stanju brojila i za proveru obračuna.',
    inputSchema: {
      type: 'object',
      properties: {
        mesto: { type: 'string', description: 'Naziv (reči), broj mesta merenja, šifra mesta ili brojilo' },
        od: { type: 'string', description: 'Od meseca GGGG-MM (za jedan mesec zadaj isti od i do)' }, do: { type: 'string', description: 'Do meseca GGGG-MM' },
        vrsta: { type: 'string', description: 'Samo stavke ove vrste, npr. energija_vt, prekomerna_reaktivna, odobrena_snaga' }
      },
      required: ['mesto'],
      additionalProperties: false
    }
  },
  async run(input) {
    const found = resolveSites(input.mesto)!;
    const names = new Map(sites().map(s => [s.site_no, s]));
    const bills = loadBills(monthOf(input.od, 'od'), monthOf(input.do, 'do'), found.map(s => s.site_no));
    if (bills.length > 24) throw new ToolInputError(`To je ${bills.length} računa; suzi period ili mesto (najviše 24 računa).`);
    const stavke: Record<string, unknown>[] = [], ocitavanja: Record<string, unknown>[] = [];
    for (const b of bills) {
      const mesto = names.get(b.site_no)?.name ?? b.site_no;
      for (const i of getDb().prepare('SELECT grp, kind, name, unit, quantity, price_eur, rate, price, amount FROM eps_bill_items WHERE bill_id = ? ORDER BY id').all(b.id) as any[]) {
        if (input.vrsta && i.kind !== input.vrsta) continue;
        stavke.push({ mesec: b.ym, mesto, deo: i.grp, vrsta: i.kind, naziv: i.name, jedinica: i.unit, kolicina: r(i.quantity, 3), cena_eur: i.price_eur, kurs_ili_stopa: i.rate, cena_rsd: r(i.price, 4), iznos_rsd: rsd(i.amount) });
      }
      for (const o of getDb().prepare('SELECT * FROM eps_readings WHERE bill_id = ?').all(b.id) as any[]) {
        ocitavanja.push({ mesec: b.ym, mesto, brojilo: b.meter_no, ocitano: b.read_on, jedinica: o.unit, staro_vt: o.prev_vt, novo_vt: o.new_vt, staro_nt: o.prev_nt, novo_nt: o.new_nt, konstanta: o.constant, energija_vt: o.energy_vt, energija_nt: o.energy_nt, max_snaga_ocitano: o.max_reading });
      }
    }
    return { stavke, ocitavanja, napomena: 'Iznosi stavki su bez akcize i PDV-a; akciza i PDV se obračunavaju na zbir računa.' };
  }
});

/* ---------- analiza (isto što i ekran Analiza potrošnje) ---------- */
tools.push({
  anyOf: INVOICES, label: 'Računam analizu potrošnje',
  def: {
    name: 'eps_analiza',
    description: 'Analiza potrošnje kao na ekranu Analiza potrošnje: po mernom mestu kWh, iznos, udeo u trošku, cena kWh, cos φ, izbegljiv trošak (prekomerna reaktivna i snaga, sa akcizom, bez PDV-a), odobrena i najveća izmerena snaga; zbir perioda i delovi iznosa; nalazi (preporuke sa procenjenim iznosom); razlika svaka dva uzastopna meseca razložena po uzroku (potrošeni kWh, cena i kurs, distribucija, prekomerna reaktivna, naknade, porezi) i po mestu; ulazi za uštede (pomeranje potrošnje u NT, smanjenje snage, odjava mesta bez potrošnje).',
    inputSchema: {
      type: 'object',
      properties: {
        od: { type: 'string', description: 'Od meseca GGGG-MM' }, do: { type: 'string', description: 'Do meseca GGGG-MM' },
        mesto: { type: 'string', description: 'Jedno merno mesto (naziv, broj ili brojilo); prazno = sva' }
      },
      additionalProperties: false
    }
  },
  async run(input) {
    const found = resolveSites(input.mesto);
    if (found && found.length > 1) throw new ToolInputError(`„${String(input.mesto).slice(0, 40)}“ odgovara mestima: ${found.map(s => s.name).join(', ')}. Zadaj jedno ili ostavi prazno za sva.`);
    const a: any = buildAnalysis({ from: monthOf(input.od, 'od'), to: monthOf(input.do, 'do'), site: found?.[0].site_no });
    if (a.empty) return { mesta: [], poruka: 'Za izabrani period i mesto nema proknjiženih računa.', meseci_u_bazi: a.options.months.map((m: any) => m.ym) };
    const parts = (p: Record<string, number>) => Object.fromEntries(Object.entries(p).map(([k, v]) => [`${k}_rsd`, rsd(v)]));
    return {
      mesta: a.sites.map((s: any) => ({
        mesto: s.name, grupa: s.group, kwh: r(s.kwh), kwh_nt: r(s.nt), ukupno_rsd: rsd(s.ukupno), udeo_u_trosku: r(s.share, 3), cena_kwh_rsd: r(s.price), kvarh: r(s.kvarh), cos_fi: r(s.cos, 3),
        izbegljivo_rsd: rsd(s.excess), prekomerna_reaktivna_rsd: rsd(s.reactive), prekomerna_snaga_rsd: rsd(s.overPower), odobrena_snaga_kw: s.approved, najveca_izmerena_snaga_kw: s.peak, racuna: s.months
      })),
      period: { od: a.months[0]?.ym, do: a.months[a.months.length - 1]?.ym, meseci_bez_racuna: a.months.filter((m: any) => m.missing).map((m: any) => m.ym) },
      zbir: {
        kwh: r(a.totals.kwh), kwh_nt: r(a.totals.nt), ukupno_rsd: rsd(a.totals.ukupno), dana: a.totals.days, kwh_po_danu: r(a.totals.perDay, 1), cena_kwh_rsd: r(a.totals.price),
        izbegljivo_rsd: rsd(a.totals.avoidable), izbegljivo_reaktivna_rsd: rsd(a.totals.reactive), izbegljivo_snaga_rsd: rsd(a.totals.overPower), ...parts(a.totals.parts),
        poslednji_mesec_kwh_po_danu: a.totals.lastPerDay ? { od: a.totals.lastPerDay.from, do: a.totals.lastPerDay.to, promena: r(a.totals.lastPerDay.change, 3) } : null
      },
      po_mesecima: a.months.filter((m: any) => !m.missing).map((m: any) => ({ mesec: m.ym, dana: m.days, kwh_vt: r(m.vt), kwh_nt: r(m.nt), ukupno_rsd: rsd(m.ukupno), ...parts(m.parts) })),
      nalazi: a.findings.map((f: any) => ({ nivo: f.level === 'bad' ? 'ozbiljno' : f.level === 'warn' ? 'upozorenje' : 'informacija', naslov: f.title, tekst: f.text, iznos_rsd: rsd(f.amount) })),
      promene: a.changes.map((c: any) => ({
        od: c.from, do: c.to, iznos_pre_rsd: rsd(c.start), iznos_posle_rsd: rsd(c.end), razlika_rsd: rsd(c.end - c.start),
        po_uzroku: c.causes.map((x: any) => ({ uzrok: x.label, rsd: rsd(x.value) })), po_mestu: c.sites.map((x: any) => ({ mesto: x.label, rsd: rsd(x.value) }))
      })),
      ustede: {
        meseci: a.scenario.months, prekomerna_reaktivna_rsd: rsd(a.scenario.reactive), prekomerna_snaga_rsd: rsd(a.scenario.overPower),
        sva_potrosnja_vt_u_nt_rsd: rsd(a.scenario.shiftAll),
        snaga: a.scenario.power.map((p: any) => ({ mesto: p.name, odobrena_kw: p.approved, najveca_izmerena_kw: p.peak, rsd_po_kw_za_period: rsd(p.perKw) })),
        mesta_bez_potrosnje: a.scenario.idle.map((x: any) => ({ mesto: x.name, iznos_bez_pdv_rsd: rsd(x.amount) }))
      },
      napomena: 'U delovima iznosa (zbir, po_mesecima) reaktivna_rsd sadrži i prekomernu reaktivnu energiju i prekomernu snagu, bez akcize. Izbegljiv trošak i uštede su bez PDV-a, sa akcizom. Ušteda pomeranjem u NT je gornja granica (sva VT potrošnja u NT); stvarna je srazmerna delu koji može da se pomeri.'
    };
  }
});

/* ---------- SCADA: mašine ---------- */
tools.push({
  anyOf: MACHINES, label: 'Čitam spisak mašina',
  def: {
    name: 'scada_masine',
    description: 'Mašine sa SCADA brojilima (PowerStudio): naziv, pogon, linija, radni centar u NAV-u (RC šifra i naziv), EPS brojilo i merno mesto kome pripadaju, poznat kvar brojila, da li je raspored potvrđen, napomena, prvi i poslednji zapis. Zapisi su na 15 minuta.',
    inputSchema: {
      type: 'object',
      properties: {
        mesto: { type: 'string', description: 'Merno mesto ili brojilo (npr. Trafostanica pogon 1)' },
        tekst: { type: 'string', description: 'Reči iz naziva mašine ili pogona' },
        i_neaktivne: { type: 'boolean', description: 'Uključi i mašine isključene iz praćenja' }
      },
      additionalProperties: false
    }
  },
  async run(input) {
    initScadaDb();
    const meter = resolveMeter(input.mesto), ws = words(input.tekst);
    const siteOf = (m: string | null) => (m ? (getDb().prepare('SELECT s.name FROM eps_meters em JOIN eps_sites s ON s.site_no = em.site_no WHERE em.meter_no = ? ORDER BY em.valid_to IS NULL DESC LIMIT 1').get(m) as { name: string } | undefined)?.name ?? null : null);
    const range = new Map((getDb().prepare('SELECT device, MIN(ts) AS a, MAX(ts) AS b FROM scada_records GROUP BY device').all() as { device: string; a: number; b: number }[]).map(x => [x.device, x]));
    const masine = listDevices().filter(d => (input.i_neaktivne || d.active) && (!meter || d.meter_no === meter) && (!ws.length || hasWords(`${d.label} ${d.name} ${d.plant} ${d.line} ${d.work_center} ${d.work_center_name}`, ws))).map(d => ({
      masina: d.label, pogon: d.plant, linija: d.line || null, radni_centar: d.work_center || null, naziv_radnog_centra: d.work_center_name || null, radni_centar_nepotvrdjen: !!d.wc_unconfirmed, brojilo_salje_i_kad_masina_stoji: !!d.continuous, kvar_brojila: d.fault || null, brojilo: d.meter_no, merno_mesto: siteOf(d.meter_no), raspored_nepotvrdjen: !!d.unconfirmed,
      aktivna: !!d.active, u_scada_spisku: !!d.in_source, napomena: d.note || null, prvi_zapis: localTime(range.get(d.name)?.a), poslednji_zapis: localTime(range.get(d.name)?.b)
    }));
    return { masine, ukupno: masine.length };
  }
});

/* ---------- SCADA: potrošnja mašina ---------- */
tools.push({
  anyOf: MACHINES, label: 'Računam potrošnju mašina',
  def: {
    name: 'scada_potrosnja',
    description: 'Potrošnja mašina iz SCADA zapisa (15 min) za period (najviše 400 dana; bez perioda poslednjih 30 dana). prikaz: masine (po mašini: kWh, udeo, sati rada, prosečna snaga u radu, vršna snaga i kada, cos φ, potrošnja noću 22-06 i vikendom, kWh tokom prekida zapisa), po_danu (kWh po danu; kolona po mašini ako je izabrano do 10 mašina), po_satu (prosečni kWh po satu radnim danom i vikendom), po_pogonu, brojila (zbirna istovremena snaga mašina po brojilu prema odobrenoj, glavne mašine u vrhu). Vraća i nalaze i status podataka. Mašina koju mere dva brojila (linija) ima zbir u „linije“; njeni delovi su i u „masine“, pa se ta dva spiska ne sabiraju. bez_zapisa: kvar = potrošnja nedostaje, ne znači da mašina nije radila.',
    inputSchema: {
      type: 'object',
      properties: {
        od: { type: 'string', description: 'Od dana GGGG-MM-DD (ili mesec GGGG-MM)' }, do: { type: 'string', description: 'Do dana GGGG-MM-DD (ili mesec GGGG-MM)' },
        mesto: { type: 'string', description: 'Merno mesto ili brojilo (npr. Trafostanica pogon 5)' },
        masina: { type: 'string', description: 'Reči iz naziva mašine ili pogona; više mašina odvoji zarezom' },
        prikaz: { type: 'string', enum: ['masine', 'po_danu', 'po_satu', 'po_pogonu', 'brojila'], description: 'Podrazumevano masine' }
      },
      additionalProperties: false
    }
  },
  async run(input) {
    initScadaDb();
    const meter = resolveMeter(input.mesto);
    const u: any = scadaGuard(() => machineUsage({ from: dayOf(input.od, false, 'od'), to: dayOf(input.do, true, 'do'), meter }));
    const base = { period: { od: u.from, do: u.to, dana: u.days.length }, podaci_od: u.options.first, podaci_do: u.options.last };
    if (u.empty) return { masine: [], ...base, poruka: 'Nema mašina za izabrano brojilo.' };
    const groups = String(input.masina ?? '').split(',').map(words).filter(w => w.length);
    // tačan naziv ima prednost: „laser 1“ je Laser 1, ne i Laser presa 1
    const pick = (ws: string[]) => { const exact = u.devices.filter((d: any) => normSearchText(d.label) === ws.join(' ')); return exact.length ? exact : u.devices.filter((d: any) => hasWords(`${d.label} ${d.name} ${d.plant} ${d.line}`, ws)); };
    const devs: any[] = groups.length ? u.devices.filter((d: any) => groups.some(ws => pick(ws).includes(d))) : u.devices;
    if (!devs.length) throw new ToolInputError(`Nema mašine „${String(input.masina).slice(0, 40)}“. Mašine: ${u.devices.map((d: any) => d.label).join(', ')}.`);
    const total = devs.reduce((a, d) => a + d.kwh, 0);
    const common = { ...base, ukupno_kwh: r(total), kwh_po_danu: u.totals.coveredDays ? r(total / u.totals.coveredDays, 1) : null, nalazi: u.findings.map((f: any) => ({ naslov: f.title, tekst: f.text })) };
    const prikaz = input.prikaz || 'masine';
    if (prikaz === 'po_danu') {
      const wide = devs.length <= 10;
      const po_danu = u.days.map((day: string, i: number) => {
        const row: Record<string, unknown> = { dan: day, ukupno_kwh: r(devs.reduce((a, d) => a + d.byDay[i], 0), 1) };
        if (wide) for (const d of devs) row[d.label] = r(d.byDay[i], 1);
        return row;
      });
      return { po_danu, ...common, ...(wide ? {} : { napomena: 'Više od 10 mašina: po danu se vraća samo zbir.' }) };
    }
    if (prikaz === 'po_satu') {
      const po_satu = Array.from({ length: 24 }, (_, h) => ({ sat: `${String(h).padStart(2, '0')}-${String(h + 1).padStart(2, '0')}`, radni_dan_kwh: r(devs.reduce((a, d) => a + d.hours.work[h], 0), 2), vikend_kwh: r(devs.reduce((a, d) => a + d.hours.weekend[h], 0), 2) }));
      return { po_satu, ...common, radnih_dana: u.totals.workDays, vikend_dana: u.totals.weekendDays, napomena: 'Prosečni kWh u tom satu po jednom radnom danu, odnosno danu vikenda.' };
    }
    if (prikaz === 'po_pogonu') {
      const map = new Map<string, any[]>();
      for (const d of devs) { if (!map.has(d.plant)) map.set(d.plant, []); map.get(d.plant)!.push(d); }
      const po_pogonu = [...map.entries()].map(([p, list]) => ({ pogon: p, masina: list.length, kwh: r(list.reduce((a, d) => a + d.kwh, 0)), udeo: total ? r(list.reduce((a, d) => a + d.kwh, 0) / total, 3) : null, kwh_noc_vikend: r(list.reduce((a, d) => a + d.offKwh, 0)) })).sort((a, b) => (b.kwh || 0) - (a.kwh || 0));
      return { po_pogonu, ...common };
    }
    if (prikaz === 'brojila') {
      const brojila = u.meters.map((m: any) => ({ brojilo: m.meter, mesto: m.name, odobrena_snaga_kw: m.approvedKw, vrsna_snaga_masina_kw: r(m.peakKw, 1), vrsna_u: localTime(m.peakAt), udeo_odobrene: m.approvedKw && m.peakKw ? r(m.peakKw / m.approvedKw, 3) : null, kwh_masina: r(m.kwh), masine_u_vrhu: m.peakParts.map((x: any) => `${x.label} ${r(x.kw, 1)} kW`).join(', ') }));
      return { brojila, ...common, napomena: 'Vršna snaga je zbir prosečnih snaga mašina u istoj četvrt sata; ostali potrošači na brojilu nisu uračunati.' };
    }
    const masine = devs.map(d => ({
      masina: d.label, pogon: d.plant, linija: d.line || null, radni_centar: d.workCenter || null, brojilo: d.meter, bez_zapisa: d.silence, kwh: r(d.kwh), udeo: total ? r(d.kwh / total, 3) : null, sati_rada: r(d.runHours, 1), prosecna_snaga_u_radu_kw: r(d.avgRunKw, 1),
      vrsna_snaga_kw: r(d.peakKw, 1), vrsna_u: localTime(d.peakAt), cos_fi: r(d.cos, 3), kwh_noc_vikend: r(d.offKwh), udeo_noc_vikend: r(d.offShare, 3), kwh_tokom_prekida_u_zbiru: r(d.lateKwh, 1), kwh_prekid_preko_granice_nije_u_zbiru: r(d.gapKwh, 1),
      dana_sa_podacima: d.daysWithData, raspored_nepotvrdjen: d.unconfirmed, od_toga_procenjeno_kwh: r(d.estKwh), poslednji_zapis: localTime(d.lastTs)
    }));
    const linije = (u.lines || []).filter((l: any) => l.parts.every((n: string) => devs.some(d => d.name === n))).map((l: any) => ({
      linija: l.label, delovi: l.parts.map((n: string) => devs.find(d => d.name === n).label).join(' + '), radni_centar: l.workCenter || null, kwh: r(l.kwh), udeo: total ? r(l.kwh / total, 3) : null,
      sati_rada: r(l.runHours, 1), prosecna_snaga_u_radu_kw: r(l.avgRunKw, 1), vrsna_snaga_kw: r(l.peakKw, 1), vrsna_u: localTime(l.peakAt), cos_fi: r(l.cos, 3), kwh_noc_vikend: r(l.offKwh)
    }));
    return { masine, ...(linije.length ? { linije } : {}), ...common };
  }
});

/* ---------- SCADA: mašine i računi ---------- */
tools.push({
  anyOf: ['eps.masine_racuni'], label: 'Poredim mašine i račune',
  def: {
    name: 'scada_masine_i_racuni',
    description: 'Poređenje računa i mašina za mesece obračuna sa SCADA podacima: po brojilu kWh sa računa, kWh mašina, ostalo (rasveta, kompresori, kancelarije i drugo što nema SCADA brojilo), udeo mašina, cena kWh bez PDV-a sa akcizom, iznos bez PDV-a, odobrena i ostvarena snaga sa računa i vršna snaga mašina, kvarh računa i mašina; prikaz masine = trošak svake mašine u dinarima po mesecu. Mesec obračuna = period sa računa.',
    inputSchema: {
      type: 'object',
      properties: {
        od: { type: 'string', description: 'Od meseca GGGG-MM' }, do: { type: 'string', description: 'Do meseca GGGG-MM' },
        mesto: { type: 'string', description: 'Merno mesto ili brojilo' },
        prikaz: { type: 'string', enum: ['brojila', 'masine'], description: 'Podrazumevano brojila' }
      },
      additionalProperties: false
    }
  },
  async run(input) {
    initScadaDb();
    const meter = resolveMeter(input.mesto), from = monthOf(input.od, 'od'), to = monthOf(input.do, 'do');
    const v: any = machinesVsInvoices();
    const months = v.months.filter((m: any) => (!from || m.ym >= from) && (!to || m.ym <= to));
    const note = 'Mesec čiji period počinje pre prvog SCADA zapisa ili ima manje dana sa podacima od dana obračuna nije potpun: kWh mašina je tada manji od stvarnog (vidi dana_sa_scada).';
    if (input.prikaz === 'masine') {
      const masine = months.flatMap((m: any) => m.meters.filter((x: any) => !meter || x.meter === meter).flatMap((x: any) => x.machines.map((d: any) => ({
        mesec: m.ym, mesto: x.name, masina: d.label, kwh: r(d.kwh), trosak_bez_pdv_rsd: r(d.cost), udeo_u_brojilu: x.invoiceKwh ? r(d.kwh / x.invoiceKwh, 3) : null, raspored_nepotvrdjen: d.unconfirmed, potrosnja_procenjena: d.estimated, dana_obracuna: m.days, dana_sa_scada: m.coveredDays
      }))));
      return { masine, napomena: note };
    }
    const brojila = months.flatMap((m: any) => m.meters.filter((x: any) => !meter || x.meter === meter).map((x: any) => ({
      mesec: m.ym, period_od: m.from, period_do: m.to, dana_obracuna: m.days, dana_sa_scada: m.coveredDays, mesto: x.name, brojilo: x.meter,
      kwh_racun: r(x.invoiceKwh), kwh_masine: r(x.machinesKwh), kwh_ostalo: r(x.otherKwh), udeo_masina: x.invoiceKwh ? r(x.machinesKwh / x.invoiceKwh, 3) : null,
      cena_kwh_bez_pdv_rsd: r(x.price), iznos_bez_pdv_rsd: r(x.invoiceNet), odobrena_snaga_kw: x.approvedKw, ostvarena_snaga_kw: x.achievedKw,
      vrsna_snaga_masina_kw: r(x.machinesPeakKw, 1), vrsna_masina_u: localTime(x.machinesPeakAt), kvarh_racun: r(x.invoiceKvarh), kvarh_prekomerna: r(x.invoiceKvarhExcess), kvarh_masine: r(x.machinesIe),
      ...(x.unplaced.length ? { nije_u_zbiru: x.unplaced.map((l: any) => `${l.label} ${r(l.kwh)} kWh: prekid zapisa ${localTime(l.from)} – ${localTime(l.to)} prelazi granicu obračuna`).join('; ') } : {})
    })));
    return { brojila, napomena: note, scada_podaci_od: v.status?.data?.first ?? null };
  }
});

/* ---------- SCADA: uživo ---------- */
tools.push({
  anyOf: ['eps.masine_uzivo'], label: 'Čitam mašine uživo',
  def: {
    name: 'scada_uzivo',
    description: 'Trenutno stanje mašina iz SCADA (uživo): radi, miruje, ugašena ili bez veze, ne javlja (kvar brojila ili veze), zastarelo ili nepoznato; trenutna snaga kW, faktor snage, vreme očitavanja, najveća snaga u poslednjih 30 dana i potrošnja danas. Koristi samo za pitanja o tome šta sada radi.',
    inputSchema: { type: 'object', properties: { mesto: { type: 'string', description: 'Merno mesto ili brojilo' }, masina: { type: 'string', description: 'Reči iz naziva mašine' } }, additionalProperties: false }
  },
  async run(input) {
    initScadaDb();
    const meter = resolveMeter(input.mesto), ws = words(input.masina);
    const l: any = await machinesLive();
    const STATES: Record<string, string> = { radi: 'radi', miruje: 'miruje', ugasena: 'ugašena ili bez veze', ne_javlja: 'ne javlja', zastarelo: 'očitavanje starije od 10 min', nepoznato: 'nepoznato' };
    const masine = l.devices.filter((d: any) => (!meter || d.meter === meter) && (!ws.length || hasWords(`${d.label} ${d.name} ${d.plant}`, ws))).map((d: any) => ({
      masina: d.label, pogon: d.plant, brojilo: d.meter, stanje: STATES[d.state] || d.state, kvar_brojila: d.state === 'ne_javlja' ? d.fault || null : null, snaga_kw: r(d.kw, 1), faktor_snage: r(d.pf, 3), ocitano_u: localTime(d.readAt), max_30_dana_kw: r(d.max30, 1), danas_kwh: r(d.todayKwh, 1)
    }));
    return { masine, vreme: l.at ? localTime(Math.floor(l.at / 1000)) : null, ...(l.error ? { greska: `Veza sa SCADA trenutno ne radi (${l.error}). Stanje je nepoznato; potrošnja danas je iz poslednjih zapisa.` } : {}) };
  }
});

export const EPS_TOOLS = tools;
