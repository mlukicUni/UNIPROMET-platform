import { OCR_LANGS, listImages, readPage, realWordCount, recognizeWords } from './engine';

/**
 * ==========================================================================
 * OPŠTI OCR SERVIS (tesseract, lokalno, bez interneta)
 * Za sve sekcije platforme: baza znanja AI-ja, DMS analiza i sve što kasnije traži čitanje skeniranog
 * dokumenta. Podaci ne napuštaju server. Jezički fajlovi su u resources/tessdata.
 *
 *   ocrPdf(buf, opts)    skenirani PDF (slika po stranici) → tekst po stranicama
 *   ocrImage(buf, opts)  JPEG ili PNG → tekst
 *   hasScanImages(buf)   da li PDF sadrži slike koje se mogu čitati
 *
 * Jezik: 'latin' (srpski latinica + engleski, podrazumevano kao u DMS-u), 'cyrillic' (srpski ćirilica + engleski)
 * ili 'auto' (prva strana latinicom; ako prepozna malo pravih reči, proba i ćirilicom pa zadrži bolje i za ostatak).
 * Čitanja idu jedno za drugim (red čekanja), pa je bezbedno pozivati servis iz više sekcija istovremeno.
 * Ovo je opšte čitanje teksta; analiza potpisa i pečata (DMS) je zaseban kod u dms/scanService.ts.
 * ==========================================================================
 */

export type OcrLang = 'latin' | 'cyrillic' | 'auto';

const LANGS: Record<'latin' | 'cyrillic', string> = {
  latin: OCR_LANGS,
  cyrillic: 'srp+eng'
};

/** Ispod ovoliko pravih reči na prvoj strani „auto“ proba i ćirilicu */
const AUTO_MIN_WORDS = 15;

export interface OcrPage {
  text: string;
  lines: string[];
  /** Broj pouzdano pročitanih reči (slova, bar 3 znaka, pouzdanost >= 70): mera kvaliteta čitanja */
  confidentWords: number;
}

export interface OcrPdfResult {
  pages: OcrPage[];
  /** Koliko slika/strana PDF ima */
  pageCount: number;
  /** Koliko je pročitano (ograničeno opcijom maxPages) */
  readPages: number;
  truncated: boolean;
  lang: 'latin' | 'cyrillic';
}

export class OcrError extends Error {}

export function hasScanImages(buf: Buffer): boolean {
  try { return (listImages(buf) as unknown[]).length > 0; } catch { return false; }
}

function toPage(lines: string[], words: unknown[]): OcrPage {
  return { text: lines.join('\n'), lines, confidentWords: realWordCount(words) };
}

export async function ocrPdf(buf: Buffer, opts: { maxPages?: number; lang?: OcrLang; onProgress?: (done: number, total: number) => void } = {}): Promise<OcrPdfResult> {
  let images: any[];
  try { images = listImages(buf); } catch (err) { throw new OcrError(`PDF se ne može pročitati: ${(err as Error).message}`); }
  if (!images.length) throw new OcrError('PDF nema slike koje mogu da se pročitaju (OCR).');
  const total = Math.min(images.length, opts.maxPages && opts.maxPages > 0 ? opts.maxPages : images.length);
  const want = opts.lang ?? 'latin';
  let lang: 'latin' | 'cyrillic' = want === 'cyrillic' ? 'cyrillic' : 'latin';

  const pages: OcrPage[] = [];
  for (let i = 0; i < total; i++) {
    let p = await readPage(images[i], LANGS[lang]);
    let page = toPage(p.lines as string[], p.words);
    // „auto“: odluka se donosi na prvoj strani i važi za ceo dokument
    if (i === 0 && want === 'auto' && page.confidentWords < AUTO_MIN_WORDS) {
      const alt = await readPage(images[i], LANGS.cyrillic);
      const altPage = toPage(alt.lines as string[], alt.words);
      if (altPage.confidentWords > page.confidentWords) { page = altPage; lang = 'cyrillic'; }
    }
    pages.push(page);
    opts.onProgress?.(i + 1, total);
  }
  return { pages, pageCount: images.length, readPages: total, truncated: total < images.length, lang };
}

/** JPEG ili PNG slika. JPEG ide kroz isti postupak kao strana PDF-a (okretanje, ispravljanje nagiba); PNG se čita direktno. */
export async function ocrImage(buf: Buffer, opts: { lang?: OcrLang } = {}): Promise<OcrPage & { lang: 'latin' | 'cyrillic' }> {
  const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8;
  const isPng = buf.length > 8 && buf.subarray(1, 4).toString('latin1') === 'PNG';
  if (!isJpeg && !isPng) throw new OcrError('Podržane su slike JPEG i PNG.');
  const read = async (lang: 'latin' | 'cyrillic') => {
    if (isJpeg) {
      // dimenzije se ne znaju unapred: engine.toGray ih čita iz JPEG-a
      const p = await readPage({ format: 'jpeg', data: buf, width: 0, height: 0 }, LANGS[lang]);
      return toPage(p.lines as string[], p.words);
    }
    const r = await recognizeWords(buf, LANGS[lang]);
    return toPage(r.lines as string[], r.words);
  };
  const want = opts.lang ?? 'latin';
  let lang: 'latin' | 'cyrillic' = want === 'cyrillic' ? 'cyrillic' : 'latin';
  let page = await read(lang);
  if (want === 'auto' && page.confidentWords < AUTO_MIN_WORDS) {
    const alt = await read('cyrillic');
    if (alt.confidentWords > page.confidentWords) { page = alt; lang = 'cyrillic'; }
  }
  return { ...page, lang };
}
