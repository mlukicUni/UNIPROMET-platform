import { getDb } from '../../../db/sqlite';
import { normSearchText } from '../../../utils/searchMatch';
import { assignments, faStatus, fixedAssets, itemsByNo, NavAssignment, NavFixedAsset, NavUnavailableError, searchItems, stockByLocation } from '../../nav/navInventory';
import { employeeNoForToken, maskText, tokenFor } from '../masking';
import { equipmentFilter, FROM } from './evidencija';
import { DataTool, ToolEnv, ToolInputError } from './types';

/**
 * ==========================================================================
 * AI alati sekcije EVIDENCIJA za NAV (docs/NAV_ALAT_PLAN.md)
 *   - koriste se samo kad korisnik traži podatke iz NAV-a ili poređenje sa NAV-om (pravila sekcije)
 *   - samo agent sekcije (sectionOnly): master agent ih ne dobija, ni kao izvor za Excel/PDF
 *   - pravo: isto kao za računarsku opremu (evidencija.oprema)
 *   - zaposleni se vraćaju samo kao oznaka Z-n (iste oznake kao u alatima evidencije)
 *   - poređenje evidencije i NAV-a radi kod (uporedi_sa_nav), ne model
 * ==========================================================================
 */

const MAX_ROWS = 50;
const DEFAULT_ROWS = 20;
const limitOf = (v: unknown, env: ToolEnv): number => env.exportRows ? env.exportRows : Math.min(Math.max(Math.round(Number(v) || DEFAULT_ROWS), 1), env.maxRows || MAX_ROWS);
const ONLY_ON_REQUEST = 'Koristi SAMO kad korisnik traži podatke iz NAV-a ili poređenje sa NAV-om.';
const ANY_OF = ['evidencija.oprema'];

/** Statusi evidencije koji odgovaraju neaktivnom osnovnom sredstvu u NAV-u; svi ostali = aktivno */
const INACTIVE_STATUSES = new Set(['rashodovano', 'prodato']);
const localActive = (status: string | null | undefined) => !INACTIVE_STATUSES.has(normSearchText(String(status ?? '').trim()));

const VIEW_NOTE = 'Zaduženja su iz gotovog pogleda zaduženja u NAV-u, koji NIJE potpun: sitni inventar samo sa lokacija SI-ZAP, KV-SI-ZAP, SI-GUME i KV-SI-GUME i iz grupa 33… i 34… (bez mobilnih, telefona i torbi), a osnovna sredstva samo ona označena kao IT.';

/** Šifra iz NAV-a → oznaka za model: zaposleni (ZAP…/OP…) postaju Z-n; OS… i kontakti ostaju šifra */
function holderOut(code: string, env: ToolEnv): string | null {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return null;
  if (/^(ZAP|OP)\d/.test(c)) return tokenFor(env.sessionId, c);
  if (/^OS/.test(c)) return `osnovno sredstvo ${c}`;
  if (/^C/.test(c)) return `kontakt ${c}`;
  return 'drugo';
}

function employeeFromToken(v: unknown, env: ToolEnv): string {
  const no = employeeNoForToken(env.sessionId, String(v));
  if (!no) throw new ToolInputError(`Nepoznata oznaka zaposlenog „${String(v).slice(0, 20)}“. Koristi samo oznake (Z-n) koje su vraćene u ovom razgovoru.`);
  return no.toUpperCase();
}

const list = (v: unknown, max = 50): string[] => String(v ?? '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean).slice(0, max);
const words = (v: unknown): string[] => normSearchText(String(v ?? '')).split(/\s+/).filter(Boolean).slice(0, 5);
const hasWords = (text: string, ws: string[]) => { const t = normSearchText(text); return ws.every(w => t.includes(w)); };

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (err) {
    if (err instanceof NavUnavailableError) throw new ToolInputError(err.message + ' Ponudi korisniku odgovor samo iz evidencije platforme.');
    throw err;
  }
}

const tools: DataTool[] = [];

/* ---------- zaduženja iz pogleda ---------- */
tools.push({
  anyOf: ANY_OF, sectionOnly: true,
  label: 'Čitam zaduženja iz NAV-a',
  def: {
    name: 'nav_zaduzenja',
    description: `${ONLY_ON_REQUEST} Zaduženja računarske opreme iz NAV-a (gotov pogled zaduženja): sitni inventar (SI, artikli A…, sa količinom) i osnovna sredstva (OS…). Pogled nije potpun (vidi napomenu u rezultatu). Vraća ukupan broj redova, ukupno komada i do 50 stavki (granica se podešava po agentu); uz grupisi_po vraća grupe. Za poređenje sa evidencijom platforme koristi uporedi_sa_nav, ne ovaj alat.`,
    inputSchema: {
      type: 'object',
      properties: {
        zaposleni: { type: 'string', description: 'Oznaka zaposlenog (Z-n) iz prethodnih odgovora' },
        vrsta: { type: 'string', enum: ['SI', 'OS'], description: 'SI = sitni inventar, OS = osnovna sredstva' },
        sifra: { type: 'string', description: 'Šifra artikla (A…) ili oznaka OS…; više odvoji zarezom' },
        tekst: { type: 'string', description: 'Reči iz naziva (sve moraju postojati), npr. LAPTOP' },
        status: { type: 'string', description: 'Otvorena stavka (SI), Aktivno, Neaktivno ili U pripremi (OS)' },
        grupisi_po: { type: 'string', enum: ['vrsta', 'status', 'zaposleni', 'sifra'], description: 'Vrati broj redova i komada po grupi umesto stavki' },
        limit: { type: 'integer', description: 'Najviše stavki (podrazumevano 20; najviše koliko dozvoli podešavanje agenta, obično 50)' }
      },
      additionalProperties: false
    }
  },
  async run(input, env) {
    return guard(async () => {
      let rows: NavAssignment[] = await assignments();
      if (input.zaposleni) { const no = employeeFromToken(input.zaposleni, env); rows = rows.filter(r => r.holder === no); }
      if (input.vrsta) rows = rows.filter(r => r.kind === String(input.vrsta).toUpperCase());
      if (input.sifra) { const s = new Set(list(input.sifra)); rows = rows.filter(r => s.has(r.code)); }
      if (input.tekst) { const ws = words(input.tekst); rows = rows.filter(r => hasWords(r.description, ws)); }
      if (input.status) { const st = normSearchText(String(input.status)); rows = rows.filter(r => normSearchText(r.status) === st); }
      const pieces = rows.reduce((a, r) => a + r.remaining, 0);
      const base = { ukupno: rows.length, ukupno_komada: pieces, napomena: VIEW_NOTE };
      if (input.grupisi_po) {
        const key = (r: NavAssignment) => input.grupisi_po === 'vrsta' ? r.kind : input.grupisi_po === 'status' ? r.status
          : input.grupisi_po === 'zaposleni' ? (holderOut(r.holder, env) || '(bez zaduženja)') : r.code;
        const g = new Map<string, { naziv: string; redova: number; komada: number }>();
        for (const r of rows) { const k = key(r); const x = g.get(k) || { naziv: k, redova: 0, komada: 0 }; x.redova++; x.komada += r.remaining; g.set(k, x); }
        return { ...base, grupe: [...g.values()].sort((a, b) => b.komada - a.komada).slice(0, env.exportRows || env.maxRows || MAX_ROWS) };
      }
      const shown = rows.sort((a, b) => a.code.localeCompare(b.code) || a.date.localeCompare(b.date)).slice(0, limitOf(input.limit, env));
      return {
        ...base, prikazano: shown.length,
        stavke: await Promise.all(shown.map(async r => ({
          vrsta: r.kind, sifra: r.code, naziv: await maskText(r.description, env.sessionId), datum: r.date || null, dokument: r.document || null,
          kolicina: r.quantity, preostalo: r.remaining, status: r.status, zaduzeno: holderOut(r.holder, env),
          zaposleni_u_hr: r.hrStatus || null, lokacija: r.location || null, grupa: r.group || null
        })))
      };
    });
  }
});

/* ---------- osnovna sredstva ---------- */
async function faOut(f: NavFixedAsset, env: ToolEnv) {
  return {
    oznaka: f.no, naziv: await maskText(f.description, env.sessionId), inventarski_broj_nav: f.inventoryNo || null,
    potklasa: f.subclass || null, status: faStatus(f), it_oznaka: f.it, zaduzeno: holderOut(f.employee, env)
  };
}

tools.push({
  anyOf: ANY_OF, sectionOnly: true,
  label: 'Čitam osnovna sredstva iz NAV-a',
  def: {
    name: 'nav_osnovna_sredstva',
    description: `${ONLY_ON_REQUEST} Osnovna sredstva iz NAV tabele osnovnih sredstava (sva, ne samo IT): oznaka OS… (ista kao inventarski broj u evidenciji platforme), naziv, NAV inventarni broj, potklasa, status (Aktivno/Neaktivno/U pripremi), da li je označeno kao IT i zaduženi zaposleni (Z-n). Bez vrednosti. Zadaj bar jedan filter.`,
    inputSchema: {
      type: 'object',
      properties: {
        oznaka: { type: 'string', description: 'Oznaka OS…; više odvoji zarezom' },
        inventarski_broj_nav: { type: 'string', description: 'NAV inventarni broj (npr. 00153)' },
        zaposleni: { type: 'string', description: 'Oznaka zaposlenog (Z-n)' },
        tekst: { type: 'string', description: 'Reči iz naziva (sve moraju postojati)' },
        potklasa: { type: 'string', description: 'Potklasa, npr. 12RAČUNARI' },
        status: { type: 'string', enum: ['Aktivno', 'Neaktivno', 'U pripremi'] },
        samo_it: { type: 'boolean', description: 'Samo osnovna sredstva označena kao IT' },
        limit: { type: 'integer', description: 'Najviše stavki (podrazumevano 20; najviše koliko dozvoli podešavanje agenta, obično 50)' }
      },
      additionalProperties: false
    }
  },
  async run(input, env) {
    if (!['oznaka', 'inventarski_broj_nav', 'zaposleni', 'tekst', 'potklasa', 'status', 'samo_it'].some(k => input[k] !== undefined && input[k] !== '')) {
      throw new ToolInputError('Zadaj bar jedan filter (npr. oznaka, zaposleni ili tekst).');
    }
    return guard(async () => {
      let rows = (await fixedAssets()).list;
      if (input.oznaka) { const s = new Set(list(input.oznaka)); rows = rows.filter(f => s.has(f.no)); }
      if (input.inventarski_broj_nav) { const v = String(input.inventarski_broj_nav).trim(); rows = rows.filter(f => f.inventoryNo === v); }
      if (input.zaposleni) { const no = employeeFromToken(input.zaposleni, env); rows = rows.filter(f => f.employee === no); }
      if (input.tekst) { const ws = words(input.tekst); rows = rows.filter(f => hasWords(f.description, ws)); }
      if (input.potklasa) { const p = normSearchText(String(input.potklasa)); rows = rows.filter(f => normSearchText(f.subclass) === p); }
      if (input.status) rows = rows.filter(f => faStatus(f) === input.status);
      if (input.samo_it) rows = rows.filter(f => f.it);
      const shown = rows.slice().sort((a, b) => a.no.localeCompare(b.no)).slice(0, limitOf(input.limit, env));
      return { ukupno: rows.length, prikazano: shown.length, stavke: await Promise.all(shown.map(f => faOut(f, env))) };
    });
  }
});

/* ---------- artikal: šifarnik i stanje po lokaciji ---------- */
tools.push({
  anyOf: ANY_OF, sectionOnly: true,
  label: 'Čitam artikle iz NAV-a',
  def: {
    name: 'nav_artikal',
    description: `${ONLY_ON_REQUEST} Artikli iz NAV šifarnika. Sa sifra: podaci o artiklu i trenutno stanje po lokaciji (zbir preostale količine). Sa tekst: pretraga šifarnika po rečima iz naziva (bez stanja). Grupa proizvoda je samo informacija i ne određuje vrstu uređaja.`,
    inputSchema: {
      type: 'object',
      properties: {
        sifra: { type: 'string', description: 'Šifra artikla (A…); više odvoji zarezom, najviše 20' },
        tekst: { type: 'string', description: 'Reči iz naziva (sve moraju postojati)' },
        limit: { type: 'integer', description: 'Najviše artikala pri pretrazi (podrazumevano 20; najviše koliko dozvoli podešavanje agenta, obično 50)' }
      },
      additionalProperties: false
    }
  },
  async run(input, env) {
    if (!input.sifra && !input.tekst) throw new ToolInputError('Zadaj sifra ili tekst.');
    return guard(async () => {
      if (input.sifra) {
        const nos = list(input.sifra, 20);
        const [items, stock] = await Promise.all([itemsByNo(nos), stockByLocation(nos)]);
        const found = new Set(items.map(i => i.no));
        return {
          ukupno: items.length,
          stavke: items.map(i => ({ sifra: i.no, naziv: i.description, jedinica: i.unit || null, grupa: i.group || null, kategorija: i.category || null, stanje: stock.get(i.no) || [] })),
          nije_pronadjeno: nos.filter(n => !found.has(n))
        };
      }
      const r = await searchItems(String(input.tekst), limitOf(input.limit, env));
      return { ukupno: r.total, prikazano: r.items.length, stavke: r.items.map(i => ({ sifra: i.no, naziv: i.description, jedinica: i.unit || null, grupa: i.group || null })) };
    });
  }
});

/* ==========================================================================
   POREĐENJE EVIDENCIJE I NAV-a (radi kod)
   ========================================================================== */
type Diff = 'poklapa_se' | 'samo_u_evidenciji' | 'samo_u_nav' | 'drugi_zaposleni' | 'razlika_kolicine' | 'razlika_statusa';
const DIFFS: Diff[] = ['samo_u_evidenciji', 'samo_u_nav', 'drugi_zaposleni', 'razlika_kolicine', 'razlika_statusa', 'poklapa_se'];

interface LocalRow { id: number; name: string; inventory_no: string; employee_no: string; category_name: string; status_name: string }

tools.push({
  anyOf: ANY_OF, sectionOnly: true,
  label: 'Poredim evidenciju sa NAV-om',
  def: {
    name: 'uporedi_sa_nav',
    description: `${ONLY_ON_REQUEST} Poredi evidenciju platforme sa NAV-om i vraća razlike (poređenje radi kod; ne poredi spiskove sam). Osnovna sredstva se uparuju po oznaci OS… (jedan na jedan), sitni inventar po zaposlenom i artiklu A… (po broju komada prema zaduženjima iz NAV-a). Filteri zaposleni, kategorija, status i lokacija se primenjuju na evidenciju platforme (isto kao pretrazi_opremu). Vraća zbir po vrsti razlike, napomene i do 50 stavki (granica se podešava po agentu) razlika (bez stavki koje se poklapaju, osim ako se traže). Može biti izvor za napravi_excel / napravi_pdf.`,
    inputSchema: {
      type: 'object',
      properties: {
        zaposleni: { type: 'string', description: 'Oznaka zaposlenog (Z-n); bez nje se porede sve stavke u filteru' },
        kategorija: { type: 'string', description: 'Kategorija iz evidencije (npr. LAPTOP); više odvoji zarezom' },
        status: { type: 'string', description: 'Status iz evidencije; više odvoji zarezom' },
        lokacija: { type: 'string', description: 'Lokacija iz evidencije' },
        poredi: { type: 'string', enum: ['sve', 'os', 'si'], description: 'Osnovna sredstva, sitni inventar ili oba (podrazumevano oba)' },
        razlike: { type: 'array', items: { type: 'string', enum: DIFFS }, description: 'Koje vrste prikazati (podrazumevano sve osim poklapa_se)' },
        limit: { type: 'integer', description: 'Najviše stavki (podrazumevano 20; najviše koliko dozvoli podešavanje agenta, obično 50)' }
      },
      additionalProperties: false
    }
  },
  async run(input, env) {
    return guard(async () => {
      const mode = (['os', 'si'].includes(String(input.poredi)) ? input.poredi : 'sve') as 'sve' | 'os' | 'si';
      const emp = input.zaposleni ? employeeFromToken(input.zaposleni, env) : '';
      const localFilter = { zaposleni: input.zaposleni, kategorija: input.kategorija, status: input.status, lokacija: input.lokacija };
      const narrowed = !!(input.kategorija || input.status || input.lokacija);
      const db = getDb();
      const sel = `SELECT e.id, e.name, e.inventory_no, e.employee_no, c.name AS category_name, s.name AS status_name`;
      const f = equipmentFilter(localFilter, env);
      const local = db.prepare(`${sel} ${FROM} WHERE ${f.where}`).all(...f.params) as LocalRow[];
      // sve stavke evidencije na koje korisnik ima pravo: da stavka van filtera ne ispadne „samo u NAV-u“
      const fAll = equipmentFilter({}, env);
      const allLocal = db.prepare(`${sel} ${FROM} WHERE ${fAll.where}`).all(...fAll.params) as LocalRow[];

      const key = (v: string) => String(v || '').trim().toUpperCase();
      const isOs = (v: string) => /^OS\d/.test(key(v));
      const isSi = (v: string) => /^A\d/.test(key(v));
      const out: any[] = [];
      const add = (razlika: Diff, x: Record<string, unknown>) => out.push({ razlika, ...x });
      const notes: string[] = [];
      let notComparable = 0;
      for (const r of local) if (!isOs(r.inventory_no) && !isSi(r.inventory_no)) notComparable++;
      if (notComparable) notes.push(`${notComparable} stavki iz evidencije nema inventarski broj OS… ili A…, pa ne mogu da se porede.`);

      /* ---- osnovna sredstva ---- */
      if (mode !== 'si') {
        const fa = await fixedAssets();
        const byKey = new Map<string, LocalRow[]>();
        for (const r of local) if (isOs(r.inventory_no)) { const k = key(r.inventory_no); byKey.set(k, [...(byKey.get(k) || []), r]); }
        for (const [k, rows] of byKey) {
          const n = fa.byNo.get(k);
          const r0 = rows[0];
          const localEmps = [...new Set(rows.map(r => key(r.employee_no)).filter(Boolean))];
          const lActive = rows.some(r => localActive(r.status_name));
          const base = {
            vrsta: 'OS', sifra: k, naziv_evidencija: r0.name || null, naziv_nav: n ? n.description : null,
            zaduzeno_evidencija: localEmps.map(e => holderOut(e, env)).join(', ') || null,
            zaduzeno_nav: n ? holderOut(n.employee, env) : null,
            status_evidencija: [...new Set(rows.map(r => r.status_name || '(nije uneto)'))].join(', '),
            status_nav: n ? faStatus(n) : null,
            redova_u_evidenciji: rows.length, veza: `uni:oprema/${r0.id}`
          };
          if (!n) { add('samo_u_evidenciji', base); continue; }
          const sameEmp = localEmps.length <= 1 && (localEmps[0] || '') === n.employee;
          // neaktivno na obe strane (rashodovano/prodato i neaktivno u NAV-u): NAV tada briše zaduženog, pa se zaduženje ne poredi
          if (!lActive && n.inactive) add('poklapa_se', base);
          else if (!sameEmp) add('drugi_zaposleni', base);
          else if (lActive !== !n.inactive) add('razlika_statusa', base);
          else add('poklapa_se', base);
        }
        // samo u NAV-u: IT osnovna sredstva iz pogleda (aktivna i u pripremi) kojih nema nigde u evidenciji
        if (emp || !narrowed) {
          const allOs = new Set(allLocal.filter(r => isOs(r.inventory_no)).map(r => key(r.inventory_no)));
          const navOs = (await assignments()).filter(a => a.kind === 'OS' && a.status !== 'Neaktivno' && (!emp || a.holder === emp));
          for (const a of navOs) {
            if (allOs.has(a.code)) continue;
            add('samo_u_nav', { vrsta: 'OS', sifra: a.code, naziv_evidencija: null, naziv_nav: a.description, zaduzeno_evidencija: null, zaduzeno_nav: holderOut(a.holder, env), status_evidencija: null, status_nav: a.status });
          }
          if (emp && narrowed) notes.push('Stavke „samo_u_nav“ nisu filtrirane po kategoriji, statusu ni lokaciji, jer NAV te podatke nema.');
        } else {
          notes.push('Bez zaposlenog, a uz filter kategorije, statusa ili lokacije, „samo_u_nav“ se ne računa (NAV nema te podatke).');
        }
      }

      /* ---- sitni inventar (po zaposlenom i artiklu) ---- */
      if (mode !== 'os') {
        const navSi = (await assignments()).filter(a => a.kind === 'SI');
        const pairKey = (e: string, a: string) => `${key(e)}|${key(a)}`;
        const navPairs = new Map<string, { qty: number; desc: string; holder: string; code: string }>();
        for (const a of navSi) {
          const pk = pairKey(a.holder, a.code);
          const x = navPairs.get(pk) || { qty: 0, desc: a.description, holder: a.holder, code: a.code };
          x.qty += a.remaining; navPairs.set(pk, x);
        }
        const navHolders = new Map<string, Set<string>>();
        for (const x of navPairs.values()) { const s = navHolders.get(x.code) || new Set(); s.add(x.holder); navHolders.set(x.code, s); }

        const localPairs = new Map<string, { rows: LocalRow[]; emp: string; code: string }>();
        let unassigned = 0;
        for (const r of local) {
          if (!isSi(r.inventory_no)) continue;
          if (!localActive(r.status_name)) continue; // rashodovano/prodato se ne računa u zaduženja
          if (!key(r.employee_no)) { unassigned++; continue; }
          const pk = pairKey(r.employee_no, r.inventory_no);
          const x = localPairs.get(pk) || { rows: [], emp: key(r.employee_no), code: key(r.inventory_no) };
          x.rows.push(r); localPairs.set(pk, x);
        }
        if (unassigned) notes.push(`${unassigned} stavki sitnog inventara u evidenciji nije zaduženo ni na koga, pa se ne porede sa zaduženjima iz NAV-a.`);
        for (const [pk, x] of localPairs) {
          const n = navPairs.get(pk);
          const others = [...(navHolders.get(x.code) || [])].filter(h => h !== x.emp);
          const base = {
            vrsta: 'SI', sifra: x.code, naziv_evidencija: x.rows[0].name || null, naziv_nav: n ? n.desc : null,
            zaduzeno_evidencija: holderOut(x.emp, env), zaduzeno_nav: n ? holderOut(n.holder, env) : null,
            kolicina_evidencija: x.rows.length, kolicina_nav: n ? n.qty : 0,
            u_nav_zaduzeno_i_na: others.slice(0, 5).map(h => holderOut(h, env)).join(', ') || null,
            veza: `uni:oprema/${x.rows[0].id}`
          };
          if (!n) add('samo_u_evidenciji', base);
          else if (n.qty !== x.rows.length) add('razlika_kolicine', base);
          else add('poklapa_se', base);
        }
        if (emp || !narrowed) {
          const allPairs = new Set(allLocal.filter(r => isSi(r.inventory_no) && localActive(r.status_name) && key(r.employee_no)).map(r => pairKey(r.employee_no, r.inventory_no)));
          for (const [pk, n] of navPairs) {
            if (emp && n.holder !== emp) continue;
            if (localPairs.has(pk) || allPairs.has(pk)) continue;
            add('samo_u_nav', { vrsta: 'SI', sifra: n.code, naziv_evidencija: null, naziv_nav: n.desc, zaduzeno_evidencija: null, zaduzeno_nav: holderOut(n.holder, env), kolicina_evidencija: 0, kolicina_nav: n.qty });
          }
        }
        notes.push(VIEW_NOTE);
      }

      const zbir: Record<string, number> = {};
      for (const d of DIFFS) zbir[d] = out.filter(o => o.razlika === d).length;
      const want = new Set<Diff>(Array.isArray(input.razlike) && input.razlike.length ? input.razlike : DIFFS.filter(d => d !== 'poklapa_se'));
      const picked = out.filter(o => want.has(o.razlika)).sort((a, b) => DIFFS.indexOf(a.razlika) - DIFFS.indexOf(b.razlika) || String(a.sifra).localeCompare(String(b.sifra)));
      const shown = picked.slice(0, limitOf(input.limit, env));
      for (const s of shown) { if (s.naziv_evidencija) s.naziv_evidencija = await maskText(s.naziv_evidencija, env.sessionId); if (s.naziv_nav) s.naziv_nav = await maskText(s.naziv_nav, env.sessionId); }
      // stavke pre ostalih nizova: izvor za Excel/PDF uzima prvi niz objekata
      return { ukupno: picked.length, prikazano: shown.length, stavke: shown, zbir, napomene: notes };
    });
  }
});

export const NAV_TOOLS = tools;
