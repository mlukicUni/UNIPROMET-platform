import { getDb } from '../../db/sqlite';
import { DEFAULT_ADMIN_RECIPIENTS, SMTP_CONFIG, getMailTransport } from '../mailService';
import { mailRedirectTo, publicHost, publicUrl } from '../../utils/appConfig';
import type { BudgetWarning } from './usage';

/**
 * ==========================================================================
 * OBAVEŠTENJA SUPER ADMINU MEJLOM (F6, poglavlja 5 i 6 plana)
 *   - budžet: 80 % (upozorenje) i 100 % (nove zahteve odbija) za celu platformu, sekciju i agenta;
 *     lični limiti korisnika samo pri 100 %, da se ne nakupe poruke
 *   - API ne radi (ključ odbijen, kredit potrošen, ključ nije podešen)
 *   - prelazak na rezervu
 *   - nagli porast grešaka
 *   - model više ne postoji kod provajdera (označen kao zastareo; javlja noćno održavanje)
 * Svako obaveštenje se šalje najviše jednom po periodu (isti događaj ne zatrpava prijemno sanduče),
 * a svako slanje se upisuje u ai_alerts. Pozivi iz jezgra nikad ne bacaju grešku i ne čekaju mejl.
 * Na dev serveru svi mejlovi idu samo na MAIL_REDIRECT_TO (mailService).
 * ==========================================================================
 */

export type AlertType = 'budget' | 'provider' | 'fallback' | 'errors' | 'model' | 'test';
type Level = 'info' | 'warn' | 'err';

const SETTING_ENABLED = 'alerts_enabled';
const SETTING_RECIPIENTS = 'alerts_recipients';
const HOUR = 3_600_000;

const now = () => new Date().toISOString();

/* ==========================================================================
   PODEŠAVANJA
   ========================================================================== */
function getSetting(key: string): string | null {
  const r = getDb().prepare('SELECT value FROM ai_settings WHERE key = ?').get(key) as { value: string } | undefined;
  return r ? r.value : null;
}

function putSetting(key: string, value: string): void {
  getDb().prepare('INSERT INTO ai_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(key, value, now());
}

export function getAlertSettings() {
  const enabled = getSetting(SETTING_ENABLED) !== '0';
  const raw = (getSetting(SETTING_RECIPIENTS) || '').trim();
  const custom = raw.split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);
  return {
    enabled,
    /** Prazno = podrazumevani primaoci administratora (mailService) */
    customRecipients: custom,
    recipients: custom.length ? custom : DEFAULT_ADMIN_RECIPIENTS,
    /** Na dev serveru mejl ide samo na jednu adresu iz .env (sama adresa se ne prikazuje) */
    redirectActive: !!mailRedirectTo()
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function setAlertSettings(body: { enabled?: unknown; recipients?: unknown }): void {
  if (body.enabled !== undefined) putSetting(SETTING_ENABLED, body.enabled ? '1' : '0');
  if (body.recipients !== undefined) {
    const list = (Array.isArray(body.recipients) ? body.recipients : String(body.recipients).split(/[\s,;]+/)).map(x => String(x).trim()).filter(Boolean);
    const bad = list.find(x => !EMAIL_RE.test(x));
    if (bad) throw new Error(`„${bad}“ nije ispravna mejl adresa.`);
    if (list.length > 10) throw new Error('Najviše 10 primalaca.');
    putSetting(SETTING_RECIPIENTS, list.join(', '));
  }
}

/* ==========================================================================
   SLANJE
   ========================================================================== */
interface AlertOptions {
  type: AlertType;
  /** Jedinstvena oznaka događaja u periodu (bez ttlMs: šalje se samo jednom za tu oznaku) */
  key: string;
  /** Ako je zadato, isti događaj se ponavlja najranije posle ovoliko ms */
  ttlMs?: number;
  subject: string;
  headline: string;
  level: Level;
  rows: [string, string][];
  note?: string;
  /** Slanje bez provere ponavljanja i isključenja (probni mejl) */
  force?: boolean;
}

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const COLORS: Record<Level, string> = { info: '#38bdf8', warn: '#FFB800', err: '#ef4444' };

function buildHtml(o: AlertOptions): string {
  const color = COLORS[o.level];
  return `<!DOCTYPE html><html lang="sr"><head><meta charset="UTF-8"><style>
    body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background:#0b0e14; margin:0; padding:20px; color:#fff; }
    .card { max-width:600px; margin:0 auto; background:#10141d; border:1px solid #ffb80040; border-radius:12px; overflow:hidden; }
    .head { background:linear-gradient(135deg,#181e2b 0%,#0d1117 100%); border-bottom:2px solid #FFB800; padding:22px; text-align:center; }
    .brand { color:#fff; font-size:19px; font-weight:900; letter-spacing:.08em; margin:0; }
    .slogan { color:#FFB800; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.15em; margin-top:4px; }
    .body { padding:26px 24px; color:#e2e8f0; font-size:14px; line-height:1.6; }
    .badge { display:inline-block; border:1px solid ${color}; color:${color}; padding:5px 13px; border-radius:20px; font-size:12px; font-weight:700; margin-bottom:14px; }
    table { width:100%; border-collapse:collapse; margin:16px 0; background:#161b26; border-radius:8px; overflow:hidden; font-size:13px; }
    td { padding:9px 14px; border-bottom:1px solid #232a3b; }
    tr:last-child td { border-bottom:none; }
    .l { color:#94a3b8; font-weight:600; width:38%; } .v { color:#fff; font-weight:700; }
    .foot { background:#090b0f; border-top:1px solid #1e2433; padding:16px 24px; text-align:center; font-size:11px; color:#64748b; }
    .btn { display:inline-block; background:#FFB800; color:#000 !important; font-weight:800; padding:10px 22px; border-radius:6px; text-decoration:none; margin-top:8px; font-size:13px; }
  </style></head><body><div class="card">
    <div class="head"><h1 class="brand">UNIPROMET DOO ČAČAK</h1><div class="slogan">AI platforma · obaveštenje</div></div>
    <div class="body">
      <span class="badge">${esc(o.level === 'err' ? 'POTREBNA PAŽNJA' : o.level === 'warn' ? 'UPOZORENJE' : 'INFORMACIJA')}</span>
      <h2 style="color:#fff;font-size:17px;margin:0 0 6px;">${esc(o.headline)}</h2>
      <table>${o.rows.map(([l, v]) => `<tr><td class="l">${esc(l)}</td><td class="v">${esc(v)}</td></tr>`).join('')}</table>
      ${o.note ? `<p style="color:#94a3b8;font-size:13px;margin:0 0 6px;">${esc(o.note)}</p>` : ''}
      <div style="text-align:center;margin-top:18px;"><a class="btn" href="${esc(publicUrl())}/#ai_logs">Otvori AI logove</a></div>
    </div>
    <div class="foot">UNIPROMET d.o.o. Čačak &bull; IT Služba<br>Server: ${esc(publicHost())} &bull; ${esc(new Date().toLocaleString('sr-RS'))}</div>
  </div></body></html>`;
}

function alreadySent(key: string, ttlMs?: number): boolean {
  const row = getDb().prepare('SELECT sent_at FROM ai_alerts WHERE dedupe_key = ? AND success = 1 ORDER BY id DESC LIMIT 1').get(key) as { sent_at: string } | undefined;
  if (!row) return false;
  return ttlMs ? Date.now() - new Date(row.sent_at).getTime() < ttlMs : true;
}

/** Događaji koji se upravo šalju: više istovremenih poziva koji prekorače isti prag ne smeju da pošalju isti mejl više puta */
const inFlight = new Set<string>();

/** Šalje obaveštenje; vraća true ako je poslato. Nikad ne baca grešku. */
async function sendAlert(o: AlertOptions): Promise<{ sent: boolean; error?: string }> {
  const settings = getAlertSettings();
  if (!o.force) {
    if (!settings.enabled) return { sent: false };
    if (inFlight.has(o.key) || alreadySent(o.key, o.ttlMs)) return { sent: false };
  }
  inFlight.add(o.key);
  try {
    return await deliver(o, settings);
  } finally {
    inFlight.delete(o.key);
  }
}

async function deliver(o: AlertOptions, settings: ReturnType<typeof getAlertSettings>): Promise<{ sent: boolean; error?: string }> {
  const to = settings.recipients.join(', ');
  let error = '';
  try {
    const plain = `${o.headline}\n\n${o.rows.map(([l, v]) => `${l}: ${v}`).join('\n')}${o.note ? `\n\n${o.note}` : ''}\n\n${publicUrl()}/#ai_logs`;
    await getMailTransport().sendMail({
      from: `"${SMTP_CONFIG.senderName}" <${SMTP_CONFIG.sender}>`,
      to,
      subject: o.subject,
      text: plain,
      html: buildHtml(o)
    });
  } catch (err) {
    error = (err as Error)?.message || 'Slanje nije uspelo';
    console.warn('[AI] Obaveštenje nije poslato:', error);
  }
  try {
    getDb().prepare('INSERT INTO ai_alerts (type, dedupe_key, title, details, recipients, success, error, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(o.type, o.key, o.headline.slice(0, 200), JSON.stringify(Object.fromEntries(o.rows)).slice(0, 2000), to, error ? 0 : 1, error.slice(0, 300), now());
  } catch { /* evidencija nije bitna za slanje */ }
  return error ? { sent: false, error } : { sent: true };
}

function fire(o: AlertOptions): void {
  void sendAlert(o).catch(() => { /* obaveštenje nikad ne ruši poziv AI-ja */ });
}

/* ==========================================================================
   DOGAĐAJI IZ JEZGRA
   ========================================================================== */
function periodKey(period: 'day' | 'month'): string {
  const d = new Date();
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return period === 'day' ? `${y}-${m}-${day}` : `${y}-${m}`;
}

function scopeLabel(w: BudgetWarning): string {
  const db = getDb();
  if (w.scope === 'global') return 'Cela platforma';
  if (w.scope === 'section') return `Sekcija ${(db.prepare('SELECT name FROM ai_sections WHERE id = ?').get(Number(w.scopeId)) as { name: string } | undefined)?.name || w.scopeId}`;
  if (w.scope === 'agent') return `Agent ${(db.prepare('SELECT name FROM ai_agents WHERE id = ?').get(Number(w.scopeId)) as { name: string } | undefined)?.name || w.scopeId}`;
  const u = db.prepare('SELECT name, email FROM known_users WHERE id = ?').get(w.scopeId) as { name: string; email: string } | undefined;
  return `Korisnik ${u ? (u.email || u.name) : w.scopeId}`;
}

/** Poziva se pri svakoj proveri budžeta; šalje se samo kad prag prvi put bude prekoračen u tom periodu */
export function notifyBudget(w: BudgetWarning): void {
  const full = w.pct >= 100;
  // lični limiti: samo pri 100 %
  if (w.scope === 'user' && !full) return;
  const label = scopeLabel(w);
  const per = w.period === 'day' ? 'dnevni' : 'mesečni';
  fire({
    type: 'budget',
    key: `budget:${w.scope}:${w.scopeId}:${w.period}:${periodKey(w.period)}:${full ? 100 : 80}`,
    subject: `[AI] ${full ? 'Budžet potrošen' : 'Budžet 80 %'}: ${label} (${per})`,
    headline: full ? `Dostignut je ${per} budžet: ${label}` : `Potrošeno je ${w.pct} % ${w.period === 'day' ? 'dnevnog' : 'mesečnog'} budžeta: ${label}`,
    level: full ? 'err' : 'warn',
    rows: [
      ['Na šta se odnosi', label],
      ['Period', w.period === 'day' ? 'Dnevno' : 'Mesečno'],
      ['Potrošeno', `$${w.spentUsd.toFixed(2)} od $${w.limitUsd.toFixed(2)} (${w.pct} %)`],
      ['Posledica', w.blocked ? 'Novi zahtevi se odbijaju do kraja perioda ili do izmene budžeta' : full ? 'Samo upozorenje (budžet ne blokira)' : 'Upozorenje, rad se nastavlja']
    ],
    note: 'Budžeti se menjaju u AI administraciji (Budžeti). Dev i prod broje potrošnju odvojeno.'
  });
}

const PROVIDER_KINDS: Record<string, string> = {
  auth: 'Ključ je odbijen',
  no_credit: 'Kredit je potrošen',
  not_configured: 'Ključ nije podešen na serveru'
};

/** Glavni provajder ne radi iz razloga koji sam ne prolazi (ključ, kredit); ponavlja se najviše na 6 sati */
export function notifyProviderProblem(provider: { id: number; name: string }, kind: string, message: string): void {
  const why = PROVIDER_KINDS[kind];
  if (!why) return;
  fire({
    type: 'provider',
    key: `provider:${provider.id}:${kind}`,
    ttlMs: 6 * HOUR,
    subject: `[AI] Provajder ne radi: ${provider.name} (${why})`,
    headline: `AI provajder „${provider.name}“ ne radi: ${why.toLowerCase()}`,
    level: 'err',
    rows: [['Provajder', provider.name], ['Problem', why], ['Poruka', message.slice(0, 200)]],
    note: 'Korisnici ne mogu da koriste Uni AI dok se ne ispravi (ili dok Super admin ne prebaci rad na rezervnog provajdera). Za dopunu kredita ili novi ključ obratite se administratoru servera.'
  });
}

export function notifyFallback(primary: string, reserve: string, kind: string): void {
  fire({
    type: 'fallback',
    key: `fallback:${primary}:${reserve}`,
    ttlMs: 6 * HOUR,
    subject: `[AI] Prelazak na rezervu: ${primary} → ${reserve}`,
    headline: `Glavni provajder nije odgovorio, rad je prešao na rezervu`,
    level: 'warn',
    rows: [['Glavni provajder', primary], ['Rezerva', reserve], ['Vrsta problema', kind]],
    note: 'Rezervni provajder (Claude CLI) nema alate, pa pitanja koja traže podatke iz platforme mogu da ne rade dok se glavni ne vrati.'
  });
}

let lastSpikeCheck = 0;

/** Poziva se pri neuspelom pozivu (najviše jednom u 2 minuta proverava stopu grešaka u poslednjih 30 minuta) */
export function noteRunFailure(): void {
  if (Date.now() - lastSpikeCheck < 120_000) return;
  lastSpikeCheck = Date.now();
  try {
    const since = new Date(Date.now() - 30 * 60_000).toISOString();
    const r = getDb().prepare("SELECT COUNT(*) AS total, COALESCE(SUM(status IN ('error', 'timeout')), 0) AS bad FROM ai_runs WHERE created_at >= ? AND status NOT IN ('budget_blocked', 'stopped')").get(since) as { total: number; bad: number };
    if (r.total < 10 || r.bad / r.total < 0.4) return;
    fire({
      type: 'errors',
      key: 'errors',
      ttlMs: 3 * HOUR,
      subject: `[AI] Nagli porast grešaka (${r.bad} od ${r.total} poziva)`,
      headline: 'U poslednjih 30 minuta veliki deo AI poziva ne uspeva',
      level: 'err',
      rows: [['Poziva', String(r.total)], ['Neuspelih (greška ili istek roka)', `${r.bad} (${Math.round((r.bad / r.total) * 100)} %)`], ['Period', 'poslednjih 30 minuta']],
      note: 'Uzroci i pojedinačne greške su u AI logovima (filter: greške).'
    });
  } catch { /* provera nije bitna za poziv */ }
}

/** Noćno održavanje: model više ne postoji kod provajdera i označen je kao zastareo */
export function notifyModelsDeprecated(models: { name: string; modelId: string; provider: string }[]): void {
  if (!models.length) return;
  fire({
    type: 'model',
    key: `model:${models.map(m => m.modelId).sort().join(',')}`,
    subject: `[AI] Model je ukinut kod provajdera: ${models.map(m => m.name).join(', ')}`,
    headline: models.length === 1 ? `Model „${models[0].name}“ više ne postoji kod provajdera` : `${models.length} modela više ne postoji kod provajdera`,
    level: 'warn',
    rows: models.map(m => [m.provider, `${m.name} (${m.modelId}) – označen kao zastareo`] as [string, string]),
    note: 'Agenti i sekcije koji ga koriste moraju da pređu na drugi model (AI administracija → Provajderi i modeli). Dok se to ne uradi, njihovi pozivi mogu da ne uspevaju.'
  });
}

/** Probni mejl iz AI administracije; vraća ishod umesto da ga proguta */
export async function sendTestAlert(): Promise<{ sent: boolean; error?: string; recipientsCount: number; redirected: boolean }> {
  const s = getAlertSettings();
  const r = await sendAlert({
    type: 'test', key: `test:${Date.now()}`, force: true,
    subject: '[AI] Probno obaveštenje', headline: 'Probno obaveštenje AI platforme', level: 'info',
    rows: [['Primaoci', s.recipients.join(', ')], ['Obaveštenja', s.enabled ? 'uključena' : 'isključena'], ['Vreme', new Date().toLocaleString('sr-RS')]],
    note: 'Ako ste ovo dobili, slanje obaveštenja radi.'
  });
  return { ...r, recipientsCount: s.recipients.length, redirected: s.redirectActive };
}

export function listAlerts(limit = 40) {
  return getDb().prepare('SELECT id, type, title, recipients, success, error, sent_at FROM ai_alerts ORDER BY id DESC LIMIT ?').all(limit);
}
