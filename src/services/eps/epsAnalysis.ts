import { getDb } from '../../db/sqlite';
import { initEpsDb } from '../../db/epsDb';

/**
 * EPS POTROŠNJA → Analiza potrošnje. Sve se računa iz proknjiženih računa, bez AI-ja.
 * Iznosi su u parama. Uštede i izbegljivi troškovi su bez PDV-a, a sa akcizom (akciza se
 * obračunava na ceo iznos energije, distribucije i naknada).
 */
export interface AnalysisFilter { from?: string; to?: string; site?: string; realOnly?: boolean }

interface Item { quantity: number; price: number; amount: number }
interface Bill {
  ym: string; days: number; site: string; approved: number; achieved: number | null;
  vt: number; nt: number; kvarh: number; kvarhExcess: number; excise: number; items: Record<string, Item>;
  energija: number; distribucija: number; oie: number; efikasnost: number; akciza: number; pdv: number; taksa: number; ukupno: number;
}
const PARTS = ['energija', 'distribucija', 'reaktivna', 'naknade', 'akciza', 'pdv'] as const;
type Part = typeof PARTS[number];

export const COS_LIMIT = 0.95;          // ispod ovog faktora snage EPS naplaćuje prekomernu reaktivnu energiju
const POWER_RESERVE = 0.2;              // rezerva iznad najveće izmerene snage u nalazu o zakupljenoj snazi

const sum = <T>(list: T[], f: (x: T) => number) => list.reduce((a, x) => a + f(x), 0);
const kwh = (b: Bill) => b.vt + b.nt;
const amount = (b: Bill, kind: string) => b.items[kind]?.amount || 0;
const reactiveOf = (b: Bill) => amount(b, 'prekomerna_reaktivna');
const overPowerOf = (b: Bill) => amount(b, 'prekomerna_snaga');
/** Obe prekomerne stavke zajedno; na ekranu mora pisati da su obe unutra */
const excess = (b: Bill) => reactiveOf(b) + overPowerOf(b);
const withExcise = (b: Bill, para: number) => para * (1 + b.excise / 100);
const cosPhi = (active: number, reactive: number) => (active > 0 ? active / Math.hypot(active, reactive) : null);
const ymOf = (n: number) => `${Math.floor((n - 1) / 12)}-${String(((n - 1) % 12) + 1).padStart(2, '0')}`;
const ymNo = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5));
const nf = (v: number, d = 0) => v.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d });

/** Delovi iznosa; zbir je tačno jednak iznosu računa */
const parts = (b: Bill): Record<Part, number> => ({
  energija: b.energija, distribucija: b.distribucija - excess(b), reaktivna: excess(b),
  naknade: b.oie + b.efikasnost, akciza: b.akciza, pdv: b.pdv + b.taksa
});
const sumParts = (list: Bill[]) => Object.fromEntries(PARTS.map(p => [p, sum(list, b => parts(b)[p])])) as Record<Part, number>;

function loadBills(): { bills: Bill[]; months: { ym: string; simulated: boolean; days: number }[] } {
  const db = getDb();
  const invoices = db.prepare('SELECT id, year, month, simulated, period_from, period_to, stopa_akcize FROM eps_invoices ORDER BY year, month').all() as
    { id: number; year: number; month: number; simulated: number; period_from: string; period_to: string; stopa_akcize: number }[];
  const items = new Map<number, Record<string, Item>>();
  for (const i of db.prepare('SELECT bill_id, kind, quantity, price, amount FROM eps_bill_items').all() as (Item & { bill_id: number; kind: string })[]) {
    if (!items.has(i.bill_id)) items.set(i.bill_id, {});
    items.get(i.bill_id)![i.kind] = { quantity: i.quantity, price: i.price, amount: i.amount };
  }
  const inv = new Map(invoices.map(i => [i.id, {
    ym: `${i.year}-${String(i.month).padStart(2, '0')}`, simulated: !!i.simulated, excise: i.stopa_akcize,
    days: Math.round((Date.parse(i.period_to) - Date.parse(i.period_from)) / 86400000) + 1
  }]));
  const bills = (db.prepare('SELECT * FROM eps_bills').all() as Record<string, any>[]).map(b => {
    const i = inv.get(b.invoice_id)!;
    return { ...b, ym: i.ym, days: i.days, excise: i.excise, site: b.site_no, approved: b.approved_kw, achieved: b.achieved_kw, vt: b.kwh_vt, nt: b.kwh_nt, kvarhExcess: b.kvarh_excess, items: items.get(b.id) || {} } as unknown as Bill;
  });
  return { bills, months: [...inv.values()] };
}

/** Razlika dva uzastopna računa razložena po uzroku i po mernom mestu; oba zbira daju tačnu razliku */
function explainChange(prev: Bill[], cur: Bill[], names: Map<string, string>) {
  const causes: Record<string, number> = { kolicina: 0, cena: 0, distribucija: 0, reaktivna: 0, naknade: 0, porezi: 0 };
  const sites: { label: string; value: number }[] = [];
  for (const site of new Set([...prev, ...cur].map(b => b.site))) {
    const a = prev.find(b => b.site === site), b = cur.find(x => x.site === site);
    for (const kind of ['energija_vt', 'energija_nt']) {
      const p = a?.items[kind], c = b?.items[kind];
      const diff = (c?.amount || 0) - (p?.amount || 0);
      const byQuantity = p && c ? Math.round((c.quantity - p.quantity) * p.price * 100) : diff;
      causes.kolicina += byQuantity;
      causes.cena += diff - byQuantity;
    }
    const pa = a ? parts(a) : null, pb = b ? parts(b) : null;
    const d = (k: Part) => (pb?.[k] || 0) - (pa?.[k] || 0);
    causes.distribucija += d('distribucija'); causes.reaktivna += d('reaktivna'); causes.naknade += d('naknade'); causes.porezi += d('akciza') + d('pdv');
    sites.push({ label: names.get(site) || site, value: (b?.ukupno || 0) - (a?.ukupno || 0) });
  }
  const LABELS: Record<string, string> = { kolicina: 'Potrošeni kWh', cena: 'Cena energije i kurs', distribucija: 'Distribucija', reaktivna: 'Prekomerna reaktivna i snaga', naknade: 'Naknade', porezi: 'Akciza, PDV i taksa' };
  return {
    from: prev[0].ym, to: cur[0].ym, start: sum(prev, b => b.ukupno), end: sum(cur, b => b.ukupno),
    causes: Object.entries(causes).map(([k, value]) => ({ label: LABELS[k], value })),
    sites: sites.sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
  };
}

interface Finding { level: 'bad' | 'warn' | 'info'; icon: string; title: string; text: string; amount: number | null }

export function buildAnalysis(filter: AnalysisFilter = {}) {
  initEpsDb();
  const all = loadBills();
  const siteRows = getDb().prepare('SELECT site_no, name, grp FROM eps_sites ORDER BY site_no').all() as { site_no: string; name: string; grp: string }[];
  const names = new Map(siteRows.map(s => [s.site_no, s.name]));
  const available = all.months.map(m => ({ ym: m.ym, simulated: m.simulated }));
  // Boja mernog mesta zavisi od svih računa, a ne od filtera, da se ne menja pri filtriranju
  const excessSites = siteRows.map(s => s.site_no).filter(s => all.bills.some(b => b.site === s && reactiveOf(b) > 0));
  const options = { months: available, sites: siteRows.map(s => ({ id: s.site_no, name: s.name, group: s.grp })) };

  const inPeriod = all.months.filter(m => (!filter.from || m.ym >= filter.from) && (!filter.to || m.ym <= filter.to) && !(filter.realOnly && m.simulated));
  const periodSet = new Set(inPeriod.map(m => m.ym));
  const bills = all.bills.filter(b => periodSet.has(b.ym) && (!filter.site || b.site === filter.site));
  if (!bills.length) return { empty: true, options };

  const of = (ym: string) => bills.filter(b => b.ym === ym);
  const months: any[] = [];
  for (let n = ymNo(inPeriod[0].ym); n <= ymNo(inPeriod[inPeriod.length - 1].ym); n++) {
    const ym = ymOf(n), info = all.months.find(m => m.ym === ym), list = of(ym);
    if (!periodSet.has(ym)) { months.push({ ym, missing: true, hidden: !!info, simulated: false }); continue; }
    months.push({
      ym, missing: false, simulated: info!.simulated, days: info!.days, vt: sum(list, b => b.vt), nt: sum(list, b => b.nt), ukupno: sum(list, b => b.ukupno), parts: sumParts(list),
      excess: Object.fromEntries(excessSites.map(s => [s, Math.round(sum(list.filter(b => b.site === s), b => withExcise(b, reactiveOf(b))))]))
    });
  }

  const present = inPeriod.map(m => m.ym);
  const totalKwh = sum(bills, kwh), total = sum(bills, b => b.ukupno), days = sum(inPeriod, m => m.days);
  const reactive = Math.round(sum(bills, b => withExcise(b, reactiveOf(b)))), overPower = Math.round(sum(bills, b => withExcise(b, overPowerOf(b))));
  const avoidable = reactive + overPower;

  const sites = siteRows.filter(s => bills.some(b => b.site === s.site_no)).map(s => {
    const list = bills.filter(b => b.site === s.site_no);
    const k = sum(list, kwh), amountAll = sum(list, b => b.ukupno), last = list.reduce((a, b) => (b.ym > a.ym ? b : a));
    const measured = list.filter(b => b.achieved !== null);
    return {
      id: s.site_no, name: s.name, group: s.grp, kwh: k, nt: sum(list, b => b.nt), ukupno: amountAll, share: total ? amountAll / total : 0,
      price: k ? amountAll / 100 / k : null, kvarh: sum(list, b => b.kvarh), cos: sum(list, b => b.kvarh) ? cosPhi(k, sum(list, b => b.kvarh)) : null,
      excess: Math.round(sum(list, b => withExcise(b, excess(b)))), reactive: Math.round(sum(list, b => withExcise(b, reactiveOf(b)))), overPower: Math.round(sum(list, b => withExcise(b, overPowerOf(b)))),
      approved: last.approved, peak: measured.length ? Math.max(...measured.map(b => b.achieved!)) : null,
      powerPrice: last.items.odobrena_snaga?.price || 0, perKw: sum(list, b => withExcise(b, (b.items.odobrena_snaga?.price || 0) * 100)),
      overPrice: last.items.prekomerna_snaga?.price || null, months: list.length,
      netto: sum(list, b => b.ukupno - b.pdv),
      cells: months.map(m => {
        const b = list.find(x => x.ym === m.ym);
        return b ? { perDay: kwh(b) / b.days, cos: b.kvarh ? cosPhi(kwh(b), b.kvarh) : null, price: kwh(b) ? b.ukupno / 100 / kwh(b) : null, power: b.achieved !== null && b.approved ? b.achieved / b.approved : null } : null;
      })
    };
  });

  const changes = present.slice(1).map((ym, i) => [present[i], ym]).filter(([a, b]) => ymNo(b) - ymNo(a) === 1).map(([a, b]) => explainChange(of(a), of(b), names));

  // Ulazi za „šta ako“: ekran samo množi ove iznose položajem klizača
  const shiftAll = Math.round(sum(bills, b => {
    const p = (k: string) => b.items[k]?.price || 0;
    return withExcise(b, b.vt * (p('energija_vt') - p('energija_nt') + p('visa_tarifa') - p('niza_tarifa')) * 100);
  }));
  const scenario = {
    months: present.length, reactive, overPower, shiftAll,
    power: sites.filter(s => s.peak && s.peak > 0).map(s => ({ name: s.name, approved: s.approved, peak: s.peak!, perKw: s.perKw })),
    idle: sites.filter(s => s.kwh === 0).map(s => ({ name: s.name, amount: s.netto }))
  };

  return {
    empty: false, options, months, excessSites: excessSites.map(id => ({ id, name: names.get(id) })), sites, changes, scenario,
    totals: {
      kwh: totalKwh, nt: sum(bills, b => b.nt), ukupno: total, days, perDay: totalKwh / days, price: totalKwh ? total / 100 / totalKwh : null, avoidable, reactive, overPower, parts: sumParts(bills),
      lastPerDay: lastVsPrev(months)
    },
    findings: findings(sites, months, scenario)
  };
}

function lastVsPrev(months: any[]) {
  const [a, b] = months.slice(-2);
  if (!b || a.missing || b.missing) return null;
  const pa = (a.vt + a.nt) / a.days, pb = (b.vt + b.nt) / b.days;
  return pa ? { from: a.ym, to: b.ym, change: pb / pa - 1 } : null;
}

function findings(sites: any[], months: any[], scenario: any): Finding[] {
  const out: Finding[] = [];

  const reactive = sites.filter(s => s.reactive > 0).sort((a, b) => b.reactive - a.reactive);
  if (reactive.length) {
    const all = sum(reactive, s => s.reactive), top = reactive[0];
    out.push({
      level: 'bad', icon: 'activity', amount: all, title: 'Plaća se prekomerna reaktivna energija',
      text: `${reactive.length > 1 ? `Najviše na mestu ${top.name}: ${nf(top.reactive / all * 100)} % iznosa. ` : ''}Faktor snage je tamo ${nf(top.cos, 2)}, a naplata počinje ispod ${nf(COS_LIMIT, 2)}. Neka električar proveri kompenzaciju (kondenzatorske baterije): da li postoji, radi i da li je dobro podešena.`
    });
  }
  for (const s of sites.filter(x => x.kwh === 0 && x.netto > 0)) {
    out.push({ level: 'bad', icon: 'plug-zap', amount: s.netto, title: `${s.name}: račun bez potrošnje`, text: `Nijedan kWh nije potrošen, a plaća se zakupljena snaga od ${nf(s.approved)} kW i ostali stalni troškovi. Proveriti da li merno mesto može da se odjavi.` });
  }
  const oversized = scenario.power.map((p: any) => ({ ...p, saving: Math.max(0, p.approved - p.peak * (1 + POWER_RESERVE)) * p.perKw })).filter((p: any) => p.peak / p.approved < 0.7 && p.saving > 0).sort((a: any, b: any) => b.saving - a.saving);
  if (oversized.length) {
    out.push({
      level: 'warn', icon: 'gauge', amount: Math.round(sum(oversized, (p: any) => p.saving)), title: 'Zakupljena je veća snaga nego što se koristi',
      text: `${oversized.map((p: any) => `${p.name}: najviše ${nf(p.peak)} od ${nf(p.approved)} kW`).join('; ')}. Iznos važi ako se snaga smanji na najveću izmerenu uz ${nf(POWER_RESERVE * 100)} % rezerve. Pre zahteva proveriti zimske mesece i uslove distributera.`
    });
  }
  for (const s of sites.filter(x => x.peak && x.approved && x.peak / x.approved >= 0.9)) {
    const over = s.peak > s.approved;
    out.push({ level: over ? 'bad' : 'warn', icon: 'triangle-alert', amount: over && s.overPower ? s.overPower : null, title: `${s.name}: ${over ? 'odobrena snaga je prekoračena' : 'snaga je blizu granice'}`, text: `Najveća izmerena snaga je ${nf(s.peak, 1)} od odobrenih ${nf(s.approved)} kW (${nf(s.peak / s.approved * 100)} %).${s.overPrice && s.powerPrice ? ` Svaki kW preko granice košta ${nf(s.overPrice / s.powerPrice)} puta više.` : ''}` });
  }
  const last = months.length - 1;
  if (last >= 1) {
    const jumps = sites.map(s => {
      const cur = s.cells[last]?.perDay, before = s.cells.slice(0, last).filter(Boolean).map((c: any) => c.perDay);
      const avg = before.length ? sum(before as number[], x => x) / before.length : 0;
      return { name: s.name, cur, avg, change: avg ? cur / avg - 1 : 0 };
    }).filter(j => j.cur !== undefined && Math.abs(j.change) >= 0.3 && Math.max(j.avg, j.cur) >= 50).sort((a, b) => Math.abs(b.cur - b.avg) - Math.abs(a.cur - a.avg)).slice(0, 2);
    for (const j of jumps) out.push({ level: 'info', icon: j.change > 0 ? 'trending-up' : 'trending-down', amount: null, title: `${j.name}: potrošnja je ${j.change > 0 ? 'porasla' : 'pala'} ${nf(Math.abs(j.change) * 100)} %`, text: `U poslednjem mesecu ${nf(j.cur)} kWh na dan, a prosek ranijih meseci u periodu je ${nf(j.avg)}.` });
  }
  const priced = sites.filter(s => s.kwh >= 1000 && s.price).sort((a, b) => b.price - a.price);
  if (priced.length > 1 && priced[0].price / priced[priced.length - 1].price >= 1.1) {
    const a = priced[0], b = priced[priced.length - 1];
    out.push({ level: 'info', icon: 'scale', amount: null, title: `Najskuplji kWh je na mestu ${a.name}`, text: `Sa svim troškovima ${nf(a.price, 2)} RSD po kWh, a najjeftiniji je ${b.name} sa ${nf(b.price, 2)}. Razlika je ${nf((a.price / b.price - 1) * 100)} %.` });
  }
  return out;
}
