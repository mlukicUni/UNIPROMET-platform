import { getDb } from '../../db/sqlite';
import { navisionService } from '../navisionService';

/**
 * ==========================================================================
 * AI JEZGRO - maskiranje ličnih podataka (poglavlje 8 plana)
 *   - matični broj (employee_no) i imena zaposlenih NIKAD ne idu AI provajderu
 *   - alati umesto osobe vraćaju token (Z-17), stabilan unutar razgovora (ai_pseudonyms)
 *   - ono što korisnik napiše (ime, matični broj) i slobodan tekst iz baze prolaze kroz isto prepoznavanje
 *   - platforma token zamenjuje imenom tek pri prikazu korisniku (provera prava)
 * Ako spisak zaposlenih ne može da se učita (Navision nedostupan, a nema ni starog spiska),
 * obrada se odbija: bolje bez odgovora nego da ime ode provajderu.
 * ==========================================================================
 */

export class MaskingUnavailableError extends Error {
  constructor() { super('Provera imena zaposlenih trenutno nije dostupna.'); }
}

interface DirEntry { no: string; first: string; last: string; nFirst: string; nLast: string; active: boolean }

interface Directory {
  at: number;
  entries: DirEntry[];
  byNo: Map<string, DirEntry>;
  /** prva 3 slova osnove imena/prezimena -> zaposleni */
  index: Map<string, DirEntry[]>;
  /** broj zaposlenih po osnovi prezimena (za prepoznavanje samog prezimena) */
  lastCount: Map<string, number>;
  /** osnove svih imena (samo ime ne određuje osobu, pa se reč koja je i ime ne maskira sama) */
  firstStems: Set<string>;
}

const DIR_TTL_MS = 6 * 60 * 60 * 1000;
let directory: Directory | null = null;
let loading: Promise<Directory | null> | null = null;

/** Mala slova bez dijakritika (č,ć→c, š→s, ž→z, đ→dj) */
export function norm(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'dj').toLowerCase();
}

/** Osnova imena: bez završnog samoglasnika, da se prepoznaju padeži (Marko → mark: Marka, Marku, Markom) */
function stem(n: string): string {
  return n.length > 3 && /[aeiou]$/.test(n) ? n.slice(0, -1) : n;
}

function nameMatches(word: string, nName: string): boolean {
  if (!nName) return false;
  const w = norm(word);
  if (w === nName) return true;
  const st = stem(nName);
  if (st.length < 3) return false;
  return w.startsWith(st) && w.length <= st.length + 3;
}

/** Prezime napisano sa jednim slovom razlike (Mijajlović / Mijailović); samo za prezimena od 6+ slova */
function nearlyMatches(word: string, nName: string): boolean {
  const w = norm(word);
  if (nName.length < 6 || Math.abs(w.length - nName.length) > 1) return false;
  let i = 0, j = 0, diff = 0;
  while (i < w.length && j < nName.length) {
    if (w[i] === nName[j]) { i++; j++; continue; }
    if (++diff > 1) return false;
    if (w.length > nName.length) i++;
    else if (w.length < nName.length) j++;
    else { i++; j++; }
  }
  return diff + (w.length - i) + (nName.length - j) <= 1;
}

async function buildDirectory(): Promise<Directory | null> {
  const rows = await navisionService.listEmployeesBasic();
  if (!rows) return null;
  const entries: DirEntry[] = rows.map(r => ({
    no: r.employee_no.toUpperCase(), first: r.first_name, last: r.last_name,
    nFirst: norm(r.first_name), nLast: norm(r.last_name), active: r.hr_status === 'Aktivan'
  }));
  const byNo = new Map<string, DirEntry>();
  const index = new Map<string, DirEntry[]>();
  const lastCount = new Map<string, number>();
  const firstStems = new Set<string>();
  const add = (key: string, e: DirEntry) => { const l = index.get(key); if (l) { if (!l.includes(e)) l.push(e); } else index.set(key, [e]); };
  for (const e of entries) {
    byNo.set(e.no, e);
    for (const n of [e.nFirst, e.nLast]) if (n.length >= 3) add(stem(n).slice(0, 3), e);
    if (e.nFirst.length >= 3) firstStems.add(stem(e.nFirst));
    if (e.nLast.length >= 3) lastCount.set(stem(e.nLast), (lastCount.get(stem(e.nLast)) || 0) + 1);
  }
  return { at: Date.now(), entries, byNo, index, lastCount, firstStems };
}

/** Spisak zaposlenih (kešira se 6 h; stari spisak se koristi ako osvežavanje ne uspe) */
async function getDirectory(): Promise<Directory> {
  if (directory && Date.now() - directory.at < DIR_TTL_MS) return directory;
  if (!loading) {
    loading = buildDirectory().then(d => { if (d) directory = d; return d; }).finally(() => { loading = null; });
  }
  const fresh = await loading;
  if (fresh) return fresh;
  if (directory) return directory;
  throw new MaskingUnavailableError();
}

/**
 * Reči iz naziva mesta i mašina na platformi (merna mesta EPS-a i gradovi, mašine i pogoni iz SCADA).
 * Takva reč se ne maskira kao samo prezime: „Kraljevo“ nije zaposleni Kralj. Ime i prezime zajedno se i dalje maskiraju.
 */
let placeCache: { at: number; words: Set<string> } | null = null;
function placeWords(): Set<string> {
  if (placeCache && Date.now() - placeCache.at < 10 * 60 * 1000) return placeCache.words;
  const words = new Set<string>();
  const add = (v: unknown) => { for (const w of String(v ?? '').split(/[^\p{L}\p{N}]+/u)) if (w.length >= 4) words.add(stem(norm(w))); };
  for (const sql of ['SELECT name AS a, grp AS b FROM eps_sites', 'SELECT label AS a, plant AS b FROM scada_devices']) {
    try { for (const r of getDb().prepare(sql).all() as { a: string; b: string }[]) { add(r.a); add(r.b); } } catch { /* tabela još ne postoji */ }
  }
  placeCache = { at: Date.now(), words };
  return words;
}

/** Priprema spisak unapred (poziva se pri pokretanju razgovora) */
export async function ensureDirectory(): Promise<void> { await getDirectory(); }

/* ==========================================================================
   TOKENI (ai_pseudonyms)
   ========================================================================== */
const TOKEN_RE = /\bZ-(\d{1,6})\b/g;

/** Token za matični broj u ovom razgovoru; isti broj uvek dobija isti token */
export function tokenFor(sessionId: string, employeeNo: string): string {
  const no = employeeNo.trim().toUpperCase();
  const db = getDb();
  const ex = db.prepare("SELECT token FROM ai_pseudonyms WHERE session_id = ? AND kind = 'employee' AND local_ref = ?").get(sessionId, no) as { token: string } | undefined;
  if (ex) return ex.token;
  const n = (db.prepare("SELECT COUNT(*) AS n FROM ai_pseudonyms WHERE session_id = ?").get(sessionId) as { n: number }).n + 1;
  const token = `Z-${n}`;
  db.prepare("INSERT INTO ai_pseudonyms (session_id, token, kind, local_ref) VALUES (?, ?, 'employee', ?)").run(sessionId, token, no);
  return token;
}

/** Token koji je model vratio u pozivu alata -> matični broj (samo lokalno); null ako token ne postoji */
export function employeeNoForToken(sessionId: string, token: string): string | null {
  const t = String(token || '').trim().toUpperCase().replace(/^Z-?0*/, 'Z-');
  const r = getDb().prepare('SELECT local_ref FROM ai_pseudonyms WHERE session_id = ? AND token = ?').get(sessionId, t) as { local_ref: string } | undefined;
  return r?.local_ref ?? null;
}

/** Tokeni koji se pominju u tekstu */
export function tokensIn(text: string): string[] {
  return [...new Set((text.match(TOKEN_RE) || []))];
}

/** token -> ime i prezime (samo za prikaz korisniku; poziva se uz proveru prava) */
export async function resolveNames(sessionId: string, tokens: string[]): Promise<Record<string, string>> {
  if (!tokens.length) return {};
  const db = getDb();
  const rows = tokens.map(t => db.prepare('SELECT token, local_ref FROM ai_pseudonyms WHERE session_id = ? AND token = ?').get(sessionId, t) as { token: string; local_ref: string } | undefined).filter(Boolean) as { token: string; local_ref: string }[];
  if (!rows.length) return {};
  const map = await navisionService.getEmployeesMap(rows.map(r => r.local_ref));
  const out: Record<string, string> = {};
  for (const r of rows) {
    const e = map[r.local_ref];
    out[r.token] = e ? `${e.first_name} ${e.last_name}`.trim() : 'nepoznata osoba';
  }
  return out;
}

/* ==========================================================================
   MASKIRANJE TEKSTA
   ========================================================================== */
const WORD_RE = /[\p{L}][\p{L}'’-]*/gu;
const NO_RE = /\b[A-Za-z]{1,4}\d{3,7}\b/g;

interface Word { text: string; start: number; end: number }

/**
 * Zamenjuje matične brojeve i imena zaposlenih tokenima. Prepoznaje: matične brojeve iz spiska,
 * ime i prezime (bilo kojim redom, u padežima) i samo prezime ako je jedinstveno. Samo ime (npr. „Marko“)
 * se ne maskira jer ne određuje osobu.
 */
export async function maskText(text: string, sessionId: string): Promise<string> {
  if (!text || !text.trim()) return text;
  const dir = await getDirectory();

  // 1. matični brojevi (samo oni koji postoje u spisku zaposlenih)
  let out = text.replace(NO_RE, (m) => (dir.byNo.has(m.toUpperCase()) ? tokenFor(sessionId, m) : m));

  // 2. imena: parovi reči (ime+prezime ili prezime+ime), pa samo prezime
  const words: Word[] = [];
  for (const m of out.matchAll(WORD_RE)) words.push({ text: m[0], start: m.index!, end: m.index! + m[0].length });
  const repl: { start: number; end: number; token: string }[] = [];
  const consumed = new Set<number>();

  const candidates = (w: string): DirEntry[] => dir.index.get(norm(w).slice(0, 3)) || [];
  const places = placeWords();
  const pick = (list: DirEntry[]) => list.find(e => e.active) || list[0];

  for (let i = 0; i < words.length - 1; i++) {
    const a = words[i], b = words[i + 1];
    // reči moraju biti razdvojene samo razmakom
    if (!/^[ \t]+$/.test(out.slice(a.end, b.start))) continue;
    let found = candidates(a.text).filter(e => (nameMatches(a.text, e.nFirst) && nameMatches(b.text, e.nLast)) || (nameMatches(a.text, e.nLast) && nameMatches(b.text, e.nFirst)));
    if (!found.length) {
      // tačnog poklapanja nema: prihvati prezime sa jednim slovom razlike, ali samo ako odgovara tačno jedan zaposleni
      const near = candidates(a.text).filter(e => (nameMatches(a.text, e.nFirst) && nearlyMatches(b.text, e.nLast)) || (nearlyMatches(a.text, e.nLast) && nameMatches(b.text, e.nFirst)));
      if (near.length === 1) found = near;
    }
    if (found.length) {
      repl.push({ start: a.start, end: b.end, token: tokenFor(sessionId, pick(found).no) });
      consumed.add(i); consumed.add(i + 1);
      i++;
    }
  }
  for (let i = 0; i < words.length; i++) {
    if (consumed.has(i)) continue;
    const w = words[i];
    if (w.text.length < 4 || !/^\p{Lu}/u.test(w.text)) continue;
    const nw = norm(w.text);
    if ([...dir.firstStems].some(f => nw === f || (nw.startsWith(f) && nw.length <= f.length + 3))) continue; // može biti i ime
    if (places.has(stem(nw))) continue; // naziv mesta ili mašine (i u padežu), ne prezime
    const found = candidates(w.text).filter(e => nameMatches(w.text, e.nLast) && !nameMatches(w.text, e.nFirst));
    // samo prezime koje nosi tačno jedan zaposleni (isti prezime = nejasno ko je)
    if (found.length === 1 && (dir.lastCount.get(stem(found[0].nLast)) || 0) === 1) {
      repl.push({ start: w.start, end: w.end, token: tokenFor(sessionId, found[0].no) });
    }
  }
  repl.sort((x, y) => y.start - x.start);
  for (const r of repl) out = out.slice(0, r.start) + r.token + out.slice(r.end);
  return out;
}

