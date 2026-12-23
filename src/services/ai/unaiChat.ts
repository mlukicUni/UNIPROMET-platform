import { getDb } from '../../db/sqlite';
import { AiAgentRow, AiSectionRow, getAiAgent, getAiModel, getAiSection } from '../../db/aiDb';
import type { SessionUser } from '../authService';
import { EffectiveAccess, hasSectionAccess } from '../accessService';
import { AgentLoopResult, runAgentLoop, ToolHandler } from './core';
import { buildAgentLayers, LayerOverride } from './layers';
import { ensureDirectory, MaskingUnavailableError, maskText, resolveNames, tokensIn } from './masking';
import { estimateTokens } from './pricing';
import { toolsForUser } from './tools';
import { linkedServiceTools } from './service';
import { KNOWLEDGE_TOOL, knowledgeHandler } from './tools/knowledge';
import type { DataTool } from './tools';
import { ToolInputError } from './tools';
import { discardFiles, EXCEL_TOOL_NAME, excelHandler, excelTool, GeneratedFile } from './tools/excel';
import { PDF_TOOL_NAMES, pdfHandlers, pdfTools } from './tools/pdf';
import { AiBlock, AiEffort, AiMessage, AiSystemLayer, AiTool } from './types';
import { agentAllowsAttachments, AttachmentRow, bindToMessage, blocksFor, describe, historyBlocks, MetaAttachment, resolveForSend } from './chatAttachments';
import { checkBudgets, userLimitPercent } from './usage';
import { MAX_MESSAGE_LENGTH, getOwnSession, memoryText, MemoryLevel, UniAiError } from './unaiSessions';
import { FAST_PATH, isOn, PDF_GROUP, resultChars, toolSettings, ToolSettings } from './agentTools';

/**
 * ==========================================================================
 * UNI AI - tok jedne poruke (F3, poglavlje 3 plana)
 *   korisnik → maskiranje → master agent (koordinator) → agenti sekcija (paralelno) → odgovor
 * Master vidi samo agente sekcija dozvoljenih korisniku (filtrira kod pre poziva) i šalje im samo podzadatak.
 * Alati u sekciji postoje samo za podsekcije na koje korisnik ima pravo. Pravila se proveravaju pri svakoj poruci.
 * ==========================================================================
 */

export type ChatEvent =
  | { type: 'start'; sessionId: string }
  | { type: 'delta'; text: string }
  | { type: 'reset' }
  | { type: 'status'; text: string }
  | { type: 'names'; names: Record<string, string> }
  | { type: 'rules_updated' }
  | { type: 'memory_proposal'; level: MemoryLevel; scopeId: string; scopeName: string; text: string }
  | { type: 'done'; messageId: number; limitPct: number; contextTokens: number; contextWindow: number; title: string }
  | { type: 'error'; message: string };

/** Ugovor između agenata: sekcijski agent vraća masteru ovaj JSON */
export const AGENT_CONTRACT_SCHEMA = {
  type: 'object',
  properties: {
    odgovor: { type: 'string', description: 'Odgovor na podzadatak, kratko i jasno' },
    cinjenice: { type: 'array', items: { type: 'string' }, description: 'Ključne činjenice iz alata na kojima odgovor počiva' },
    izvori: { type: 'array', items: { type: 'string' }, description: 'Koji alati i stavke su korišćeni (npr. pretrazi_opremu, oprema 123)' },
    sigurnost: { type: 'number', description: 'Sigurnost u odgovor od 0 do 1' },
    sta_nedostaje: { type: 'array', items: { type: 'string' }, description: 'Šta nije moglo da se utvrdi ili nedostaje u podacima' }
  },
  required: ['odgovor', 'cinjenice', 'izvori', 'sigurnost', 'sta_nedostaje'],
  additionalProperties: false
};

/** Ograničenja jednog pitanja (broj poziva agenata, budžet pitanja i redovi za model su podešavanja agenta, F7) */
const MAX_HISTORY_TOKENS = 20_000;
const MAX_ACTIVE_PER_USER = 2;

const active = new Map<string, AbortController>();
const activeByUser = new Map<string, number>();

export function stopRun(sessionId: string): boolean {
  const c = active.get(sessionId);
  if (!c) return false;
  c.abort();
  return true;
}

/* ==========================================================================
   DOSTUPNE SEKCIJE ZA KORISNIKA
   ========================================================================== */
export interface AvailableSection { section: AiSectionRow; agent: AiAgentRow; tools: DataTool[]; settings: ToolSettings }

/** Sekcije čiji agent korisnik sme da koristi: aktivne, sa agentom, sa pravom na sekciju i bar jednim alatom */
export function availableSections(access: EffectiveAccess): AvailableSection[] {
  const sections = getDb().prepare('SELECT * FROM ai_sections WHERE active = 1 ORDER BY name COLLATE NOCASE').all() as AiSectionRow[];
  const out: AvailableSection[] = [];
  for (const section of sections) {
    if (!hasSectionAccess(access, section.permission_key)) continue;
    const agent = getDb().prepare("SELECT * FROM ai_agents WHERE section_id = ? AND kind = 'section' AND active = 1 ORDER BY id LIMIT 1").get(section.id) as AiAgentRow | undefined;
    if (!agent) continue;
    // Alat postoji ako korisnik ima pravo na njega I ako ga Super admin nije isključio za ovog agenta
    const settings = toolSettings(agent);
    const tools = toolsForUser(section.permission_key, access).filter(t => isOn(settings, t.def.name));
    if (!tools.length) continue;
    out.push({ section, agent, tools, settings });
  }
  return out;
}

/** Ime i prezime se prikazuju samo ko ima pristup Evidenciji (oprema je vezana za zaposlene) */
export function canSeeNames(access: EffectiveAccess): boolean {
  return access.isSuperAdmin || hasSectionAccess(access, 'evidencija');
}

/* ==========================================================================
   POMOĆNE FUNKCIJE
   ========================================================================== */
const now = () => new Date().toISOString();

function toAiTool(t: DataTool): AiTool { return t.def; }

function jsonOut(v: unknown): string {
  return JSON.stringify(v);
}

function dataToolHandler(t: DataTool, access: EffectiveAccess, sessionId: string, onOut?: (text: string) => void, maxRows?: number): ToolHandler {
  return async (input) => {
    try {
      const out = jsonOut(await t.run(input || {}, { access, sessionId, maxRows }));
      onOut?.(out);
      return out;
    } catch (err) {
      if (err instanceof ToolInputError) return { content: err.message, isError: true };
      throw err;
    }
  };
}

function trimHistory(rows: { role: string; content: string; blocks?: AiBlock[] }[]): AiMessage[] {
  const msgs: AiMessage[] = rows.filter(r => r.role === 'user' || r.role === 'assistant').map(r => ({
    role: r.role as 'user' | 'assistant',
    // prilozi idu pre teksta poruke (slika, PDF, maskiran tekst)
    content: r.blocks && r.blocks.length ? [...r.blocks, { type: 'text' as const, text: r.content }] : r.content
  }));
  let total = 0;
  const kept: AiMessage[] = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const c = msgs[i].content;
    // slika i PDF se u veličini istorije računaju grubo
    total += typeof c === 'string' ? estimateTokens(c) : c.reduce((a, b) => a + (b.type === 'text' ? estimateTokens(b.text) : b.type === 'image' ? 1600 : b.type === 'document' ? 3000 : 0), 0);
    if (total > MAX_HISTORY_TOKENS && kept.length) break;
    kept.unshift(msgs[i]);
  }
  while (kept.length && kept[0].role !== 'user') kept.shift();
  return kept;
}

/** Verzije svih pravila koja utiču na razgovor (master + dostupne sekcije); promena = „Pravila su ažurirana“ */
function currentRulesVersions(master: AiAgentRow, sections: AvailableSection[], direct: AvailableSection | null): Record<string, number> {
  const out: Record<string, number> = {};
  const agents = direct ? [direct.agent] : [master, ...sections.map(s => s.agent)];
  for (const a of agents) for (const l of buildAgentLayers(a)) if (l.ref && l.version !== undefined) out[l.ref] = l.version;
  return out;
}

function rulesChanged(prev: Record<string, number>, cur: Record<string, number>): boolean {
  const keys = new Set([...Object.keys(prev), ...Object.keys(cur)]);
  for (const k of keys) if (prev[k] !== cur[k]) return true;
  return false;
}

/* ==========================================================================
   SEKCIJSKI AGENT POZVAN IZ MASTERA
   ========================================================================== */
interface SectionRunExtras {
  /** Budžet jednog pitanja (podešavanje master agenta) */
  chainCost: number;
  canSeeNames: boolean;
  /** Fajl koji agent sekcije napravi kači se na odgovor u razgovoru */
  onFile: (f: GeneratedFile) => void;
  /** Alat koji je agent sekcije stvarno pozvao (status za korisnika i napomena u istoriji) */
  onTool?: (name: string) => void;
}

/** Excel i PDF agenta sekcije: izvor su njegovi (uključeni) alati; isto u direktnom razgovoru i kad ga zove master */
function sectionFileTools(sec: AvailableSection, env: { access: EffectiveAccess; sessionId: string; userId: string; canSeeNames: boolean; onFile: (f: GeneratedFile) => void }) {
  const tools: AiTool[] = [];
  const handlers: Record<string, ToolHandler> = {};
  if (isOn(sec.settings, EXCEL_TOOL_NAME)) {
    tools.push(excelTool(sec.tools));
    handlers[EXCEL_TOOL_NAME] = excelHandler({ sources: sec.tools, access: env.access, sessionId: env.sessionId, userId: env.userId, canSeeNames: env.canSeeNames, onFile: env.onFile });
  }
  if (isOn(sec.settings, PDF_GROUP)) {
    tools.push(...pdfTools(sec.tools, { userId: env.userId, sessionId: env.sessionId }));
    Object.assign(handlers, pdfHandlers({ sources: sec.tools, access: env.access, sessionId: env.sessionId, userId: env.userId, canSeeNames: env.canSeeNames, onFile: env.onFile }));
  }
  return { tools, handlers };
}

async function runSectionAgent(
  sec: AvailableSection, subtask: string, ctx: { userId: string; sessionId: string; rootRunId: string; parentRunId: string },
  access: EffectiveAccess, signal: AbortSignal, proposals: Proposal[], chunkIds: number[], extras: SectionRunExtras, onOut?: (text: string) => void
): Promise<AgentLoopResult & { madeFiles: string[] }> {
  const layers: AiSystemLayer[] = [
    ...buildAgentLayers(sec.agent),
    { kind: 'role', cacheable: false, text: 'Režim: poziv master agenta. Master ti šalje podzadatak; odgovori ISKLJUČIVO JSON objektom po zadatoj šemi (odgovor, cinjenice, izvori, sigurnost, sta_nedostaje), na srpskom, bez teksta van JSON-a. Ako podzadatak traži fajl (Excel ili PDF), napravi ga svojim alatom: fajl se korisniku automatski prikazuje ispod odgovora, a u polju odgovor napiši da je napravljen i šta sadrži.' }
  ];
  const mem = memoryText(ctx.userId, { sectionId: sec.section.id });
  if (mem) layers.push({ kind: 'memory', text: mem });
  const tools: AiTool[] = sec.tools.map(toAiTool);
  const handlers: Record<string, ToolHandler> = {};
  for (const t of sec.tools) handlers[t.def.name] = dataToolHandler(t, access, ctx.sessionId, onOut, sec.settings.rows);
  addMemoryTool(handlers, proposals, ctx.userId, sec.section.id, ctx.sessionId);
  if (isOn(sec.settings, KNOWLEDGE_TOOL.name)) {
    tools.push(KNOWLEDGE_TOOL);
    handlers[KNOWLEDGE_TOOL.name] = knowledgeHandler({ sectionIds: [sec.section.id], agentIds: [sec.agent.id] }, ctx.sessionId, ids => chunkIds.push(...ids), onOut);
  }
  const madeFiles: string[] = [];
  const files = sectionFileTools(sec, { access, sessionId: ctx.sessionId, userId: ctx.userId, canSeeNames: extras.canSeeNames, onFile: f => { madeFiles.push(f.name); extras.onFile(f); } });
  tools.push(...files.tools);
  Object.assign(handlers, files.handlers);
  // Servisni agenti povezani sa ovim agentom (ai_agent_links): master (nivo 1) → sekcija (nivo 2) → servis
  const svc = linkedServiceTools(sec.agent.id, { userId: ctx.userId, level: 2, path: [sec.agent.id], origin: 'user', maxChainCostUsd: extras.chainCost, sectionId: sec.section.id });
  Object.assign(handlers, svc.handlers);
  const result = await runAgentLoop({
    agentId: sec.agent.id,
    system: layers,
    messages: [{ role: 'user', content: subtask }],
    tools: [...tools, MEMORY_TOOL, ...svc.tools],
    toolHandlers: handlers,
    responseSchema: AGENT_CONTRACT_SCHEMA,
    context: { origin: 'user', userId: ctx.userId, sessionId: ctx.sessionId, agentId: sec.agent.id, sectionId: sec.section.id, rootRunId: ctx.rootRunId, parentRunId: ctx.parentRunId, knowledgeChunkIds: chunkIds },
    signal, maxIterations: 6, maxToolResultChars: resultChars(sec.settings.rows), allowReserve: false, retryTruncated: true,
    // Najduži dozvoljen odgovor (16.000 tokena) traje oko 60 s, koliko je i podrazumevani rok za napor „low“
    timeoutMs: 120_000,
    onToolStart: (call) => extras.onTool?.(call.name)
  });
  return { ...result, madeFiles };
}

/**
 * Pitanje agentu sekcije u direktnom režimu, sa njegovim pravim alatima (za test skup u AI administraciji).
 * Radi u zasebnom servisnom razgovoru (oznake zaposlenih) koji pozivalac briše; bez memorije korisnika.
 */
export async function askSectionDirect(
  sec: AvailableSection, question: string, access: EffectiveAccess, sessionId: string, override?: LayerOverride,
  extra?: { modelRowId?: number; effort?: AiEffort }
): Promise<AgentLoopResult & { chunkIds: number[] }> {
  const masked = await maskText(question, sessionId);
  const handlers: Record<string, ToolHandler> = {};
  const chunkIds: number[] = [];
  for (const t of sec.tools) handlers[t.def.name] = dataToolHandler(t, access, sessionId, undefined, sec.settings.rows);
  const knowledge = isOn(sec.settings, KNOWLEDGE_TOOL.name);
  if (knowledge) handlers[KNOWLEDGE_TOOL.name] = knowledgeHandler({ sectionIds: [sec.section.id], agentIds: [sec.agent.id] }, sessionId, ids => chunkIds.push(...ids));
  const svc = linkedServiceTools(sec.agent.id, { level: 1, path: [sec.agent.id], origin: 'code', sectionId: sec.section.id });
  Object.assign(handlers, svc.handlers);
  const result = await runAgentLoop({
    agentId: sec.agent.id,
    modelRowId: extra?.modelRowId,
    effort: extra?.effort,
    system: [
      ...buildAgentLayers(sec.agent, override),
      { kind: 'role', cacheable: false, text: 'Režim: direktan razgovor sa korisnikom. Odgovaraj običnim tekstom (Markdown), ne JSON-om.' }
    ],
    messages: [{ role: 'user', content: masked }],
    tools: [...sec.tools.map(toAiTool), ...(knowledge ? [KNOWLEDGE_TOOL] : []), ...svc.tools],
    toolHandlers: handlers,
    context: { origin: 'code', agentId: sec.agent.id, sectionId: sec.section.id, knowledgeChunkIds: chunkIds },
    maxIterations: 6, maxToolResultChars: resultChars(sec.settings.rows), allowReserve: false
  });
  return { ...result, chunkIds };
}

/* ==========================================================================
   MEMORIJA: agent samo PREDLAŽE; upis tek posle potvrde korisnika
   ========================================================================== */
interface Proposal { level: MemoryLevel; scopeId: string; scopeName: string; text: string }

export const MEMORY_TOOL: AiTool = {
  name: 'predlozi_memoriju',
  description: 'Predlaže korisniku da se nešto zapamti (npr. trajna preferencija). Ništa se ne upisuje dok korisnik ne potvrdi. Nivoi: licna (cela Uni AI), sekcija (samo ova oblast), razgovor (samo ovaj razgovor). Ne predlaži osetljive lične podatke.',
  inputSchema: {
    type: 'object',
    properties: {
      nivo: { type: 'string', enum: ['licna', 'sekcija', 'razgovor'], description: 'Gde da se zapamti' },
      tekst: { type: 'string', description: 'Šta da se zapamti, jedna kratka rečenica' }
    },
    required: ['nivo', 'tekst'], additionalProperties: false
  },
  strict: true
};

function addMemoryTool(handlers: Record<string, ToolHandler>, proposals: Proposal[], userId: string, sectionId: number | null, sessionId: string) {
  handlers[MEMORY_TOOL.name] = async (input) => {
    const text = String(input?.tekst ?? '').trim().slice(0, 500);
    if (!text) return { content: 'Prazan predlog.', isError: true };
    let level: MemoryLevel = 'personal';
    let scopeId = '';
    let scopeName = '';
    if (input?.nivo === 'sekcija') {
      if (!sectionId) { level = 'personal'; }
      else { level = 'section'; scopeId = String(sectionId); scopeName = getAiSection(sectionId)?.name || ''; }
    } else if (input?.nivo === 'razgovor') { level = 'session'; scopeId = sessionId; }
    proposals.push({ level, scopeId, scopeName, text });
    void userId;
    return 'Predlog je prikazan korisniku na potvrdu. Nastavi odgovor; ne tvrdi da je već zapamćeno.';
  };
}

/* ==========================================================================
   TOK PORUKE
   ========================================================================== */
export interface SendOptions {
  user: SessionUser;
  access: EffectiveAccess;
  sessionId: string;
  text: string;
  signal: AbortSignal;
  emit: (ev: ChatEvent) => void;
  /** ID-jevi priloga otpremljenih za ovaj razgovor i potvrda da slika ili PDF ide spoljnom provajderu */
  attachmentIds?: unknown;
  confirmAttachments?: boolean;
}

export async function sendMessage(opts: SendOptions): Promise<void> {
  const { user, access, sessionId, emit } = opts;
  const session = getOwnSession(user.id, sessionId);
  if (active.has(sessionId)) throw new UniAiError('Odgovor na prethodnu poruku se još priprema.', 409);
  if ((activeByUser.get(user.id) || 0) >= MAX_ACTIVE_PER_USER) throw new UniAiError('Imate previše istovremenih upita. Sačekajte da se neki završi.', 429);
  const hasAttachments = Array.isArray(opts.attachmentIds) && opts.attachmentIds.length > 0;
  const raw = String(opts.text ?? '').trim() || (hasAttachments ? 'Pogledaj prilog.' : '');
  if (!raw) throw new UniAiError('Poruka je prazna.');
  if (raw.length > MAX_MESSAGE_LENGTH) throw new UniAiError(`Poruka je predugačka (najviše ${MAX_MESSAGE_LENGTH} znakova).`);

  const budget = checkBudgets({ userId: user.id });
  if (!budget.allowed) throw new UniAiError(budget.userMessage || 'AI trenutno nije dostupan.', 429);

  const agent = session.agent_id ? getAiAgent(session.agent_id) : undefined;
  if (!agent || !agent.active) throw new UniAiError('Agent ovog razgovora nije dostupan.');
  const sections = availableSections(access);
  const direct = agent.kind === 'section' ? sections.find(s => s.agent.id === agent.id) || null : null;
  if (agent.kind === 'section' && !direct) throw new UniAiError('Nemate pristup toj oblasti.', 403);
  const master = agent.kind === 'master' ? agent : (getDb().prepare("SELECT * FROM ai_agents WHERE kind = 'master' LIMIT 1").get() as AiAgentRow);

  // Prilozi: samo ako su uključeni za ovaj razgovor; slika i PDF traže potvrdu (ne mogu se maskirati)
  let attachments: AttachmentRow[] = [];
  if (hasAttachments) {
    if (!agentAllowsAttachments(agent)) throw new UniAiError('Prilozi nisu uključeni za ovaj razgovor.', 403);
    attachments = resolveForSend(user.id, sessionId, opts.attachmentIds);
    if (attachments.some(a => a.kind !== 'text') && opts.confirmAttachments !== true) throw new UniAiError('Potvrdite da se slika ili PDF šalje spoljnom AI provajderu.');
  }

  const controller = new AbortController();
  opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
  active.set(sessionId, controller);
  activeByUser.set(user.id, (activeByUser.get(user.id) || 0) + 1);

  try {
    // 1. Maskiranje: ime ili matični broj iz pitanja nikad ne ide provajderu
    let masked: string;
    try {
      await ensureDirectory();
      masked = await maskText(raw, sessionId);
    } catch (err) {
      if (err instanceof MaskingUnavailableError) throw new UniAiError('Provera imena zaposlenih trenutno nije dostupna, pa pitanje ne može da se obradi. Pokušajte ponovo kasnije.', 503);
      throw err;
    }

    const db = getDb();
    const prior = db.prepare('SELECT id, role, content, meta FROM ai_session_messages WHERE session_id = ? ORDER BY id').all(sessionId) as { id: number; role: string; content: string; meta: string }[];
    // Prilozi ove poruke (slika, PDF, maskiran tekst) pripremaju se pre upisa poruke: greška ne ostavlja poruku bez odgovora
    const curBlocks = attachments.length ? await blocksFor(attachments, sessionId) : undefined;
    const hadAnswers = prior.some(r => r.role === 'assistant');

    // 2. Pravila: provera verzija pri svakoj poruci
    const versions = currentRulesVersions(master, sections, direct);
    let prevVersions: Record<string, number> = {};
    try { prevVersions = JSON.parse(session.rules_versions || '{}'); } catch { /* prazno */ }
    const changed = hadAnswers && rulesChanged(prevVersions, versions);

    const userMsgId = Number(db.prepare("INSERT INTO ai_session_messages (session_id, role, content, agent_id, created_at, meta) VALUES (?, 'user', ?, ?, ?, ?)")
      .run(sessionId, masked, agent.id, now(), JSON.stringify(attachments.length ? { attachments: describe(attachments) } : {})).lastInsertRowid);
    if (attachments.length) bindToMessage(attachments.map(a => a.id), userMsgId);
    if (changed) {
      db.prepare("INSERT INTO ai_session_messages (session_id, role, content, created_at, meta) VALUES (?, 'system', 'Pravila su ažurirana', ?, ?)").run(sessionId, now(), JSON.stringify({ kind: 'rules_updated' }));
      emit({ type: 'rules_updated' });
    }
    db.prepare('UPDATE ai_sessions SET rules_versions = ?, last_activity_at = ? WHERE id = ?').run(JSON.stringify(versions), now(), sessionId);
    let title = session.title;
    if (!title) {
      const plain = masked.replace(/\bZ-\d+\b/g, 'osoba').replace(/\s+/g, ' ').trim();
      title = plain.length > 60 ? (plain.slice(0, 60).replace(/\s+\S*$/, '') || plain.slice(0, 60)) + '…' : plain;
      db.prepare('UPDATE ai_sessions SET title = ? WHERE id = ?').run(title, sessionId);
    }

    emit({ type: 'start', sessionId });
    const canNames = canSeeNames(access);
    const sendNames = async (text: string) => {
      if (!canNames) return;
      const names = await resolveNames(sessionId, tokensIn(text));
      if (Object.keys(names).length) emit({ type: 'names', names });
    };
    await sendNames(masked);

    // 3. Poruke za model: istorija (samo tekst), pitanje, napomena o ažuriranim pravilima
    const metas = prior.filter(r => r.role === 'user').map(r => {
      let m: any = {};
      try { m = JSON.parse(r.meta || '{}'); } catch { /* prazno */ }
      return { messageId: r.id, attachments: (m.attachments || []) as MetaAttachment[] };
    }).filter(x => x.attachments.length);
    const earlier = metas.length ? await historyBlocks(sessionId, metas) : new Map<number, { blocks: AiBlock[]; note: string }>();
    const histRows: { role: string; content: string; blocks?: AiBlock[] }[] = prior.map(r => {
      const h = earlier.get(r.id);
      // Istorija je samo tekst: model iz napomene zna koje je agente i alate stvarno koristio i koje fajlove napravio
      // (bez toga posle izmene pravila može pogrešno da zaključi da raniji podaci nisu iz alata)
      let made = '';
      if (r.role === 'assistant' && r.meta) {
        try {
          const m = JSON.parse(r.meta) || {};
          const madeFiles: { name: string; kind: string; pages?: number; rows?: number }[] = m.files || [];
          const notes: string[] = [];
          if (Array.isArray(m.sections) && m.sections.length) notes.push(`odgovor je nastao iz podataka agenta oblasti ${m.sections.join(', ')}`);
          if (Array.isArray(m.tools) && m.tools.length) notes.push(`stvarno pozvani alati: ${m.tools.join(', ')}`);
          if (madeFiles.length) notes.push(`napravljeni su fajlovi ${madeFiles.map(f => `„${f.name}“ (${f.kind === 'pdf' ? `PDF, ${f.pages || '?'} str.` : `Excel, ${f.rows ?? '?'} redova`})`).join(', ')}`);
          if (notes.length) made = `\n\n[Platforma: u ovom odgovoru ${notes.join('; ')}.]`;
        } catch { /* bez napomene */ }
      }
      return { role: r.role, content: (h?.note || '') + r.content + made, blocks: h?.blocks };
    });
    histRows.push({ role: 'user', content: masked, blocks: curBlocks });
    const history = trimHistory(histRows);
    const messages: AiMessage[] = history;
    if (changed) messages.push({ role: 'system', content: 'Pravila su ažurirana tokom razgovora. Od ove poruke važe nova pravila iznad; ako se razlikuju od ranijih odgovora, drži se novih.' });

    // 4. Sistemski deo: pravila po piramidi + memorija (najniži prioritet)
    const proposals: Proposal[] = [];
    const usedSections = new Set<string>();
    const layers: AiSystemLayer[] = buildAgentLayers(agent);
    const mem = memoryText(user.id, { sectionId: direct?.section.id ?? null, sessionId });
    if (mem) layers.push({ kind: 'memory', text: mem });
    if (direct) layers.push({ kind: 'role', cacheable: false, text: 'Režim: direktan razgovor sa korisnikom. Odgovaraj običnim tekstom (Markdown), ne JSON-om.' });
    // Napomene [Platforma: …] u istoriji dodaje kod; model ih ne sme prepisivati u odgovor (i kod ih briše iz odgovora)
    if (hadAnswers) layers.push({ kind: 'role', cacheable: false, text: 'Napomene u uglastim zagradama „[Platforma: …]“ uz ranije odgovore dodaje platforma da znaš šta je tada stvarno korišćeno. Nikad ih ne piši u svom odgovoru.' });

    // 5. Alati (F7: koje alate agent ima i limiti su podešavanja agenta u AI administraciji)
    //    master = agenti dozvoljenih sekcija (+ brza staza, Excel, PDF samo ako su uključeni; podrazumevano nisu)
    //    direktno = alati te sekcije
    const ms = toolSettings(master);
    const handlers: Record<string, ToolHandler> = {};
    const tools: AiTool[] = [];
    const labels: Record<string, string> = {};
    const chain = { cost: 0, calls: 0 };
    const sectionSnapshots: AgentLoopResult[] = [];
    // Alati koji su stvarno pozvani u ovom odgovoru (napomena u istoriji; bez ulaza i rezultata)
    const usedTools = new Set<string>();
    // ID-jevi pronađenih delova znanja u ovom pitanju (u ai_runs ide samo spisak ID-jeva, bez sadržaja)
    const chunkIds: number[] = [];
    // Fajlovi koje agent napravi u ovom odgovoru (Excel, PDF); vezuju se za odgovor, a brišu ako odgovor ne uspe
    const files: GeneratedFile[] = [];
    let bound = false;
    const fileLabels = () => {
      labels[EXCEL_TOOL_NAME] = 'Pravim Excel fajl';
      labels[PDF_TOOL_NAMES.read] = 'Čitam PDF';
      labels[PDF_TOOL_NAMES.create] = 'Pravim PDF';
      labels[PDF_TOOL_NAMES.edit] = 'Menjam PDF';
    };
    fileLabels();
    const chainCost = ms.chainCost;
    const rows = direct ? direct.settings.rows : Math.max(50, ...sections.map(s => s.settings.rows));

    try {
      if (direct) {
        for (const t of direct.tools) { tools.push(t.def); handlers[t.def.name] = dataToolHandler(t, access, sessionId, (o) => void sendNames(o), direct.settings.rows); labels[t.def.name] = t.label; }
        addMemoryTool(handlers, proposals, user.id, direct.section.id, sessionId);
        if (isOn(direct.settings, KNOWLEDGE_TOOL.name)) {
          tools.push(KNOWLEDGE_TOOL);
          handlers[KNOWLEDGE_TOOL.name] = knowledgeHandler({ sectionIds: [direct.section.id], agentIds: [direct.agent.id] }, sessionId, ids => chunkIds.push(...ids), (o) => void sendNames(o));
          labels[KNOWLEDGE_TOOL.name] = 'Pretražujem bazu znanja';
        }
        // Servisni agenti povezani sa agentom sekcije (direktan razgovor: sekcija je nivo 1)
        const svc = linkedServiceTools(direct.agent.id, { userId: user.id, userEmail: user.email, level: 1, path: [direct.agent.id], origin: 'user', maxChainCostUsd: chainCost, sectionId: direct.section.id });
        tools.push(...svc.tools);
        Object.assign(handlers, svc.handlers);
        Object.assign(labels, svc.labels);
        const ft = sectionFileTools(direct, { access, sessionId, userId: user.id, canSeeNames: canNames, onFile: f => files.push(f) });
        tools.push(...ft.tools);
        Object.assign(handlers, ft.handlers);
      } else {
        for (const s of sections) {
          const name = `pitaj_${s.section.permission_key}`;
          const card = [s.agent.description, s.agent.capability_card].filter(Boolean).join(' ');
          const fileNote = isOn(s.settings, EXCEL_TOOL_NAME) || isOn(s.settings, PDF_GROUP) ? ' Agent sam pravi Excel ili PDF iz podataka svoje oblasti (pun spisak); traženi oblik navedi u podzadatku.' : '';
          tools.push({
            name,
            description: `Pita agenta oblasti „${s.section.name}“. ${card} Pošalji ceo zadatak koji se odnosi na ovu oblast kao jedan samostalno formulisan podzadatak (ne ceo razgovor); agent vraća strukturiran odgovor.${fileNote} Možeš pozvati više agenata istovremeno.`,
            inputSchema: { type: 'object', properties: { podzadatak: { type: 'string', description: 'Jasno i samostalno formulisan zadatak za agenta oblasti, sa traženim oblikom rezultata (npr. Excel)' } }, required: ['podzadatak'], additionalProperties: false },
            strict: true
          });
          labels[name] = `Pitam agenta oblasti ${s.section.name}`;
          handlers[name] = async (input, tctx) => {
            const subtask = String(input?.podzadatak ?? '').trim().slice(0, 1500);
            if (!subtask) return { content: 'Podzadatak je prazan.', isError: true };
            if (chain.calls >= ms.agentCalls) return { content: 'Dostignut je najveći broj poziva agenata za ovo pitanje. Odgovori sa onim što već imaš.', isError: true };
            if (chain.cost >= ms.chainCost) return { content: 'Dostignut je budžet ovog pitanja. Odgovori sa onim što već imaš.', isError: true };
            chain.calls++;
            usedSections.add(s.section.name);
            const r = await runSectionAgent(s, subtask, { userId: user.id, sessionId, rootRunId: tctx.rootRunId, parentRunId: tctx.parentRunId }, access, controller.signal, proposals, chunkIds, {
              chainCost: ms.chainCost, canSeeNames: canNames,
              onFile: f => files.push(f),
              onTool: (tool) => {
                usedTools.add(tool);
                const st = s.tools.find(t => t.def.name === tool)?.label || labels[tool];
                if (st) emit({ type: 'status', text: `${s.section.name}: ${st}` });
              }
            }, (o) => void sendNames(o));
            chain.cost += r.totalCostUsd;
            sectionSnapshots.push(r);
            const fajlovi = r.madeFiles.length ? { napravljeni_fajlovi: r.madeFiles.map(n => `${n} (prikazan korisniku ispod odgovora)`) } : {};
            if (r.status !== 'ok') return { content: `Agent oblasti nije odgovorio: ${r.userMessage || r.error || r.status}${r.madeFiles.length ? ` (napravljeni fajlovi: ${r.madeFiles.join(', ')})` : ''}`, isError: true };
            if (r.parsed && !(r.schemaErrors && r.schemaErrors.length)) return jsonOut({ ...(r.parsed as object), ...fajlovi });
            return jsonOut({ odgovor: r.text, cinjenice: [], izvori: [], sigurnost: 0.5, sta_nedostaje: ['Odgovor agenta nije bio u očekivanom obliku'], ...fajlovi });
          };
        }
        // Brza staza: master sam pretražuje i broji (samo ako je Super admin uključi; podrazumevano isključena)
        if (isOn(ms, FAST_PATH)) {
          for (const s of sections) {
            for (const t of s.tools.filter(x => x.fast)) {
              tools.push(t.def); handlers[t.def.name] = dataToolHandler(t, access, sessionId, (o) => void sendNames(o), s.settings.rows); labels[t.def.name] = t.label;
            }
          }
        }
        if (isOn(ms, 'predlozi_memoriju')) addMemoryTool(handlers, proposals, user.id, null, sessionId);
        // Excel i PDF mastera: izvori su alati oblasti (bez alata samo za agenta sekcije, npr. NAV); samo ako su uključeni
        const masterSources = sections.flatMap(s => s.tools.filter(t => !t.sectionOnly));
        if (isOn(ms, EXCEL_TOOL_NAME) && masterSources.length) {
          tools.push(excelTool(masterSources));
          handlers[EXCEL_TOOL_NAME] = excelHandler({ sources: masterSources, access, sessionId, userId: user.id, canSeeNames: canNames, onFile: f => files.push(f) });
        }
        if (sections.length) {
          // čitanje PDF priloga ostaje uvek; pravljenje i izmena samo ako su uključeni
          const pdf = pdfTools(isOn(ms, PDF_GROUP) ? masterSources : [], { userId: user.id, sessionId });
          tools.push(...(isOn(ms, PDF_GROUP) ? pdf : pdf.filter(t => t.name === PDF_TOOL_NAMES.read)));
          Object.assign(handlers, pdfHandlers({ sources: isOn(ms, PDF_GROUP) ? masterSources : [], access, sessionId, userId: user.id, canSeeNames: canNames, onFile: f => files.push(f) }));
        }
        if (sections.length && isOn(ms, KNOWLEDGE_TOOL.name)) {
          tools.push(KNOWLEDGE_TOOL);
          handlers[KNOWLEDGE_TOOL.name] = knowledgeHandler({ sectionIds: sections.map(s => s.section.id) }, sessionId, ids => chunkIds.push(...ids), (o) => void sendNames(o));
          labels[KNOWLEDGE_TOOL.name] = 'Pretražujem bazu znanja';
        }
      }
      if (tools.length) {
        if (direct || isOn(ms, 'predlozi_memoriju')) tools.push(MEMORY_TOOL);
        labels[MEMORY_TOOL.name] = 'Pripremam predlog za memoriju';
      } else {
        // Bez dostupnih oblasti nema ni alata: model ne sme da traži izlaz kroz tuđe alate
        layers.push({ kind: 'role', cacheable: false, text: 'Za ovog korisnika trenutno nije dostupna nijedna oblast ni alat. Odgovori kratko da za njegovu rolu nema dostupnih podataka i da se obrati administratoru; ne izmišljaj podatke.' });
      }

      // 6. Poziv (odgovor se ispisuje dok nastaje)
      let streamed = '';
      const result = await runAgentLoop({
        agentId: agent.id,
        system: layers,
        messages,
        tools,
        toolHandlers: handlers,
        context: { origin: 'user', userId: user.id, userEmail: user.email, sessionId, agentId: agent.id, sectionId: direct?.section.id, knowledgeChunkIds: chunkIds },
        signal: controller.signal,
        maxIterations: 6,
        // master: alat pitaj_<oblast> je ceo agent oblasti (više koraka, Excel/PDF), pa mu 20 s nije dovoljno
        toolTimeoutMs: agent.kind === 'master' ? 240_000 : undefined,
        maxChainCostUsd: chainCost,
        maxToolResultChars: resultChars(rows),
        allowReserve: false,
        onDelta: (t) => { streamed += t; emit({ type: 'delta', text: t }); },
        onToolStart: (call) => {
          // tekst pre poziva alata je uvod, ne konačan odgovor
          if (streamed) { streamed = ''; emit({ type: 'reset' }); }
          if (!call.name.startsWith('pitaj_')) usedTools.add(call.name);
          emit({ type: 'status', text: labels[call.name] || 'Radim' });
        },
        onToolEnd: () => { /* status se menja pri sledećem alatu ili odgovoru */ }
      });

      // 7. Rezultat
      const stripNotes = (t: string) => t.replace(/\s*\[Platforma:[^\]]*\]/g, '').trim();
      const finalText = stripNotes(result.text || '') || (result.status === 'partial' ? stripNotes(streamed) : '');
      if (result.status === 'stopped' && !finalText) return; // korisnik je prekinuo odgovor
      if (result.status !== 'ok' && !finalText) {
        throw new UniAiError(result.userMessage || 'AI trenutno nije dostupan. Pokušajte ponovo kasnije.', result.status === 'budget_blocked' ? 429 : 502);
      }
      const meta: Record<string, unknown> = {};
      if (usedSections.size) meta.sections = [...usedSections];
      if (usedTools.size) meta.tools = [...usedTools];
      if (proposals.length) meta.proposals = proposals;
      if (files.length) meta.files = files;
      if (result.status !== 'ok' || result.stopReason === 'max_tokens') meta.incomplete = true;
      const msgId = Number(db.prepare("INSERT INTO ai_session_messages (session_id, role, content, agent_id, run_id, created_at, meta) VALUES (?, 'assistant', ?, ?, ?, ?, ?)")
        .run(sessionId, finalText, agent.id, result.rootRunId, now(), JSON.stringify(meta)).lastInsertRowid);
      if (files.length) { const st = db.prepare('UPDATE ai_attachments SET message_id = ? WHERE id = ?'); for (const f of files) st.run(msgId, f.id); }
      bound = true;

      const model = getAiModel(agent.model_id || 0);
      const ctxTokens = result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens + result.usage.outputTokens;
      db.prepare('UPDATE ai_sessions SET context_tokens = ?, context_window = ?, last_activity_at = ?, model_id = ? WHERE id = ?')
        .run(ctxTokens, model?.context_window || 0, now(), agent.model_id, sessionId);

      await sendNames(finalText);
      for (const p of proposals) emit({ type: 'memory_proposal', level: p.level, scopeId: p.scopeId, scopeName: p.scopeName, text: p.text });
      emit({ type: 'done', messageId: msgId, limitPct: userLimitPercent(user.id), contextTokens: ctxTokens, contextWindow: model?.context_window || 0, title });
    } finally {
      if (!bound && files.length) discardFiles(files.map(f => f.id));
    }
  } finally {
    active.delete(sessionId);
    activeByUser.set(user.id, Math.max((activeByUser.get(user.id) || 1) - 1, 0));
  }
}
