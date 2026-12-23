/**
 * ==========================================================================
 * SCADA (PowerStudio): klijent za proxy na SCADA računaru (docs/SCADA_POTROSNJA_PLAN.md, odeljci 2 i 3)
 *   portal → https tunel → scada-proxy.ps1 → PowerStudio XML API
 * Samo GET i samo dozvoljene putanje. Token se čita iz okruženja i nikad se ne ispisuje.
 * Parametri PowerStudio-a se razdvajaju sa „?“, a vreme je UTC u obliku DDMMYYYYHHMMSSmmm.
 * ==========================================================================
 */

export type ScadaErrorKind = 'nije_podesen' | 'token' | 'tunel' | 'proxy' | 'powerstudio' | 'putanja' | 'mreza' | 'odgovor';

/** Poruke za ekran, po vrsti greške */
export const SCADA_ERROR_TEXT: Record<ScadaErrorKind, string> = {
  nije_podesen: 'SCADA veza nije podešena na ovom serveru.',
  token: 'SCADA računar je odbio pristup (pogrešan ključ).',
  tunel: 'SCADA računar se ne javlja: ugašen je, korisnik PowerStudio je odjavljen ili skripte veze ne rade.',
  proxy: 'Veza do SCADA računara postoji, ali program za pristup (proxy) na njemu ne radi.',
  powerstudio: 'PowerStudio na SCADA računaru trenutno ne odgovara (obično posle njegovog ponovnog pokretanja, par minuta).',
  putanja: 'Greška u zahtevu platforme ka SCADA računaru.',
  mreza: 'Server platforme ne može da dođe do adrese SCADA veze.',
  odgovor: 'SCADA računar je vratio neočekivan odgovor.'
};

export class ScadaError extends Error {
  constructor(public readonly kind: ScadaErrorKind, detail?: string) {
    super(SCADA_ERROR_TEXT[kind] + (detail ? ` (${detail})` : ''));
  }
}

const config = () => ({
  url: (process.env.SCADA_PROXY_URL || '').trim().replace(/\/+$/, ''),
  token: (process.env.SCADA_PROXY_TOKEN || '').trim()
});

export const scadaConfigured = (): boolean => { const c = config(); return !!(c.url && c.token); };

const TIMEOUT_MS = 30_000;
const RETRY_PAUSES = [2_000, 5_000];
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Vrsta greške po odgovoru (tabela u odeljku 2 uputstva) */
function classify(status: number, body: string): ScadaErrorKind {
  if (status === 401 || status === 403) return 'token';
  if (status === 404) return /Nepoznat endpoint/i.test(body) ? 'putanja' : 'tunel';
  if (status === 502 || status === 503 || status === 504) return /<html/i.test(body) ? 'powerstudio' : 'proxy';
  return 'odgovor';
}

/** Jedan GET sa ponavljanjem (PowerStudio povremeno odbije vezu). Ne ponavlja se kod pogrešnog ključa ili putanje. */
export async function scadaGet(path: string): Promise<string> {
  const c = config();
  if (!c.url || !c.token) throw new ScadaError('nije_podesen');
  let last: ScadaError | null = null;
  for (let attempt = 0; attempt <= RETRY_PAUSES.length; attempt++) {
    if (attempt) await sleep(RETRY_PAUSES[attempt - 1]);
    try {
      const res = await fetch(`${c.url}/${path}`, {
        headers: { Authorization: `Bearer ${c.token}`, 'tunnl-skip-browser-warning': '1', Accept: 'application/xml' },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      const body = await res.text();
      if (res.ok) {
        if (path !== 'health' && !body.startsWith('<?xml')) { last = new ScadaError('odgovor', `HTTP ${res.status}`); continue; }
        return body;
      }
      last = new ScadaError(classify(res.status, body), `HTTP ${res.status}`);
      if (last.kind === 'token' || last.kind === 'putanja') break;
    } catch (err) {
      last = new ScadaError('mreza', (err as Error).name === 'TimeoutError' ? 'isteklo vreme' : (err as Error).message);
    }
  }
  throw last!;
}

/* ---------- Vreme ---------- */
const pad = (n: number, w = 2) => String(n).padStart(w, '0');
/** Date → „DDMMYYYYHHMMSS“ (UTC) */
export const toScadaTime = (d: Date) => `${pad(d.getUTCDate())}${pad(d.getUTCMonth() + 1)}${d.getUTCFullYear()}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
/** „DDMMYYYYHHMMSS[mmm]“ (UTC) → sekunde od 1970. */
export function fromScadaTime(s: string): number | null {
  const m = /^(\d{2})(\d{2})(\d{4})(\d{2})(\d{2})(\d{2})/.exec(s);
  if (!m) return null;
  const t = Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +m[6]);
  return Number.isFinite(t) ? t / 1000 : null;
}

/** Ime uređaja u upitu: razmak kao %20, ostalo kako jeste */
const varParam = (device: string, v: string) => `?var=${encodeURIComponent(device)}.${v}`;

/* ---------- Pozivi ---------- */
export async function scadaHealth(): Promise<void> {
  const body = await scadaGet('health');
  if (!/"ok"\s*:\s*true/.test(body)) throw new ScadaError('odgovor');
}

export async function scadaDevices(): Promise<string[]> {
  const xml = await scadaGet('devices.xml');
  return [...xml.matchAll(/<id>([^<]+)<\/id>/g)].map(m => decodeXml(m[1]));
}

/** Trenutne vrednosti: mapa „uređaj.varijabla“ → broj */
export async function scadaValues(devices: string[], vars: string[]): Promise<Map<string, number>> {
  const xml = await scadaGet('values.xml' + devices.flatMap(d => vars.map(v => varParam(d, v))).join(''));
  const out = new Map<string, number>();
  for (const m of xml.matchAll(/<variable><id>([^<]+)<\/id><value>([^<]*)<\/value><\/variable>/g)) {
    const v = Number(m[2]);
    if (Number.isFinite(v)) out.set(decodeXml(m[1]), v);
  }
  return out;
}

export interface ScadaRecord { device: string; ts: number; values: Record<string, number> }

/** Istorija na 15 min za zadate uređaje i varijable, od–do (UTC) */
export async function scadaRecords(devices: string[], vars: string[], from: Date, to: Date): Promise<ScadaRecord[]> {
  const xml = await scadaGet(`records.xml?begin=${toScadaTime(from)}?end=${toScadaTime(to)}${devices.flatMap(d => vars.map(v => varParam(d, v))).join('')}?period=900`);
  const out: ScadaRecord[] = [];
  for (const r of xml.matchAll(/<record><dateTime>(\d+)<\/dateTime>([\s\S]*?)<\/record>/g)) {
    const ts = fromScadaTime(r[1]);
    if (ts === null) continue;
    const byDevice = new Map<string, Record<string, number>>();
    for (const f of r[2].matchAll(/<field><id>([^<]+)<\/id><value>([^<]*)<\/value><\/field>/g)) {
      const id = decodeXml(f[1]), dot = id.lastIndexOf('.'), v = Number(f[2]);
      if (dot < 0 || !Number.isFinite(v)) continue;
      const dev = id.slice(0, dot);
      if (!byDevice.has(dev)) byDevice.set(dev, {});
      byDevice.get(dev)![id.slice(dot + 1)] = v;
    }
    for (const [device, values] of byDevice) out.push({ device, ts, values });
  }
  return out;
}

const decodeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
