import { getDb } from '../../../db/sqlite';
import { NETWORK_CATEGORY_IDS } from '../../../db/networkEquipmentDb';
import { levelFor } from '../../accessService';
import { normSearchText } from '../../../utils/searchMatch';
import { employeeNoForToken, maskText, tokenFor } from '../masking';
import { DataTool, ToolEnv, ToolInputError } from './types';

/**
 * ==========================================================================
 * AI - alati sekcije EVIDENCIJA (samo čitanje; poglavlje 7 plana)
 *  - najviše 50 redova po odgovoru + ukupan broj; sabiranje i skraćivanje u kodu
 *  - zaposleni se vraćaju samo kao token (Z-n); slobodan tekst iz baze prolazi kroz maskiranje
 *  - license_key se nikad ne čita; MTS brojevi (kategorija 46) su isključeni
 *  - upit sastavlja kod (samo dozvoljena polja i filteri): model nikad ne piše SQL
 * ==========================================================================
 */

const MTS_CATEGORY = 46;
const NODE_CATEGORY = 16;
const MAX_ROWS = 50;
const DEFAULT_ROWS = 20;

const has = (env: ToolEnv, key: string) => levelFor(env.access, key) !== 'none';

/** Kategorije koje korisnik sme da vidi (po podsekcijama: računarska oprema, mrežna oprema, čvorišta) */
function allowedCategoryIds(env: ToolEnv): number[] {
  const all = (getDb().prepare('SELECT id FROM equipment_categories').all() as { id: number }[]).map(r => r.id).filter(id => id !== MTS_CATEGORY);
  const net = new Set(NETWORK_CATEGORY_IDS);
  const out: number[] = [];
  for (const id of all) {
    if (id === NODE_CATEGORY) { if (has(env, 'evidencija.cvorista') || has(env, 'evidencija.mrezna_oprema')) out.push(id); }
    else if (net.has(id)) { if (has(env, 'evidencija.mrezna_oprema')) out.push(id); }
    else if (has(env, 'evidencija.oprema')) out.push(id);
  }
  return out;
}

const likeParam = (v: unknown): string => `%${normSearchText(String(v ?? '').trim()).replace(/[\\%_]/g, ch => '\\' + ch)}%`;
const clip = (v: unknown, n = 200): string => { const s = String(v ?? '').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
/** Broj redova: za model najviše env.maxRows (podešavanje agenta, obično 50); pri izvozu u Excel (env.exportRows) svi redovi do granice izvoza */
const limitOf = (v: unknown, env: ToolEnv): number => env.exportRows ? env.exportRows : Math.min(Math.max(Math.round(Number(v) || DEFAULT_ROWS), 1), env.maxRows || MAX_ROWS);

/** Zajednički deo upita za opremu: filteri iz ulaza, samo dozvoljene kategorije */
export function equipmentFilter(input: any, env: ToolEnv): { where: string; params: unknown[] } {
  const where: string[] = ['e.category_id IS NOT NULL'];
  const params: unknown[] = [];
  const cats = allowedCategoryIds(env);
  if (!cats.length) throw new ToolInputError('Nemate pravo na pregled opreme.');
  where.push(`e.category_id IN (${cats.join(',')})`);

  const like = (cols: string[], v: unknown) => {
    where.push('(' + cols.map(c => `unorm(${c}) LIKE ? ESCAPE '\\'`).join(' OR ') + ')');
    cols.forEach(() => params.push(likeParam(v)));
  };
  if (input.tekst) {
    // svaka reč mora da postoji u nekom od polja
    for (const w of String(input.tekst).split(/\s+/).filter(Boolean).slice(0, 5)) like(['e.name', 'e.inventory_no', 'e.comment', 'e.description', 'e.group_name'], w);
  }
  if (input.inventarski_broj) like(['e.inventory_no'], input.inventarski_broj);
  /**
   * Šifarnik: više vrednosti odvojenih zarezom (ILI). Vrednost koja je tačan naziv iz šifarnika traži se tačno
   * (ISPRAVNO ne sme da vrati NEISPRAVNO ni ISPRAVNO U RC, ŠTAMPAC ne sme BARKOD ŠTAMPAC); ostalo kao deo naziva.
   */
  const codeList = (col: string, table: string, v: unknown) => {
    const vals = String(v).split(',').map(s => s.trim()).filter(Boolean).slice(0, 15);
    if (!vals.length) return;
    const exact = getDb().prepare(`SELECT 1 FROM ${table} WHERE unorm(name) = ?`);
    const parts: string[] = [];
    for (const x of vals) {
      const nx = normSearchText(x);
      if (exact.get(nx)) { parts.push(`unorm(${col}) = ?`); params.push(nx); }
      else { parts.push(`unorm(${col}) LIKE ? ESCAPE '\\'`); params.push(likeParam(x)); }
    }
    where.push('(' + parts.join(' OR ') + ')');
  };
  if (input.kategorija) codeList('c.name', 'equipment_categories', input.kategorija);
  if (input.status) codeList('s.name', 'equipment_statuses', input.status);
  if (input.lokacija) codeList('l.name', 'equipment_locations', input.lokacija);
  if (input.zgrada) like(['b.name'], input.zgrada);
  if (input.soba) like(['r.code', 'r.short_desc'], input.soba);
  if (input.ip) like(['d.ip_address'], input.ip);
  if (input.mac) like(['d.mac_address'], input.mac);
  if (input.zaposleni) {
    const no = employeeNoForToken(env.sessionId, String(input.zaposleni));
    if (!no) throw new ToolInputError(`Nepoznata oznaka zaposlenog „${clip(input.zaposleni, 20)}“. Koristi samo oznake (Z-n) koje su vraćene u ovom razgovoru.`);
    where.push('e.employee_no = ?');
    params.push(no);
  }
  return { where: where.join(' AND '), params };
}

export const FROM = `
  FROM equipment e
  LEFT JOIN equipment_categories c ON c.id = e.category_id
  LEFT JOIN equipment_statuses s ON s.id = e.status_id
  LEFT JOIN equipment_locations l ON l.id = e.location_id
  LEFT JOIN equipment_buildings b ON b.id = e.building_id
  LEFT JOIN equipment_rooms r ON r.id = e.room_id
  LEFT JOIN equipment_details d ON d.equipment_id = e.id`;

const FILTER_PROPS = {
  tekst: { type: 'string', description: 'Slobodan tekst: traži se u nazivu, inventarskom broju, komentaru i opisu (sve reči moraju postojati)' },
  kategorija: { type: 'string', description: 'Kategorija (npr. LAPTOP, SWITCH, ŠTAMPAC). Više kategorija odvoji zarezom: "LAPTOP, RACUNAR, MONITOR". Tačan naziv iz šifarnika traži se tačno (ŠTAMPAC ne vraća BARKOD ŠTAMPAC), inače deo naziva.' },
  status: { type: 'string', description: 'Status (npr. ISPRAVNO, NEISPRAVNO, RASHODOVANO); više odvoji zarezom. Tačan naziv se traži tačno: ISPRAVNO vraća samo ISPRAVNO, bez NEISPRAVNO i ISPRAVNO U RC.' },
  lokacija: { type: 'string', description: 'Lokacija (npr. LJUBIĆ, MOTOREMONT, KONAREVO); više odvoji zarezom' },
  zgrada: { type: 'string', description: 'Naziv zgrade' },
  soba: { type: 'string', description: 'Šifra ili kratak opis sobe' },
  inventarski_broj: { type: 'string', description: 'Inventarski broj' },
  ip: { type: 'string', description: 'IP adresa (ceo ili deo)' },
  mac: { type: 'string', description: 'MAC adresa (ceo ili deo)' },
  zaposleni: { type: 'string', description: 'Oznaka zaposlenog (Z-n) iz prethodnih odgovora; vraća opremu zaduženu na tu osobu' }
};

async function rowOut(r: any, env: ToolEnv) {
  return {
    id: r.id,
    naziv: r.name || null,
    kategorija: r.category_name,
    status: r.status_name,
    inventarski_broj: r.inventory_no && r.inventory_no !== '-' ? r.inventory_no : null,
    lokacija: r.location_name,
    zgrada: r.building_name,
    soba: r.room_code ? `${r.room_code}${r.room_desc ? ' ' + r.room_desc : ''}` : null,
    zaduzeno: r.employee_no ? tokenFor(env.sessionId, r.employee_no) : null,
    // za model se prazno polje izostavlja (manje tokena); u Excel izvozu kolona postoji uvek
    ip: r.ip_address || (env.exportRows ? null : undefined),
    veza: `uni:oprema/${r.id}`
  };
}

const tools: DataTool[] = [];

/* ---------- pretraga ---------- */
tools.push({
  anyOf: ['evidencija.oprema', 'evidencija.mrezna_oprema', 'evidencija.cvorista'],
  fast: true,
  label: 'Pretražujem opremu',
  def: {
    name: 'pretrazi_opremu',
    description: 'Pretražuje evidenciju opreme (računari, laptopovi, štampači, monitori, switchevi i druga oprema) po filterima. Filteri se kombinuju (I). Vraća ukupan broj pogodaka i do 50 stavki (granica se podešava po agentu) (podrazumevano 20). Sva evidencija je IT oprema: za „računarsku“, „IT“ ili „svu“ opremu ne zadaji kategoriju, osim ako korisnik navede vrste. Zaduženi zaposleni se vraćaju samo kao oznaka (Z-n).',
    inputSchema: { type: 'object', properties: { ...FILTER_PROPS, limit: { type: 'integer', description: 'Najviše stavki (podrazumevano 20; najviše koliko dozvoli podešavanje agenta, obično 50)' } }, additionalProperties: false }
  },
  async run(input, env) {
    const f = equipmentFilter(input, env);
    const db = getDb();
    const total = (db.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${f.where}`).get(...f.params) as { n: number }).n;
    const rows = db.prepare(`
      SELECT e.id, e.name, e.inventory_no, e.employee_no, c.name AS category_name, s.name AS status_name, l.name AS location_name,
             b.name AS building_name, r.code AS room_code, r.short_desc AS room_desc, d.ip_address
      ${FROM} WHERE ${f.where} ORDER BY e.name COLLATE NOCASE LIMIT ?`).all(...f.params, limitOf(input.limit, env)) as any[];
    return { ukupno: total, prikazano: rows.length, stavke: await Promise.all(rows.map(r => rowOut(r, env))) };
  }
});

/* ---------- brojanje i grupisanje ---------- */
tools.push({
  anyOf: ['evidencija.oprema', 'evidencija.mrezna_oprema', 'evidencija.cvorista'],
  fast: true,
  label: 'Brojim opremu',
  def: {
    name: 'broji_opremu',
    description: 'Broji opremu po istim filterima kao pretraga i opciono grupiše rezultat (po kategoriji, statusu, lokaciji ili zgradi). Koristi za pitanja „koliko ima...“.',
    inputSchema: { type: 'object', properties: { ...FILTER_PROPS, grupisi_po: { type: 'string', enum: ['kategorija', 'status', 'lokacija', 'zgrada'], description: 'Po čemu se rezultat grupiše' } }, additionalProperties: false }
  },
  async run(input, env) {
    const f = equipmentFilter(input, env);
    const db = getDb();
    const total = (db.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${f.where}`).get(...f.params) as { n: number }).n;
    const col = ({ kategorija: 'c.name', status: 's.name', lokacija: 'l.name', zgrada: 'b.name' } as Record<string, string>)[String(input.grupisi_po || '')];
    if (!col) return { ukupno: total };
    const groups = db.prepare(`SELECT COALESCE(${col}, '(nije uneto)') AS naziv, COUNT(*) AS broj ${FROM} WHERE ${f.where} GROUP BY 1 ORDER BY broj DESC LIMIT ${env.exportRows || env.maxRows || MAX_ROWS}`).all(...f.params);
    return { ukupno: total, grupe: groups };
  }
});

/* ---------- detalji i istorija ---------- */
function assertVisible(id: number, env: ToolEnv): any {
  const cats = allowedCategoryIds(env);
  const row = getDb().prepare(`
    SELECT e.*, c.name AS category_name, s.name AS status_name, l.name AS location_name, b.name AS building_name, r.code AS room_code, r.short_desc AS room_desc,
           d.os, d.ip_address, d.mac_address, d.ram, d.processor, d.disk_type, d.disk_capacity, d.monitor, d.gpu, d.motherboard
    ${FROM} WHERE e.id = ?`).get(id) as any;
  if (!row || !cats.includes(row.category_id)) throw new ToolInputError('Stavka ne postoji ili nemate pravo da je vidite.');
  return row;
}

tools.push({
  anyOf: ['evidencija.oprema', 'evidencija.mrezna_oprema', 'evidencija.cvorista'],
  fast: true,
  label: 'Čitam detalje stavke',
  def: {
    name: 'detalji_opreme',
    description: 'Vraća sve podatke o jednoj stavci opreme (specifikacija, lokacija, zaduženje, komentar) po ID-ju iz pretrage.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer', description: 'ID stavke' } }, required: ['id'], additionalProperties: false }
  },
  async run(input, env) {
    const r = assertVisible(Number(input.id), env);
    const sw = (getDb().prepare('SELECT COUNT(*) AS n FROM equipment_software WHERE equipment_id = ?').get(r.id) as { n: number }).n;
    const hist = (getDb().prepare('SELECT COUNT(*) AS n FROM equipment_history WHERE equipment_id = ?').get(r.id) as { n: number }).n;
    return {
      ...(await rowOut(r, env)),
      datum_prijema: r.date_arrived || null,
      datum_nabavke: r.date_purchased || null,
      grupa: r.group_name || null,
      opis: await maskText(clip(r.description, 300), env.sessionId),
      komentar: await maskText(clip(r.comment, 300), env.sessionId),
      sistem: { os: r.os, procesor: r.processor, ram: r.ram, disk: [r.disk_type, r.disk_capacity].filter(Boolean).join(' '), grafika: r.gpu, monitor: r.monitor, mac: r.mac_address },
      broj_softvera: sw,
      broj_zapisa_istorije: hist
    };
  }
});

tools.push({
  anyOf: ['evidencija.oprema', 'evidencija.mrezna_oprema', 'evidencija.cvorista'],
  label: 'Čitam istoriju stavke',
  def: {
    name: 'istorija_opreme',
    description: 'Vraća istoriju (zabeleške i intervencije) jedne stavke opreme, od najnovijeg zapisa. Najviše 30 zapisa.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer', description: 'ID stavke' }, limit: { type: 'integer', description: 'Najviše zapisa (1-30)' } }, required: ['id'], additionalProperties: false }
  },
  async run(input, env) {
    const r = assertVisible(Number(input.id), env);
    const lim = env.exportRows || Math.min(Math.max(Math.round(Number(input.limit) || 15), 1), 30);
    const rows = getDb().prepare('SELECT date, note FROM equipment_history WHERE equipment_id = ? ORDER BY date DESC, id DESC LIMIT ?').all(r.id, lim) as any[];
    const total = (getDb().prepare('SELECT COUNT(*) AS n FROM equipment_history WHERE equipment_id = ?').get(r.id) as { n: number }).n;
    return { oprema: r.name, ukupno: total, zapisi: await Promise.all(rows.map(async h => ({ datum: h.date, beleska: await maskText(clip(h.note, 300), env.sessionId) }))) };
  }
});

/* ---------- linije i čvorišta ---------- */
tools.push({
  anyOf: ['evidencija.linije', 'evidencija.cvorista'],
  label: 'Pretražujem linije',
  def: {
    name: 'pretrazi_linije',
    description: 'Pretražuje mrežne i telefonske linije (zidne utičnice, patch panel portovi) po sobi, čvorištu ili patch panelu. Vraća trasu i opis.',
    inputSchema: {
      type: 'object',
      properties: {
        soba: { type: 'string', description: 'Šifra ili kratak opis sobe' },
        cvor: { type: 'string', description: 'Naziv čvorišta (rack ormana)' },
        patch_panel: { type: 'string', description: 'Šifra patch panela' },
        limit: { type: 'integer', description: 'Najviše linija (podrazumevano 20; najviše koliko dozvoli podešavanje agenta, obično 50)' }
      },
      additionalProperties: false
    }
  },
  async run(input, env) {
    const where: string[] = ['1=1'];
    const params: unknown[] = [];
    const like = (cols: string[], v: unknown) => { where.push('(' + cols.map(c => `unorm(${c}) LIKE ? ESCAPE '\\'`).join(' OR ') + ')'); cols.forEach(() => params.push(likeParam(v))); };
    if (input.soba) like(['r.code', 'r.short_desc'], input.soba);
    if (input.cvor) like(['n.name'], input.cvor);
    if (input.patch_panel) like(['ln.patch_panel_code'], input.patch_panel);
    const base = `FROM equipment_lines ln LEFT JOIN equipment_rooms r ON r.id = ln.room_id LEFT JOIN equipment n ON n.id = ln.cvor_id WHERE ${where.join(' AND ')}`;
    const total = (getDb().prepare(`SELECT COUNT(*) AS n ${base}`).get(...params) as { n: number }).n;
    const rows = getDb().prepare(`SELECT ln.id, ln.wall_socket_no, ln.patch_panel_code, ln.route_description, ln.description, r.code AS room_code, r.short_desc AS room_desc, n.id AS node_id, n.name AS node_name ${base} ORDER BY r.code, ln.wall_socket_no LIMIT ?`).all(...params, limitOf(input.limit, env)) as any[];
    return {
      ukupno: total, prikazano: rows.length,
      linije: await Promise.all(rows.map(async l => ({
        id: l.id, uticnica: l.wall_socket_no, patch_panel: l.patch_panel_code || null,
        soba: l.room_code ? `${l.room_code}${l.room_desc ? ' ' + l.room_desc : ''}` : null, cvoriste: l.node_name || null,
        trasa: await maskText(clip(l.route_description, 250), env.sessionId), opis: await maskText(clip(l.description, 250), env.sessionId),
        veza: `uni:linija/${l.id}`
      })))
    };
  }
});

/* ---------- softver ---------- */
tools.push({
  anyOf: ['evidencija.software'],
  label: 'Čitam softver',
  def: {
    name: 'softver_uredjaja',
    description: 'Vraća instaliran softver na jednom uređaju (proizvođač, naziv, da li je licenciran). Licencni ključevi nisu dostupni.',
    inputSchema: { type: 'object', properties: { oprema_id: { type: 'integer', description: 'ID uređaja' } }, required: ['oprema_id'], additionalProperties: false }
  },
  async run(input, env) {
    const eq = getDb().prepare('SELECT id, name, category_id FROM equipment WHERE id = ?').get(Number(input.oprema_id)) as any;
    if (!eq || eq.category_id === MTS_CATEGORY) throw new ToolInputError('Uređaj ne postoji.');
    const rows = getDb().prepare('SELECT vendor, name, is_licensed, license_key, note FROM equipment_software WHERE equipment_id = ? ORDER BY name').all(eq.id) as any[];
    return {
      uredjaj: eq.name, ukupno: rows.length,
      softver: await Promise.all(rows.slice(0, env.exportRows || env.maxRows || MAX_ROWS).map(async s => ({
        proizvodjac: s.vendor || null, naziv: s.name, licenciran: !!s.is_licensed, ima_licencni_kljuc: !!(s.license_key && String(s.license_key).trim()),
        napomena: await maskText(clip(s.note, 150), env.sessionId)
      })))
    };
  }
});

tools.push({
  anyOf: ['evidencija.software'],
  label: 'Tražim uređaje sa softverom',
  def: {
    name: 'uredjaji_sa_softverom',
    description: 'Nalazi uređaje na kojima je instaliran softver određenog naziva ili proizvođača; opciono samo licencirane ili nelicencirane.',
    inputSchema: {
      type: 'object',
      properties: { naziv: { type: 'string', description: 'Deo naziva ili proizvođača softvera (npr. WIN, OFFICE)' }, licenciran: { type: 'boolean', description: 'true = samo licencirani, false = samo nelicencirani' }, limit: { type: 'integer', description: 'Najviše uređaja (podrazumevano 20; najviše koliko dozvoli podešavanje agenta, obično 50)' } },
      required: ['naziv'], additionalProperties: false
    }
  },
  async run(input, env) {
    const where = [`(unorm(sw.name) LIKE ? ESCAPE '\\' OR unorm(sw.vendor) LIKE ? ESCAPE '\\')`, `e.category_id <> ${MTS_CATEGORY}`];
    const params: unknown[] = [likeParam(input.naziv), likeParam(input.naziv)];
    if (typeof input.licenciran === 'boolean') { where.push('sw.is_licensed = ?'); params.push(input.licenciran ? 1 : 0); }
    const base = `FROM equipment_software sw JOIN equipment e ON e.id = sw.equipment_id LEFT JOIN equipment_categories c ON c.id = e.category_id WHERE ${where.join(' AND ')}`;
    const total = (getDb().prepare(`SELECT COUNT(DISTINCT e.id) AS n ${base}`).get(...params) as { n: number }).n;
    const rows = getDb().prepare(`SELECT e.id, e.name, e.employee_no, c.name AS category_name, sw.name AS sw_name, sw.is_licensed ${base} ORDER BY e.name COLLATE NOCASE LIMIT ?`).all(...params, limitOf(input.limit, env)) as any[];
    return {
      ukupno_uredjaja: total, prikazano: rows.length,
      uredjaji: rows.map(r => ({ id: r.id, naziv: r.name, kategorija: r.category_name, softver: r.sw_name, licenciran: !!r.is_licensed, zaduzeno: r.employee_no ? tokenFor(env.sessionId, r.employee_no) : null, veza: `uni:oprema/${r.id}` }))
    };
  }
});

/* ---------- šifarnici ---------- */
tools.push({
  anyOf: ['evidencija.sifarnici', 'evidencija.oprema', 'evidencija.mrezna_oprema', 'evidencija.cvorista', 'evidencija.linije', 'evidencija.software'],
  label: 'Čitam šifarnik',
  def: {
    name: 'sifarnici',
    description: 'Vraća šifarnike evidencije: kategorije, statuse, lokacije, zgrade ili sobe (sobe opciono samo za jednu zgradu).',
    inputSchema: {
      type: 'object',
      properties: { vrsta: { type: 'string', enum: ['kategorije', 'statusi', 'lokacije', 'zgrade', 'sobe'], description: 'Koji šifarnik' }, zgrada: { type: 'string', description: 'Samo za sobe: naziv zgrade' } },
      required: ['vrsta'], additionalProperties: false
    }
  },
  async run(input, env) {
    const db = getDb();
    switch (input.vrsta) {
      case 'kategorije':
        return { kategorije: db.prepare(`SELECT c.name AS naziv, CASE WHEN c.is_network = 1 THEN 'mrežna' ELSE 'ostala' END AS tip, (SELECT COUNT(*) FROM equipment e WHERE e.category_id = c.id) AS broj_stavki FROM equipment_categories c WHERE c.id <> ${MTS_CATEGORY} ORDER BY c.name`).all() };
      case 'statusi':
        return { statusi: db.prepare('SELECT s.name AS naziv, (SELECT COUNT(*) FROM equipment e WHERE e.status_id = s.id) AS broj_stavki FROM equipment_statuses s ORDER BY s.id').all() };
      case 'lokacije':
        return { lokacije: db.prepare('SELECT l.name AS naziv, (SELECT COUNT(*) FROM equipment e WHERE e.location_id = l.id) AS broj_stavki FROM equipment_locations l ORDER BY l.name').all() };
      case 'zgrade':
        return { zgrade: db.prepare('SELECT b.name AS naziv, b.code AS sifra, l.name AS lokacija, substr(b.description, 1, 120) AS opis FROM equipment_buildings b LEFT JOIN equipment_locations l ON l.id = b.location_id ORDER BY b.name').all() };
      case 'sobe': {
        const params: unknown[] = [];
        let where = '1=1';
        if (input.zgrada) { where = `unorm(b.name) LIKE ? ESCAPE '\\'`; params.push(likeParam(input.zgrada)); }
        const rows = db.prepare(`SELECT r.code AS sifra, r.floor AS sprat, r.short_desc AS kratak_opis, b.name AS zgrada FROM equipment_rooms r LEFT JOIN equipment_buildings b ON b.id = r.building WHERE ${where} ORDER BY b.name, r.code LIMIT ${env.exportRows || 100}`).all(...params);
        return { ukupno_prikazano: rows.length, sobe: rows };
      }
      default:
        throw new ToolInputError('Nepoznat šifarnik.');
    }
  }
});

export const EVIDENCIJA_TOOLS = tools;
