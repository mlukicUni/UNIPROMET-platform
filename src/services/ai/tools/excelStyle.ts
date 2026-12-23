import ExcelJS from 'exceljs';
import { ToolInputError } from './types';

/**
 * ==========================================================================
 * AI - stil Excel fajla (alat napravi_excel)
 * Podrazumevano: izgled platforme (isti kao ostali izvozi: tamno zaglavlje sa logom, žuti akcenat).
 * Agent po zahtevu korisnika menja temu, boje, font, naizmenične redove, ivice, formate brojeva,
 * bojenje ćelija ili redova po uslovu i red sa zbirom. Sve se primenjuje u kodu (bez formula i makroa).
 * ==========================================================================
 */

export type Theme = 'platforma' | 'svetla' | 'jednostavna';
type Cond = 'jednako' | 'razlicito' | 'sadrzi' | 'pocinje' | 'vece' | 'manje' | 'prazno' | 'nije_prazno';
type Fmt = 'tekst' | 'broj' | 'decimalni' | 'procenat' | 'valuta' | 'datum';

export interface Rule { kolona: string; uslov: Cond; vrednost?: string | number; boja_pozadine?: string; boja_teksta?: string; podebljano?: boolean; ceo_red?: boolean }

export interface Style {
  tema: Theme;
  /** argb boje */
  header_bg: string; header_fg: string; accent: string; band_bg: string; band_fg: string; sub_bg: string;
  row_bg: string; row_alt_bg: string; text: string; border: string;
  font: string; size: number;
  zebra: boolean; borders: boolean; band: boolean; logo: boolean; filter: boolean; freeze: boolean; wrap: boolean;
  rules: Rule[];
  formats: { kolona: string; format: Fmt }[];
  sum: string[];
  widths: { kolona: string; sirina: number }[];
}

const THEMES: Record<Theme, Omit<Style, 'rules' | 'formats' | 'sum' | 'widths'>> = {
  platforma: {
    tema: 'platforma', header_bg: 'FF1E293B', header_fg: 'FFFFFFFF', accent: 'FFF59E0B', band_bg: 'FF0F172A', band_fg: 'FFFFFFFF', sub_bg: 'FF1E293B',
    row_bg: 'FFFFFFFF', row_alt_bg: 'FFF8FAFC', text: 'FF0F172A', border: 'FFE2E8F0', font: 'Segoe UI', size: 10,
    zebra: true, borders: true, band: true, logo: true, filter: true, freeze: true, wrap: false
  },
  svetla: {
    tema: 'svetla', header_bg: 'FFE2E8F0', header_fg: 'FF0F172A', accent: 'FF2563EB', band_bg: 'FFFFFFFF', band_fg: 'FF0F172A', sub_bg: 'FFF1F5F9',
    row_bg: 'FFFFFFFF', row_alt_bg: 'FFF8FAFC', text: 'FF0F172A', border: 'FFE2E8F0', font: 'Segoe UI', size: 10,
    zebra: true, borders: true, band: true, logo: true, filter: true, freeze: true, wrap: false
  },
  jednostavna: {
    tema: 'jednostavna', header_bg: 'FFD9D9D9', header_fg: 'FF000000', accent: 'FF000000', band_bg: 'FFFFFFFF', band_fg: 'FF000000', sub_bg: 'FFFFFFFF',
    row_bg: 'FFFFFFFF', row_alt_bg: 'FFFFFFFF', text: 'FF000000', border: 'FFBFBFBF', font: 'Calibri', size: 11,
    zebra: false, borders: true, band: false, logo: false, filter: true, freeze: true, wrap: false
  }
};

const NAMED: Record<string, string> = {
  crvena: 'DC2626', svetlocrvena: 'FEE2E2', zelena: '16A34A', svetlozelena: 'DCFCE7', zuta: 'FACC15', svetlozuta: 'FEF9C3',
  narandzasta: 'F97316', svetlonarandzasta: 'FFEDD5', plava: '2563EB', svetloplava: 'DBEAFE', tamnoplava: '1E3A8A',
  ljubicasta: '7C3AED', siva: '6B7280', svetlosiva: 'F3F4F6', tamnosiva: '374151', crna: '000000', bela: 'FFFFFF',
  zlatna: 'F59E0B', teget: '0F172A', roze: 'EC4899', tirkizna: '0D9488', tamnozelena: '166534', tamnocrvena: '991B1B', bordo: '7F1D1D', svetloljubicasta: 'EDE9FE'
};
const deacc = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'dj').toLowerCase().replace(/[\s_-]+/g, '');

/** Boja: #RRGGBB, RRGGBB ili naziv (crvena, svetlozelena...); null = nije zadata */
export function color(v: unknown, field: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  const hex = s.replace(/^#/, '');
  if (/^[0-9a-f]{6}$/i.test(hex)) return 'FF' + hex.toUpperCase();
  if (/^[0-9a-f]{3}$/i.test(hex)) return 'FF' + hex.split('').map(c => c + c).join('').toUpperCase();
  const named = NAMED[deacc(s)];
  if (named) return 'FF' + named;
  throw new ToolInputError(`Boja „${s.slice(0, 30)}“ (${field}) nije prepoznata. Zadaj #RRGGBB ili naziv: ${Object.keys(NAMED).join(', ')}.`);
}

const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const CONDS: Cond[] = ['jednako', 'razlicito', 'sadrzi', 'pocinje', 'vece', 'manje', 'prazno', 'nije_prazno'];
const FMTS: Fmt[] = ['tekst', 'broj', 'decimalni', 'procenat', 'valuta', 'datum'];
const FONTS = ['Segoe UI', 'Calibri', 'Arial', 'Aptos', 'Verdana', 'Tahoma', 'Times New Roman', 'Cambria', 'Consolas'];

/** Stil iz ulaza modela (fajl) + izmene za list; nepoznate vrednosti = jasna greška da model ispravi */
export function parseStyle(fileStyle: any, sheetStyle?: any): Style {
  const raw = { ...(fileStyle && typeof fileStyle === 'object' ? fileStyle : {}), ...(sheetStyle && typeof sheetStyle === 'object' ? sheetStyle : {}) };
  const tema = (raw.tema || 'platforma') as Theme;
  if (!THEMES[tema]) throw new ToolInputError(`Nepoznata tema „${String(raw.tema).slice(0, 30)}“. Teme: platforma, svetla, jednostavna.`);
  const st: Style = { ...THEMES[tema], rules: [], formats: [], sum: [], widths: [] };
  const set = (key: keyof Style, v: unknown, field: string) => { const c = color(v, field); if (c) (st as any)[key] = c; };
  set('header_bg', raw.boja_zaglavlja, 'boja_zaglavlja');
  set('header_fg', raw.boja_teksta_zaglavlja, 'boja_teksta_zaglavlja');
  set('accent', raw.boja_akcenta, 'boja_akcenta');
  set('band_bg', raw.boja_naslova, 'boja_naslova');
  set('band_fg', raw.boja_teksta_naslova, 'boja_teksta_naslova');
  set('row_alt_bg', raw.boja_naizmenicnih_redova, 'boja_naizmenicnih_redova');
  set('text', raw.boja_teksta, 'boja_teksta');
  if (raw.boja_zaglavlja && !raw.boja_naslova && tema === 'platforma') { st.band_bg = st.header_bg; st.sub_bg = st.header_bg; }
  if (raw.font) {
    const f = FONTS.find(x => x.toLowerCase() === String(raw.font).trim().toLowerCase());
    if (!f) throw new ToolInputError(`Font „${String(raw.font).slice(0, 30)}“ nije podržan. Fontovi: ${FONTS.join(', ')}.`);
    st.font = f;
  }
  if (raw.velicina_fonta !== undefined) st.size = Math.min(Math.max(Math.round(Number(raw.velicina_fonta) || st.size), 8), 16);
  st.zebra = bool(raw.naizmenicni_redovi, st.zebra);
  st.borders = bool(raw.ivice, st.borders);
  st.band = bool(raw.zaglavlje_izvestaja, st.band);
  st.logo = st.band && bool(raw.logo, st.logo);
  st.filter = bool(raw.filter, st.filter);
  st.freeze = bool(raw.zamrzni_naslov, st.freeze);
  st.wrap = bool(raw.prelom_teksta, st.wrap);

  for (const r of (Array.isArray(raw.pravila) ? raw.pravila : []).slice(0, 20)) {
    if (!r || !r.kolona) throw new ToolInputError('Pravilo bojenja mora imati kolonu.');
    if (!CONDS.includes(r.uslov)) throw new ToolInputError(`Nepoznat uslov „${String(r.uslov).slice(0, 20)}“. Uslovi: ${CONDS.join(', ')}.`);
    if (!['prazno', 'nije_prazno'].includes(r.uslov) && (r.vrednost === undefined || r.vrednost === null)) throw new ToolInputError(`Pravilo za kolonu „${r.kolona}“: uslov ${r.uslov} traži vrednost.`);
    const rule: Rule = { kolona: String(r.kolona), uslov: r.uslov, vrednost: r.vrednost, podebljano: !!r.podebljano, ceo_red: !!r.ceo_red };
    rule.boja_pozadine = color(r.boja_pozadine, 'boja_pozadine') || undefined;
    rule.boja_teksta = color(r.boja_teksta, 'boja_teksta') || undefined;
    if (!rule.boja_pozadine && !rule.boja_teksta && !rule.podebljano) throw new ToolInputError(`Pravilo za kolonu „${r.kolona}“ ne menja ništa (zadaj boju pozadine, boju teksta ili podebljano).`);
    st.rules.push(rule);
  }
  for (const f of (Array.isArray(raw.formati) ? raw.formati : []).slice(0, 40)) {
    if (!f || !f.kolona || !FMTS.includes(f.format)) throw new ToolInputError(`Format mora imati kolonu i format (${FMTS.join(', ')}).`);
    st.formats.push({ kolona: String(f.kolona), format: f.format });
  }
  st.sum = (Array.isArray(raw.zbir) ? raw.zbir : []).map((x: unknown) => String(x)).slice(0, 40);
  for (const w of (Array.isArray(raw.sirine_kolona) ? raw.sirine_kolona : []).slice(0, 40)) {
    if (w && w.kolona) st.widths.push({ kolona: String(w.kolona), sirina: Math.min(Math.max(Math.round(Number(w.sirina) || 12), 4), 100) });
  }
  return st;
}

/** JSON šema stila za opis alata */
export const STYLE_SCHEMA = {
  type: 'object',
  description: 'Stil fajla (opciono; bez njega izgled platforme). Zadaj samo ono što korisnik traži.',
  properties: {
    tema: { type: 'string', enum: ['platforma', 'svetla', 'jednostavna'], description: 'platforma = tamno zaglavlje sa logom i žutim akcentom (podrazumevano); svetla = svetlo zaglavlje sa plavim akcentom; jednostavna = običan Excel (sivo zaglavlje kolona, bez loga)' },
    boja_zaglavlja: { type: 'string', description: 'Pozadina reda sa nazivima kolona (to korisnik obično zove „zaglavlje tabele“): #RRGGBB ili naziv boje' },
    boja_teksta_zaglavlja: { type: 'string' },
    boja_naslova: { type: 'string', description: 'Pozadina gornjeg zaglavlja izveštaja (naslov, logo)' },
    boja_teksta_naslova: { type: 'string' },
    boja_akcenta: { type: 'string', description: 'Linija ispod zaglavlja i podnaslov' },
    boja_teksta: { type: 'string', description: 'Tekst u redovima' },
    boja_naizmenicnih_redova: { type: 'string' },
    font: { type: 'string', enum: FONTS },
    velicina_fonta: { type: 'number', description: '8-16' },
    naizmenicni_redovi: { type: 'boolean' },
    ivice: { type: 'boolean' },
    zaglavlje_izvestaja: { type: 'boolean', description: 'Gornji blok sa logom, naslovom i datumom (podrazumevano uključen). false SAMO ako korisnik izričito traži fajl bez loga ili bez naslova. Kad korisnik kaže „zaglavlje“, obično misli na red sa nazivima kolona (boja_zaglavlja), ne na ovo.' },
    logo: { type: 'boolean', description: 'Logo u gornjem bloku (podrazumevano uključen); false samo na izričit zahtev' },
    filter: { type: 'boolean' },
    zamrzni_naslov: { type: 'boolean' },
    prelom_teksta: { type: 'boolean', description: 'Dugačak tekst se prelama u više redova ćelije' },
    pravila: {
      type: 'array', description: 'Bojenje po uslovu (npr. status NEISPRAVNO crveno). kolona = naziv polja ili naslov kolone.',
      items: {
        type: 'object',
        properties: {
          kolona: { type: 'string' }, uslov: { type: 'string', enum: CONDS }, vrednost: { type: ['string', 'number'] },
          boja_pozadine: { type: 'string' }, boja_teksta: { type: 'string' }, podebljano: { type: 'boolean' },
          ceo_red: { type: 'boolean', description: 'Oboji ceo red, ne samo ćeliju' }
        },
        required: ['kolona', 'uslov']
      }
    },
    formati: { type: 'array', items: { type: 'object', properties: { kolona: { type: 'string' }, format: { type: 'string', enum: FMTS } }, required: ['kolona', 'format'] }, description: 'Format brojeva i datuma po koloni' },
    zbir: { type: 'array', items: { type: 'string' }, description: 'Kolone za koje se dodaje red „Ukupno“ sa zbirom' },
    sirine_kolona: { type: 'array', items: { type: 'object', properties: { kolona: { type: 'string' }, sirina: { type: 'number' } }, required: ['kolona', 'sirina'] } }
  }
};

/* ==========================================================================
   CRTANJE LISTA
   ========================================================================== */
export type XCell = string | number;
export interface SheetData { name: string; keys: string[]; headers: string[]; rows: XCell[][]; title: string; subtitle: string }

const fill = (argb: string): ExcelJS.Fill => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const thin = (argb: string): ExcelJS.Border => ({ style: 'thin', color: { argb } });
const norm = (s: string) => deacc(s);

/** Indeks kolone po nazivu polja ili naslovu (bez obzira na velika slova i dijakritike) */
export function colIndex(sh: SheetData, name: string): number {
  const n = norm(name);
  let i = sh.keys.findIndex(k => norm(k) === n);
  if (i < 0) i = sh.headers.findIndex(h => norm(h) === n);
  if (i < 0) throw new ToolInputError(`List „${sh.name}“: kolona „${name.slice(0, 40)}“ ne postoji. Kolone: ${sh.headers.join(', ')}.`);
  return i;
}

export function matches(v: XCell, r: Rule): boolean {
  const s = v === null || v === undefined ? '' : String(v);
  const target = r.vrednost === undefined ? '' : String(r.vrednost);
  const num = (x: unknown) => (typeof x === 'number' ? x : Number(String(x).replace(',', '.')));
  switch (r.uslov) {
    case 'jednako': return norm(s) === norm(target);
    case 'razlicito': return norm(s) !== norm(target);
    case 'sadrzi': return norm(s).includes(norm(target));
    case 'pocinje': return norm(s).startsWith(norm(target));
    case 'vece': return s !== '' && Number.isFinite(num(v)) && num(v) > num(r.vrednost);
    case 'manje': return s !== '' && Number.isFinite(num(v)) && num(v) < num(r.vrednost);
    case 'prazno': return s.trim() === '';
    case 'nije_prazno': return s.trim() !== '';
  }
  return false;
}

const NUMFMT: Record<Fmt, string | null> = { tekst: '@', broj: '#,##0', decimalni: '#,##0.00', procenat: '0.0%', valuta: '#,##0.00 "RSD"', datum: 'dd.mm.yyyy' };

function toDate(v: XCell): Date | null {
  if (typeof v !== 'string') return null;
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})/) || v.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (!m) return null;
  const d = v.includes('-') ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function drawSheet(wb: ExcelJS.Workbook, logoId: number | null, sh: SheetData, st: Style): void {
  const n = sh.headers.length;
  // indeksi pre crtanja: nepoznata kolona = greška (model ispravlja i poziva ponovo)
  const rules = st.rules.map(r => ({ r, i: colIndex(sh, r.kolona) }));
  const fmts = new Map<number, Fmt>(st.formats.map(f => [colIndex(sh, f.kolona), f.format]));
  const sumCols = st.sum.map(c => colIndex(sh, c));
  const widthSet = new Map<number, number>(st.widths.map(w => [colIndex(sh, w.kolona), w.sirina]));

  const headerRowNo = st.band ? 4 : 1;
  const ws = wb.addWorksheet(sh.name, { views: [st.freeze ? { state: 'frozen', xSplit: 0, ySplit: headerRowNo, showGridLines: st.tema === 'jednostavna' } : { showGridLines: true }] });
  const font = (o: Partial<ExcelJS.Font> = {}): Partial<ExcelJS.Font> => ({ name: st.font, size: st.size, color: { argb: st.text }, ...o });
  const lastLetter = ws.getColumn(Math.max(n, 1)).letter;

  if (st.band) {
    const t = ws.addRow(new Array(n).fill(''));
    t.height = 46;
    for (let c = 1; c <= n; c++) { const cell = t.getCell(c); cell.fill = fill(st.band_bg); cell.border = { bottom: { style: 'medium', color: { argb: st.accent } } }; }
    if (logoId !== null && st.logo) ws.addImage(logoId, { tl: { col: 0.03, row: 0.2 }, ext: { width: 178, height: 38 } });
    const wide = n >= 4;
    const titleAt = st.logo && logoId !== null ? (wide ? 'C1' : 'B1') : 'A1';
    if (wide) ws.mergeCells(`${titleAt}:${lastLetter}1`);
    const tc = ws.getCell(titleAt);
    tc.value = sh.title;
    tc.font = font({ size: st.size + 3, bold: true, color: { argb: st.band_fg } });
    tc.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    const s = ws.addRow([sh.subtitle]);
    if (n >= 2) ws.mergeCells(`A2:${lastLetter}2`);
    s.height = 22;
    const sc = s.getCell(1);
    sc.font = font({ size: Math.max(st.size - 0.5, 8), bold: true, color: { argb: st.tema === 'platforma' ? st.accent : st.text } });
    sc.fill = fill(st.sub_bg);
    sc.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    ws.addRow([]).height = 8;
  }

  const isNumCol = sh.headers.map((_, i) => sh.rows.length > 0 && sh.rows.every(r => typeof r[i] === 'number' || r[i] === ''));
  const hr = ws.addRow(sh.headers);
  hr.height = 28;
  hr.eachCell((cell, idx) => {
    cell.font = font({ bold: true, color: { argb: st.header_fg } });
    cell.fill = fill(st.header_bg);
    cell.border = st.borders ? { top: thin(st.border), left: thin(st.border), right: thin(st.border), bottom: { style: 'medium', color: { argb: st.accent } } } : { bottom: { style: 'medium', color: { argb: st.accent } } };
    cell.alignment = { vertical: 'middle', horizontal: isNumCol[idx - 1] ? 'center' : 'left', indent: isNumCol[idx - 1] ? 0 : 1, wrapText: true };
  });

  const lens = sh.headers.map(h => Math.min(h.length, 30));
  const rows = sh.rows.length ? sh.rows : [sh.headers.map(() => '—')];
  rows.forEach((r, ri) => {
    const values = r.map((v, i) => {
      if (fmts.get(i) === 'datum') { const d = toDate(v); if (d) return d; }
      if (fmts.get(i) === 'procenat' && typeof v === 'number' && v > 1) return v / 100;
      return v;
    });
    const row = ws.addRow(values);
    row.height = st.wrap ? undefined as any : 22;
    const bg = st.zebra && ri % 2 === 1 ? st.row_alt_bg : st.row_bg;
    const hits = rules.filter(x => matches(r[x.i], x.r));
    const rowHits = hits.filter(x => x.r.ceo_red);
    for (let c = 1; c <= n; c++) {
      const cell = row.getCell(c);
      const v = r[c - 1];
      cell.font = font();
      cell.fill = fill(bg);
      if (st.borders) cell.border = { top: thin(st.border), bottom: thin(st.border), left: thin(st.border), right: thin(st.border) };
      cell.alignment = { vertical: 'middle', horizontal: isNumCol[c - 1] ? 'center' : 'left', indent: isNumCol[c - 1] ? 0 : 1, wrapText: st.wrap };
      if (st.tema === 'platforma') {
        if (v === 'Da') cell.font = font({ bold: true, color: { argb: 'FF047857' } });
        if (v === 'Ne') cell.font = font({ color: { argb: 'FF94A3B8' } });
      }
      const f = fmts.get(c - 1);
      if (f && NUMFMT[f]) cell.numFmt = NUMFMT[f]!;
      for (const x of [...rowHits, ...hits.filter(h => !h.r.ceo_red && h.i === c - 1)]) {
        if (x.r.boja_pozadine) cell.fill = fill(x.r.boja_pozadine);
        if (x.r.boja_teksta || x.r.podebljano) cell.font = font({ bold: x.r.podebljano || (cell.font && cell.font.bold) || false, color: { argb: x.r.boja_teksta || (cell.font?.color as any)?.argb || st.text } });
      }
      lens[c - 1] = Math.max(lens[c - 1] || 0, cell.text ? Math.min(cell.text.length, 60) : 0);
    }
  });
  const lastData = ws.lastRow ? ws.lastRow.number : headerRowNo;

  if (sumCols.length && sh.rows.length) {
    const sums: XCell[] = sh.headers.map((_, i) => (sumCols.includes(i) ? sh.rows.reduce((a, r) => a + (typeof r[i] === 'number' ? (r[i] as number) : 0), 0) : ''));
    if (!sumCols.includes(0)) sums[0] = 'Ukupno';
    const row = ws.addRow(sums);
    row.height = 24;
    row.eachCell({ includeEmpty: true }, (cell, c) => {
      if (c > n) return;
      cell.font = font({ bold: true, color: { argb: st.header_fg } });
      cell.fill = fill(st.header_bg);
      cell.border = { top: { style: 'medium', color: { argb: st.accent } } };
      cell.alignment = { vertical: 'middle', horizontal: sumCols.includes(c - 1) ? 'center' : 'left', indent: sumCols.includes(c - 1) ? 0 : 1 };
      const f = fmts.get(c - 1);
      if (f && NUMFMT[f] && sumCols.includes(c - 1)) cell.numFmt = NUMFMT[f]!;
    });
  }

  for (let i = 0; i < n; i++) ws.getColumn(i + 1).width = widthSet.get(i) ?? Math.min(Math.max((lens[i] || 0) + 4, 10), st.wrap ? 50 : 70);
  if (st.filter && sh.rows.length) ws.autoFilter = { from: { row: headerRowNo, column: 1 }, to: { row: lastData, column: n } };
}
