/**
 * ==========================================================================
 * EPS RAČUNI: provere pročitanih podataka (docs/EPS_POTROSNJA_PLAN.md, poglavlje 5)
 * AI samo prepisuje račun, a o ispravnosti odlučuje računica u ovom fajlu. Račun bez
 * ijedne greške se knjiži sam; upozorenja ne sprečavaju knjiženje.
 * ==========================================================================
 */

/* ---------- Oblik odgovora AI čitača (svi brojevi su tekst sa računa) ---------- */
export interface RawReading {
  jedinica: string; prethodno_vt: string; prethodno_nt: string; novo_vt: string; novo_nt: string; konstanta: string;
  energija_vt: string; energija_nt: string; stanje_maksigrafa: string; ostvarena_snaga: string;
}
export interface RawItem { grupa: string; vrsta: string; naziv: string; jedinica: string; kolicina: string; cena_eur: string; kurs: string; cena: string; iznos: string }
export interface RawBill {
  /** Samo na računima od juna 2026: naslovna strana tada navodi ED broj umesto broja mesta merenja */
  ed_broj?: string;
  /** Polja rekapitulacije koja nisu odštampana na obračunu, nego ih je izveo kod (expandShortRecap) */
  izvedeno?: string[];
  broj_mesta_merenja: string; sifra_mesta: string; brojilo: string; broj_obracuna: string; datum_izdavanja: string; kategorija: string; naziv: string; adresa: string;
  odobrena_snaga: string; datum_ocitavanja: string; reaktivna_prag: string;
  stanja: RawReading[]; stavke: RawItem[]; rekapitulacija: Record<string, string>;
}
export interface RawInvoice {
  simuliran: boolean;
  racun: {
    broj_racuna: string; godina: number; mesec: number; datum_izdavanja: string; datum_prometa: string; datum_dospeca: string;
    period_od: string; period_do: string; ugovor: string; poziv_na_broj: string; ukupno_obracuna: string;
  };
  rekapitulacija_racuna: Record<string, string>;
  merna_mesta_zbirno: { broj_mesta_merenja: string; energija: string; distribucija: string; oie: string }[];
  obracuni: RawBill[];
  napomene: string[];
}

export interface CheckIssue {
  level: 'greska' | 'upozorenje';
  code: string;
  message: string;
  /** Merno mesto na koje se odnosi; prazno = ceo račun */
  site?: string;
}
export interface CheckResult {
  ok: boolean;
  issues: CheckIssue[];
  /** Broj izvršenih poređenja (da se vidi da su provere zaista radile) */
  performed: number;
  /** PDF ima tekst, pa je provereno da svaki pročitani broj stoji u njemu */
  textChecked: boolean;
}

/**
 * Stanovi su na istom računu, ali se ne vode u evidenciji (odluka od 22.12.2026.): prati se samo potrošnja pogona.
 * Njihovi obračuni se ne čitaju i ne upisuju, a ukupni iznosi računa se vode bez njih. Sa naslovne strane se
 * koristi samo njihov red u tabeli, i to za proveru zbira; posle provere se i on briše (withoutSkipped).
 */
export const SKIPPED_SITES = [
  { site: '4016967160', ed: '5007813340', meter: '31262305' },
  { site: '4016967209', ed: '5007813402', meter: '102607' }
];
const skippedBy = (v: string | undefined) => SKIPPED_SITES.find(s => s.site === String(v ?? '').trim() || s.ed === String(v ?? '').trim());
export const isSkippedSite = (v: string | undefined) => !!skippedBy(v);
/** Tekst (napomena AI čitača) koji govori o preskočenom mestu */
export const mentionsSkipped = (text: string) => SKIPPED_SITES.some(s => [s.site, s.ed, s.meter].some(n => new RegExp(`(^|\\D)${n}(\\D|$)`).test(text)));

/* ---------- Brojevi ---------- */
const NUMBER = /^-?(\d{1,3}(\.\d{3})+|\d+)(,\d+)?$/;
/** „1.373.160,86“ → 1373160.86; null ako nije ispravan srpski zapis */
export function parseSr(s: string | undefined): number | null {
  const t = String(s ?? '').trim();
  return NUMBER.test(t) ? Number(t.replace(/\./g, '').replace(',', '.')) : null;
}
/** Iznos u parama (ceo broj), da sabiranje bude tačno */
export function toPara(s: string | undefined): number | null {
  const v = parseSr(s);
  return v === null ? null : Math.round(v * 100);
}
const rsd = (para: number) => (para / 100).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const DATE = /^\d{2}\.\d{2}\.\d{4}$/;
const RECAP = ['energija', 'distribucija', 'oie', 'efikasnost', 'osnovica_akcize', 'akciza', 'osnovica_pdv', 'pdv', 'taksa', 'ukupno'];
const REQUIRED_ITEMS = ['energija_vt', 'energija_nt', 'odobrena_snaga', 'visa_tarifa', 'niza_tarifa', 'oie', 'efikasnost'];

/** Broj → srpski zapis sa dve decimale („1.234,56“), iz para */
const srText = (para: number) => { const [a, b] = (para / 100).toFixed(2).split('.'); return `${a.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${b}`; };

/**
 * Obračuni od juna 2026. u rekapitulaciji imaju samo zbirne redove „Накнаде“ i „Порези“. Pojedinačni iznosi se
 * izvode: naknade iz stavki, akciza po stopi sa naslovne strane, a PDV je ostatak poreza. Provere ih zatim
 * porede sa odštampanim zbirovima i sa naslovnom stranom, gde su svi iznosi odštampani.
 */
function expandShortRecap(b: RawBill, exciseRate: number | null): RawBill {
  const r = b.rekapitulacija, blank = (k: string) => !String(r[k] ?? '').trim();
  const fees = toPara(r.naknade), taxes = toPara(r.porezi), energy = toPara(r.energija), grid = toPara(r.distribucija);
  if (fees === null || taxes === null || energy === null || grid === null || exciseRate === null || !blank('akciza') || !blank('pdv')) return b;
  const item = (kind: string) => b.stavke.filter(s => s.vrsta === kind).reduce((a, s) => a + (toPara(s.iznos) ?? NaN), 0);
  const base = energy + grid + fees, excise = Math.round(base * exciseRate / 100);
  const derived: Record<string, number> = { oie: item('oie'), efikasnost: item('efikasnost'), osnovica_akcize: base, akciza: excise, osnovica_pdv: base + excise, pdv: taxes - excise };
  if (Object.values(derived).some(Number.isNaN)) return b;
  return { ...b, izvedeno: Object.keys(derived), rekapitulacija: { ...r, ...Object.fromEntries(Object.entries(derived).map(([k, v]) => [k, srText(v)])) } };
}

/**
 * Bezopasna dosledna priprema odgovora pre provere: ne menja nijedan pročitan broj koji se knjiži.
 *  - iz poziva na broj se uklanja „model 97“, a sa kraja datuma tačka („20.07.2026.“)
 *  - ED broj u tabeli na naslovnoj strani zamenjuje se brojem mesta merenja sa obračuna (računi od juna 2026)
 *  - prazan red kVArh kod merila bez obračuna reaktivne energije se izostavlja
 *  - obračuni stanova se izbacuju i ako ih je model ipak vratio (SKIPPED_SITES)
 */
export function normalizeInvoice(inv: RawInvoice): RawInvoice {
  const day = (d: string) => String(d ?? '').trim().replace(/^(\d{2}\.\d{2}\.\d{4})\.$/, '$1');
  const siteOf = new Map(inv.obracuni.filter(b => b.ed_broj).map(b => [b.ed_broj, b.broj_mesta_merenja]));
  const exciseRate = parseSr(String(inv.rekapitulacija_racuna.stopa_akcize || '').replace('%', ''));
  const h = inv.racun;
  return {
    ...inv,
    merna_mesta_zbirno: inv.merna_mesta_zbirno.map(z => ({ ...z, broj_mesta_merenja: skippedBy(z.broj_mesta_merenja)?.site ?? siteOf.get(z.broj_mesta_merenja) ?? z.broj_mesta_merenja })),
    napomene: (inv.napomene || []).filter(n => !mentionsSkipped(n)),
    racun: { ...h, datum_izdavanja: day(h.datum_izdavanja), datum_prometa: day(h.datum_prometa), datum_dospeca: day(h.datum_dospeca), period_od: day(h.period_od), period_do: day(h.period_do), poziv_na_broj: String(inv.racun.poziv_na_broj || '').replace(/\s*\(?model\s*97\)?\.?\s*$/i, '').trim() },
    obracuni: inv.obracuni.filter(b => !isSkippedSite(b.broj_mesta_merenja) && !isSkippedSite(b.ed_broj)).map(b => {
      const reactive = b.stavke.some(s => s.vrsta === 'reaktivna' || s.vrsta === 'prekomerna_reaktivna');
      const empty = (s: RawReading) => s.jedinica === 'kVArh' && !reactive && !(parseSr(s.energija_vt) || 0) && !(parseSr(s.energija_nt) || 0);
      return expandShortRecap({ ...b, datum_izdavanja: day(b.datum_izdavanja), datum_ocitavanja: day(b.datum_ocitavanja), stanja: b.stanja.filter(s => !empty(s)) }, exciseRate);
    })
  };
}

/** Posle provere: briše redove stanova i ukupne iznose računa svodi na zbir mesta koja se vode */
export function withoutSkipped(inv: RawInvoice): RawInvoice {
  if (!inv.merna_mesta_zbirno.some(z => isSkippedSite(z.broj_mesta_merenja))) return inv;
  const R = inv.rekapitulacija_racuna;
  const total = Object.fromEntries(RECAP.map(k => [k, inv.obracuni.reduce((a, b) => a + (toPara(b.rekapitulacija[k]) ?? NaN), 0)]));
  // Nepročitan broj: račun ionako nije prošao provere, pa iznosi ostaju kako su pročitani
  const sums = Object.values(total).some(Number.isNaN) ? {} : {
    ...Object.fromEntries(Object.entries(total).map(([k, v]) => [k, srText(v)])),
    ukupna_osnovica: srText(total.osnovica_pdv - (toPara(R.avans_osnovica) ?? 0)), ukupan_pdv: srText(total.pdv - (toPara(R.avans_pdv) ?? 0))
  };
  return {
    ...inv, racun: { ...inv.racun, ukupno_obracuna: String(inv.obracuni.length) },
    rekapitulacija_racuna: { ...R, ...sums },
    merna_mesta_zbirno: inv.merna_mesta_zbirno.filter(z => !isSkippedSite(z.broj_mesta_merenja))
  };
}

/** Šta već znamo iz ranije proknjiženih računa (ključ = broj mesta merenja) */
export interface KnownSite {
  meter: string;
  /** Poslednja stanja brojila; postoje samo ako je prethodni mesec proknjižen */
  last?: { kWh?: { vt: number; nt: number }; kVArh?: { vt: number; nt: number } };
}

/** Na računima od juna 2026. stanje maksigrafa je zaokruženo na tri decimale, a snaga je računata iz tačnijeg: greška je do pola poslednje decimale × konstanta */
const peakTolerance = (reading: string, k: number) => Math.max(0.011, 0.5 * k / 10 ** (String(reading).split(',')[1] || '').trim().length + 0.001);

/** Za poređenje naziva i adresa: velika slova, bez kvačica, razmaka i navodnika */
const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'D').toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Provera celog računa.
 * @param known poznata merna mesta; bez njih pogrešno prepisan broj brojila ne može da se otkrije
 * @param pages tekst PDF-a po stranama, gde je svaki odštampan podatak u svom redu; prazno = sken bez teksta
 */
export function checkInvoice(inv: RawInvoice, pages: string[], known?: Map<string, KnownSite>): CheckResult {
  const issues: CheckIssue[] = [];
  let performed = 0;
  const add = (level: CheckIssue['level'], code: string, message: string, site?: string) => {
    issues.push({ level, code, message, ...(site ? { site } : {}) });
  };
  const err = (code: string, message: string, site?: string) => add('greska', code, message, site);
  // NaN znači da broj nije pročitan: to je već prijavljeno kao greška polja
  const same = (a: number, b: number, tol: number, code: string, what: string, site?: string) => {
    performed++;
    if (Math.abs(a - b) > tol) err(code, `${what}: računica daje ${rsd(a)}, na računu piše ${rsd(b)}`, site);
  };
  const need = (v: string | undefined, name: string, site?: string): number => {
    performed++;
    const n = parseSr(v);
    if (n === null) { err('polje', `${name}: ${String(v ?? '').trim() ? `„${v}“ nije ispravan broj` : 'nedostaje'}`, site); return NaN; }
    return n;
  };
  const para = (v: string | undefined, name: string, site?: string) => Math.round(need(v, name, site) * 100);
  const date = (v: string | undefined, name: string, site?: string) => {
    performed++;
    if (!DATE.test(String(v ?? ''))) err('polje', `${name}: „${v ?? ''}“ nije datum`, site);
  };

  /* ---------- Zaglavlje ---------- */
  const h = inv.racun;
  performed++;
  if (!/^\d+$/.test(h.broj_racuna || '')) err('polje', 'Broj računa nedostaje ili nije broj');
  if (!(h.mesec >= 1 && h.mesec <= 12) || !(h.godina >= 2015 && h.godina <= 2100)) err('polje', 'Obračunski mesec ili godina nisu ispravni');
  for (const k of ['datum_izdavanja', 'datum_prometa', 'datum_dospeca', 'period_od', 'period_do'] as const) date(h[k], k.replace(/_/g, ' '));
  if (DATE.test(h.period_od || '')) {
    performed++;
    const [, m, y] = h.period_od.split('.').map(Number);
    if (m !== h.mesec || y !== h.godina) err('period', `Obračunski mesec ${h.mesec}/${h.godina} ne odgovara periodu od ${h.period_od}`);
  }
  if ([h.datum_prometa, h.datum_izdavanja, h.datum_dospeca, h.period_do].every(d => DATE.test(d || ''))) {
    performed += 2;
    const iso = (d: string) => d.split('.').reverse().join('-');
    if (iso(h.datum_prometa) > iso(h.datum_izdavanja) || iso(h.datum_izdavanja) > iso(h.datum_dospeca)) err('datumi', `Redosled datuma nije moguć: promet ${h.datum_prometa}, izdavanje ${h.datum_izdavanja}, dospeće ${h.datum_dospeca}`);
    if (h.datum_prometa !== h.period_do) add('upozorenje', 'datumi', `Datum prometa ${h.datum_prometa} nije kraj obračunskog perioda ${h.period_do}`);
  }
  if (h.poziv_na_broj && !/^\d{2}-\d{6,}-\d{4}$/.test(h.poziv_na_broj)) err('polje', `Poziv na broj „${h.poziv_na_broj}“ nije u očekivanom obliku`);
  const count = need(h.ukupno_obracuna, 'Broj pojedinačnih obračuna');
  performed++;
  const skipped = inv.merna_mesta_zbirno.filter(z => isSkippedSite(z.broj_mesta_merenja));
  const kept = inv.merna_mesta_zbirno.filter(z => !isSkippedSite(z.broj_mesta_merenja));
  if (inv.obracuni.length + skipped.length !== count) err('broj_obracuna', `Pročitano je ${inv.obracuni.length} obračuna i preskočeno ${skipped.length}, a na naslovnoj strani piše ${h.ukupno_obracuna}`);
  for (const [key, name] of [['broj_mesta_merenja', 'Merno mesto'], ['brojilo', 'Brojilo'], ['broj_obracuna', 'Broj obračuna']] as const) {
    const seen = new Set<string>();
    for (const b of inv.obracuni) {
      const v = String(b[key] || '').trim();
      performed++;
      if (!v) err('polje', `${name} nedostaje`, b.broj_mesta_merenja);
      else if (!/^[A-Za-z]?\d{4,}$/.test(v)) err('polje', `${name}: „${v}“ nije ispravna oznaka`, b.broj_mesta_merenja);
      else if (seen.has(v)) err('ponovljeno', `${name} ${v} se ponavlja`, b.broj_mesta_merenja);
      seen.add(v);
    }
  }

  const R = inv.rekapitulacija_racuna;
  const exciseRate = need((R.stopa_akcize || '').replace('%', ''), 'Stopa akcize');
  const vatRate = need((R.stopa_pdv || '').replace('%', ''), 'Stopa PDV-a');
  const sums: Record<string, number> = Object.fromEntries(RECAP.map(k => [k, 0]));

  /* ---------- Obračuni po mernim mestima ---------- */
  for (const b of inv.obracuni) {
    const site = b.broj_mesta_merenja;
    const equal = (a: number, c: number, tol: number, what: string) => {
      performed++;
      if (Math.abs(a - c) > tol) err('kolicina', `${what}: ${a} prema ${c}`, site);
    };
    performed += 3;
    if (!/^\d{8,}$/.test(String(b.sifra_mesta || '').trim())) err('polje', `Šifra mesta: „${b.sifra_mesta}“ nije ispravna oznaka`, site);
    if (new Set([b.broj_mesta_merenja, b.brojilo, b.sifra_mesta].map(x => String(x || '').trim())).size !== 3) err('oznake', 'Broj mesta merenja, šifra mesta i broj brojila moraju biti tri različita broja', site);
    const k0 = known?.get(site);
    if (known && !k0) err('novo_mesto', `Novo merno mesto ${site} (brojilo ${b.brojilo}): potrebna je potvrda`, site);
    else if (k0 && k0.meter !== b.brojilo) err('novo_brojilo', `Brojilo ${b.brojilo} nije poznato za ovo merno mesto (do sada ${k0.meter}): potrebna je potvrda zamene`, site);
    else if (k0?.last) {
      for (const s of b.stanja) {
        const p = k0.last[s.jedinica as 'kWh' | 'kVArh'];
        performed++;
        if (p && (parseSr(s.prethodno_vt) !== p.vt || parseSr(s.prethodno_nt) !== p.nt)) err('prekid_stanja', `Prethodno stanje ${s.jedinica} (${s.prethodno_vt} / ${s.prethodno_nt}) ne nastavlja se na prošli račun (${p.vt} / ${p.nt})`, site);
      }
    }
    date(b.datum_izdavanja, 'Datum izdavanja obračuna', site);
    date(b.datum_ocitavanja, 'Datum očitavanja', site);
    const power = need(b.odobrena_snaga, 'Odobrena snaga', site);
    const r = Object.fromEntries(RECAP.map(k => [k, para(b.rekapitulacija[k], `Rekapitulacija ${k}`, site)])) as Record<string, number>;
    for (const k of RECAP) sums[k] += r[k];

    // Stavke: količina × cena = iznos
    const of = (vrsta: string) => b.stavke.filter(s => s.vrsta === vrsta);
    const groupSum: Record<string, number> = { energija: 0, distribucija: 0, naknade: 0, ostalo: 0 };
    for (const s of b.stavke) {
      const name = s.naziv || s.vrsta;
      const qty = need(s.kolicina, `${name}, količina`, site);
      const price = need(s.cena, `${name}, cena`, site);
      const sum = para(s.iznos, `${name}, iznos`, site);
      same(Math.round(qty * price * 100), sum, 1, 'stavka', `${name} (količina × cena)`, site);
      groupSum[s.grupa] = (groupSum[s.grupa] ?? 0) + sum;
      if (s.vrsta === 'ostalo' || s.grupa === 'ostalo') add('upozorenje', 'nova_stavka', `Nepoznata stavka: ${name}`, site);
      if (s.grupa === 'energija') {
        performed++;
        const eur = need(s.cena_eur, `${name}, cena u EUR`, site);
        const kurs = need(s.kurs, `${name}, kurs`, site);
        if (Math.abs(eur * kurs - price) > 0.0000011) err('cena_eur', `${name}: cena u EUR × kurs = ${(eur * kurs).toFixed(6)}, a piše ${s.cena}`, site);
      }
    }
    for (const v of REQUIRED_ITEMS) {
      performed++;
      if (of(v).length !== 1) err('stavka', `Stavka ${v} je pročitana ${of(v).length} puta (očekivano jednom)`, site);
    }
    const qtyOf = (v: string) => (of(v)[0] ? parseSr(of(v)[0].kolicina) ?? NaN : NaN);
    const sumOf = (v: string) => of(v).reduce((a, s) => a + (toPara(s.iznos) ?? NaN), 0);

    // Zbir stavki = rekapitulacija
    same(groupSum.energija, r.energija, 2, 'zbir', 'Isporučena energija', site);
    same(groupSum.distribucija, r.distribucija, 2, 'zbir', 'Pristup sistemu', site);
    same(sumOf('oie'), r.oie, 1, 'zbir', 'Naknada za povlašćene proizvođače', site);
    same(sumOf('efikasnost'), r.efikasnost, 1, 'zbir', 'Naknada za energetsku efikasnost', site);
    same(r.energija + r.distribucija + r.oie + r.efikasnost, r.osnovica_akcize, 2, 'rekapitulacija', 'Osnovica za akcizu', site);
    same(Math.round(r.osnovica_akcize * exciseRate / 100), r.akciza, 1, 'rekapitulacija', 'Akciza', site);
    same(r.osnovica_akcize + r.akciza, r.osnovica_pdv, 2, 'rekapitulacija', 'Osnovica za PDV', site);
    same(Math.round(r.osnovica_pdv * vatRate / 100), r.pdv, 1, 'rekapitulacija', 'PDV', site);
    same(r.osnovica_pdv + r.pdv + r.taksa, r.ukupno, 2, 'rekapitulacija', 'Ukupno za obračun', site);
    if (b.izvedeno) same(r.oie + r.efikasnost, para(b.rekapitulacija.naknade, 'Rekapitulacija naknade', site), 1, 'rekapitulacija', 'Naknade', site);

    // Količine se slažu među tabelama
    const kwhVt = qtyOf('energija_vt'), kwhNt = qtyOf('energija_nt');
    equal(qtyOf('visa_tarifa'), kwhVt, 0, 'Količina više tarife u distribuciji i energiji');
    equal(qtyOf('niza_tarifa'), kwhNt, 0, 'Količina niže tarife u distribuciji i energiji');
    equal(qtyOf('oie'), kwhVt + kwhNt, 0, 'Količina za naknadu OIE i ukupna energija');
    equal(qtyOf('efikasnost'), kwhVt + kwhNt, 0, 'Količina za efikasnost i ukupna energija');
    equal(qtyOf('odobrena_snaga'), power, 0, 'Odobrena snaga u stavci i zaglavlju');

    // Stanja brojila: (novo − prethodno) × konstanta = energija
    const kwhRows = b.stanja.filter(s => s.jedinica === 'kWh').length;
    performed++;
    if (kwhRows !== 1) err('stanja', `Pročitano je ${kwhRows} redova stanja za kWh (očekivan 1)`, site);
    const kvarhRows = b.stanja.filter(s => s.jedinica === 'kVArh').length;
    if (of('reaktivna').length && kvarhRows !== 1) err('stanja', `Pročitano je ${kvarhRows} redova stanja za kVArh (očekivan 1)`, site);
    for (const s of b.stanja) {
      const label = `Stanje brojila ${s.jedinica}`;
      const reads = [s.prethodno_vt, s.prethodno_nt, s.novo_vt, s.novo_nt];
      const k = need(s.konstanta, `${label}, konstanta`, site);
      const evt = need(s.energija_vt, `${label}, energija VT`, site);
      const ent = need(s.energija_nt, `${label}, energija NT`, site);
      const [pv, pn, nv, nn] = reads.map((x, i) => need(x, `${label}, ${['prethodno VT', 'prethodno NT', 'novo VT', 'novo NT'][i]}`, site));
      equal(Math.round((nv - pv) * k * 1000) / 1000, evt, 0.51, `${label} VT: razlika stanja × konstanta i energija`);
      equal(Math.round((nn - pn) * k * 1000) / 1000, ent, 0.51, `${label} NT: razlika stanja × konstanta i energija`);
      if (s.jedinica === 'kWh') {
        equal(evt, kwhVt, 0, 'Energija VT u očitavanju i obračunu');
        equal(ent, kwhNt, 0, 'Energija NT u očitavanju i obračunu');
        if (String(s.stanje_maksigrafa || '').trim() || String(s.ostvarena_snaga || '').trim()) {
          equal(need(s.stanje_maksigrafa, 'Stanje maksigrafa', site) * k, need(s.ostvarena_snaga, 'Ostvarena snaga', site), peakTolerance(s.stanje_maksigrafa, k), 'Maksigraf × konstanta i ostvarena snaga');
        }
      } else if (of('reaktivna').length) {
        // EPS zaokružuje tek zbir, pa je dozvoljena razlika 1
        equal(evt + ent, qtyOf('reaktivna') + (of('prekomerna_reaktivna').length ? qtyOf('prekomerna_reaktivna') : 0), 1, 'Reaktivna energija u očitavanju i obračunu');
      }
    }
  }

  /* ---------- Naslovna strana ---------- */
  const t = Object.fromEntries(RECAP.map(k => [k, para(R[k], `Zbirna rekapitulacija ${k}`)])) as Record<string, number>;
  // Izvedeni iznosi po obračunu mogu da se razlikuju za najviše jednu paru od onih koje je EPS sabrao
  const derived = inv.obracuni.filter(b => b.izvedeno).length;
  // Preskočena mesta (stanovi): energija, distribucija i OIE su u tabeli na naslovnoj strani, ostalo se izvodi po istim stopama
  const rest: Record<string, number> = Object.fromEntries(RECAP.map(k => [k, 0]));
  if (skipped.length) {
    for (const k of ['energija', 'distribucija', 'oie'] as const) for (const z of skipped) rest[k] += para(z[k], `Naslovna tabela ${k}, preskočeno mesto`);
    const priceOf = (kind: string) => parseSr(inv.obracuni.flatMap(b => b.stavke).find(s => s.vrsta === kind)?.cena) ?? NaN;
    rest.efikasnost = Math.round(rest.oie / priceOf('oie') * priceOf('efikasnost'));
    rest.osnovica_akcize = rest.energija + rest.distribucija + rest.oie + rest.efikasnost;
    rest.akciza = Math.round(rest.osnovica_akcize * exciseRate / 100);
    rest.osnovica_pdv = rest.osnovica_akcize + rest.akciza;
    rest.pdv = Math.round(rest.osnovica_pdv * vatRate / 100);
    // Taksa stana ne stoji na naslovnoj strani: uzima se ostatak, koji ne sme da bude negativan
    rest.taksa = t.taksa - sums.taksa;
    performed++;
    if (rest.taksa < 0) err('naslovna', 'Taksa po mernim mestima je veća od takse na naslovnoj strani');
    rest.ukupno = rest.osnovica_pdv + rest.pdv + rest.taksa;
  }
  for (const k of RECAP) same(sums[k] + rest[k], t[k], k === 'ukupno' ? 10 : Math.max(2, derived) + skipped.length, 'naslovna', `Zbir mernih mesta, ${k}`);
  const optional = (v: string) => toPara(v) ?? 0;
  same(t.energija + t.distribucija + t.oie + t.efikasnost - Math.abs(optional(R.popust)), t.osnovica_akcize, 2, 'naslovna', 'Zbirna osnovica za akcizu');
  same(t.osnovica_akcize + t.akciza, t.osnovica_pdv, 2, 'naslovna', 'Zbirna osnovica za PDV');
  const base = para(R.ukupna_osnovica, 'Ukupna osnovica'), vat = para(R.ukupan_pdv, 'Ukupan PDV');
  same(t.osnovica_pdv - optional(R.avans_osnovica), base, 2, 'naslovna', 'Ukupna osnovica');
  same(t.pdv - optional(R.avans_pdv), vat, 2, 'naslovna', 'Ukupan PDV');
  same(base + vat + t.taksa, t.ukupno, 2, 'naslovna', 'Ukupno za uplatu');
  performed++;
  if (kept.length !== inv.obracuni.length) {
    err('naslovna', `Tabela mernih mesta ima ${kept.length} redova, a obračuna je ${inv.obracuni.length}`);
  }
  for (const z of kept) {
    const b = inv.obracuni.find(x => x.broj_mesta_merenja === z.broj_mesta_merenja);
    performed++;
    if (!b) { err('naslovna', `Merno mesto ${z.broj_mesta_merenja} sa naslovne strane nema obračun`); continue; }
    for (const k of ['energija', 'distribucija', 'oie'] as const) {
      same(toPara(b.rekapitulacija[k]) ?? NaN, para(z[k], `Naslovna tabela ${k}`, z.broj_mesta_merenja), 0, 'naslovna', `Naslovna tabela prema obračunu, ${k}`, z.broj_mesta_merenja);
    }
  }

  /* ---------- Svaki pročitani broj mora da stoji u tekstu PDF-a ---------- */
  const textChecked = pages.some(p => p.trim().length > 100);
  if (!textChecked) {
    err('bez_teksta', 'PDF nema tekst (sken), pa brojevi ne mogu da se uporede sa dokumentom: potrebna je ručna potvrda');
  } else {
    const tokens = pages.map(p => new Set(p.match(/\d[\d.,]*\d|\d/g) || []));
    const verify = (v: unknown, name: string, sets: Set<string>[], site?: string) => {
      const s = String(v ?? '').trim().replace('%', '');
      if (!/\d/.test(s)) return;
      performed++;
      if (!sets.some(x => x.has(s))) err('nema_u_pdf', `${name}: „${s}“ ne postoji u tekstu računa`, site);
    };
    for (const k of ['broj_racuna', 'datum_izdavanja', 'datum_prometa', 'datum_dospeca', 'period_od', 'period_do', 'ukupno_obracuna'] as const) verify(h[k], k.replace(/_/g, ' '), tokens);
    performed++;
    if (h.poziv_na_broj && !pages.some(p => p.includes(h.poziv_na_broj))) err('nema_u_pdf', `Poziv na broj „${h.poziv_na_broj}“ ne postoji u tekstu računa`);
    for (const [k, v] of Object.entries(R)) verify(v, `Zbirna rekapitulacija ${k}`, tokens);
    for (const b of inv.obracuni) {
      // Traži se samo na stranama obračuna tog mernog mesta, ne na zbirnoj tabeli
      const own = tokens.filter((x, i) => x.has(b.broj_mesta_merenja) && (pages.length === 1 || i > 0));
      performed++;
      if (!own.length) { err('nema_u_pdf', `Merno mesto „${b.broj_mesta_merenja}“ ne postoji u tekstu obračuna`, b.broj_mesta_merenja); continue; }
      const v = (x: unknown, name: string) => verify(x, name, own, b.broj_mesta_merenja);
      for (const k of ['ed_broj', 'brojilo', 'sifra_mesta', 'broj_obracuna', 'datum_izdavanja', 'odobrena_snaga', 'datum_ocitavanja', 'reaktivna_prag'] as const) v(b[k], k.replace(/_/g, ' '));
      // Adresa nije knjigovodstveni podatak: neslaganje je samo upozorenje
      performed++;
      const pageText = plain(pages.filter((_, i) => own.includes(tokens[i])).join(' '));
      if (b.adresa.split(' / ').some(part => plain(part).length < 3 || !pageText.includes(plain(part)))) add('upozorenje', 'adresa', `Adresa „${b.adresa}“ se ne poklapa sa tekstom računa`, b.broj_mesta_merenja);
      for (const s of b.stanja) for (const [k, x] of Object.entries(s)) if (k !== 'jedinica') v(x, `Stanje ${s.jedinica}, ${k}`);
      for (const s of b.stavke) for (const k of ['kolicina', 'cena_eur', 'kurs', 'cena', 'iznos'] as const) v(s[k], `${s.naziv || s.vrsta}, ${k}`);
      for (const [k, x] of Object.entries(b.rekapitulacija)) if (!b.izvedeno?.includes(k)) v(x, `Rekapitulacija ${k}`);
    }
  }
  for (const n of inv.napomene || []) add('upozorenje', 'napomena', n);
  return { ok: !issues.some(i => i.level === 'greska'), issues, performed, textChecked };
}

/** Tekst PDF-a po stranama; svaki odštampan podatak u svom redu (da se susedni brojevi ne spoje) */
export async function pdfTextPages(buf: Buffer): Promise<string[]> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const pdfParse = require('pdf-parse/lib/pdf-parse.js');
  const pages: string[] = [];
  await pdfParse(buf, {
    pagerender: async (page: any) => {
      const c = await page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: true });
      const text = c.items.map((i: any) => i.str).join('\n');
      pages[page.pageIndex ?? pages.length] = text;
      return text;
    }
  });
  return Array.from(pages, p => p || '');
}
