import AdmZip from 'adm-zip';
import { hasScanImages, ocrPdf as ocrScannedPdf } from '../../ocr';

/**
 * ==========================================================================
 * BAZA ZNANJA - čitanje dokumenata (TXT, MD, DOCX, PDF; skenirani PDF preko opšteg OCR servisa src/services/ocr)
 * Rezultat su odeljci sa oznakom mesta („str. 3“ za PDF, naslov poglavlja za ostalo), da odgovor
 * može da navede izvor: dokument + strana ili poglavlje.
 * ==========================================================================
 */
export interface Section { label: string; text: string }
export interface ParsedDoc {
  kind: 'pdf' | 'docx' | 'txt' | 'md';
  sections: Section[];
  /** Ceo tekst (za proveru i pregled) */
  text: string;
  pageCount?: number;
  /** Tekst je dobijen OCR-om (skenirani PDF) */
  ocr: boolean;
}

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_OCR_PAGES = 60;
export const SUPPORTED = ['pdf', 'docx', 'txt', 'md'];

export class ParseError extends Error {}

export function extOf(filename: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(filename.trim());
  return m ? m[1].toLowerCase() : '';
}

export function decodeText(buf: Buffer): string {
  let s = buf.toString('utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  // Stari fajlovi u Windows-1250: mnogo zamenskih znakova znači da UTF-8 nije bio ispravan izbor
  if ((s.match(/�/g) || []).length > Math.max(3, s.length / 200)) {
    try { s = new TextDecoder('windows-1250').decode(buf); } catch { /* ostaje UTF-8 */ }
  }
  return s.replace(/\r\n?/g, '\n');
}

function decodeXml(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

/** Tekst sa naslovima poglavlja (Markdown # i brojevi poput „1. Uvod“ nisu naslovi; samo # linije) */
function parseText(text: string, md: boolean): Section[] {
  if (!md) return [{ label: '', text: text.trim() }];
  const sections: Section[] = [];
  let label = '';
  let buf: string[] = [];
  const flush = () => { const t = buf.join('\n').trim(); if (t) sections.push({ label, text: t }); buf = []; };
  for (const line of text.split('\n')) {
    const h = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { flush(); label = h[2]; buf.push(line); } else buf.push(line);
  }
  flush();
  return sections;
}

function parseDocx(buf: Buffer): Section[] {
  let xml: string;
  try {
    const zip = new AdmZip(buf);
    const entry = zip.getEntry('word/document.xml');
    if (!entry) throw new Error('nema document.xml');
    xml = entry.getData().toString('utf8');
  } catch (err) {
    throw new ParseError(`DOCX fajl se ne može pročitati: ${(err as Error).message}`);
  }
  const body = xml.slice(xml.indexOf('<w:body'));
  const sections: Section[] = [];
  let label = '';
  let lines: string[] = [];
  const flush = () => { const t = lines.join('\n').trim(); if (t) sections.push({ label, text: t }); lines = []; };

  const paraText = (p: string) => decodeXml(
    p.replace(/<w:tab\b[^>]*\/>/g, '\t').replace(/<w:br\b[^>]*\/>/g, '\n').replace(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g, '$1\u0001')
      .replace(/<[^>]+>/g, '').replace(/\u0001/g, '')
  ).trim();

  // Tabele: red = ćelije razdvojene sa " | "
  const tableRe = /<w:tbl>[\s\S]*?<\/w:tbl>/g;
  const tableMarks: { start: number; end: number; rows: string[] }[] = [];
  for (const m of body.matchAll(tableRe)) {
    const rows = [...m[0].matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)].map(r =>
      [...r[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map(c => [...c[0].matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)].map(p => paraText(p[0])).filter(Boolean).join(' ')).join(' | ')
    ).filter(r => r.replace(/[|\s]/g, ''));
    tableMarks.push({ start: m.index!, end: m.index! + m[0].length, rows });
  }
  const inTable = (pos: number) => tableMarks.find(t => pos >= t.start && pos < t.end);
  const emitted = new Set<number>();

  for (const m of body.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)) {
    const pos = m.index!;
    const t = inTable(pos);
    if (t) {
      if (!emitted.has(t.start)) { emitted.add(t.start); lines.push(...t.rows); }
      continue;
    }
    const text = paraText(m[0]);
    if (!text) continue;
    const style = /<w:pStyle w:val="([^"]+)"/.exec(m[0])?.[1] || '';
    if (/^(Heading|Naslov|Title)\s*[1-4]?$/i.test(style) || /^Heading[1-4]$/i.test(style)) {
      flush();
      label = text.slice(0, 120);
      lines.push(text);
    } else lines.push(text);
  }
  flush();
  return sections;
}

/** Tekst po stranicama (pdf-parse); skenirani PDF vraća gotovo prazne stranice */
async function parsePdfText(buf: Buffer): Promise<string[]> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const pdfParse = require('pdf-parse/lib/pdf-parse.js');
  const pages: string[] = [];
  const pagerender = (pageData: any) => pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false }).then((tc: any) => {
    let lastY: number | undefined;
    let text = '';
    for (const item of tc.items) {
      if (lastY === item.transform[5] || lastY === undefined) text += item.str;
      else text += '\n' + item.str;
      lastY = item.transform[5];
    }
    pages.push(text);
    return text;
  });
  try {
    await pdfParse(buf, { pagerender, max: 0 });
  } catch (err) {
    throw new ParseError(`PDF fajl se ne može pročitati: ${(err as Error).message}`);
  }
  return pages;
}

/** OCR skeniranog PDF-a preko opšteg OCR servisa (src/services/ocr: tesseract, latinica ili ćirilica po prvoj strani) */
async function ocrPdf(buf: Buffer, onProgress?: (done: number, total: number) => void): Promise<string[]> {
  if (!hasScanImages(buf)) throw new ParseError('PDF nema tekst ni slike koje mogu da se pročitaju (OCR).');
  try {
    const r = await ocrScannedPdf(buf, { maxPages: MAX_OCR_PAGES, lang: 'auto', onProgress });
    return r.pages.map(p => p.text);
  } catch (err) {
    throw new ParseError(`OCR nije uspeo: ${(err as Error).message}`);
  }
}

export async function parseDocument(filename: string, buf: Buffer, onProgress?: (done: number, total: number) => void): Promise<ParsedDoc> {
  const ext = extOf(filename);
  if (!SUPPORTED.includes(ext)) throw new ParseError('Podržani su fajlovi .pdf, .docx, .txt i .md.');
  if (buf.length > MAX_FILE_BYTES) throw new ParseError('Fajl je prevelik (najviše 25 MB).');
  if (!buf.length) throw new ParseError('Fajl je prazan.');

  let doc: ParsedDoc;
  if (ext === 'pdf') {
    let pages = await parsePdfText(buf);
    let ocr = false;
    const chars = pages.reduce((a, p) => a + p.replace(/\s/g, '').length, 0);
    if (!pages.length || chars / pages.length < 40) {
      pages = await ocrPdf(buf, onProgress);
      ocr = true;
    }
    const sections = pages.map((t, i) => ({ label: `str. ${i + 1}`, text: t.trim() })).filter(s => s.text);
    doc = { kind: 'pdf', sections, text: sections.map(s => s.text).join('\n\n'), pageCount: pages.length, ocr };
  } else if (ext === 'docx') {
    const sections = parseDocx(buf);
    doc = { kind: 'docx', sections, text: sections.map(s => s.text).join('\n\n'), ocr: false };
  } else {
    const text = decodeText(buf);
    const sections = parseText(text, ext === 'md');
    doc = { kind: ext as 'txt' | 'md', sections, text: text.trim(), ocr: false };
  }
  if (doc.text.replace(/\s/g, '').length < 20) throw new ParseError('U fajlu nema dovoljno teksta za indeksiranje.');
  return doc;
}
