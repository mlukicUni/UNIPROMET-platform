/**
 * ==========================================================================
 * EPS: preuzimanje računa za struju iz DMS-a (Moj-DMS, dms2.moj-eracun.rs) bez API-ja
 * DMS je Blazor Server aplikacija (ekran ide kroz jednu stalnu vezu), pa nema zahteva koji bi se ponovili:
 * alat vodi pregledač bez prozora (Playwright) kao korisnik.
 *
 *  1. prijava nalogom iz .env (DMS_USER / DMS_PASS; vrednosti se nigde ne ispisuju)
 *  2. Arhiva: brišu se filteri po kolonama i u pretragu se uvek upisuje PIB EPS-a (nalog koriste i drugi ljudi)
 *  3. od redova „Ulazni račun“ sa partnerom EPS bira se sledeći mesec koji platformi fali:
 *     račun za mesec M nastaje posle kraja meseca M, pa se probaju redovi kreirani od 1. u mesecu M+1, od starijeg ka novijem
 *  4. red se izabere jednim klikom, „Preuzmi PDF“ daje ZIP u kome je još jedan ZIP; iz njega se uzima PDF čije ime sadrži „_racun“
 *     (u starijim paketima „…_racun.pdf“, u novijim „…_racun-1.pdf“)
 *  5. mesec i broj računa se proveravaju sa naslovne strane PDF-a; ako nije traženi mesec, proba se sledeći red
 *
 * U DMS-u se ništa ne menja (samo čitanje). Preuzeti ZIP se odmah po čitanju trajno briše sa servera;
 * raspakivanje ide u memoriji, a na disk se upisuje samo izabrani PDF računa (u postojeći prijem).
 * Pregledač: DMS_BROWSER_PATH (putanja do chromium-a, npr. na Linux-u) ili DMS_BROWSER_CHANNEL (msedge / chrome);
 * podrazumevano Edge na Windows-u i chromium na Linux-u.
 * ==========================================================================
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import type { Browser, Download, Locator, Page } from 'playwright-core';
import { getDb } from '../../db/sqlite';
import { pdfTextPages } from './epsChecks';

const BASE = 'https://dms2.moj-eracun.rs';
const MONTHS_CYR = ['ЈАНУАР', 'ФЕБРУАР', 'МАРТ', 'АПРИЛ', 'МАЈ', 'ЈУН', 'ЈУЛ', 'АВГУСТ', 'СЕПТЕМБАР', 'ОКТОБАР', 'НОВЕМБАР', 'ДЕЦЕМБАР'];
const MAX_TRIES = 5;
const SEARCH_TRIES = 4;
const SELECT_TRIES = 4;
const MONTHS_LAT = ['januar', 'februar', 'mart', 'april', 'maj', 'jun', 'jul', 'avgust', 'septembar', 'oktobar', 'novembar', 'decembar'];
const ml = (y: number, m: number) => `${MONTHS_LAT[m - 1]} ${y}.`;

export const dmsPib = () => process.env.DMS_EPS_PIB || '103920327';
export const dmsConfigured = () => !!(process.env.DMS_USER && process.env.DMS_PASS);

export class DmsError extends Error {}

export interface Cover { number: string; year: number; month: number; issuedOn: string }
export interface DmsInvoice extends Cover { fileName: string; pdf: Buffer; sha256: string; dmsName: string; dmsCreated: string }
export interface DmsRow { index: number; name: string; created: string; createdTs: number; kind: string; partner: string; pib: string }
/** Poruke o toku; red koji počinje razmakom je tehnički detalj (vidi se samo u probi, ne na ekranu) */
export type Log = (line: string) => void;

/** Sledeći mesec koji platformi fali: posle poslednjeg proknjiženog; bez ijednog računa — januar tekuće godine */
export function nextMissingMonth(): { year: number; month: number } {
  const last = getDb().prepare('SELECT year, month FROM eps_invoices ORDER BY year DESC, month DESC LIMIT 1').get() as { year: number; month: number } | undefined;
  if (!last) return { year: new Date().getFullYear(), month: 1 };
  return last.month === 12 ? { year: last.year + 1, month: 1 } : { year: last.year, month: last.month + 1 };
}

/** Osnovni podaci sa naslovne strane računa (oba oblika: stariji i od juna 2026) */
export async function readCover(pdf: Buffer): Promise<Cover | null> {
  const lines = (await pdfTextPages(pdf))[0].split('\n').map(s => s.trim()).filter(Boolean);
  const text = lines.join('').replace(/\s/g, '');
  const title = text.match(new RegExp(`РАЧУНЗАЕЛЕКТРИЧНУЕНЕРГИЈУ-(${MONTHS_CYR.join('|')})(20\\d{2})`));
  const number = text.match(/Рачунброј:(\d{12})/)?.[1] ?? lines.find(s => /^\d{8}$/.test(s) && !['20053658', '07364954'].includes(s));
  const issued = text.match(/Датумиздавања:(\d{2}\.\d{2}\.\d{4})/)?.[1] ?? lines[lines.indexOf(number || '') + 1];
  if (!title || !number) return null;
  return { number, year: Number(title[2]), month: MONTHS_CYR.indexOf(title[1]) + 1, issuedOn: issued || '' };
}

/** Iz ZIP-a (koji u sebi ima još jedan ZIP) uzima PDF čije ime sadrži „_racun“; ako ih je više, prednost ima onaj sa „_racun-1“ */
export function pdfFromZip(zipBuf: Buffer, log: Log = () => {}): { fileName: string; pdf: Buffer } {
  const found: { name: string; data: Buffer }[] = [];
  const walk = (buf: Buffer, depth: number, where: string) => {
    if (depth > 3) return;
    for (const e of new AdmZip(buf).getEntries()) {
      if (e.isDirectory) continue;
      const data = e.getData();
      log(`   ${where}${e.entryName} (${data.length} B)`);
      if (/\.zip$/i.test(e.entryName) || data.subarray(0, 2).toString('latin1') === 'PK') walk(data, depth + 1, `${where}${e.entryName} → `);
      else if (/\.pdf$/i.test(e.entryName)) found.push({ name: path.basename(e.entryName), data });
    }
  };
  walk(zipBuf, 0, '');
  // „_racun“ kao celina (ne npr. „_racuni“): posle nje dolazi crtica, tačka, donja crta ili kraj imena
  let hit = found.filter(f => /_racun(?=[-._ ]|$)/i.test(f.name));
  if (hit.length > 1) { const first = hit.filter(f => /_racun-1(\D|$)/i.test(f.name)); if (first.length) hit = first; }
  if (!hit.length) throw new DmsError(`U preuzetom paketu nema PDF-a sa „_racun“ u imenu (PDF-ovi: ${found.map(f => f.name).join(', ') || 'nema'}).`);
  if (hit.length > 1) throw new DmsError(`U paketu je više PDF-ova sa „_racun“ u imenu: ${hit.map(f => f.name).join(', ')}.`);
  if (hit[0].data.subarray(0, 5).toString('latin1') !== '%PDF-') throw new DmsError(`${hit[0].name} nije ispravan PDF.`);
  return { fileName: hit[0].name, pdf: hit[0].data };
}

async function launch(visible: boolean): Promise<Browser> {
  const { chromium } = await import('playwright-core');
  const exe = process.env.DMS_BROWSER_PATH;
  try {
    return await chromium.launch({
      headless: !visible,
      ...(exe ? { executablePath: exe } : { channel: process.env.DMS_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chromium') })
    });
  } catch (err) {
    throw new DmsError('Pregledač za DMS nije pokrenut: ' + (err as Error).message.split('\n')[0]);
  }
}

async function login(page: Page, log: Log): Promise<void> {
  log('Prijava na DMS');
  await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' });
  const email = page.locator('#email');
  await email.waitFor({ state: 'visible' });
  await page.waitForTimeout(1500); // Blazor veza mora da se uspostavi pre unosa, inače se unos izgubi
  await email.fill(process.env.DMS_USER!);
  await page.locator('input[type=password]').fill(process.env.DMS_PASS!);
  await page.locator('button[type=submit]').click();
  try {
    await page.waitForURL(u => !/\/login/i.test(u.pathname), { timeout: 30_000 });
  } catch {
    const msg = await page.locator('.alert, .text-danger, .validation-message, .rz-notification-message, [data-notify=container]').allTextContents().catch(() => []);
    throw new DmsError('Prijava na DMS nije uspela' + (msg.length ? ': ' + msg.join(' | ').replace(/\s+/g, ' ').slice(0, 200) : '.'));
  }
}

/** Posle pretrage DMS tek posle nekog vremena osveži tabelu: čeka se da se broj redova i prvi red ne menjaju 3 s (najduže 60 s) */
async function waitForResults(page: Page, log: Log, what = 'rezultati pretrage učitani', maxMs = 60_000): Promise<void> {
  const snap = () => page.evaluate(() => {
    const rows = document.querySelectorAll('table tbody tr');
    const total = (document.body.innerText.match(/Ukupni zapisi:\s*(\d+)/i) || [])[1] || '';
    return `${rows.length}|${total}|${(rows[0]?.textContent || '').replace(/\s+/g, ' ').slice(0, 80)}`;
  });
  const t0 = Date.now();
  await page.waitForTimeout(3000);
  let last = await snap(), stableSince = Date.now();
  while (Date.now() - t0 < maxMs) {
    await page.waitForTimeout(1000);
    const now = await snap();
    if (now !== last) { last = now; stableSince = Date.now(); continue; }
    if (Date.now() - stableSince >= 3000 && !now.startsWith('0|')) break;
  }
  log(`   ${what} za ${Math.round((Date.now() - t0) / 1000)} s (redova: ${last.split('|')[0]}, ukupno: ${last.split('|')[1] || '?'})`);
}

/**
 * Polje za pretragu Arhive: neposredno iznad tabele i u širini njenog vidljivog dela (redni broj među svim input poljima i vrednost).
 * Panel „Filteri“ stoji desno od tabele, delom van prozora, i ima svoja polja na istoj visini; ona se ne smeju dirati.
 * Tabela je šira od prikaza i skroluje se, pa se meri njen vidljiv deo, a ne cela širina.
 */
const findSearch = (page: Page) => page.evaluate(() => {
  // Kalendari u panelu „Filteri“ su takođe tabele: prava je ona sa kolonom „Datum kreiranja“
  const table = [...document.querySelectorAll('table')].find(t => /Datum kreiranja/i.test(t.querySelector('thead')?.textContent || '') && t.getBoundingClientRect().width > 0);
  if (!table) return null;
  const t = table.getBoundingClientRect();
  let left = Math.max(t.left, 0), right = Math.min(t.right, window.innerWidth), top = t.top;
  for (let p = table.parentElement; p && p !== document.body; p = p.parentElement) {
    const st = getComputedStyle(p);
    if (st.overflowX === 'visible' && st.overflowY === 'visible') continue;
    const r = p.getBoundingClientRect();
    left = Math.max(left, r.left); right = Math.min(right, r.right); top = Math.max(top, r.top);
  }
  let best: { index: number; value: string; bottom: number; x: number } | null = null;
  [...document.querySelectorAll('input')].forEach((el, index) => {
    if (el.closest('table') || ['hidden', 'password', 'checkbox', 'radio'].includes(el.type)) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || getComputedStyle(el).visibility === 'hidden') return;
    if (r.left < left - 20 || r.right > right + 20 || r.bottom > top + 15) return;
    // Najbliže tabeli; u istom redu ono koje je više desno
    if (!best || r.bottom > best.bottom + 10 || (Math.abs(r.bottom - best.bottom) <= 10 && r.left > best.x)) best = { index, value: el.value.trim(), bottom: r.bottom, x: r.left };
  });
  return best as { index: number; value: string } | null;
});
const searchHas = async (page: Page, pib: string) => (await findSearch(page))?.value === pib;

/** Jedan pokušaj upisa PIB-a u pretragu; vraća da li je PIB ostao upisan i posle osvežavanja tabele */
async function trySearch(page: Page, pib: string, log: Log, n: number): Promise<boolean> {
  const columnFilters = page.locator('table thead input:visible');
  for (let i = 0; i < await columnFilters.count(); i++) {
    const f = columnFilters.nth(i);
    if (await f.inputValue().catch(() => '')) { await f.fill(''); await f.press('Enter'); await page.waitForTimeout(1500); }
  }
  const found = await findSearch(page);
  if (!found) throw new DmsError('Polje za pretragu Arhive nije nađeno.');
  if (found.value && found.value !== pib) log(`   u pretrazi je bilo „${found.value.slice(0, 40)}“; zamenjeno PIB-om`);
  const field = page.locator('input').nth(found.index);
  const lost = async (when: string) => { const f = await findSearch(page); log(`   ${when} u pretrazi je „${f ? f.value.slice(0, 40) : 'polje nije nađeno'}“`); return false; };
  // Kao korisnik: označi se stara vrednost i preko nje se kuca. Pražnjenje polja bi pokrenulo pretragu i vratilo staru vrednost.
  // Parni pokušaji upisuju vrednost odjednom, za slučaj da se kucanje prekida osvežavanjem stranice
  if (n % 2) {
    await field.click();
    await field.press('ControlOrMeta+a');
    await field.pressSequentially(pib, { delay: 60 });
  } else await field.fill(pib);
  // Ako stranica još nije spremna, Blazor je iscrta ponovo i upis nestane: to se vidi pre slanja pretrage
  await page.waitForTimeout(700);
  if (!(await searchHas(page, pib))) return lost('posle upisa');
  await field.press('Enter');
  await page.waitForTimeout(1500);
  if (!(await searchHas(page, pib))) return lost('posle slanja');
  await waitForResults(page, log);
  return (await searchHas(page, pib)) || lost('posle osvežavanja tabele');
}

/** Upisuje PIB u pretragu Arhive; ako se upis izgubi (sporiji server ili veza), pokušava ponovo */
export async function searchArchive(page: Page, pib: string, log: Log): Promise<void> {
  // Tek kad se spisak dokumenata smiri, stranica prima unos
  await waitForResults(page, log, 'Arhiva učitana', 25_000);
  let lost = '';
  for (let n = 1; n <= SEARCH_TRIES; n++) {
    lost = 'PIB nije ostao upisan u pretragu Arhive.';
    try { if (await trySearch(page, pib, log, n)) return; } catch (err) { lost = (err as Error).message.split('\n')[0]; }
    log(`   pretraga, pokušaj ${n}/${SEARCH_TRIES}: ${lost}`);
    if (n < SEARCH_TRIES) await page.waitForTimeout(n * 2000);
  }
  throw new DmsError(`Pretraga Arhive nije uspela ni posle ${SEARCH_TRIES} pokušaja: ${lost}`);
}

/** Arhiva sa filterom po PIB-u; vraća redove ulaznih računa od EPS-a */
async function openArchive(page: Page, log: Log): Promise<{ rows: Locator; invoices: DmsRow[]; nameCol: number }> {
  log('Prijava je uspela, otvara se Arhiva');
  await page.goto(BASE + '/Archive', { waitUntil: 'domcontentloaded' });
  await page.locator('table tbody tr').first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(2000);
  if (/\/login/i.test(new URL(page.url()).pathname)) throw new DmsError('Arhiva je vratila na prijavu.');

  const pib = dmsPib();
  log(`Pretraga Arhive po PIB-u EPS-a (${pib})`);
  await searchArchive(page, pib, log);

  const heads = (await page.locator('table thead th').allInnerTexts()).map(h => h.replace(/\bsearch\b/gi, '').replace(/\s+/g, ' ').trim()); // „search“ je tekst ikonice lupe
  const col = (re: RegExp) => heads.findIndex(h => re.test(h));
  const cName = col(/^Naziv$/i), cDate = col(/Datum kreiranja/i), cKind = col(/^Vrsta/i), cPartner = col(/Naziv partnera/i), cPib = col(/^PIB partnera/i);
  if ([cName, cDate, cKind, cPartner].some(c => c < 0)) throw new DmsError('Kolone Arhive nisu prepoznate: ' + heads.join(' | '));
  const rows = page.locator('table tbody tr');
  const invoices: DmsRow[] = [];
  for (let i = 0; i < await rows.count(); i++) {
    const cells = (await rows.nth(i).locator('td').allInnerTexts()).map(c => c.replace(/\s+/g, ' ').trim());
    if (cells.length < heads.length) continue;
    const m = cells[cDate].match(/(\d{1,2})\.(\d{1,2})\.(\d{4})\.?\s+(\d{1,2}):(\d{2})/);
    const row = { index: i, name: cells[cName], created: cells[cDate], createdTs: m ? Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]) : 0, kind: cells[cKind], partner: cells[cPartner], pib: cPib >= 0 ? cells[cPib].replace(/\D/g, '') : '' };
    // Partner se proverava po PIB-u iz kolone (ako je kolona tu), inače po nazivu
    const fromEps = row.pib ? row.pib === pib : /\bEPS\b/i.test(row.partner);
    if (/ulazni ra[čc]un/i.test(row.kind) && fromEps && row.createdTs) invoices.push(row);
  }
  // Računi od EPS-a uvek postoje; prazan spisak znači da pretraga ili filteri nisu dobri, a ne da računa još nema
  if (!invoices.length) throw new DmsError('Pretraga po PIB-u nije dala nijedan račun od EPS-a. Proverite filtere u Arhivi DMS-a.');
  log(`U Arhivi je pronađeno ${invoices.length} računa od EPS-a`);
  return { rows, invoices, nameCol: cName };
}

/**
 * Bira red i pokreće „Preuzmi PDF“. DMS pita „Broj izabranih stavki: N. Da li ste sigurni…?“: potvrđuje se samo ako je N = 1.
 * Dok se prozor otvara, N ume da bude 0 i kad je red izabran, pa se čeka do 3 s; ako ostane 0, odustaje se i red se bira ponovo.
 */
async function startDownload(page: Page, rows: Locator, row: DmsRow, nameCol: number, log: Log): Promise<Download | null> {
  const question = page.getByText(/Broj izabranih stavki:\s*\d+/i).first();
  const count = async () => Number(((await question.innerText().catch(() => '')).match(/Broj izabranih stavki:\s*(\d+)/i) || [])[1] ?? NaN);
  for (let n = 1; n <= SELECT_TRIES; n++) {
    const cell = rows.nth(row.index).locator('td').nth(nameCol);
    // Spisak je mogao da se promeni posle čitanja: bira se samo red sa istim nazivom
    if ((await cell.innerText()).replace(/\s+/g, ' ').trim() !== row.name) throw new DmsError(`Red ${row.name} više nije na istom mestu u Arhivi.`);
    await cell.click(); // jedan klik bira red
    await page.waitForTimeout(1500);
    const dl = page.waitForEvent('download', { timeout: 90_000 }).catch(() => null);
    await page.getByRole('button', { name: /preuzmi pdf/i }).first().click();
    await question.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
    if (!await question.isVisible()) return dl;
    // Broj u pitanju ume da stigne sa zakašnjenjem
    let selected = await count();
    for (let i = 0; i < 6 && selected !== 1; i++) { await page.waitForTimeout(500); selected = await count(); }
    const dialog = page.locator('.modal:visible, [role=dialog]:visible, .rz-dialog:visible').filter({ has: question }).first();
    const scope = (await dialog.count()) ? dialog : page;
    if (selected === 1) {
      await scope.getByText(/^\s*da\s*$/i).first().click();
      log('   potvrđeno preuzimanje jedne stavke');
      return dl;
    }
    await scope.getByText(/^\s*odustani\s*$/i).first().click().catch(() => {});
    const closed = await question.waitFor({ state: 'hidden', timeout: 10_000 }).then(() => true, () => false);
    log(`   izbor reda, pokušaj ${n}/${SELECT_TRIES}: DMS kaže da je izabrano ${selected} stavki`);
    if (selected !== 0 || !closed || n === SELECT_TRIES) throw new DmsError(`DMS kaže da je izabrano ${selected} stavki umesto jedne; preuzimanje je otkazano.`);
    await page.waitForTimeout(n * 1500);
  }
  return null;
}

export async function downloadRow(page: Page, rows: Locator, row: DmsRow, nameCol: number, log: Log): Promise<Buffer> {
  const download = await startDownload(page, rows, row, nameCol, log);
  if (!download) throw new DmsError(`Preuzimanje za ${row.name} nije počelo.`);
  const file = await download.path();
  if (!file) throw new DmsError(`Preuzimanje za ${row.name} nije uspelo.`);
  // ZIP se čita u memoriju i odmah trajno briše sa diska; raspakivanje ide u memoriji, pa na serveru ne ostaje ništa
  let buf: Buffer;
  try { buf = fs.readFileSync(file); } finally {
    await download.delete().catch(() => {});
    try { fs.rmSync(file, { force: true }); } catch { /* već obrisan */ }
  }
  log(`Paket je preuzet (${Math.round(buf.length / 1024)} KB) i obrisan sa servera, raspakuje se`);
  return buf;
}

/** Raspored polja i tabela na stranici, za nalaženje uzroka greške (bez vrednosti lozinke) */
const pageLayout = (page: Page) => page.evaluate(() => {
  const box = (e: Element) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round).join(','); };
  return [
    'Adresa: ' + location.pathname + ', prozor ' + window.innerWidth + 'x' + window.innerHeight,
    ...[...document.querySelectorAll('table')].map((t, i) => `tabela ${i} [${box(t)}] ${(t.querySelector('thead')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 150)}`),
    ...[...document.querySelectorAll('input')].map((e, i) => `polje ${i} [${box(e)}] type=${e.type} id=${e.id} class=${e.className} placeholder=${e.placeholder} uTabeli=${!!e.closest('table')} zaključano=${e.disabled || e.readOnly} vrednost=${e.type === 'password' ? '***' : e.value.slice(0, 40)}`)
  ].join('\n');
});

/**
 * Preuzima račun za zadati mesec (podrazumevano sledeći koji fali). Vraća null ako ga u DMS-u još nema.
 * debugDir: ako je zadat, tamo se čuvaju snimci ekrana kad nešto pođe naopako.
 */
export async function fetchFromDms(opts: { target?: { year: number; month: number }; visible?: boolean; log?: Log; debugDir?: string } = {}): Promise<DmsInvoice | null> {
  if (!dmsConfigured()) throw new DmsError('DMS nalog nije podešen (DMS_USER / DMS_PASS u .env).');
  const lines: string[] = [];
  const log: Log = l => { lines.push(`${new Date().toISOString()} ${l}`); opts.log?.(l); };
  const target = opts.target || nextMissingMonth();
  log(`Traži se račun za ${ml(target.year, target.month)}`);
  const browser = await launch(!!opts.visible);
  const context = await browser.newContext({ locale: 'sr-RS', viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  await context.addInitScript('window.__name = (f) => f;'); // tsx pomoćna funkcija u kodu koji ide u stranicu
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  try {
    await login(page, log);
    const { rows, invoices, nameCol } = await openArchive(page, log);
    // Račun za mesec M nastaje posle kraja meseca M
    const from = Date.UTC(target.year, target.month, 1);
    const candidates = invoices.filter(r => r.createdTs >= from).sort((a, b) => a.createdTs - b.createdTs).slice(0, MAX_TRIES);
    if (!candidates.length) { log(`U DMS-u još nema računa za ${ml(target.year, target.month)}`); return null; }
    let current = { rows, invoices };
    for (const [n, row] of candidates.entries()) {
      log(`Preuzima se dokument ${row.name} (u DMS-u od ${row.created.split(' ')[0]})`);
      // Za svaki sledeći pokušaj Arhiva se otvara iznova, da prethodno izabran red ne ostane izabran
      if (n > 0) current = await openArchive(page, log);
      const fresh = current.invoices.find(r => r.name === row.name && r.created === row.created);
      if (!fresh) throw new DmsError(`Red ${row.name} više nije u Arhivi.`);
      const { fileName, pdf } = pdfFromZip(await downloadRow(page, current.rows, fresh, nameCol, log), log);
      const cover = await readCover(pdf);
      if (!cover) { log(`Dokument ${row.name} nije račun za električnu energiju, proverava se sledeći`); continue; }
      log(`   ${fileName}: račun ${cover.number} za ${cover.month}/${cover.year}`);
      if ((cover.year * 12 + cover.month) < (target.year * 12 + target.month)) log(`Dokument ${row.name} je račun za ${ml(cover.year, cover.month)}, proverava se sledeći`);
      const diff = (cover.year * 12 + cover.month) - (target.year * 12 + target.month);
      if (diff === 0) log(`Pronađen je račun br. ${cover.number} za ${ml(cover.year, cover.month)}`);
      if (diff === 0) return { ...cover, fileName, pdf, sha256: crypto.createHash('sha256').update(pdf).digest('hex'), dmsName: row.name, dmsCreated: row.created };
      if (diff > 0) { log(`U DMS-u nema računa za ${ml(target.year, target.month)}; sledeći dostupan je za ${ml(cover.year, cover.month)}`); return null; }
    }
    log(`Račun za ${ml(target.year, target.month)} nije pronađen među ${candidates.length} proverenih dokumenata`);
    return null;
  } catch (err) {
    if (opts.debugDir) {
      fs.mkdirSync(opts.debugDir, { recursive: true });
      await page.screenshot({ path: path.join(opts.debugDir, 'greska.png'), fullPage: true }).catch(() => {});
      const layout = await pageLayout(page).catch(e => 'raspored nije pročitan: ' + (e as Error).message);
      try { fs.writeFileSync(path.join(opts.debugDir, 'greska.txt'), [...lines, 'GREŠKA: ' + (err as Error).message, '', layout].join('\n')); } catch { /* zapis nije obavezan */ }
    }
    throw err instanceof DmsError ? err : new DmsError((err as Error).message.split('\n')[0]);
  } finally {
    // Zatvaranje pregledača briše i njegov privremeni folder sa preuzimanjima
    await context.close().catch(() => {});
    await browser.close();
  }
}
