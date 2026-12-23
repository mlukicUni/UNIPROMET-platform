import fontkit from '@pdf-lib/fontkit';
import fs from 'fs';
import path from 'path';
import { PDFDocument, PDFFont, PDFImage, PDFPage, rgb, RGB } from 'pdf-lib';
import { colIndex, color, matches, Rule, XCell } from './excelStyle';
import { ToolInputError } from './types';

/**
 * ==========================================================================
 * AI - crtanje PDF dokumenta iz sadržaja koji zada agent (napravi_pdf, izmeni_pdf → dodaj_sadrzaj)
 * Blokovi: naslov, pasus, lista, polja (naziv: vrednost), tabela, grafikon (stubici, linija, pita), napomena, potpisi, linija, razmak, nova_strana.
 * Font DejaVu (latinica i ćirilica, č ć š đ ž), ugrađuje se samo deo koji se koristi.
 * Izgled platforme: tamna traka sa logom na vrhu, naslov, žuti akcenat, podnožje sa datumom i brojem strane.
 * ==========================================================================
 */

export const PDF_LIMITS = {
  blocks: 300,
  pages: 100,
  textChars: 20_000,
  tableRowsModel: 300,
  tableRowsSource: 2000,
  columns: 15,
  chartSeries: 6,
  chartBars: 120,      // stubića ukupno (kategorije × serije)
  chartPoints: 400,    // tačaka po liniji
  chartSlices: 12      // delova pite; ostalo se sabira u „Ostalo“
};

/** Grafikon: kategorije (x) i serije brojeva (y) */
export interface ChartData { kind: 'stubici' | 'linija' | 'pita'; title: string; unit: string; labels: string[]; series: { name: string; values: number[] }[]; stacked: boolean; height: number; note: string }

/** Boje serija: boje platforme pa razlikovne */
const CHART_COLORS = ['FF1E3A5F', 'FFF5B700', 'FF2E86AB', 'FFE07A5F', 'FF59A96A', 'FF8E6CC8', 'FF94A3B8', 'FFC2410C', 'FF0F766E', 'FFDB2777', 'FF65A30D', 'FF7C3AED', 'FFCBD5E1'];
const numFmt = (v: number, d = 0) => v.toLocaleString('de-DE', { minimumFractionDigits: 0, maximumFractionDigits: d });
/** Okrugao korak ose: 1, 2, 2.5, 5 × 10^n */
function niceStep(range: number, ticks = 5): number {
  if (range <= 0) return 1;
  const raw = range / ticks, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
}
const axisFmt = (v: number, step: number) => {
  const a = Math.abs(step);
  if (v === 0) return '0';
  if (a >= 1_000_000) return numFmt(v / 1_000_000, 1) + ' mil.';
  if (a >= 10_000) return numFmt(v / 1000, 0) + ' hilj.';
  return numFmt(v, a < 1 ? 2 : 0);
};

const FONT_DIR = path.join(path.dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
const FONT_FILES = {
  sans: { regular: 'DejaVuSans.ttf', bold: 'DejaVuSans-Bold.ttf', italic: 'DejaVuSans-Oblique.ttf' },
  serif: { regular: 'DejaVuSerif.ttf', bold: 'DejaVuSerif-Bold.ttf', italic: 'DejaVuSerif-Italic.ttf' }
};
const fontCache = new Map<string, Buffer>();
const fontBytes = (file: string) => {
  let b = fontCache.get(file);
  if (!b) { b = fs.readFileSync(path.join(FONT_DIR, file)); fontCache.set(file, b); }
  return b;
};

export interface Fonts { regular: PDFFont; bold: PDFFont; italic: PDFFont; chars: Set<number> }

export async function embedFonts(doc: PDFDocument, family: 'sans' | 'serif' = 'sans'): Promise<Fonts> {
  doc.registerFontkit(fontkit);
  const f = FONT_FILES[family];
  const regular = await doc.embedFont(fontBytes(f.regular), { subset: true });
  const bold = await doc.embedFont(fontBytes(f.bold), { subset: true });
  const italic = await doc.embedFont(fontBytes(f.italic), { subset: true });
  return { regular, bold, italic, chars: new Set(regular.getCharacterSet()) };
}

/** Tekst bez znakova koje font nema (emoji i sl.) i bez kontrolnih znakova */
export function safeText(s: unknown, fonts: Fonts): string {
  const str = String(s ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\n') out += ch;
    else if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) continue;
    else out += fonts.chars.has(cp) ? ch : (cp > 0xffff ? '' : '?');
  }
  return out;
}

export const toRgb = (argb: string): RGB => {
  const h = argb.length === 8 ? argb.slice(2) : argb;
  return rgb(parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255);
};

/* ==========================================================================
   PRELAMANJE TEKSTA (**podebljano** unutar teksta)
   ========================================================================== */
interface Run { t: string; b: boolean }
interface Line { runs: Run[]; w: number }

function wrapRich(text: string, fonts: Fonts, size: number, maxW: number, baseBold: boolean, rich = true, italic = false): Line[] {
  const fontOf = (b: boolean) => (b ? fonts.bold : italic ? fonts.italic : fonts.regular);
  const segs: Run[] = [];
  if (rich) {
    const parts = text.split(/\*\*(.+?)\*\*/gs);
    parts.forEach((p, i) => { if (p) segs.push({ t: p, b: baseBold || i % 2 === 1 }); });
  } else segs.push({ t: text, b: baseBold });

  const lines: Line[] = [];
  let cur: Line = { runs: [], w: 0 };
  const push = () => { lines.push(cur); cur = { runs: [], w: 0 }; };
  const add = (t: string, b: boolean, w: number) => {
    const last = cur.runs[cur.runs.length - 1];
    if (last && last.b === b) last.t += t; else cur.runs.push({ t, b });
    cur.w += w;
  };
  for (const seg of segs) {
    const tokens = seg.t.split(/(\n|[ ]+)/);
    for (const tok of tokens) {
      if (!tok) continue;
      if (tok === '\n') { push(); continue; }
      const f = fontOf(seg.b);
      if (/^ +$/.test(tok)) { if (cur.runs.length) add(' ', seg.b, f.widthOfTextAtSize(' ', size)); continue; }
      let word = tok;
      let w = f.widthOfTextAtSize(word, size);
      // razmak na kraju reda se ne računa
      const trailing = cur.runs.length && cur.runs[cur.runs.length - 1].t.endsWith(' ');
      if (cur.w + w > maxW && cur.runs.length) {
        if (trailing) { const l = cur.runs[cur.runs.length - 1]; l.t = l.t.slice(0, -1); cur.w -= fontOf(l.b).widthOfTextAtSize(' ', size); }
        push();
      }
      while (w > maxW) {
        // reč duža od reda: prelom po znakovima
        let n = word.length;
        while (n > 1 && f.widthOfTextAtSize(word.slice(0, n), size) > maxW) n--;
        add(word.slice(0, n), seg.b, f.widthOfTextAtSize(word.slice(0, n), size));
        push();
        word = word.slice(n);
        w = f.widthOfTextAtSize(word, size);
      }
      if (word) add(word, seg.b, w);
    }
  }
  if (cur.runs.length || !lines.length) push();
  for (const l of lines) {
    const last = l.runs[l.runs.length - 1];
    if (last && last.t.endsWith(' ')) { last.t = last.t.replace(/ +$/, ''); l.w = l.runs.reduce((a, r) => a + fontOf(r.b).widthOfTextAtSize(r.t, size), 0); }
  }
  return lines;
}

/* ==========================================================================
   DOKUMENT
   ========================================================================== */
export interface DocStyle {
  family: 'sans' | 'serif';
  size: number;
  accent: string;
  band: boolean;
  logo: boolean;
  bandBg: string;
  text: string;
  tableHeaderBg: string;
  tableHeaderFg: string;
  zebra: string;
  border: string;
}

export const DEFAULT_DOC_STYLE: DocStyle = {
  family: 'sans', size: 10, accent: 'FFF59E0B', band: true, logo: true, bandBg: 'FF0F172A', text: 'FF0F172A',
  tableHeaderBg: 'FF1E293B', tableHeaderFg: 'FFFFFFFF', zebra: 'FFF8FAFC', border: 'FFE2E8F0'
};

export function parseDocStyle(raw: any): DocStyle {
  const st: DocStyle = { ...DEFAULT_DOC_STYLE };
  if (!raw || typeof raw !== 'object') return st;
  const set = (k: keyof DocStyle, v: unknown, field: string) => { const c = color(v, field); if (c) (st as any)[k] = c; };
  set('accent', raw.boja_akcenta, 'boja_akcenta');
  set('bandBg', raw.boja_trake, 'boja_trake');
  set('text', raw.boja_teksta, 'boja_teksta');
  set('tableHeaderBg', raw.boja_zaglavlja_tabele, 'boja_zaglavlja_tabele');
  set('tableHeaderFg', raw.boja_teksta_zaglavlja_tabele, 'boja_teksta_zaglavlja_tabele');
  if (raw.font !== undefined) {
    if (!['bez_serifa', 'serif'].includes(raw.font)) throw new ToolInputError('Font: bez_serifa ili serif.');
    st.family = raw.font === 'serif' ? 'serif' : 'sans';
  }
  if (raw.velicina_fonta !== undefined) st.size = Math.min(Math.max(Number(raw.velicina_fonta) || 10, 8), 14);
  if (typeof raw.traka_sa_logom === 'boolean') st.band = raw.traka_sa_logom;
  if (typeof raw.logo === 'boolean') st.logo = raw.logo;
  if (!st.band) st.logo = false;
  return st;
}

export interface TableData { keys: string[]; cols: string[]; rows: XCell[][]; note: string; rules: Rule[]; sum: string[]; widths?: number[] }

export interface Block {
  tip: string;
  tekst?: string;
  nivo?: number;
  podebljano?: boolean;
  kurziv?: boolean;
  poravnanje?: string;
  velicina?: number;
  boja?: string;
  stavke?: any[];
  numerisana?: boolean;
  visina?: number;
  mesta?: string[];
  table?: TableData;
  chart?: ChartData;
}

export interface DocSpec {
  title: string;
  subtitle: string;
  landscape: boolean;
  style: DocStyle;
  blocks: Block[];
  /** Tekst u podnožju (levo) */
  footer: string;
}

const A4: [number, number] = [595.28, 841.89];
const M = 42; // margina ~15 mm

class Writer {
  page!: PDFPage;
  y = 0;
  pages: PDFPage[] = [];
  W: number; H: number;
  logo: PDFImage | null = null;

  constructor(public doc: PDFDocument, public fonts: Fonts, public spec: DocSpec) {
    [this.W, this.H] = spec.landscape ? [A4[1], A4[0]] : A4;
  }

  get st() { return this.spec.style; }
  get innerW() { return this.W - 2 * M; }
  get bottom() { return M + 22; }

  async init() {
    const logoPath = path.join(process.cwd(), 'public', 'assets', 'unipromet_logo.png');
    if (this.st.logo && fs.existsSync(logoPath)) this.logo = await this.doc.embedPng(fs.readFileSync(logoPath));
  }

  newPage() {
    if (this.pages.length >= PDF_LIMITS.pages) throw new ToolInputError(`Dokument bi imao više od ${PDF_LIMITS.pages} strana. Skrati sadržaj ili ga podeli.`);
    this.page = this.doc.addPage([this.W, this.H]);
    this.pages.push(this.page);
    this.y = this.H - M;
    if (this.st.band) {
      const bh = 40;
      this.page.drawRectangle({ x: 0, y: this.H - bh, width: this.W, height: bh, color: toRgb(this.st.bandBg) });
      this.page.drawRectangle({ x: 0, y: this.H - bh - 3, width: this.W, height: 3, color: toRgb(this.st.accent) });
      if (this.logo) {
        const h = 20; const w = this.logo.width * (h / this.logo.height);
        this.page.drawImage(this.logo, { x: M, y: this.H - bh / 2 - h / 2, width: w, height: h });
      }
      const light = rgb(1, 1, 1);
      const t1 = 'UNIPROMET DOO ČAČAK';
      this.page.drawText(t1, { x: this.W - M - this.fonts.bold.widthOfTextAtSize(t1, 9), y: this.H - 18, size: 9, font: this.fonts.bold, color: light });
      const t2 = this.fit(this.spec.title, this.fonts.regular, 7.5, this.innerW * 0.6);
      this.page.drawText(t2, { x: this.W - M - this.fonts.regular.widthOfTextAtSize(t2, 7.5), y: this.H - 30, size: 7.5, font: this.fonts.regular, color: rgb(0.8, 0.84, 0.9) });
      this.y = this.H - bh - 3 - 24;
    }
  }

  fit(s: string, f: PDFFont, size: number, w: number): string {
    if (f.widthOfTextAtSize(s, size) <= w) return s;
    let n = s.length;
    while (n > 1 && f.widthOfTextAtSize(s.slice(0, n) + '…', size) > w) n--;
    return s.slice(0, n) + '…';
  }

  ensure(h: number) { if (this.y - h < this.bottom) this.newPage(); }

  drawLines(lines: Line[], size: number, x: number, w: number, align: string, colorArgb: string, italic = false) {
    const lh = size * 1.38;
    for (const l of lines) {
      this.ensure(lh);
      let cx = x;
      if (align === 'centar') cx = x + (w - l.w) / 2;
      else if (align === 'desno') cx = x + w - l.w;
      for (const r of l.runs) {
        const f = r.b ? this.fonts.bold : italic ? this.fonts.italic : this.fonts.regular;
        this.page.drawText(r.t, { x: cx, y: this.y - size, size, font: f, color: toRgb(colorArgb) });
        cx += f.widthOfTextAtSize(r.t, size);
      }
      this.y -= lh;
    }
  }

  titleBlock() {
    const s = this.st.size;
    const lines = wrapRich(this.spec.title, this.fonts, s + 8, this.innerW, true, false);
    this.drawLines(lines, s + 8, M, this.innerW, 'levo', this.st.text);
    if (this.spec.subtitle) this.drawLines(wrapRich(this.spec.subtitle, this.fonts, s - 1, this.innerW, false, false), s - 1, M, this.innerW, 'levo', 'FF64748B');
    this.y -= 4;
    this.page.drawRectangle({ x: M, y: this.y, width: 60, height: 2.5, color: toRgb(this.st.accent) });
    this.y -= 16;
  }

  block(b: Block) {
    const s = this.st.size;
    const col = (v: unknown, d: string) => color(v, 'boja') || d;
    switch (b.tip) {
      case 'naslov': {
        const lvl = b.nivo === 2 ? 2 : b.nivo === 3 ? 3 : 1;
        const size = lvl === 1 ? s + 5 : lvl === 2 ? s + 2.5 : s + 1;
        this.y -= lvl === 1 ? 10 : 6;
        this.ensure(size * 1.4 + s * 3);
        this.drawLines(wrapRich(b.tekst || '', this.fonts, size, this.innerW, true, false), size, M, this.innerW, b.poravnanje || 'levo', col(b.boja, this.st.text));
        if (lvl === 1) { this.page.drawLine({ start: { x: M, y: this.y + 3 }, end: { x: M + this.innerW, y: this.y + 3 }, thickness: 0.6, color: toRgb(this.st.border) }); }
        this.y -= 4;
        break;
      }
      case 'pasus': {
        const size = b.velicina ? Math.min(Math.max(b.velicina, 7), 20) : s;
        this.drawLines(wrapRich(b.tekst || '', this.fonts, size, this.innerW, !!b.podebljano, true, !!b.kurziv), size, M, this.innerW, b.poravnanje || 'levo', col(b.boja, this.st.text), !!b.kurziv);
        this.y -= size * 0.6;
        break;
      }
      case 'lista': {
        const items = (b.stavke || []).map(x => String(x ?? ''));
        items.forEach((it, i) => {
          const mark = b.numerisana ? `${i + 1}.` : '•';
          const lines = wrapRich(it, this.fonts, s, this.innerW - 18, false, true);
          this.ensure(s * 1.38);
          this.page.drawText(mark, { x: M + 4, y: this.y - s, size: s, font: this.fonts.regular, color: toRgb(this.st.text) });
          this.drawLines(lines, s, M + 18, this.innerW - 18, 'levo', this.st.text);
          this.y -= 2;
        });
        this.y -= s * 0.5;
        break;
      }
      case 'polja': {
        const lw = Math.min(this.innerW * 0.34, 190);
        for (const it of b.stavke || []) {
          const name = String(it?.naziv ?? '');
          const val = String(it?.vrednost ?? '');
          const nl = wrapRich(name, this.fonts, s, lw - 8, true, false);
          const vl = wrapRich(val || '—', this.fonts, s, this.innerW - lw, false, true);
          const h = Math.max(nl.length, vl.length) * s * 1.38 + 6;
          this.ensure(Math.min(h, 200));
          // naziv se crta na strani na kojoj red počinje; vrednost može da pređe na sledeću stranu
          const top = this.y;
          const startPage = this.page;
          nl.forEach((l, k) => startPage.drawText(l.runs.map(r => r.t).join(''), { x: M, y: top - s - k * s * 1.38, size: s, font: this.fonts.bold, color: toRgb('FF475569') }));
          this.drawLines(vl, s, M + lw, this.innerW - lw, 'levo', this.st.text);
          if (this.page === startPage) this.y = Math.min(this.y, top - nl.length * s * 1.38);
          this.y -= 3;
          this.page.drawLine({ start: { x: M, y: this.y + 1.5 }, end: { x: M + this.innerW, y: this.y + 1.5 }, thickness: 0.4, color: toRgb(this.st.border) });
          this.y -= 3;
        }
        this.y -= s * 0.5;
        break;
      }
      case 'napomena': {
        const size = s - 0.5;
        const lines = wrapRich(b.tekst || '', this.fonts, size, this.innerW - 24, !!b.podebljano, true);
        const h = lines.length * size * 1.38 + 14;
        this.ensure(Math.min(h, this.H / 2));
        const bg = col(b.boja, 'FFFEF9C3');
        const top = this.y;
        const startPage = this.page;
        // pozadina se crta pre teksta (samo za deo na ovoj strani)
        const fitH = Math.min(h, top - this.bottom);
        this.page.drawRectangle({ x: M, y: top - fitH, width: this.innerW, height: fitH, color: toRgb(bg) });
        this.page.drawRectangle({ x: M, y: top - fitH, width: 3, height: fitH, color: toRgb(this.st.accent) });
        this.y -= 7;
        this.drawLines(lines, size, M + 14, this.innerW - 24, 'levo', this.st.text);
        this.y = (this.page === startPage ? Math.min(this.y, top - fitH) : this.y) - s;
        break;
      }
      case 'potpisi': {
        const places = (b.mesta && b.mesta.length ? b.mesta : ['Potpis']).slice(0, 4).map(String);
        this.y -= 10;
        this.ensure(70);
        const gap = 24;
        const cw = (this.innerW - gap * (places.length - 1)) / places.length;
        const lineY = this.y - 42;
        places.forEach((p, i) => {
          const x = M + i * (cw + gap);
          this.page.drawLine({ start: { x, y: lineY }, end: { x: x + cw, y: lineY }, thickness: 0.7, color: toRgb('FF334155') });
          const t = this.fit(p, this.fonts.regular, s - 1, cw);
          this.page.drawText(t, { x: x + (cw - this.fonts.regular.widthOfTextAtSize(t, s - 1)) / 2, y: lineY - s - 2, size: s - 1, font: this.fonts.regular, color: toRgb('FF475569') });
        });
        this.y = lineY - s - 16;
        break;
      }
      case 'linija':
        this.ensure(10);
        this.y -= 4;
        this.page.drawLine({ start: { x: M, y: this.y }, end: { x: M + this.innerW, y: this.y }, thickness: 0.8, color: toRgb(col(b.boja, this.st.border)) });
        this.y -= 8;
        break;
      case 'razmak':
        this.y -= Math.min(Math.max(Number(b.visina) || 12, 2), 200);
        if (this.y < this.bottom) this.newPage();
        break;
      case 'nova_strana':
        this.newPage();
        break;
      case 'tabela':
        this.table(b.table!);
        break;
      case 'grafikon':
        this.chart(b.chart!);
        break;
      default:
        throw new ToolInputError(`Nepoznat tip bloka „${String(b.tip).slice(0, 20)}“.`);
    }
  }

  table(t: TableData) {
    const n = t.cols.length;
    const size = n > 10 ? this.st.size - 2.5 : n > 7 ? this.st.size - 1.5 : this.st.size - 1;
    const pad = 4;
    const lh = size * 1.3;
    const fmt = (v: XCell) => (typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toLocaleString('sr-RS', { maximumFractionDigits: 2 })) : String(v ?? ''));
    // širine kolona: prirodna širina sadržaja (prvih 80 redova), pa srazmerno do pune širine
    let widths: number[];
    if (t.widths && t.widths.length === n) widths = t.widths;
    else {
      const nat = t.cols.map((c, i) => {
        let w = this.fonts.bold.widthOfTextAtSize(c, size);
        for (const r of t.rows.slice(0, 80)) w = Math.max(w, this.fonts.regular.widthOfTextAtSize(fmt(r[i]), size));
        return Math.min(w, 260) + pad * 2;
      });
      const total = nat.reduce((a, b) => a + b, 0);
      if (total <= this.innerW) widths = nat.map(w => w * (this.innerW / total));
      else {
        const minW = nat.map(w => Math.min(w, Math.max(this.innerW / n * 0.6, 34)));
        const extra = this.innerW - minW.reduce((a, b) => a + b, 0);
        const wish = nat.map((w, i) => w - minW[i]);
        const ws = wish.reduce((a, b) => a + b, 0) || 1;
        widths = minW.map((w, i) => w + Math.max(extra, 0) * (wish[i] / ws));
      }
    }
    const xs: number[] = [];
    widths.reduce((x, w) => { xs.push(x); return x + w; }, M);
    const rules = t.rules.map(r => ({ r, i: colIndex({ name: 'tabela', keys: t.keys, headers: t.cols, rows: [], title: '', subtitle: '' }, r.kolona) }));
    const numeric = t.cols.map((_, i) => t.rows.length > 0 && t.rows.every(r => typeof r[i] === 'number' || r[i] === ''));

    const header = () => {
      const lines = t.cols.map((c, i) => wrapRich(c, this.fonts, size, widths[i] - pad * 2, true, false));
      const h = Math.max(...lines.map(l => l.length)) * lh + pad * 2;
      this.ensure(h + lh * 2);
      this.page.drawRectangle({ x: M, y: this.y - h, width: this.innerW, height: h, color: toRgb(this.st.tableHeaderBg) });
      lines.forEach((ls, i) => ls.forEach((l, k) => {
        this.page.drawText(l.runs.map(r => r.t).join(''), { x: xs[i] + pad, y: this.y - pad - size - k * lh + 1, size, font: this.fonts.bold, color: toRgb(this.st.tableHeaderFg) });
      }));
      this.y -= h;
    };

    const rowsOut = [...t.rows];
    if (t.sum.length) {
      const sumIdx = t.sum.map(c => colIndex({ name: 'tabela', keys: t.keys, headers: t.cols, rows: [], title: '', subtitle: '' }, c));
      const sr: XCell[] = t.cols.map(() => '');
      sr[0] = 'Ukupno';
      for (const i of sumIdx) sr[i] = t.rows.reduce((a, r) => a + (typeof r[i] === 'number' ? r[i] as number : Number(String(r[i]).replace(',', '.')) || 0), 0);
      rowsOut.push(sr);
    }

    header();
    rowsOut.forEach((r, ri) => {
      const isSum = t.sum.length > 0 && ri === rowsOut.length - 1;
      const hits = isSum ? [] : rules.filter(x => matches(r[x.i], x.r));
      const rowHit = hits.find(h => h.r.ceo_red);
      const lines = r.map((v, i) => {
        const cellHit = hits.find(h => h.i === i) || rowHit;
        const bold = isSum || !!(cellHit && cellHit.r.podebljano);
        return wrapRich(fmt(v), this.fonts, size, widths[i] - pad * 2, bold, false).slice(0, 30);
      });
      const h = Math.max(...lines.map(l => l.length)) * lh + pad * 2;
      if (this.y - h < this.bottom) { this.newPage(); header(); }
      const bgRow = isSum ? 'FFF1F5F9' : rowHit?.r.boja_pozadine || (ri % 2 === 1 ? this.st.zebra : null);
      if (bgRow) this.page.drawRectangle({ x: M, y: this.y - h, width: this.innerW, height: h, color: toRgb(bgRow) });
      lines.forEach((ls, i) => {
        const cellHit = hits.find(hh => hh.i === i && !hh.r.ceo_red);
        if (cellHit?.r.boja_pozadine) this.page.drawRectangle({ x: xs[i], y: this.y - h, width: widths[i], height: h, color: toRgb(cellHit.r.boja_pozadine) });
        const fg = (cellHit || rowHit)?.r.boja_teksta || this.st.text;
        ls.forEach((l, k) => {
          const f = l.runs[0]?.b ? this.fonts.bold : this.fonts.regular;
          const txt = l.runs.map(x => x.t).join('');
          const x = numeric[i] ? xs[i] + widths[i] - pad - f.widthOfTextAtSize(txt, size) : xs[i] + pad;
          this.page.drawText(txt, { x, y: this.y - pad - size - k * lh + 1, size, font: f, color: toRgb(fg) });
        });
      });
      this.page.drawLine({ start: { x: M, y: this.y - h }, end: { x: M + this.innerW, y: this.y - h }, thickness: 0.4, color: toRgb(this.st.border) });
      this.y -= h;
    });
    if (t.note) {
      this.y -= 3;
      this.drawLines(wrapRich(t.note, this.fonts, size - 0.5, this.innerW, false, false), size - 0.5, M, this.innerW, 'levo', 'FF64748B', true);
    }
    this.y -= this.st.size;
  }

  chart(c: ChartData) {
    const s = this.st.size, small = Math.max(s - 2.5, 6.5);
    const plotH = Math.min(Math.max(c.height || 220, 120), 480);
    const colorOf = (i: number) => toRgb(CHART_COLORS[i % CHART_COLORS.length]);
    const legendItems = c.kind === 'pita' ? c.labels : c.series.length > 1 ? c.series.map(x => x.name) : [];
    // visina legende (redovi) da bi ceo grafikon stao na stranu
    const legendRows = (() => { let rows = legendItems.length ? 1 : 0, x = 0; for (const t of legendItems) { const w = 14 + this.fonts.regular.widthOfTextAtSize(t, small) + 12; if (x + w > this.innerW && x > 0) { rows++; x = 0; } x += w; } return rows; })();
    const titleH = c.title ? (s + 1) * 1.5 : 0;
    this.y -= 6;
    this.ensure(titleH + plotH + 30 + legendRows * small * 1.6 + (c.note ? small * 3 : 0));
    if (c.title) this.drawLines(wrapRich(c.title, this.fonts, s + 1, this.innerW, true, false), s + 1, M, this.innerW, 'levo', this.st.text);
    const top = this.y - 4;
    const gray = toRgb('FF64748B');

    if (c.kind === 'pita') {
      const vals = c.series[0]?.values || [];
      const total = vals.reduce((a, v) => a + Math.max(v, 0), 0) || 1;
      const r = Math.min(plotH / 2 - 6, this.innerW / 4);
      const cx = M + r + 10, cy = top - plotH / 2;
      let ang = -Math.PI / 2;
      vals.forEach((v, i) => {
        const part = Math.max(v, 0) / total;
        if (part <= 0) return;
        const end = ang + part * 2 * Math.PI;
        const color = colorOf(i);
        if (part >= 0.9999) this.page.drawCircle({ x: cx, y: cy, size: r, color });
        else {
          // SVG koordinate: y raste naniže, početak u centru pite
          const p1 = [r * Math.cos(ang), r * Math.sin(ang)], p2 = [r * Math.cos(end), r * Math.sin(end)];
          const path = `M 0 0 L ${p1[0]} ${p1[1]} A ${r} ${r} 0 ${part > 0.5 ? 1 : 0} 1 ${p2[0]} ${p2[1]} Z`;
          this.page.drawSvgPath(path, { x: cx, y: cy, color, borderColor: rgb(1, 1, 1), borderWidth: 0.8 });
        }
        ang = end;
      });
      // legenda desno od pite: naziv, vrednost, procenat
      let ly = top - 6;
      const lx = cx + r + 24, lw = M + this.innerW - lx;
      vals.forEach((v, i) => {
        if (ly < top - plotH + 4) return;
        this.page.drawRectangle({ x: lx, y: ly - small + 1, width: 8, height: 8, color: colorOf(i) });
        const label = this.fit(`${c.labels[i]}: ${numFmt(v, 2)}${c.unit ? ' ' + c.unit : ''} (${numFmt((Math.max(v, 0) / total) * 100, 1)} %)`, this.fonts.regular, small, lw - 14);
        this.page.drawText(label, { x: lx + 13, y: ly - small + 1.5, size: small, font: this.fonts.regular, color: toRgb(this.st.text) });
        ly -= small * 1.7;
      });
      this.y = top - plotH - 8;
    } else {
      const n = c.labels.length;
      const totals = c.labels.map((_, i) => c.series.reduce((a, x) => a + Math.max(x.values[i] || 0, 0), 0));
      const all = c.series.flatMap(x => x.values);
      let max = c.kind === 'stubici' && c.stacked ? Math.max(0, ...totals) : Math.max(0, ...all);
      let min = Math.min(0, ...all);
      if (max === min) max = min + 1;
      const step = niceStep(max - min);
      max = Math.ceil(max / step) * step; min = Math.floor(min / step) * step;
      const ticks: number[] = [];
      for (let v = min; v <= max + step / 2; v += step) ticks.push(Math.round(v / step) * step);
      const axisW = Math.max(...ticks.map(t => this.fonts.regular.widthOfTextAtSize(axisFmt(t, step), small))) + 6;
      const unitH = c.unit ? small * 2.4 : small * 0.6;
      const x0 = M + axisW, w = this.innerW - axisW, yTop = top - unitH, h = plotH - unitH - small * 2.2;
      const yOf = (v: number) => yTop - h + ((v - min) / (max - min)) * h;
      if (c.unit) this.page.drawText(this.fit(c.unit, this.fonts.regular, small, this.innerW), { x: M, y: top - small, size: small, font: this.fonts.regular, color: gray });
      for (const t of ticks) {
        const y = yOf(t);
        this.page.drawLine({ start: { x: x0, y }, end: { x: x0 + w, y }, thickness: t === 0 ? 0.8 : 0.35, color: toRgb(t === 0 ? 'FF94A3B8' : this.st.border) });
        const txt = axisFmt(t, step);
        this.page.drawText(txt, { x: x0 - 4 - this.fonts.regular.widthOfTextAtSize(txt, small), y: y - small / 3, size: small, font: this.fonts.regular, color: gray });
      }
      const slot = w / Math.max(n, 1);
      // oznake na x osi: preskače se svaka k-ta da se ne preklapaju
      const maxLabelW = Math.max(...c.labels.map(l => this.fonts.regular.widthOfTextAtSize(l, small)), 1);
      const every = Math.max(1, Math.ceil((Math.min(maxLabelW, 90) + 6) / slot));
      c.labels.forEach((l, i) => {
        if (i % every !== 0) return;
        const txt = this.fit(l, this.fonts.regular, small, Math.max(slot * every - 4, 20));
        const cxl = x0 + slot * i + slot / 2;
        this.page.drawText(txt, { x: cxl - this.fonts.regular.widthOfTextAtSize(txt, small) / 2, y: yTop - h - small - 3, size: small, font: this.fonts.regular, color: gray });
      });
      if (c.kind === 'stubici') {
        const k = c.series.length;
        const groupW = slot * 0.72;
        const barW = c.stacked ? groupW : groupW / k;
        const showValues = n * (c.stacked ? 1 : k) <= 14;
        c.labels.forEach((_, i) => {
          let base = 0;
          c.series.forEach((ser, j) => {
            const v = ser.values[i] || 0;
            const x = x0 + slot * i + (slot - groupW) / 2 + (c.stacked ? 0 : j * barW);
            const from = c.stacked ? base : 0, to = c.stacked ? base + Math.max(v, 0) : v;
            const ya = yOf(Math.min(from, to)), yb = yOf(Math.max(from, to));
            if (yb - ya > 0.2) this.page.drawRectangle({ x, y: ya, width: Math.max(barW - 1, 1), height: yb - ya, color: colorOf(j) });
            if (showValues && !c.stacked && v) {
              const txt = numFmt(v, Math.abs(v) < 100 ? 1 : 0), fs = Math.min(small, 7);
              const tw = this.fonts.regular.widthOfTextAtSize(txt, fs);
              if (tw <= barW + 10) this.page.drawText(txt, { x: x + barW / 2 - tw / 2, y: (v >= 0 ? yb : ya - fs) + 1.5, size: fs, font: this.fonts.regular, color: toRgb(this.st.text) });
            }
            if (c.stacked) base += Math.max(v, 0);
          });
          if (showValues && c.stacked && totals[i]) {
            const txt = numFmt(totals[i], 0), fs = Math.min(small, 7), tw = this.fonts.regular.widthOfTextAtSize(txt, fs);
            this.page.drawText(txt, { x: x0 + slot * i + slot / 2 - tw / 2, y: yOf(totals[i]) + 1.5, size: fs, font: this.fonts.regular, color: toRgb(this.st.text) });
          }
        });
      } else {
        c.series.forEach((ser, j) => {
          const color = colorOf(j);
          let prev: { x: number; y: number } | null = null;
          ser.values.forEach((v, i) => {
            if (!Number.isFinite(v)) { prev = null; return; }
            const pt = { x: x0 + slot * i + slot / 2, y: yOf(v) };
            if (prev) this.page.drawLine({ start: prev, end: pt, thickness: 1.6, color });
            if (n <= 40) this.page.drawCircle({ x: pt.x, y: pt.y, size: 1.8, color });
            prev = pt;
          });
        });
      }
      this.y = yTop - h - small * 2.2 - 4;
      if (legendItems.length) {
        let x = M, y = this.y;
        legendItems.forEach((t, i) => {
          const tw = this.fonts.regular.widthOfTextAtSize(t, small), wItem = 14 + tw + 12;
          if (x + wItem > M + this.innerW && x > M) { x = M; y -= small * 1.6; }
          this.page.drawRectangle({ x, y: y - small + 1, width: 9, height: 7, color: colorOf(i) });
          this.page.drawText(t, { x: x + 13, y: y - small + 1.5, size: small, font: this.fonts.regular, color: toRgb(this.st.text) });
          x += wItem;
        });
        this.y = y - small * 1.8;
      }
    }
    if (c.note) this.drawLines(wrapRich(c.note, this.fonts, small, this.innerW, false, false), small, M, this.innerW, 'levo', 'FF64748B', true);
    this.y -= s;
  }

  footer() {
    const total = this.pages.length;
    const size = 7.5;
    const gray = toRgb('FF64748B');
    this.pages.forEach((p, i) => {
      p.drawLine({ start: { x: M, y: M + 8 }, end: { x: this.W - M, y: M + 8 }, thickness: 0.5, color: toRgb(this.st.border) });
      const left = this.fit(this.spec.footer, this.fonts.regular, size, this.innerW - 90);
      p.drawText(left, { x: M, y: M - 2, size, font: this.fonts.regular, color: gray });
      const right = `Strana ${i + 1} od ${total}`;
      p.drawText(right, { x: this.W - M - this.fonts.regular.widthOfTextAtSize(right, size), y: M - 2, size, font: this.fonts.regular, color: gray });
    });
  }
}

/** Crta dokument u zadati PDFDocument (nov ili postojeći, za dodavanje strana) i vraća broj strana */
export async function renderDocument(doc: PDFDocument, spec: DocSpec, fonts?: Fonts): Promise<number> {
  const f = fonts || await embedFonts(doc, spec.style.family);
  const clean = (s: string | undefined) => (s === undefined ? s : safeText(s, f));
  spec.title = clean(spec.title) || '';
  spec.subtitle = clean(spec.subtitle) || '';
  spec.footer = clean(spec.footer) || '';
  for (const b of spec.blocks) {
    b.tekst = clean(b.tekst);
    if (b.mesta) b.mesta = b.mesta.map(m => safeText(m, f));
    if (b.stavke) b.stavke = b.stavke.map(x => (x && typeof x === 'object' ? { naziv: safeText(x.naziv, f), vrednost: safeText(x.vrednost, f) } : safeText(x, f)));
    if (b.chart) {
      b.chart.title = safeText(b.chart.title, f);
      b.chart.unit = safeText(b.chart.unit, f);
      b.chart.note = safeText(b.chart.note, f);
      b.chart.labels = b.chart.labels.map(l => safeText(l, f));
      b.chart.series = b.chart.series.map(x => ({ ...x, name: safeText(x.name, f) }));
    }
    if (b.table) {
      b.table.cols = b.table.cols.map(c => safeText(c, f));
      b.table.rows = b.table.rows.map(r => r.map(c => (typeof c === 'string' ? safeText(c, f) : c)));
      b.table.note = safeText(b.table.note, f);
    }
  }
  const w = new Writer(doc, f, spec);
  await w.init();
  w.newPage();
  if (spec.title) w.titleBlock();
  for (const b of spec.blocks) w.block(b);
  w.footer();
  return w.pages.length;
}
