import { getDb } from '../../db/sqlite';
import { EPS_READER_KEY, EPS_READER_OUTPUT } from '../../db/aiSeedEps';
import { validateAgainstSchema } from '../ai/schema';
import { callService, normalizeSchema } from '../ai/service';
import type { AiEffort } from '../ai/types';
import { checkInvoice, CheckResult, KnownSite, normalizeInvoice, pdfTextPages, RawInvoice, withoutSkipped } from './epsChecks';

/**
 * ==========================================================================
 * EPS RAČUNI: čitanje jednog PDF računa (AI prepisuje, kod proverava)
 *   1. čitanje modelom agenta (podešava se u AI administraciji)
 *   2. ako neka provera padne: ponovno čitanje modelom Sonnet, uz spisak neslaganja
 *   3. ako i dalje pada: rezultat sa greškama ide čoveku na proveru
 * ==========================================================================
 */

export interface ReadAttempt {
  model: string;
  costUsd: number;
  durationMs: number;
  /** Poziv je uspeo i odgovor je po šemi */
  ok: boolean;
  error?: string;
  data?: RawInvoice;
  check?: CheckResult;
}

export interface ReadResult {
  ok: boolean;
  data?: RawInvoice;
  check?: CheckResult;
  attempts: ReadAttempt[];
  costUsd: number;
}

const TIMEOUT_MS = 8 * 60_000;
const OUTPUT_SCHEMA = normalizeSchema(EPS_READER_OUTPUT); // sva polja obavezna

/** Odgovor modela → podaci računa; baca grešku ako nije ispravan JSON po šemi */
function parseOutput(text: string): RawInvoice {
  const from = text.indexOf('{'), to = text.lastIndexOf('}');
  if (from < 0 || to < from) throw new Error('Odgovor nije JSON.');
  const data = JSON.parse(text.slice(from, to + 1));
  const errors = validateAgainstSchema(OUTPUT_SCHEMA, data);
  if (errors.length) throw new Error(`Odgovor nije po šemi: ${errors.slice(0, 5).join('; ')}`);
  return normalizeInvoice(data as RawInvoice);
}

/** Mesec se zna tek posle čitanja, pa se poznata mesta traže kad odgovor stigne */
export type KnownProvider = (year: number, month: number) => Map<string, KnownSite> | undefined;

export interface ReadOptions {
  modelRowId?: number;
  effort?: AiEffort;
  /** Neslaganja iz prethodnog čitanja */
  errors?: string[];
  /** Poznata merna mesta i poslednja stanja brojila pre pročitanog meseca */
  known?: KnownProvider;
  caller?: string;
}

/** Jedno čitanje i provera */
export async function readOnce(buf: Buffer, pages: string[], opts: ReadOptions = {}): Promise<ReadAttempt> {
  const started = Date.now();
  const r = await callService(EPS_READER_KEY, { zadatak: 'Pročitaj račun i prepiši sve podatke.', greske: (opts.errors || []).slice(0, 40) }, {
    caller: { label: opts.caller || 'eps: čitanje računa' },
    origin: 'service',
    mask: false, // ulaz je samo zadatak; PDF se ne može maskirati (podaci firme, bez ličnih podataka)
    attachments: [{ type: 'document', mediaType: 'application/pdf', data: buf.toString('base64'), title: 'Račun za električnu energiju' }],
    extraLayers: [{ kind: 'role', text: `JSON šema odgovora (sva polja su obavezna; prazno polje je ""):\n${JSON.stringify(OUTPUT_SCHEMA)}` }],
    modelRowId: opts.modelRowId,
    effort: opts.effort,
    timeoutMs: TIMEOUT_MS,
    allowReserve: false,
    keepContent: false
  });
  const run = r.runId ? (getDb().prepare('SELECT model FROM ai_runs WHERE id = ?').get(r.runId) as { model: string } | undefined) : undefined;
  const out: ReadAttempt = { model: run?.model || '', costUsd: r.costUsd, durationMs: Date.now() - started, ok: r.ok };
  if (!r.ok) return { ...out, error: r.error || r.status };
  let data: RawInvoice;
  try { data = parseOutput(r.text); } catch (err) { return { ...out, ok: false, error: (err as Error).message }; }
  return { ...out, data: withoutSkipped(data), check: checkInvoice(data, pages, opts.known?.(data.racun.godina, data.racun.mesec)) };
}

/** Redovno čitanje, sa jednim ponavljanjem kad provere padnu */
export async function readInvoice(buf: Buffer, known: KnownProvider, caller?: string): Promise<ReadResult> {
  const pages = await pdfTextPages(buf);
  const first = await readOnce(buf, pages, { known, caller });
  const attempts = [first];
  if (!first.check?.ok) {
    // Isti provajder kao za prvo čitanje (Anthropic API; ako je agentu izabran CLI, ne prelazi se sam na API)
    const sonnet = getDb().prepare(`SELECT m.id FROM ai_models m WHERE m.tier = 'sonnet' AND m.status = 'aktivan'
      AND m.provider_id = (SELECT cur.provider_id FROM ai_agents a JOIN ai_models cur ON cur.id = a.model_id WHERE a.agent_key = ?) ORDER BY m.id DESC LIMIT 1`).get(EPS_READER_KEY) as { id: number } | undefined;
    if (sonnet) {
      const errors = (first.check?.issues || []).filter(i => i.level === 'greska').map(i => (i.site ? `Merno mesto ${i.site}: ` : '') + i.message);
      attempts.push(await readOnce(buf, pages, { modelRowId: sonnet.id, errors, known, caller }));
    }
  }
  const newestFirst = [...attempts].reverse();
  const best = newestFirst.find(a => a.check?.ok) || newestFirst.find(a => a.data) || newestFirst[0];
  return { ok: !!best.check?.ok, data: best.data, check: best.check, attempts, costUsd: attempts.reduce((s, a) => s + a.costUsd, 0) };
}
