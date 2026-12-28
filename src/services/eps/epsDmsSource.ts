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
 * Bez fiksnih pauza: čeka se ono što stranica stvarno pokazuje (spisak se učitao, red je označen, stigao je broj stavki).
 * DMS pamti poslednju pretragu naloga: ako je PIB već upisan i svi redovi su od EPS-a, pretraga se ne šalje ponovo.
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
import type { Browser, Download, Locator, Page, WebSocket } from 'playwright-core';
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

/**
 * Prati stalnu vezu stranice sa serverom (Blazor). Stranica prima unos tek kad se veza uspostavi i prvi prikaz stigne,
 * a to se vidi po tome što poruke prestanu da stižu. Male poruke (održavanje veze) se ne broje.
 */
function trackLink(page: Page): (quietMs: number, maxMs: number) => Promise<boolean> {
  let received = 0, last = 0;
  page.on('websocket', (ws: WebSocket) => {
    if (!/_blazor/.test(ws.url())) return;
    received = 0; last = Date.now();
    ws.on('framereceived', f => { if (f.payload.length > 12) { received++; last = Date.now(); } });
  });
  return async (quietMs, maxMs) => {
    const end = Date.now() + maxMs;
    while (Date.now() < end) {
      if (received >= 3 && Date.now() - last >= quietMs) return true;
      await page.waitForTimeout(50);
    }
    return false;
  };
}

async function login(page: Page, linkQuiet: ReturnType<typeof trackLink>, log: Log): Promise<void> {
  log('Prijava na DMS');
  await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' });
  const email = page.locator('#email'), pass = page.locator('input[type=password]');
  await email.waitFor({ state: 'visible' });
  // Blazor veza mora da se uspostavi pre unosa, inače se unos izgubi
  if (!await linkQuiet(500, 10_000)) log('   veza stranice se nije smirila za 10 s, nastavlja se');
  const user = process.env.DMS_USER!, secret = process.env.DMS_PASS!;
  for (let n = 1; ; n++) {
    await email.fill(user);
    await pass.fill(secret);
    await page.waitForTimeout(200);
    if (await email.inputValue() === user && await pass.inputValue() === secret) break;
    if (n === 5) throw new DmsError('Stranica za prijavu na DMS ne prima unos.');
    log(`   unos na prijavi se izgubio, pokušaj ${n}/5`);
    await page.waitForTimeout(n * 700);
  }
  await page.locator('button[type=submit]').click();
  try {
    await page.waitForURL(u => !/\/login/i.test(u.pathname), { timeout: 30_000, waitUntil: 'commit' });
  } catch {
    const msg = await page.locator('.alert, .text-danger, .validation-message, .rz-notification-message, [data-notify=container]').allTextContents().catch(() => []);
    throw new DmsError('Prijava na DMS nije uspela' + (msg.length ? ': ' + msg.join(' | ').replace(/\s+/g, ' ').slice(0, 200) : '.'));
  }
}

/** Stanje spiska Arhive u jednom trenutku; key se menja kad se promeni bilo koji red ili kolona */
interface TableState { loading: boolean; rows: number; total: number; withPib: number; key: string }
const tableState = (page: Page, pib: string): Promise<TableState> => page.evaluate((pib) => {
  const table = [...document.querySelectorAll('table')].find(t => /Datum kreiranja/i.test(t.querySelector('thead')?.textContent || ''));
  const rows = table ? [...table.querySelectorAll('tbody tr')] : [];
  const spinner = [...document.querySelectorAll('.dms-spinner')].some(e => e.getBoundingClientRect().width > 0);
  // Dok se spisak učitava, u tabeli je jedan red preko svih kolona sa tekstom „Loading...“
  const filler = rows.length === 1 && rows[0].children.length === 1 && /loading|u[čc]itava/i.test(rows[0].textContent || '');
  const total = Number((document.body.innerText.match(/Ukupni zapisi:\s*(\d+)/i) || [])[1] || 0);
  const texts = rows.map(r => (r.textContent || '').replace(/\s+/g, ' ').trim());
  return {
    loading: !table || spinner || filler, rows: rows.length, total,
    withPib: rows.filter(r => [...r.children].some(c => (c.textContent || '').replace(/\s/g, '') === pib)).length,
    key: `${total}|${table?.querySelectorAll('thead th').length}|${texts.join('¦')}`
  };
}, pib);
const onlyPib = (s: TableState) => s.rows > 0 && s.total > 0 && s.withPib === s.rows;

/**
 * Čeka da se spisak učita. Gotovo je kad nema oznake učitavanja, ima redova i ništa se ne menja 0,5 s.
 * afterSearch: posle slanja pretrage stari spisak kratko ostaje na ekranu, pa je potreban i dokaz da je ovo novi:
 * svi redovi imaju PIB EPS-a. Bez tog dokaza (npr. kolona PIB je sklonjena) važi sporije pravilo: 3 s bez promene.
 */
async function waitForResults(page: Page, pib: string, log: Log, what: string, afterSearch: boolean, maxMs: number): Promise<TableState> {
  const t0 = Date.now();
  let last = await tableState(page, pib), since = Date.now(), done = false;
  while (Date.now() - t0 < maxMs) {
    await page.waitForTimeout(100);
    const now = await tableState(page, pib);
    if (now.key !== last.key || now.loading) since = Date.now();
    last = now;
    const still = Date.now() - since;
    if (now.loading || !now.rows) continue;
    if (now.total > 0 && still >= 500 && (!afterSearch || onlyPib(now))) { done = true; break; }
    if (still >= 3000 && Date.now() - t0 >= 4000) { done = true; break; }
  }
  log(`   ${what} ${done ? 'za' : 'nije završeno ni za'} ${((Date.now() - t0) / 1000).toFixed(1)} s (redova: ${last.rows}, ukupno: ${last.total})`);
  return last;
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

const hasColumnFilter = (page: Page) => page.locator('table thead input:visible').evaluateAll(els => els.some(e => !!(e as HTMLInputElement).value.trim()));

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
  await page.waitForTimeout(300);
  if (!(await searchHas(page, pib))) return lost('posle upisa');
  await field.press('Enter');
  const after = await waitForResults(page, pib, log, 'pretraga', true, 60_000);
  if (after.loading) { log('   spisak se još učitava'); return false; }
  return (await searchHas(page, pib)) || lost('posle osvežavanja tabele');
}

/** Upisuje PIB u pretragu Arhive; ako se upis izgubi (sporiji server ili veza), pokušava ponovo */
export async function searchArchive(page: Page, pib: string, log: Log): Promise<void> {
  // Tek kad se spisak dokumenata učita, stranica prima unos
  const loaded = await waitForResults(page, pib, log, 'učitavanje Arhive', false, 45_000);
  // DMS pamti poslednju pretragu naloga, pa je spisak često već sužen na EPS. Preskače se samo uz sva tri dokaza:
  // PIB je u polju, svi redovi su od EPS-a i nijedan filter po koloni nije upisan
  if (!loaded.loading && onlyPib(loaded) && await searchHas(page, pib) && !await hasColumnFilter(page)) {
    log('   PIB EPS-a je već u pretrazi i svi redovi su od EPS-a');
    return;
  }
  let lost = '';
  for (let n = 1; n <= SEARCH_TRIES; n++) {
    lost = 'PIB nije ostao upisan u pretragu Arhive.';
    try { if (await trySearch(page, pib, log, n)) return; } catch (err) { lost = (err as Error).message.split('\n')[0]; }
    log(`   pretraga, pokušaj ${n}/${SEARCH_TRIES}: ${lost}`);
    if (n < SEARCH_TRIES) await page.waitForTimeout(n * 2000);
  }
  throw new DmsError(`Pretraga Arhive nije uspela ni posle ${SEARCH_TRIES} pokušaja: ${lost}`);
}

interface Archive { rows: Locator; invoices: DmsRow[]; nameCol: number }

/** Arhiva sa filterom po PIB-u; vraća redove ulaznih računa od EPS-a */
async function openArchive(page: Page, log: Log): Promise<Archive> {
  await page.goto(BASE + '/Archive', { waitUntil: 'domcontentloaded' });
  await page.locator('table tbody tr').first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => {});
  if (/\/login/i.test(new URL(page.url()).pathname)) throw new DmsError('Arhiva je vratila na prijavu.');
  const pib = dmsPib();
  log(`Pretraga Arhive po PIB-u EPS-a (${pib})`);
  await searchArchive(page, pib, log);
  const archive = await readArchive(page);
  log(`U Arhivi je pronađeno ${archive.invoices.length} računa od EPS-a`);
  return archive;
}

/** Čita redove računa od EPS-a; ceo spisak se uzima odjednom, da se ne promeni usred čitanja */
async function readArchive(page: Page): Promise<Archive> {
  const pib = dmsPib();
  const heads = (await page.locator('table thead th').allInnerTexts()).map(h => h.replace(/\bsearch\b/gi, '').replace(/\s+/g, ' ').trim()); // „search“ je tekst ikonice lupe
  const col = (re: RegExp) => heads.findIndex(h => re.test(h));
  const cName = col(/^Naziv$/i), cDate = col(/Datum kreiranja/i), cKind = col(/^Vrsta/i), cPartner = col(/Naziv partnera/i), cPib = col(/^PIB partnera/i);
  if ([cName, cDate, cKind, cPartner].some(c => c < 0)) throw new DmsError('Kolone Arhive nisu prepoznate: ' + heads.join(' | '));
  const rows = page.locator('table tbody tr');
  const table = await rows.evaluateAll(trs => trs.map(tr => [...tr.querySelectorAll('td')].map(td => td.innerText.replace(/\s+/g, ' ').trim())));
  const invoices: DmsRow[] = [];
  table.forEach((cells, i) => {
    if (cells.length < heads.length) return;
    const m = cells[cDate].match(/(\d{1,2})\.(\d{1,2})\.(\d{4})\.?\s+(\d{1,2}):(\d{2})/);
    const row = { index: i, name: cells[cName], created: cells[cDate], createdTs: m ? Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]) : 0, kind: cells[cKind], partner: cells[cPartner], pib: cPib >= 0 ? cells[cPib].replace(/\D/g, '') : '' };
    // Partner se proverava po PIB-u iz kolone (ako je kolona tu), inače po nazivu
    const fromEps = row.pib ? row.pib === pib : /\bEPS\b/i.test(row.partner);
    if (/ulazni ra[čc]un/i.test(row.kind) && fromEps && row.createdTs) invoices.push(row);
  });
  // Računi od EPS-a uvek postoje; prazan spisak znači da pretraga ili filteri nisu dobri, a ne da računa još nema
  if (!invoices.length) throw new DmsError('Pretraga po PIB-u nije dala nijedan račun od EPS-a. Proverite filtere u Arhivi DMS-a.');
  return { rows, invoices, nameCol: cName };
}

/** Izabrani redovi u spisku (DMS ih boji klasom table-active) */
const activeRows = (rows: Locator) => rows.evaluateAll(trs => trs.flatMap((tr, i) => tr.classList.contains('table-active') ? [i] : []));

/** Kad prvi dokument nije traženi mesec, za sledeći važi isti spisak ako je PIB i dalje u pretrazi i nijedan red nije izabran; inače se Arhiva otvara iznova */
async function sameArchive(page: Page, archive: Archive, log: Log): Promise<Archive> {
  for (let i = 0; i < 15; i++) {
    const s = await tableState(page, dmsPib());
    if (!s.loading && onlyPib(s) && !(await activeRows(archive.rows)).length && await searchHas(page, dmsPib())) return readArchive(page);
    await page.waitForTimeout(100);
  }
  log('   spisak nije spreman za sledeći red, Arhiva se otvara iznova');
  return openArchive(page, log);
}

/**
 * Bira red i pokreće „Preuzmi PDF“. DMS pita „Broj izabranih stavki: N. Da li ste sigurni…?“: potvrđuje se samo ako je N = 1.
 * Dok se prozor otvara, N ume da bude 0 i kad je red izabran, pa se čeka do 4 s; ako ostane 0, odustaje se i red se bira ponovo.
 */
async function startDownload(page: Page, rows: Locator, row: DmsRow, nameCol: number, log: Log): Promise<Download | null> {
  const question = page.getByText(/Broj izabranih stavki:\s*\d+/i).first();
  const count = async () => Number(((await question.innerText().catch(() => '')).match(/Broj izabranih stavki:\s*(\d+)/i) || [])[1] ?? NaN);
  for (let n = 1; n <= SELECT_TRIES; n++) {
    const cell = rows.nth(row.index).locator('td').nth(nameCol);
    // Spisak je mogao da se promeni posle čitanja: bira se samo red sa istim nazivom
    if ((await cell.innerText()).replace(/\s+/g, ' ').trim() !== row.name) throw new DmsError(`Red ${row.name} više nije na istom mestu u Arhivi.`);
    await cell.click(); // jedan klik bira red
    // Red je izabran kad ga DMS oboji i to ostane tako 0,3 s; ako se oznaka ne pojavi, posle 2 s odlučuje pitanje „Broj izabranih stavki“
    for (let t = Date.now(), ok = 0; Date.now() - t < 2000 && ok < 4;) {
      const a = await activeRows(rows);
      ok = a.length === 1 && a[0] === row.index ? ok + 1 : 0;
      await page.waitForTimeout(100);
    }
    const dl = page.waitForEvent('download', { timeout: 90_000 }).catch(() => null);
    await page.getByRole('button', { name: /preuzmi pdf/i }).first().click();
    await question.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
    if (!await question.isVisible()) return dl;
    // Broj u pitanju ume da stigne sa zakašnjenjem
    let selected = await count();
    for (let i = 0; i < 40 && selected !== 1; i++) { await page.waitForTimeout(100); selected = await count(); }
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

export interface FetchOptions {
  target?: { year: number; month: number };
  visible?: boolean;
  log?: Log;
  /** Ako je zadat, tamo se čuva snimak ekrana kad nešto pođe naopako */
  debugDir?: string;
}

/** Preuzima račun za zadati mesec (podrazumevano sledeći koji fali). Vraća null ako ga u DMS-u još nema. */
export async function fetchFromDms(opts: FetchOptions = {}): Promise<DmsInvoice | null> {
  if (!dmsConfigured()) throw new DmsError('DMS nalog nije podešen (DMS_USER / DMS_PASS u .env).');
  const lines: string[] = [];
  const log: Log = l => { lines.push(`${new Date().toISOString()} ${l}`); opts.log?.(l); };
  // Trajanje po delovima, da se vidi gde odlazi vreme
  const spent: string[] = [];
  let mark = Date.now();
  const lap = (what: string) => { spent.push(`${what} ${((Date.now() - mark) / 1000).toFixed(1)} s`); mark = Date.now(); };
  const target = opts.target || nextMissingMonth();
  log(`Traži se račun za ${ml(target.year, target.month)}`);
  const browser = await launch(!!opts.visible);
  let page: Page | undefined;
  try {
    const context = await browser.newContext({ locale: 'sr-RS', viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
    await context.addInitScript('window.__name = (f) => f;'); // tsx pomoćna funkcija u kodu koji ide u stranicu
    page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const linkQuiet = trackLink(page);
    lap('pregledač');
    await login(page, linkQuiet, log);
    lap('prijava');
    log('Prijava je uspela, otvara se Arhiva');
    let archive = await openArchive(page, log);
    lap('Arhiva i pretraga');
    let used = false; // da li je u ovom spisku već nešto preuzimano
    const take = async (row: DmsRow): Promise<Buffer> => {
      if (used) archive = await sameArchive(page!, archive, log);
      used = true;
      const fresh = archive.invoices.find(r => r.name === row.name && r.created === row.created);
      if (!fresh) throw new DmsError(`Red ${row.name} više nije u Arhivi.`);
      return downloadRow(page!, archive.rows, fresh, archive.nameCol, log);
    };
    const inv = await findMonth(target, archive.invoices, take, log);
    lap('preuzimanje i provera');
    return inv;
  } catch (err) {
    if (opts.debugDir) {
      try { fs.mkdirSync(opts.debugDir, { recursive: true }); } catch { /* snimak nije obavezan */ }
      await page?.screenshot({ path: path.join(opts.debugDir, 'greska.png'), fullPage: true }).catch(() => {});
      const layout = page ? await pageLayout(page).catch(e => 'raspored nije pročitan: ' + (e as Error).message) : '';
      try { fs.writeFileSync(path.join(opts.debugDir, 'greska.txt'), [...lines, 'GREŠKA: ' + (err as Error).message, '', layout].join('\n')); } catch { /* zapis nije obavezan */ }
    }
    throw err instanceof DmsError ? err : new DmsError((err as Error).message.split('\n')[0]);
  } finally {
    // Zatvaranje pregledača briše i njegov privremeni folder sa preuzimanjima
    await browser.close().catch(() => {});
    log('   trajanje: ' + spent.join(', '));
  }
}

/** Nalazi račun za jedan mesec među redovima Arhive: preuzima od starijeg ka novijem dok naslovna strana ne pokaže traženi mesec */
async function findMonth(target: { year: number; month: number }, invoices: DmsRow[], take: (row: DmsRow) => Promise<Buffer>, log: Log): Promise<DmsInvoice | null> {
  // Račun za mesec M nastaje posle kraja meseca M
  const from = Date.UTC(target.year, target.month, 1);
  const candidates = invoices.filter(r => r.createdTs >= from).sort((a, b) => a.createdTs - b.createdTs).slice(0, MAX_TRIES);
  if (!candidates.length) { log(`U DMS-u još nema računa za ${ml(target.year, target.month)}`); return null; }
  for (const row of candidates) {
    log(`Preuzima se dokument ${row.name} (u DMS-u od ${row.created.split(' ')[0]})`);
    const { fileName, pdf } = pdfFromZip(await take(row), log);
    const cover = await readCover(pdf);
    if (!cover) { log(`Dokument ${row.name} nije račun za električnu energiju, proverava se sledeći`); continue; }
    log(`   ${fileName}: račun ${cover.number} za ${cover.month}/${cover.year}`);
    const diff = (cover.year * 12 + cover.month) - (target.year * 12 + target.month);
    if (diff === 0) {
      log(`Pronađen je račun br. ${cover.number} za ${ml(cover.year, cover.month)}`);
      return { ...cover, fileName, pdf, sha256: crypto.createHash('sha256').update(pdf).digest('hex'), dmsName: row.name, dmsCreated: row.created };
    }
    if (diff > 0) { log(`U DMS-u nema računa za ${ml(target.year, target.month)}; sledeći dostupan je za ${ml(cover.year, cover.month)}`); return null; }
    log(`Dokument ${row.name} je račun za ${ml(cover.year, cover.month)}, proverava se sledeći`);
  }
  log(`Račun za ${ml(target.year, target.month)} nije pronađen među ${candidates.length} proverenih dokumenata`);
  return null;
}
