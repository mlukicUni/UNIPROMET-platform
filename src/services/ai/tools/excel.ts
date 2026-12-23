import ExcelJS from 'exceljs';
import fs from 'fs';
import path from 'path';
import type { EffectiveAccess } from '../../accessService';
import { drawSheet, parseStyle, Style, STYLE_SCHEMA, XCell } from './excelStyle';
import type { ToolHandler } from '../core';
import { resolveNames } from '../masking';
import type { AiTool } from '../types';
import { DataTool, ToolInputError } from './types';
import { cleanFileName, discardFiles, GeneratedFile, saveGenerated } from './generatedFiles';

export { discardFiles };
export type { GeneratedFile };

/**
 * ==========================================================================
 * AI - alat napravi_excel: agent pravi Excel fajl koji korisnik preuzima iz odgovora
 *  - izvor = alat sekcije: kod sam poziva alat (sa istim proverama prava) i podatke upisuje u fajl;
 *    redovi NE prolaze kroz model (nema troška za izlazne tokene, nema granice od 50 redova)
 *  - redovi = podaci koje je model sam sastavio (zbirovi, poređenja), najviše 500 redova po listu
 *  - oznake zaposlenih (Z-n) u fajlu se zamenjuju imenom samo ako korisnik sme da vidi imena (kao u razgovoru)
 *  - fajl se čuva 7 dana u data/files/ai-attachments (tabela ai_attachments, vrsta 'excel') i briše se sa razgovorom
 * ==========================================================================
 */

export const EXCEL_LIMITS = {
  sheets: 5,
  /** Najviše redova iz jednog izvora (alata) */
  sourceRows: 5000,
  /** Najviše redova koje model sam upisuje u jedan list */
  modelRows: 500,
  columns: 40,
  totalRows: 20_000,
  ttlDays: 7
};

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** Polja koja se ne upisuju u fajl (interne veze ka platformi) */
const SKIP_FIELDS = new Set(['veza']);

/** Lepši naslovi kolona za polja alata (ostala: prvo slovo veliko, _ → razmak) */
const HEADERS: Record<string, string> = {
  id: 'ID', zaduzeno: 'Zaduženo', uticnica: 'Utičnica', cvoriste: 'Čvorište', proizvodjac: 'Proizvođač', beleska: 'Beleška',
  ima_licencni_kljuc: 'Ima licencni ključ', broj_stavki: 'Broj stavki', ip: 'IP adresa', inventarski_broj: 'Inventarski broj',
  datum_prijema: 'Datum prijema', datum_nabavke: 'Datum nabavke', broj_softvera: 'Broj softvera', broj_zapisa_istorije: 'Broj zapisa istorije',
  sistem_os: 'Operativni sistem', sistem_procesor: 'Procesor', sistem_ram: 'RAM', sistem_disk: 'Disk', sistem_grafika: 'Grafika',
  sistem_monitor: 'Monitor', sistem_mac: 'MAC adresa', kratak_opis: 'Kratak opis', sifra: 'Šifra', uredjaj: 'Uređaj'
};
/** Jedinice i skraćenice u nazivima polja (EPS, SCADA): kwh → kWh, _rsd → (RSD), vt → VT... */
const UNIT_WORDS: Record<string, string> = { kwh: 'kWh', kvarh: 'kVArh', kw: 'kW', rsd: '(RSD)', eur: '(EUR)', vt: 'VT', nt: 'NT', pdv: 'PDV', fi: 'φ', scada: 'SCADA', oie: 'OIE' };
export const header = (key: string) => {
  if (HEADERS[key]) return HEADERS[key];
  const parts = key.split('_').map(w => UNIT_WORDS[w.toLowerCase()] ?? w);
  const text = parts.join(' ');
  return UNIT_WORDS[key.split('_')[0].toLowerCase()] ? text : text.charAt(0).toUpperCase() + text.slice(1);
};

export const EXCEL_TOOL_NAME = 'napravi_excel';

/** Opis alata: spisak izvora (alata sekcija) koje korisnik sme da koristi, sa parametrima */
export function excelTool(sources: DataTool[]): AiTool {
  const list = sources.map(s => {
    const props = Object.keys(((s.def.inputSchema as any).properties) || {}).filter(p => p !== 'limit');
    return `- ${s.def.name}(${props.join(', ')}): ${s.def.description.split('. ')[0]}.`;
  }).join('\n');
  return {
    name: EXCEL_TOOL_NAME,
    description: `Pravi Excel fajl (.xlsx) koji korisnik preuzima dugmetom ispod tvog odgovora. Koristi kad korisnik traži tabelu, spisak ili izveštaj „u Excelu“ ili za preuzimanje.
Svaki list ima ILI izvor ILI redove:
- izvor: kod sam poziva alat sa zadatim ulazom i upisuje SVE redove (do ${EXCEL_LIMITS.sourceRows}, bez granice od 50) - podatke ne prepisuj ručno. Kolone: polja iz rezultata alata koja se upisuju (redosled = redosled kolona); ako korisnik navede šta želi u tabeli, OBAVEZNO zadaj kolone (npr. naziv, inventarski_broj, status, lokacija, zaduzeno); bez kolona idu sva polja.
- redovi: podaci koje si sam sastavio (zbir, poređenje), najviše ${EXCEL_LIMITS.modelRows} redova; kolone = naslovi kolona.
Bez stila fajl AUTOMATSKI dobija izgled platforme (zaglavlje sa logom i datumom, tamne i žute boje, zamrznut red naslova, filter). Kad korisnik opiše izgled, zadaj stil (ceo fajl) ili stil lista: tema (platforma, svetla, jednostavna), boje (#RRGGBB ili naziv: crvena, svetlozelena...), font i veličina, naizmenični redovi, ivice, zaglavlje sa logom, filter, prelom teksta, bojenje ćelija ili celog reda po uslovu (pravila), formati brojeva i datuma, red Ukupno (zbir), širine kolona. U pravilima, formatima i zbiru kolona = naziv polja ili naslov kolone. Ne izmišljaj mogućnosti van ovog spiska (grafikoni, formule, makroi ne postoje); reci korisniku šta nije moguće. Zadaj SAMO ono što korisnik traži: temu, logo i zaglavlje izveštaja ne menjaj ako ih ne pominje. Red sa zbirom pravi stil.zbir (ne dodaji ga ručno u redove). Primer: "stil": {"boja_zaglavlja": "tamnozelena", "font": "Arial", "pravila": [{"kolona": "status", "uslov": "jednako", "vrednost": "NEISPRAVNO", "boja_pozadine": "svetlocrvena", "ceo_red": true}]}; za list sa grupama: "stil": {"zbir": ["broj"]}. Do ${EXCEL_LIMITS.sheets} listova. Oznake zaposlenih (Z-n) platforma u fajlu sama zamenjuje imenom ako korisnik sme da ih vidi. Ne navodi link: korisnik vidi dugme za preuzimanje.
Dostupni izvori:
${list}`,
    inputSchema: {
      type: 'object',
      properties: {
        naziv_fajla: { type: 'string', description: 'Kratak naziv fajla bez ekstenzije, npr. Laptopovi po lokacijama' },
        naslov: { type: 'string', description: 'Naslov izveštaja u zaglavlju lista (opciono)' },
        stil: STYLE_SCHEMA,
        listovi: {
          type: 'array',
          description: 'Listovi u fajlu',
          items: {
            type: 'object',
            properties: {
              naziv: { type: 'string', description: 'Naziv lista (do 31 znak)' },
              izvor: {
                type: 'object',
                description: 'Alat iz spiska izvora i njegov ulaz (isti kao kad ga pozivaš)',
                properties: { alat: { type: 'string' }, ulaz: { type: 'object' } },
                required: ['alat']
              },
              kolone: { type: 'array', items: { type: 'string' }, description: 'Uz izvor: polja rezultata koja se upisuju. Uz redove: naslovi kolona.' },
              redovi: { type: 'array', items: { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] } }, description: 'Redovi koje si sam sastavio (bez izvora)' },
              stil: { type: 'object', description: 'Izmene stila samo za ovaj list (ista polja kao stil fajla)' }
            },
            required: ['naziv']
          }
        }
      },
      required: ['naziv_fajla', 'listovi']
    }
  };
}

/* ==========================================================================
   PRETVARANJE REZULTATA ALATA U TABELU
   ========================================================================== */
type Flat = Record<string, string | number | boolean | null>;

function flatten(obj: any, prefix = '', out: Flat = {}): Flat {
  for (const [k, v] of Object.entries(obj || {})) {
    if (SKIP_FIELDS.has(k) || v === undefined) continue;
    const key = prefix ? `${prefix}_${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else if (Array.isArray(v)) out[key] = v.map(x => (x && typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ');
    else out[key] = v as any;
  }
  return out;
}

/** Redovi iz rezultata alata: prvi niz objekata (stavke, linije, grupe...); bez niza ceo rezultat je jedan red */
export function rowsFromResult(result: any): { rows: Flat[]; total: number | null } {
  if (Array.isArray(result)) return { rows: result.map(r => flatten(r)), total: null };
  const key = Object.keys(result || {}).find(k => Array.isArray(result[k]) && result[k].every((x: unknown) => x && typeof x === 'object'));
  if (!key) return { rows: [flatten(result)], total: null };
  // ukupno se odnosi na stavke; kod grupisanja (grupe) nema odsecanja
  const total = key === 'grupe' ? NaN : Number(result?.ukupno ?? result?.ukupno_uredjaja);
  return { rows: result[key].map((r: any) => flatten(r)), total: Number.isFinite(total) ? total : null };
}

export const cellOf = (v: unknown): XCell => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'Da' : 'Ne';
  if (typeof v === 'number') return Number.isFinite(v) ? v : '';
  return String(v).slice(0, 2000);
};

function sheetName(raw: unknown, used: Set<string>, i: number): string {
  let n = String(raw ?? '').replace(/[[\]:*?/\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31) || `List ${i + 1}`;
  const base = n.slice(0, 27);
  let k = 2;
  while (used.has(n.toLowerCase())) n = `${base} (${k++})`;
  used.add(n.toLowerCase());
  return n;
}

const fileName = (raw: unknown) => cleanFileName(String(raw ?? '').replace(/\.xls$/i, ''), 'xlsx', 'Izvoz');

/** Tabela iz alata sekcije (izvor): kod poziva alat sa proverama prava, redovi ne prolaze kroz model */
export async function sourceTable(label: string, izvor: any, want: string[], env: { sources: DataTool[]; access: EffectiveAccess; sessionId: string }, maxRows: number):
  Promise<{ keys: string[]; cols: string[]; rows: XCell[][]; note: string }> {
  const toolName = String(izvor?.alat || '');
  const tool = env.sources.find(t => t.def.name === toolName);
  if (!tool) throw new ToolInputError(`${label}: izvor „${toolName}“ nije dostupan. Dostupni: ${env.sources.map(t => t.def.name).join(', ')}.`);
  const ulaz = izvor.ulaz && typeof izvor.ulaz === 'object' ? { ...izvor.ulaz } : {};
  delete (ulaz as any).limit;
  const result = await tool.run(ulaz, { access: env.access, sessionId: env.sessionId, exportRows: maxRows });
  const { rows: all, total } = rowsFromResult(result);
  const rows = all.slice(0, maxRows);
  const fields: string[] = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!fields.includes(k)) fields.push(k);
  const unknown = want.filter(c => !fields.includes(c));
  if (unknown.length && rows.length) throw new ToolInputError(`${label}: polja ${unknown.join(', ')} ne postoje u rezultatu alata ${toolName}. Postoje: ${fields.join(', ')}.`);
  const cols = (want.length ? want : fields).slice(0, EXCEL_LIMITS.columns);
  const shown = total !== null ? total : all.length;
  const note = shown > rows.length ? `Upisano ${rows.length} od ${shown} redova (granica izvoza).` : '';
  return { keys: cols.length ? cols : ['rezultat'], cols: cols.length ? cols.map(header) : ['Rezultat'], rows: rows.map(r => (cols.length ? cols.map(c => cellOf(r[c])) : ['—'])), note };
}

/** Oznake zaposlenih (Z-n) u ćelijama → ime; poziva se samo ako korisnik sme da vidi imena (kao u razgovoru) */
export async function resolveTokenCells(tables: { rows: XCell[][] }[], sessionId: string): Promise<void> {
  const tokens = new Set<string>();
  for (const t of tables) for (const r of t.rows) for (const c of r) if (typeof c === 'string') for (const m of c.match(/\bZ-\d+\b/g) || []) tokens.add(m);
  const names = tokens.size ? await resolveNames(sessionId, [...tokens]) : {};
  if (!Object.keys(names).length) return;
  for (const t of tables) t.rows = t.rows.map(r => r.map(c => (typeof c === 'string' ? c.replace(/\bZ-\d+\b/g, x => names[x] || x) : c)));
}

/* ==========================================================================
   ALAT
   ========================================================================== */
export interface ExcelToolEnv {
  sources: DataTool[];
  access: EffectiveAccess;
  sessionId: string;
  userId: string;
  canSeeNames: boolean;
  onFile: (f: GeneratedFile) => void;
}

export function excelHandler(env: ExcelToolEnv): ToolHandler {
  return async (input) => {
    try {
      return JSON.stringify(await buildExcel(input || {}, env));
    } catch (err) {
      if (err instanceof ToolInputError) return { content: err.message, isError: true };
      throw err;
    }
  };
}

interface Sheet { name: string; keys: string[]; cols: string[]; rows: XCell[][]; note: string; style: Style }

async function buildExcel(input: any, env: ExcelToolEnv) {
  const specs: any[] = Array.isArray(input.listovi) ? input.listovi : [];
  if (!specs.length) throw new ToolInputError('Zadaj bar jedan list (listovi).');
  if (specs.length > EXCEL_LIMITS.sheets) throw new ToolInputError(`Najviše ${EXCEL_LIMITS.sheets} listova u jednom fajlu.`);

  const used = new Set<string>();
  const sheets: Sheet[] = [];
  let totalRows = 0;
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i] || {};
    const name = sheetName(s.naziv, used, i);
    const want: string[] = Array.isArray(s.kolone) ? s.kolone.map((c: unknown) => String(c ?? '').trim()).filter(Boolean).slice(0, EXCEL_LIMITS.columns) : [];
    const style = parseStyle(input.stil, s.stil);
    if (s.izvor && s.redovi) throw new ToolInputError(`List „${name}“: zadaj izvor ILI redove, ne oba.`);

    if (s.izvor) {
      const t = await sourceTable(`List „${name}“`, s.izvor, want, env, EXCEL_LIMITS.sourceRows);
      sheets.push({ name, ...t, style });
    } else {
      const raw: unknown[] = Array.isArray(s.redovi) ? s.redovi : [];
      if (!want.length) throw new ToolInputError(`List „${name}“: uz redove zadaj kolone (naslove).`);
      if (raw.length > EXCEL_LIMITS.modelRows) throw new ToolInputError(`List „${name}“: najviše ${EXCEL_LIMITS.modelRows} redova koje upisuješ sam; za veće spiskove koristi izvor.`);
      const rows = raw.map(r => {
        const arr = Array.isArray(r) ? r : [r];
        return want.map((_, ci) => cellOf(arr[ci]));
      });
      sheets.push({ name, keys: want.map(c => c.slice(0, 80)), cols: want.map(c => c.slice(0, 80)), rows, note: '', style });
    }
    totalRows += sheets[sheets.length - 1].rows.length;
    if (totalRows > EXCEL_LIMITS.totalRows) throw new ToolInputError(`Fajl bi imao više od ${EXCEL_LIMITS.totalRows} redova. Suzi filtere ili podeli izvoz.`);
  }

  // Oznake zaposlenih → ime (samo ako korisnik sme da vidi imena, isto kao u razgovoru)
  if (env.canSeeNames) await resolveTokenCells(sheets, env.sessionId);

  const name = fileName(input.naziv_fajla);
  const title = String(input.naslov || name.replace(/\.xlsx$/, '')).slice(0, 120);
  const now = new Date();
  const stamp = `Datum izvoza: ${now.toLocaleDateString('sr-RS')} u ${now.toLocaleTimeString('sr-RS', { hour: '2-digit', minute: '2-digit' })}   |   Napravio: Uni AI`;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'UNIPROMET DOO ČAČAK';
  wb.lastModifiedBy = 'UNIPROMET Uni AI';
  wb.created = now;
  let logoId: number | null = null;
  const logoPath = path.join(process.cwd(), 'public', 'assets', 'unipromet_logo.png');
  if (fs.existsSync(logoPath)) logoId = wb.addImage({ buffer: fs.readFileSync(logoPath) as any, extension: 'png' });
  for (const sh of sheets) {
    drawSheet(wb, logoId, { name: sh.name, keys: sh.keys, headers: sh.cols, rows: sh.rows, title: `UNIPROMET DOO ČAČAK — ${title.toUpperCase()}`, subtitle: `${stamp}   |   Redova: ${sh.rows.length}${sh.note ? '   |   ' + sh.note : ''}` }, sh.style);
  }
  const buf = Buffer.from(await wb.xlsx.writeBuffer() as ArrayBuffer);

  const id = saveGenerated({ userId: env.userId, sessionId: env.sessionId, kind: 'excel', name, mime: XLSX_MIME, ext: 'xlsx', buf });
  env.onFile({ id, name, kind: 'excel', size: buf.length, rows: totalRows });

  return {
    fajl: name,
    listovi: sheets.map(s => ({ naziv: s.name, redova: s.rows.length, kolone: s.cols, stil: s.style.tema + (s.style.rules.length ? `, pravila bojenja: ${s.style.rules.length}` : '') + (s.style.sum.length ? ', red Ukupno' : ''), ...(s.note ? { napomena: s.note } : {}) })),
    poruka: 'Fajl je napravljen sa zadatim stilom (bez stila: izgled platforme); korisnik ga preuzima dugmetom ispod tvog odgovora. Ukratko reci šta fajl sadrži (listovi, broj redova). Sadržaj redova nisi video: ne izmišljaj ga.'
  };
}
