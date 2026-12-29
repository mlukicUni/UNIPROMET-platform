import { getDb } from '../../db/sqlite';
import { initScadaDb, listDevices, localDayStart, localParts, ScadaDevice } from '../../db/scadaDb';
import { initEpsDb } from '../../db/epsDb';
import { fromScadaTime } from './scadaClient';
import { liveValues, syncStatus } from './scadaSync';

/**
 * ==========================================================================
 * SCADA: računice za ekrane „Potrošnja mašina“, „Mašine i računi“ i „Mašine uživo“
 * Sve iz zapisa na 15 min (scada_records); dan i sat su lokalni (Europe/Belgrade).
 * Potrošnja je zbir AE. Posle prekida prvi zapis nosi svu energiju izbrojanu tokom prekida (lateEnergy): ona se
 * ne pripisuje danu i satu tog zapisa, a u zbir ulazi samo kad je ceo prekid u traženom periodu.
 * Potrošnja, snaga i reaktivna se čitaju iz pogleda scada_records_used, u kome su pogrešno povezani merači zamenjeni procenom.
 * Prekidi (lateEnergy) i poslednji zapisi se čitaju iz izvornih zapisa.
 * ==========================================================================
 */

export class ScadaInputError extends Error { status = 400; }

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const OFF_NIGHT = (slot: number) => slot < 24 || slot >= 88; // 22:00–06:00
const isWeekend = (day: string) => { const d = new Date(day + 'T12:00:00Z').getUTCDay(); return d === 0 || d === 6; };

function dayList(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(from + 'T12:00:00Z'); t <= Date.parse(to + 'T12:00:00Z') && out.length < 400; t += 86400000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** Brojila sa mašinama i podaci o njima sa poslednjeg računa */
function meterInfo(): Map<string, { meter: string; site: string | null; name: string; approvedKw: number | null }> {
  initEpsDb();
  const out = new Map<string, { meter: string; site: string | null; name: string; approvedKw: number | null }>();
  const meters = [...new Set(listDevices().map(d => d.meter_no).filter(Boolean))] as string[];
  for (const m of meters) {
    const s = getDb().prepare(`SELECT s.site_no, s.name, (SELECT b.approved_kw FROM eps_bills b JOIN eps_invoices i ON i.id = b.invoice_id WHERE b.site_no = s.site_no ORDER BY i.year DESC, i.month DESC LIMIT 1) AS approved
                               FROM eps_meters em JOIN eps_sites s ON s.site_no = em.site_no WHERE em.meter_no = ? ORDER BY em.valid_to IS NULL DESC LIMIT 1`).get(m) as { site_no: string; name: string; approved: number | null } | undefined;
    out.set(m, { meter: m, site: s?.site_no ?? null, name: s?.name ?? `Brojilo ${m}`, approvedKw: s?.approved ?? null });
  }
  return out;
}

const devMeta = (d: ScadaDevice) => ({ name: d.name, label: d.label, plant: d.plant, line: d.line, meter: d.meter_no, unconfirmed: !!d.unconfirmed, note: d.note, inSource: !!d.in_source, workCenter: d.work_center, workCenterName: d.work_center_name, workCenterUnconfirmed: !!d.wc_unconfirmed, continuous: !!d.continuous, fault: d.fault });

/* ---------- Brojila bez zapisa ---------- */
/**
 * kvar   = poznat kvar brojila, potrošnja nedostaje
 * prekid = brojilo koje inače šalje i kad mašina stoji je stalo
 * dugo   = brojilo koje se gasi sa mašinom nema zapise duže od 7 dana
 */
export type Silence = 'kvar' | 'prekid' | 'dugo' | null;
const SILENT_CONTINUOUS_H = 3, SILENT_SWITCHED_H = 7 * 24, SILENT_FAULT_H = 72;
/** ref: do kog trenutka se zapisi uopšte očekuju (kraj perioda ili poslednji zapis bilo koje mašine) */
function silence(d: ScadaDevice, lastTs: number | null, ref: number): Silence {
  const hours = lastTs === null ? Infinity : (ref - lastTs) / 3600;
  if (d.fault && hours > SILENT_FAULT_H) return 'kvar';
  if (d.continuous) return hours > SILENT_CONTINUOUS_H ? 'prekid' : null;
  return hours > SILENT_SWITCHED_H ? 'dugo' : null;
}
/** Kraj lokalnog dana ili poslednji zapis u bazi, šta je ranije */
const dataEnd = (day: string, newest: number) => Math.min(newest, localDayStart(new Date(Date.parse(day + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10)));

interface Rec { device: string; ts: number; day: string; slot: number; ae: number | null; aeb: number | null; aee: number | null; api: number | null; mdi: number | null; ie: number | null; ce: number | null; est: number }

/** Snaga preko 1.000 kW po mašini je greška brojila, ne podatak */
const saneKw = (v: number | null | undefined) => (v !== null && v !== undefined && Math.abs(v) < 1000 ? v : null);

/* ---------- Energija izbrojana tokom prekida zapisa ---------- */
interface Late { device: string; ts: number; from: number; fromDay: string; toDay: string; kwh: number }
let lateCache: { at: number; list: Late[] } | null = null;

/**
 * Brojilo broji i dok ne šalje zapise, pa prvi zapis posle prekida nosi razliku stanja za ceo prekid (npr. 2.385 kWh u jednoj četvrti).
 * Takav zapis se prepoznaje po tome što je veći od najviše što ta mašina može da potroši za 15 minuta.
 * Ako je stanje brojila pre toga palo pa se vratilo (Bugarska, 4–11.8.2026), pad se oduzima: ta energija je već jednom izbrojana.
 */
export function lateEnergy(): Late[] {
  if (lateCache && Date.now() - lateCache.at < 60_000) return lateCache.list;
  const db = getDb();
  const max = new Map((db.prepare('SELECT device, MAX(api) AS kw FROM scada_records WHERE api < 1000 GROUP BY device').all() as { device: string; kw: number }[]).map(r => [r.device, r.kw]));
  const rows = db.prepare(`SELECT q.*, EXISTS (SELECT 1 FROM scada_corrections c WHERE c.device = q.device AND c.ts = q.ts) AS est FROM (SELECT device, ts, day, ae, aee, LAG(ts) OVER w AS pts, LAG(day) OVER w AS pday, LAG(aee) OVER w AS paee
                           FROM scada_records WINDOW w AS (PARTITION BY device ORDER BY ts)) q WHERE pts IS NOT NULL AND (ts - pts > 900 OR ae IS NULL) ORDER BY device, ts`)
    .all() as { device: string; ts: number; day: string; ae: number | null; aee: number | null; pts: number; pday: string; paee: number | null; est: number }[];
  const list: Late[] = [], dropped = new Map<string, number>();
  for (const r of rows) {
    if (r.aee === null || r.paee === null) continue;
    let jump = 0;
    if (r.ae === null) {
      if (r.aee < r.paee) { dropped.set(r.device, (dropped.get(r.device) || 0) + r.paee - r.aee); continue; }
      if (r.est && r.ts - r.pts <= 900) continue; // nema prekida, a procena već ima energiju te četvrti
      jump = r.aee - r.paee;
    } else if (r.ts - r.pts > 3600 && r.ae > (max.get(r.device) || 0) / 4 * 1.3 + 2) jump = r.ae;
    if (!jump) continue;
    const drop = dropped.get(r.device) || 0;
    if (drop && jump >= drop) { jump -= drop; dropped.delete(r.device); }
    list.push({ device: r.device, ts: r.ts, from: r.pts, fromDay: r.pday, toDay: r.day, kwh: jump });
  }
  lateCache = { at: Date.now(), list };
  return list;
}
/** Prekidi koji dodiruju period; inside = ceo prekid je u periodu, pa energija sigurno pripada njemu */
const lateIn = (from: string, to: string) => lateEnergy().filter(l => l.toDay >= from && l.fromDay <= to).map(l => ({ ...l, inside: l.fromDay >= from && l.toDay <= to }));

/* ============================== Potrošnja mašina ============================== */
export function machineUsage(q: { from?: string; to?: string; meter?: string }) {
  initScadaDb();
  const status = syncStatus();
  const today = localParts(Math.floor(Date.now() / 1000)).day;
  const to = q.to && DAY.test(q.to) ? q.to : today;
  const from = q.from && DAY.test(q.from) ? q.from : dayList(new Date(Date.parse(to + 'T12:00:00Z') - 29 * 86400000).toISOString().slice(0, 10), to)[0];
  if (from > to) throw new ScadaInputError('Početak perioda je posle kraja.');
  const days = dayList(from, to);
  if (days.length >= 400) throw new ScadaInputError('Period može biti najviše 400 dana.');
  const meters = meterInfo();
  const all = listDevices().filter(d => d.active);
  const devices = all.filter(d => !q.meter || d.meter_no === q.meter);
  const options = { meters: [...meters.values()].map(m => ({ meter: m.meter, name: m.name })), first: status.data.first, last: status.data.last };
  if (!devices.length) return { from, to, days, options, status, empty: true };

  const recs = getDb().prepare(`SELECT device, ts, day, slot, ae, aeb, aee, api, mdi, ie, ce, est FROM scada_records_used
                                WHERE day BETWEEN ? AND ? AND device IN (${devices.map(() => '?').join(',')}) ORDER BY device, ts`).all(from, to, ...devices.map(d => d.name)) as Rec[];
  const lastSeen = new Map((getDb().prepare('SELECT device, MAX(ts) AS t FROM scada_records GROUP BY device').all() as { device: string; t: number }[]).map(r => [r.device, r.t]));
  const ref = dataEnd(to, Math.max(0, ...lastSeen.values()));
  const dayIndex = new Map(days.map((d, i) => [d, i]));
  const workDays = days.filter(d => !isWeekend(d)).length, weekendDays = days.length - workDays;
  // Proseci se dele samo vremenom za koje zapisi postoje (današnji dan i prvi dan uvoza nisu celi)
  const seen = { work: Array(24).fill(0), weekend: Array(24).fill(0) };
  let seenSlots = 0;
  for (const s of getDb().prepare('SELECT DISTINCT ts, day, slot FROM scada_records WHERE day BETWEEN ? AND ?').all(from, to) as { ts: number; day: string; slot: number }[]) {
    seenSlots++; (isWeekend(s.day) ? seen.weekend : seen.work)[Math.floor(s.slot / 4)] += 0.25;
  }
  const coveredDays = seenSlots / 96;
  const late = lateIn(from, to), lateKeys = new Set(late.map(l => `${l.device}|${l.ts}`));

  const byDevice = new Map<string, Rec[]>();
  for (const r of recs) { if (!byDevice.has(r.device)) byDevice.set(r.device, []); byDevice.get(r.device)!.push(r); }

  // Istovremena snaga po brojilu: zbir prosečnih snaga mašina u istoj četvrt sata
  const meterSlots = new Map<string, Map<number, { kw: number; parts: [string, number][] }>>();

  // Linija: više brojila koja mere istu mašinu; sabiraju se u jedan red
  const lineCount = new Map<string, number>();
  for (const d of devices) if (d.line) lineCount.set(d.line, (lineCount.get(d.line) || 0) + 1);
  const lineSlots = new Map<string, Map<number, { kw: number; ae: number; run: boolean }>>();

  const rows = devices.map(d => {
    const slots = (lineCount.get(d.line) || 0) > 1 ? lineSlots.get(d.line) || lineSlots.set(d.line, new Map()).get(d.line)! : null;
    let outages = 0, outageHours = 0;
    const list = byDevice.get(d.name) || [];
    for (const r of list) { r.api = saneKw(r.api); r.mdi = saneKw(r.mdi); if (lateKeys.has(`${r.device}|${r.ts}`)) { r.ae = null; r.ie = null; r.ce = null; } }
    const maxApi = Math.max(0, ...list.map(r => r.api || 0));
    const runAt = Math.max(0.3, maxApi * 0.15); // radi: iznad 15 % sopstvenog maksimuma, a bar 0,3 kW
    let kwh = 0, ie = 0, ce = 0, apiKwh = 0, runSlots = 0, runKwh = 0, offKwh = 0, estKwh = 0, estTo: number | null = null, peak = 0, peakTs: number | null = null;
    const byDay = days.map(() => 0), seenDays = new Set<string>();
    const hourWork = Array(24).fill(0), hourWeekend = Array(24).fill(0);
    for (let i = 0; i < list.length; i++) {
      const r = list[i], ae = r.ae || 0;
      if (d.continuous && i && r.ts - list[i - 1].ts > SILENT_CONTINUOUS_H * 3600) { outages++; outageHours += (r.ts - list[i - 1].ts) / 3600 - 0.25; }
      if (slots) { const s = slots.get(r.ts) || { kw: 0, ae: 0, run: false }; s.kw += r.api || 0; s.ae += ae; s.run = s.run || (r.api || 0) >= runAt; slots.set(r.ts, s); }
      kwh += ae; ie += r.ie || 0; ce += r.ce || 0; if (r.ae !== null) apiKwh += (r.api || 0) / 4; seenDays.add(r.day);
      if (r.est) { estKwh += ae; estTo = r.ts; }
      byDay[dayIndex.get(r.day)!] += ae;
      (isWeekend(r.day) ? hourWeekend : hourWork)[Math.floor(r.slot / 4)] += ae;
      if (isWeekend(r.day) || OFF_NIGHT(r.slot)) offKwh += ae;
      if ((r.api || 0) >= runAt) { runSlots++; runKwh += ae; }
      const m = Math.max(r.mdi ?? 0, r.api ?? 0);
      if (m > peak) { peak = m; peakTs = r.ts; }
      if (d.meter_no && r.api !== null) {
        if (!meterSlots.has(d.meter_no)) meterSlots.set(d.meter_no, new Map());
        const ms = meterSlots.get(d.meter_no)!, cur = ms.get(r.ts) || { kw: 0, parts: [] };
        cur.kw += r.api; if (r.api > 0.05) cur.parts.push([d.label, r.api]);
        ms.set(r.ts, cur);
      }
    }
    const own = late.filter(l => l.device === d.name), lateKwh = own.filter(l => l.inside).reduce((a, l) => a + l.kwh, 0);
    const gapKwh = own.filter(l => !l.inside).reduce((a, l) => a + l.kwh, 0), gaps = own.length, timedKwh = kwh;
    return {
      ...devMeta(d), kwh: timedKwh + lateKwh, lateKwh, estKwh, estTo, share: 0, records: list.length, daysWithData: seenDays.size,
      runHours: runSlots / 4, avgRunKw: runSlots ? runKwh / (runSlots / 4) : null, peakKw: peak || null, peakAt: peakTs,
      cos: kwh > 0 ? kwh / Math.hypot(kwh, ie + ce) : null, ie, ce, capacitive: ce > ie, powerMismatch: timedKwh >= 50 && Math.abs(apiKwh - timedKwh) > timedKwh * 0.2, apiKwh,
      offKwh, offShare: timedKwh ? offKwh / timedKwh : 0, gaps, gapKwh, lastTs: lastSeen.get(d.name) ?? null, silence: silence(d, lastSeen.get(d.name) ?? null, ref), outages, outageHours,
      byDay, hours: { work: hourWork.map((v, h) => (seen.work[h] ? v / seen.work[h] : 0)), weekend: hourWeekend.map((v, h) => (seen.weekend[h] ? v / seen.weekend[h] : 0)) }
    };
  });
  const total = rows.reduce((a, r) => a + r.kwh, 0);
  rows.forEach(r => { r.share = total ? r.kwh / total : 0; });
  rows.sort((a, b) => b.kwh - a.kwh);

  // Zbir po liniji. Sati rada: bar jedan deo linije radi; najveća snaga: najveći zbir delova u istoj četvrt sata.
  const lines = [...lineSlots.entries()].map(([line, slots]) => {
    const parts = rows.filter(r => r.line === line), sum = (f: (r: typeof parts[number]) => number) => parts.reduce((a, r) => a + f(r), 0);
    let runSlots = 0, runKwh = 0, peak = 0, peakAt: number | null = null;
    for (const [ts, s] of slots) { if (s.run) { runSlots++; runKwh += s.ae; } if (s.kw > peak) { peak = s.kw; peakAt = ts; } }
    const kwh = sum(r => r.kwh), lateKwh = sum(r => r.lateKwh), estKwh = sum(r => r.estKwh), timed = kwh - lateKwh, ie = sum(r => r.ie), ce = sum(r => r.ce), offKwh = sum(r => r.offKwh);
    const same = <T>(f: (r: typeof parts[number]) => T) => (parts.every(r => f(r) === f(parts[0])) ? f(parts[0]) : null);
    return {
      line, label: line, parts: parts.map(r => r.name), plant: same(r => r.plant) || '', meter: same(r => r.meter), kwh, share: total ? kwh / total : 0, lateKwh, estKwh, estTo: Math.max(0, ...parts.map(r => r.estTo || 0)) || null, gapKwh: sum(r => r.gapKwh),
      runHours: runSlots / 4, avgRunKw: runSlots ? runKwh / (runSlots / 4) : null, peakKw: peak || null, peakAt, cos: timed > 0 ? timed / Math.hypot(timed, ie + ce) : null, capacitive: ce > ie,
      offKwh, offShare: timed ? offKwh / timed : 0, lastTs: Math.max(0, ...parts.map(r => r.lastTs || 0)) || null, silence: parts.map(r => r.silence).find(Boolean) ?? null,
      workCenter: same(r => r.workCenter) || '', workCenterName: same(r => r.workCenterName) || '', workCenterUnconfirmed: parts.some(r => r.workCenterUnconfirmed), unconfirmed: parts.some(r => r.unconfirmed),
      byDay: days.map((_, i) => sum(r => r.byDay[i]))
    };
  });
  const top = [...rows.filter(r => !lineSlots.has(r.line)), ...lines].sort((a, b) => b.kwh - a.kwh)[0];

  const meterRows = [...meterSlots.entries()].map(([meter, slots]) => {
    const info = meters.get(meter);
    let best = { ts: 0, kw: 0, parts: [] as [string, number][] };
    const dailyPeak = days.map(() => 0);
    for (const [ts, v] of slots) {
      if (v.kw > best.kw) best = { ts, ...v };
      const i = dayIndex.get(localParts(ts).day);
      if (i !== undefined && v.kw > dailyPeak[i]) dailyPeak[i] = v.kw;
    }
    return {
      meter, name: info?.name ?? meter, approvedKw: info?.approvedKw ?? null, peakKw: best.kw || null, peakAt: best.ts || null,
      peakParts: best.parts.sort((a, b) => b[1] - a[1]).slice(0, 5).map(([label, kw]) => ({ label, kw })),
      kwh: rows.filter(r => r.meter === meter).reduce((a, r) => a + r.kwh, 0), dailyPeak
    };
  });

  // Nalazi
  const findings: { level: 'bad' | 'warn' | 'info'; icon: string; title: string; text: string }[] = [];
  const fmt = (v: number, d = 0) => v.toLocaleString('de-DE', { maximumFractionDigits: d, minimumFractionDigits: d });
  const localDate = (ts: number) => new Date(ts * 1000).toLocaleString('sr-Latn-RS', { timeZone: 'Europe/Belgrade', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  if (top?.kwh) findings.push({ level: 'info', icon: 'trophy', title: `Najviše troši: ${top.label}`, text: `${fmt(top.kwh)} kWh, ${fmt(top.share * 100)} % potrošnje svih mašina u periodu.` });
  const off = rows.filter(r => r.kwh >= 50 && r.offShare >= 0.25).sort((a, b) => b.offKwh - a.offKwh);
  if (off.length) findings.push({ level: 'warn', icon: 'moon', title: 'Potrošnja noću i vikendom', text: off.slice(0, 4).map(r => `${r.label} ${fmt(r.offShare * 100)} % (${fmt(r.offKwh)} kWh)`).join(', ') + '. Proverite da li mašine rade u smenama ili ostaju uključene.' });
  const lowCos = rows.filter(r => r.kwh >= 100 && r.cos !== null && r.cos < 0.9 && !r.capacitive).sort((a, b) => (a.cos || 0) - (b.cos || 0));
  if (lowCos.length) findings.push({ level: 'warn', icon: 'activity', title: 'Nizak faktor snage', text: lowCos.slice(0, 4).map(r => `${r.label} ${fmt(r.cos!, 2)}`).join(', ') + '. Mašine sa niskim faktorom snage povećavaju reaktivnu energiju brojila.' });
  const silent = (s: Silence) => rows.filter(r => r.silence === s), since = (r: typeof rows[number]) => `${r.label} (${r.lastTs ? `poslednji zapis ${localDate(r.lastTs)}` : 'nema zapisa'})`;
  if (silent('kvar').length) findings.push({ level: 'bad', icon: 'unplug', title: 'Potrošnja nedostaje: kvar brojila', text: silent('kvar').map(r => `${since(r)}: ${r.fault}`).join('. ') + '. Potrošnja od tada nije u zbiru, pa nula ne znači da mašina nije radila.' });
  if (silent('prekid').length) findings.push({ level: 'warn', icon: 'unplug', title: 'Brojilo je prestalo da šalje zapise', text: silent('prekid').map(since).join(', ') + '. Ova brojila inače šalju zapise i kad mašina stoji, pa treba proveriti brojilo ili vezu.' });
  const broken = rows.filter(r => r.outages);
  if (broken.length) findings.push({ level: 'warn', icon: 'unlink', title: 'Brojilo povremeno gubi vezu', text: broken.map(r => `${r.label}: ${r.outages === 1 ? 'jedan prekid' : `prekida: ${r.outages}`}, ukupno ${fmt(r.outageHours)} h`).join(', ') + '. Ova brojila inače šalju zapise bez prestanka. Računaju se prekidi duži od 3 h.' });
  if (silent('dugo').length) findings.push({ level: 'info', icon: 'circle-off', title: 'Bez zapisa duže od 7 dana', text: silent('dugo').map(since).join(', ') + '. Ova brojila se verovatno gase sa mašinom, pa mašina najverovatnije nije radila.' });
  const est = rows.filter(r => r.estTo !== null);
  if (est.length) {
    const lateEst = est.filter(r => r.lateKwh + r.gapKwh >= 1);
    findings.push({ level: 'info', icon: 'calculator', title: 'Potrošnja je procenjena', text: `${est.map(r => `${r.label} ${fmt(r.estKwh)} kWh (do ${localDate(r.estTo!)})`).join(', ')}. Merači su do popravke 28.12.2026. bili pogrešno povezani, pa je potrošnja izračunata iz faze koja je merila ispravno.${lateEst.length ? ` Energija izbrojana tokom prekida zapisa nije ispravljena (${lateEst.map(r => r.label).join(', ')}).` : ''}` });
  }
  const labels = new Map(devices.map(d => [d.name, d.label]));
  const lateRows = late.filter(l => labels.has(l.device) && l.kwh >= 1).sort((a, b) => b.kwh - a.kwh).map(l => ({ label: labels.get(l.device)!, kwh: l.kwh, from: l.from, to: l.ts, inside: l.inside }));
  const lateText = (list: typeof lateRows) => list.slice(0, 6).map(l => `${l.label} ${fmt(l.kwh)} kWh (${localDate(l.from)} – ${localDate(l.to)})`).join(', ') + (list.length > 6 ? ` i još ${list.length - 6}` : '');
  const inside = lateRows.filter(l => l.inside), outside = lateRows.filter(l => !l.inside);
  if (inside.length) findings.push({ level: 'warn', icon: 'unlink', title: 'Potrošnja tokom prekida zapisa', text: `${lateText(inside)}. Brojilo je brojalo, ali nije slalo zapise, pa se ne zna kog dana i sata je potrošeno. U zbiru je, a na grafikonima po danu i satu nije.` });
  if (outside.length) findings.push({ level: 'warn', icon: 'unlink', title: 'Prekid prelazi granicu perioda', text: `${lateText(outside)}. Ne zna se koliki deo pripada izabranom periodu, pa ova energija nije u zbiru.` });
  for (const m of meterRows) if (m.approvedKw && m.peakKw) findings.push({ level: m.peakKw / m.approvedKw >= 0.7 ? 'warn' : 'info', icon: 'gauge', title: `${m.name}: mašine zajedno do ${fmt(m.peakKw)} kW`, text: `To je ${fmt(m.peakKw / m.approvedKw * 100)} % odobrene snage brojila (${fmt(m.approvedKw)} kW), ${localDate(m.peakAt!)}. Ostali potrošači na brojilu nisu uračunati.` });
  const mismatch = rows.filter(r => r.powerMismatch);
  if (mismatch.length) findings.push({ level: 'warn', icon: 'triangle-alert', title: 'Snaga i energija se ne slažu', text: mismatch.map(r => `${r.label}: po snazi ${fmt(r.apiKwh)} kWh, a brojilo je izbrojalo ${fmt(r.kwh - r.lateKwh)} kWh`).join(', ') + '. Snaga i sati rada ovih mašina nisu pouzdani dok se brojilo ne proveri.' });
  const unconf = devices.filter(d => d.unconfirmed);
  if (unconf.length) findings.push({ level: 'info', icon: 'circle-help', title: 'Raspored nije potvrđen', text: `${unconf.map(d => d.label).join(', ')}: brojilo kome pripadaju čeka potvrdu kolega.` });

  return {
    from, to, days, options, status, empty: false,
    totals: { kwh: total, perDay: coveredDays ? total / coveredDays : 0, coveredDays, timedKwh: rows.reduce((a, r) => a + r.kwh - r.lateKwh, 0), offKwh: rows.reduce((a, r) => a + r.offKwh, 0), gapKwh: rows.reduce((a, r) => a + r.gapKwh, 0), lateKwh: rows.reduce((a, r) => a + r.lateKwh, 0), workDays, weekendDays },
    devices: rows, lines, meters: meterRows, findings
  };
}

/* ============================== Mašine i računi ============================== */
const VARIABLE_KINDS = ['energija_vt', 'energija_nt', 'visa_tarifa', 'niza_tarifa', 'oie', 'efikasnost'];

export function machinesVsInvoices() {
  initScadaDb(); initEpsDb();
  const db = getDb();
  const status = syncStatus();
  const meters = meterInfo();
  const devices = listDevices().filter(d => d.active && d.meter_no);
  const range = status.data;
  if (!range.first || !devices.length) return { status, months: [] };
  const lastSeen = new Map((db.prepare('SELECT device, MAX(ts) AS t FROM scada_records GROUP BY device').all() as { device: string; t: number }[]).map(r => [r.device, r.t]));
  const newest = Math.max(0, ...lastSeen.values());
  const invoices = db.prepare('SELECT id, year, month, period_from, period_to, stopa_akcize FROM eps_invoices WHERE period_to >= ? ORDER BY year, month').all(range.first) as
    { id: number; year: number; month: number; period_from: string; period_to: string; stopa_akcize: number }[];
  const months = invoices.map(inv => {
    const days = dayList(inv.period_from, inv.period_to);
    const covered = (db.prepare('SELECT COUNT(*) AS n FROM (SELECT day FROM scada_records WHERE day BETWEEN ? AND ? GROUP BY day HAVING COUNT(DISTINCT ts) >= 92)').get(inv.period_from, inv.period_to) as { n: number }).n;
    const late = lateIn(inv.period_from, inv.period_to);
    const firstDay = range.first! > inv.period_from ? range.first : null;
    const meterRows = [...meters.values()].filter(m => m.site).map(m => {
      const bill = db.prepare('SELECT id, kwh_vt + kwh_nt AS kwh, approved_kw, achieved_kw, kvarh, kvarh_excess, energija + distribucija + oie + efikasnost + akciza AS net FROM eps_bills WHERE invoice_id = ? AND site_no = ?').get(inv.id, m.site) as
        { id: number; kwh: number; approved_kw: number; achieved_kw: number | null; kvarh: number; kvarh_excess: number; net: number } | undefined;
      if (!bill) return null;
      const variable = (db.prepare(`SELECT SUM(amount) AS a FROM eps_bill_items WHERE bill_id = ? AND kind IN (${VARIABLE_KINDS.map(() => '?').join(',')})`).get(bill.id, ...VARIABLE_KINDS) as { a: number | null }).a || 0;
      const price = bill.kwh ? variable * (1 + inv.stopa_akcize / 100) / 100 / bill.kwh : null; // RSD po kWh, bez PDV-a, sa akcizom
      const list = devices.filter(d => d.meter_no === m.meter);
      const sums = db.prepare(`SELECT device, SUM(ae) AS kwh, SUM(ie) AS ie, SUM(CASE WHEN est THEN ae END) AS est FROM scada_records_used WHERE day BETWEEN ? AND ? AND device IN (${list.map(() => '?').join(',')}) GROUP BY device`)
        .all(inv.period_from, inv.period_to, ...list.map(d => d.name)) as { device: string; kwh: number; ie: number; est: number | null }[];
      const peak = db.prepare(`SELECT ts, SUM(api) AS kw FROM scada_records_used WHERE api < 1000 AND day BETWEEN ? AND ? AND device IN (${list.map(() => '?').join(',')}) GROUP BY ts ORDER BY kw DESC LIMIT 1`)
        .get(inv.period_from, inv.period_to, ...list.map(d => d.name)) as { ts: number; kw: number } | undefined;
      // Zapisi koji nose energiju celog prekida: vade se iz zbira, a vraćaju samo ako je prekid ceo u obračunu
      const lateRaw = late.filter(l => l.toDay <= inv.period_to && l.toDay >= inv.period_from).map(l => ({ device: l.device, ...(db.prepare('SELECT ae, ie FROM scada_records_used WHERE device = ? AND ts = ?').get(l.device, l.ts) as { ae: number | null; ie: number | null }) }));
      const raw = (name: string, k: 'ae' | 'ie') => lateRaw.filter(x => x.device === name).reduce((a, x) => a + (x[k] || 0), 0);
      const machines = list.map(d => { const s = sums.find(x => x.device === d.name); const own = late.filter(l => l.device === d.name); const kwh = Math.max(0, (s?.kwh || 0) - raw(d.name, 'ae')) + own.filter(l => l.inside).reduce((a, l) => a + l.kwh, 0); return { name: d.name, label: d.label, line: d.line, unconfirmed: !!d.unconfirmed, estimated: !!s?.est, kwh, cost: price !== null ? kwh * price : null }; })
        .sort((a, b) => b.kwh - a.kwh);
      const missing = list.map(d => ({ d, last: lastSeen.get(d.name) ?? null })).filter(x => silence(x.d, x.last, dataEnd(inv.period_to, newest)) === 'kvar').map(x => ({ label: x.d.label, lastTs: x.last }));
      const machinesKwh = machines.reduce((a, x) => a + x.kwh, 0);
      return {
        meter: m.meter, site: m.site, name: m.name, invoiceKwh: bill.kwh, machinesKwh, otherKwh: bill.kwh - machinesKwh, price,
        invoiceNet: bill.net / 100, approvedKw: bill.approved_kw, achievedKw: bill.achieved_kw, machinesPeakKw: peak?.kw ?? null, machinesPeakAt: peak?.ts ?? null,
        invoiceKvarh: bill.kvarh, invoiceKvarhExcess: bill.kvarh_excess, machinesIe: sums.reduce((a, x) => a + Math.max(0, (x.ie || 0) - raw(x.device, 'ie')), 0), machines, missing,
        unplaced: late.filter(l => !l.inside && l.kwh >= 1 && list.some(d => d.name === l.device)).map(l => ({ label: list.find(d => d.name === l.device)!.label, kwh: l.kwh, from: l.from, to: l.ts }))
      };
    }).filter(Boolean);
    return { ym: `${inv.year}-${String(inv.month).padStart(2, '0')}`, from: inv.period_from, to: inv.period_to, days: days.length, coveredDays: covered, scadaFrom: firstDay, meters: meterRows };
  }).filter(m => m.meters.length);
  return { status, months };
}

/* ============================== Mašine uživo ============================== */
export async function machinesLive() {
  initScadaDb();
  const devices = listDevices().filter(d => d.active && d.in_source);
  const meters = meterInfo();
  const today = localParts(Math.floor(Date.now() / 1000)).day;
  const todayRows = getDb().prepare('SELECT device, ts, slot, api, ae FROM scada_records_used WHERE day = ?').all(today) as { device: string; ts: number; slot: number; api: number | null; ae: number | null }[];
  const lateToday = new Set(lateIn(today, today).map(l => `${l.device}|${l.ts}`));
  const maxRows = getDb().prepare('SELECT device, MAX(api) AS kw FROM scada_records_used WHERE ts >= ? AND api < 1000 GROUP BY device').all(Math.floor(Date.now() / 1000) - 30 * 86400) as { device: string; kw: number }[];
  const lastSeen = new Map((getDb().prepare('SELECT device, MAX(ts) AS t FROM scada_records GROUP BY device').all() as { device: string; t: number }[]).map(r => [r.device, r.t]));
  const newest = Math.max(0, ...lastSeen.values());
  let live: { at: number; values: Map<string, number> } | null = null, error: string | null = null;
  try { live = await liveValues(); } catch (err) { error = (err as Error).message; }
  const v = (d: string, k: string) => live?.values.get(`${d}.${k}`) ?? null;
  const rows = devices.map(d => {
    const status = v(d.name, 'STATUS'), read = v(d.name, 'VDTTM');
    const readTs = read !== null ? fromScadaTime(String(Math.round(read))) : null;
    const kw = saneKw(v(d.name, 'API')), max = maxRows.find(x => x.device === d.name)?.kw || null;
    const stale = live && readTs !== null && live.at / 1000 - readTs > 600;
    // Brojilo koje se gasi sa mašinom nema vezu čim je mašina ugašena: to nije kvar
    const maybeOff = !d.continuous && !d.fault && silence(d, lastSeen.get(d.name) ?? null, newest) === null;
    const state = !live ? 'nepoznato' : status === null ? 'nepoznato' : status !== 1 ? (maybeOff ? 'ugasena' : 'ne_javlja') : stale ? 'zastarelo' : kw === null ? 'nepoznato' : kw >= Math.max(0.3, (max || 0) * 0.15) ? 'radi' : 'miruje';
    const spark = Array(96).fill(null) as (number | null)[];
    let todayKwh = 0;
    for (const r of todayRows) if (r.device === d.name) { spark[r.slot] = saneKw(r.api); if (!lateToday.has(`${r.device}|${r.ts}`)) todayKwh += r.ae || 0; }
    return { ...devMeta(d), state, kw, pf: v(d.name, 'PFI'), readAt: readTs, max30: max, todayKwh, spark };
  });
  const lastSlot = todayRows.reduce((a, r) => Math.max(a, r.slot), -1);
  return {
    status: syncStatus(), at: live?.at ?? null, error, today, lastSlot,
    meters: [...new Set(devices.map(d => d.meter_no || ''))].map(m => ({ meter: m || null, name: m ? meters.get(m)?.name ?? `Brojilo ${m}` : 'Nije raspoređeno', approvedKw: m ? meters.get(m)?.approvedKw ?? null : null })),
    devices: rows
  };
}
