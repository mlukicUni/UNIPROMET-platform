import type { AiAgentRow } from '../../db/aiDb';
import { allSectionTools } from './tools';
import { EXCEL_TOOL_NAME } from './tools/excel';
import { KNOWLEDGE_TOOL } from './tools/knowledge';

/**
 * ==========================================================================
 * ALATI I LIMITI PO AGENTU (F7): podešavaju se iz AI administracije, ne iz koda
 * ai_agents.tool_settings (JSON): { off?: string[], rows?: number, agentCalls?: number, chainCost?: number }
 *   off        = isključeni alati (naziv alata ili grupa: brza_staza, pdf)
 *   rows       = najviše redova po odgovoru alata koji idu MODELU (fajl i dalje dobija sve, do 5.000)
 *   agentCalls = najviše poziva agenata po pitanju (master)
 *   chainCost  = budžet jednog pitanja u USD (master)
 * Master podrazumevano NEMA brzu stazu, Excel ni pravljenje PDF-a: ne obrađuje podatke sekcija, samo prosleđuje.
 * ==========================================================================
 */

export const FAST_PATH = 'brza_staza';
export const PDF_GROUP = 'pdf';
export const MEMORY_TOOL_NAME = 'predlozi_memoriju';

export const LIMITS = {
  rows: { min: 10, max: 200, def: 50 },
  agentCalls: { min: 1, max: 8, def: 4 },
  chainCost: { min: 0.05, max: 2, def: 0.25 }
};

const MASTER_DEFAULT_OFF = [FAST_PATH, EXCEL_TOOL_NAME, PDF_GROUP];

export interface ToolSettings { off: string[]; rows: number; agentCalls: number; chainCost: number }

const clamp = (v: unknown, l: { min: number; max: number; def: number }) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== null && v !== '' ? Math.min(Math.max(n, l.min), l.max) : l.def;
};

export function toolSettings(agent: Pick<AiAgentRow, 'kind'> & { tool_settings?: string | null }): ToolSettings {
  let raw: any = {};
  try { raw = JSON.parse(agent.tool_settings || '{}') || {}; } catch { raw = {}; }
  const off = Array.isArray(raw.off) ? raw.off.map(String) : (agent.kind === 'master' ? [...MASTER_DEFAULT_OFF] : []);
  return {
    off,
    rows: Math.round(clamp(raw.rows, LIMITS.rows)),
    agentCalls: Math.round(clamp(raw.agentCalls, LIMITS.agentCalls)),
    chainCost: clamp(raw.chainCost, LIMITS.chainCost)
  };
}

export const isOn = (s: ToolSettings, name: string) => !s.off.includes(name);

/** Najviše znakova rezultata alata za model: raste sa brojem redova (oko 400 znakova po redu) */
export const resultChars = (rows: number) => Math.max(16_000, rows * 400);

export interface ToolSwitch { key: string; label: string; description: string; on: boolean }

/** Spisak prekidača za karticu agenta u AI administraciji */
export function toolSwitches(agent: AiAgentRow & { tool_settings?: string | null }, sectionKey: string | null): ToolSwitch[] {
  const s = toolSettings(agent);
  const sw = (key: string, label: string, description: string): ToolSwitch => ({ key, label, description, on: isOn(s, key) });
  if (agent.kind === 'master') {
    return [
      sw(FAST_PATH, 'Brza staza', 'Master sam pretražuje i broji podatke sekcija (bez agenta sekcije). Isključeno: sve ide agentu sekcije.'),
      sw(EXCEL_TOOL_NAME, 'Excel', 'Master sam pravi Excel iz alata sekcija. Isključeno: Excel pravi agent sekcije.'),
      sw(PDF_GROUP, 'Pravljenje i izmena PDF-a', 'Master sam pravi i menja PDF. Čitanje PDF priloga ostaje uvek.'),
      sw(KNOWLEDGE_TOOL.name, 'Baza znanja', 'Pretraga baze znanja dozvoljenih sekcija.'),
      sw(MEMORY_TOOL_NAME, 'Predlog za memoriju', 'Predlaže korisniku šta da se zapamti (upis tek posle potvrde).')
    ];
  }
  if (agent.kind !== 'section') return [];
  const list = (sectionKey && allSectionTools()[sectionKey]) || [];
  return [
    ...list.map(t => sw(t.def.name, t.label, t.sectionOnly ? 'Alat sekcije (samo ovaj agent)' : 'Alat sekcije')),
    sw(EXCEL_TOOL_NAME, 'Excel', 'Pravi Excel; izvor su uključeni alati sekcije (pun spisak, do 5.000 redova). Važi i kad agenta poziva master.'),
    sw(PDF_GROUP, 'PDF', 'Čita, pravi i menja PDF; tabela može imati izvor kao Excel. Važi i kad agenta poziva master.'),
    sw(KNOWLEDGE_TOOL.name, 'Baza znanja', 'Pretraga baze znanja sekcije.')
  ];
}

/** Provera i čišćenje podešavanja koja stižu iz administracije */
export function normalizeSettings(agent: AiAgentRow, sectionKey: string | null, body: any): string {
  const known = new Set(toolSwitches(agent, sectionKey).map(x => x.key));
  const off = Array.isArray(body?.off) ? [...new Set(body.off.map(String).filter((k: string) => known.has(k)))] : toolSettings(agent).off;
  const out: Record<string, unknown> = { off };
  if (agent.kind === 'section') out.rows = Math.round(clamp(body?.rows, LIMITS.rows));
  if (agent.kind === 'master') {
    out.agentCalls = Math.round(clamp(body?.agentCalls, LIMITS.agentCalls));
    out.chainCost = Math.round(clamp(body?.chainCost, LIMITS.chainCost) * 100) / 100;
  }
  return JSON.stringify(out);
}
