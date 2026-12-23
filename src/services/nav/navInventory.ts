import sql from 'mssql';

/**
 * ==========================================================================
 * NAV - čitanje opreme za AI alate sekcije Evidencija (docs/NAV_ALAT_PLAN.md)
 *   - samo fiksni, parametrizovani SELECT upiti; WITH (NOLOCK); uvek firma Unipromet d_o_o
 *   - osnovna sredstva: NAV tabela Fixed Asset (121.18), bez vrednosti
 *   - zaduženja: gotov pogled RADNA.dbo.Zaduzenje_SI_OS_racunarska (121.20), čita se kakav jeste;
 *     kolona sa imenom zaposlenog (zaposleni_os) se nikad ne čita
 *   - Item Ledger Entry se čita samo za zadate artikle (nikad cela tabela)
 * Lozinka samo iz .env (isti nalog kao navisionService / legacySyncBridge).
 * ==========================================================================
 */

export class NavUnavailableError extends Error {
  constructor(what = 'NAV') { super(`${what} trenutno nije dostupan, pa podaci iz NAV-a ne mogu da se prikažu.`); }
}

const C = '[Unipromet d_o_o$';

function cfg(server: string, database: string): sql.config {
  return {
    server, database,
    user: process.env.DB_121_20_USER || 'itservices',
    password: process.env.DB_121_20_PASS || '',
    options: { encrypt: false, trustServerCertificate: true, connectTimeout: 6000, requestTimeout: 20000 },
    pool: { max: 3, min: 0, idleTimeoutMillis: 60000 }
  };
}

const pools: Record<string, Promise<sql.ConnectionPool> | null> = {};

async function pool(kind: 'nav' | 'radna'): Promise<sql.ConnectionPool> {
  if (!pools[kind]) {
    const c = kind === 'nav'
      ? cfg(process.env.NAV_DB_HOST || '192.168.121.18', process.env.NAV_DB_NAME || 'unipromet_nav2016')
      : cfg(process.env.DB_121_20_HOST || '192.168.121.20', 'RADNA');
    pools[kind] = new sql.ConnectionPool(c).connect().catch(err => { pools[kind] = null; throw err; });
  }
  return pools[kind]!;
}

async function query<T>(kind: 'nav' | 'radna', text: string, params: Record<string, string> = {}): Promise<T[]> {
  try {
    const req = (await pool(kind)).request();
    for (const [k, v] of Object.entries(params)) req.input(k, sql.NVarChar(200), v);
    return (await req.query(text)).recordset as T[];
  } catch (err) {
    pools[kind] = null;
    console.error(`[NAV] ${kind}: ${(err as Error).message}`);
    throw new NavUnavailableError(kind === 'nav' ? 'NAV' : 'Pogled zaduženja (baza RADNA)');
  }
}

const trim = (v: unknown) => String(v ?? '').trim();

/* ==========================================================================
   OSNOVNA SREDSTVA (keš 15 min, cela tabela je mala)
   ========================================================================== */
export interface NavFixedAsset {
  no: string;             // OS… (= inventarski broj u evidenciji platforme)
  description: string;
  inventoryNo: string;    // NAV Inventory No_ (npr. 00153)
  subclass: string;
  employee: string;       // Responsible Employee (šifra zaposlenog)
  inactive: boolean;
  blocked: boolean;
  it: boolean;            // opis pretrage počinje sa „IT -“ / „IT-“ (isto kao u pogledu zaduženja)
}

/** Status kao u pogledu zaduženja */
export function faStatus(fa: NavFixedAsset): 'Aktivno' | 'Neaktivno' | 'U pripremi' {
  if (!fa.inactive) return 'Aktivno';
  return fa.blocked ? 'Neaktivno' : 'U pripremi';
}

let faCache: { at: number; list: NavFixedAsset[]; byNo: Map<string, NavFixedAsset> } | null = null;
const FA_TTL_MS = 15 * 60 * 1000;

export async function fixedAssets(): Promise<{ list: NavFixedAsset[]; byNo: Map<string, NavFixedAsset> }> {
  if (faCache && Date.now() - faCache.at < FA_TTL_MS) return faCache;
  const rows = await query<any>('nav', `
    SELECT TOP 50000 [No_] AS no, [Description] AS description, [Inventory No_] AS inv, [FA Subclass Code] AS subclass,
           [Responsible Employee] AS emp, [Inactive] AS inactive, [Blocked] AS blocked, [Search Description] AS search
    FROM dbo.${C}Fixed Asset] WITH (NOLOCK)`);
  const list: NavFixedAsset[] = rows.map(r => {
    const search = trim(r.search).toUpperCase();
    return {
      no: trim(r.no).toUpperCase(), description: trim(r.description), inventoryNo: trim(r.inv), subclass: trim(r.subclass),
      employee: trim(r.emp).toUpperCase(), inactive: !!r.inactive, blocked: !!r.blocked,
      it: search.startsWith('IT -') || search.startsWith('IT-')
    };
  });
  faCache = { at: Date.now(), list, byNo: new Map(list.map(f => [f.no, f])) };
  return faCache;
}

/* ==========================================================================
   POGLED ZADUŽENJA (RADNA, keš 5 min; ~1000 redova)
   ========================================================================== */
export interface NavAssignment {
  kind: 'SI' | 'OS';
  code: string;          // art_br: A… (artikal) ili OS…
  description: string;   // opis_art
  date: string;          // datum_zaduzenja
  document: string;
  quantity: number;
  remaining: number;
  status: string;        // otvoreno: Otvorena stavka / Aktivno / Neaktivno / U pripremi
  holder: string;        // sifra_zap_os: ZAP…/OP… (zaposleni), OS… ili C… (izvor kretanja)
  hrStatus: string;      // HR_aktivan
  group: string;         // klasa (grupa proizvoda, informativno)
  location: string;      // Location Code
}

let raCache: { at: number; list: NavAssignment[] } | null = null;
const RA_TTL_MS = 5 * 60 * 1000;

export async function assignments(): Promise<NavAssignment[]> {
  if (raCache && Date.now() - raCache.at < RA_TTL_MS) return raCache.list;
  const rows = await query<any>('radna', `
    SELECT TOP 50000 vrsta_zaduzenja, art_br, opis_art, datum_zaduzenja, dok, kol, preostala_kol, otvoreno,
           sifra_zap_os, HR_aktivan, klasa, [Location Code] AS lokacija
    FROM dbo.Zaduzenje_SI_OS_racunarska WITH (NOLOCK)`);
  const list: NavAssignment[] = rows.map(r => ({
    kind: trim(r.vrsta_zaduzenja).toUpperCase() === 'OS' ? 'OS' : 'SI',
    code: trim(r.art_br).toUpperCase(), description: trim(r.opis_art), date: trim(r.datum_zaduzenja), document: trim(r.dok),
    quantity: Number(r.kol) || 0, remaining: Number(r.preostala_kol) || 0, status: trim(r.otvoreno),
    holder: trim(r.sifra_zap_os).toUpperCase(), hrStatus: trim(r.HR_aktivan), group: trim(r.klasa), location: trim(r.lokacija)
  }));
  raCache = { at: Date.now(), list };
  return list;
}

/* ==========================================================================
   ARTIKLI (šifarnik i stanje po lokaciji)
   ========================================================================== */
export interface NavItem { no: string; description: string; unit: string; group: string; category: string }

const itemCols = `[No_] AS no, [Description] AS description, [Base Unit of Measure] AS unit, [Product Group Code] AS grp, [Item Category Code] AS cat`;
const toItem = (r: any): NavItem => ({ no: trim(r.no).toUpperCase(), description: trim(r.description), unit: trim(r.unit), group: trim(r.grp), category: trim(r.cat) });

/** Artikli po šiframa (najviše 20) */
export async function itemsByNo(nos: string[]): Promise<NavItem[]> {
  const list = [...new Set(nos.map(n => trim(n).toUpperCase()).filter(Boolean))].slice(0, 20);
  if (!list.length) return [];
  const params: Record<string, string> = {};
  list.forEach((n, i) => { params[`n${i}`] = n; });
  const rows = await query<any>('nav', `SELECT TOP 20 ${itemCols} FROM dbo.${C}Item] WITH (NOLOCK) WHERE [No_] IN (${list.map((_, i) => `@n${i}`).join(',')})`, params);
  return rows.map(toItem);
}

/** Pretraga šifarnika po rečima iz naziva (sve reči moraju postojati) */
export async function searchItems(text: string, limit: number): Promise<{ total: number; items: NavItem[] }> {
  const words = trim(text).split(/\s+/).filter(w => w.length >= 2).slice(0, 5);
  if (!words.length) return { total: 0, items: [] };
  const params: Record<string, string> = {};
  const where = words.map((w, i) => { params[`w${i}`] = `%${w.replace(/[\[\]%_]/g, ch => `[${ch}]`)}%`; return `[Description] LIKE @w${i}`; }).join(' AND ');
  const total = (await query<{ n: number }>('nav', `SELECT COUNT(*) AS n FROM dbo.${C}Item] WITH (NOLOCK) WHERE ${where}`, params))[0]?.n || 0;
  const rows = await query<any>('nav', `SELECT TOP ${Math.max(1, Math.min(limit, 2000))} ${itemCols} FROM dbo.${C}Item] WITH (NOLOCK) WHERE ${where} ORDER BY [No_]`, params);
  return { total, items: rows.map(toItem) };
}

/** Stanje artikala po lokaciji: zbir preostale količine (samo lokacije sa stanjem različitim od nule) */
export async function stockByLocation(nos: string[]): Promise<Map<string, { lokacija: string; kolicina: number }[]>> {
  const list = [...new Set(nos.map(n => trim(n).toUpperCase()).filter(Boolean))].slice(0, 20);
  const out = new Map<string, { lokacija: string; kolicina: number }[]>();
  if (!list.length) return out;
  const params: Record<string, string> = {};
  list.forEach((n, i) => { params[`n${i}`] = n; });
  const rows = await query<any>('nav', `
    SELECT [Item No_] AS no, [Location Code] AS loc, SUM([Remaining Quantity]) AS qty
    FROM dbo.${C}Item Ledger Entry] WITH (NOLOCK)
    WHERE [Item No_] IN (${list.map((_, i) => `@n${i}`).join(',')})
    GROUP BY [Item No_], [Location Code] HAVING SUM([Remaining Quantity]) <> 0`, params);
  for (const r of rows) {
    const no = trim(r.no).toUpperCase();
    const l = out.get(no) || [];
    l.push({ lokacija: trim(r.loc) || '(bez lokacije)', kolicina: Number(r.qty) || 0 });
    out.set(no, l);
  }
  return out;
}
