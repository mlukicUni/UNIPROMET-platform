import { getDb } from '../../db/sqlite';
import type { AiAgentRow, AiSectionRow } from '../../db/aiDb';
import { PERMISSION_CATALOG } from '../permissionCatalog';
import { parseIoSchema } from './service';
import { allSectionTools } from './tools';
import { EXCEL_TOOL_NAME, excelTool } from './tools/excel';
import { FAST_PATH, isOn, PDF_GROUP, toolSettings } from './agentTools';
import { KNOWLEDGE_TOOL } from './tools/knowledge';
import { PDF_TOOL_NAMES, pdfTools } from './tools/pdf';
import { MEMORY_TOOL } from './unaiChat';
import type { AiTool } from './types';

/**
 * ==========================================================================
 * PREGLED AI ALATA (AI agent menadžment → Alati, samo čitanje)
 * Spisak se sastavlja iz istih definicija koje agenti dobijaju (naziv, opis, parametri),
 * pa uvek odgovara kodu. Uz svaki alat: ko ga dobija i koja prava korisnik mora imati.
 * ==========================================================================
 */

export interface ToolParam { name: string; type: string; required: boolean; description: string }
export interface ToolUser { id: string; on: boolean }
export interface CatalogTool {
  name: string;
  label: string;
  group: 'section' | 'platform' | 'service';
  sectionName: string | null;
  description: string;
  usedBy: string[];
  permissions: { key: string; label: string }[];
  params: ToolParam[];
  access: 'read' | 'write' | 'model';
  notes: string[];
  /** Agenti koji alat dobijaju: ključ sekcije ili „master“; on = uključen u podešavanjima agenta */
  users?: ToolUser[];
}

const itemLabel = (key: string): string => {
  for (const s of PERMISSION_CATALOG) for (const i of s.items) if (i.key === key) return `${s.label} → ${i.label}`;
  return key;
};

function paramsOf(t: AiTool): ToolParam[] {
  const schema = t.inputSchema as any;
  const req: string[] = schema.required || [];
  return Object.entries(schema.properties || {}).map(([name, p]: [string, any]) => ({
    name,
    type: Array.isArray(p.type) ? p.type.join(' | ') : p.enum ? p.enum.join(' | ') : (p.type || 'objekat'),
    required: req.includes(name),
    description: String(p.description || '')
  }));
}

export function toolCatalog(): { tools: CatalogTool[]; filters: { id: string; name: string }[]; sections: { key: string; name: string; active: boolean; hasAgent: boolean }[] } {
  const db = getDb();
  const sections = db.prepare('SELECT * FROM ai_sections ORDER BY name COLLATE NOCASE').all() as AiSectionRow[];
  const secByKey = new Map(sections.map(s => [s.permission_key, s]));
  const byKey = allSectionTools();
  const out: CatalogTool[] = [];

  // 1. Alati sekcija (čitanje podataka platforme)
  for (const [key, list] of Object.entries(byKey)) {
    const sec = secByKey.get(key);
    for (const t of list) {
      out.push({
        name: t.def.name, label: t.label, group: 'section', sectionName: sec?.name || key,
        description: t.def.description,
        usedBy: ['Agent sekcije', ...(t.fast ? ['Master agent (brza staza, samo ako je uključena)'] : []), t.sectionOnly ? 'Izvor za Excel/PDF (samo agent sekcije)' : 'Izvor za Excel/PDF'],
        permissions: t.anyOf.map(k => ({ key: k, label: itemLabel(k) })),
        params: paramsOf(t.def), access: 'read',
        notes: ['Alat postoji za korisnika samo ako ima pravo bar na jednu od navedenih stavki; pravo se proverava i pri svakom pozivu.', 'Zaposleni se modelu vraćaju samo kao oznaka (Z-n).', 'Uključuje se i isključuje na kartici agenta → Alati i limiti (i broj redova za model).']
      });
    }
  }

  // 2. Alati platforme
  const sectionsWithAgent = sections.filter(s => s.active && db.prepare("SELECT 1 FROM ai_agents WHERE section_id = ? AND kind = 'section' AND active = 1").get(s.id));
  for (const s of sectionsWithAgent) {
    out.push({
      name: `pitaj_${s.permission_key}`, label: `Pitam agenta oblasti ${s.name}`, group: 'platform', sectionName: s.name,
      description: `Master agent šalje podzadatak agentu oblasti „${s.name}“ i dobija strukturiran odgovor (odgovor, činjenice, izvori, sigurnost, šta nedostaje).`,
      usedBy: ['Master agent'], permissions: [{ key: s.permission_key, label: itemLabel(s.permission_key) === s.permission_key ? s.name : itemLabel(s.permission_key) }],
      params: [{ name: 'podzadatak', type: 'string', required: true, description: 'Jasno i samostalno formulisan zadatak za agenta oblasti' }],
      access: 'model', notes: ['Broj poziva agenata i budžet pitanja su podešavanja master agenta (podrazumevano 4 i 0,25 $).', 'Master vidi samo oblasti na koje korisnik ima pravo.']
    });
  }
  const allSource = Object.values(byKey).flat();
  out.push({
    name: KNOWLEDGE_TOOL.name, label: 'Pretražujem bazu znanja', group: 'platform', sectionName: null,
    description: KNOWLEDGE_TOOL.description, usedBy: ['Master agent', 'Agent sekcije'], permissions: [],
    params: paramsOf(KNOWLEDGE_TOOL), access: 'read', notes: ['Pretražuje samo znanje oblasti dostupnih korisniku i agentu.']
  });
  out.push({
    name: MEMORY_TOOL.name, label: 'Pripremam predlog za memoriju', group: 'platform', sectionName: null,
    description: MEMORY_TOOL.description, usedBy: ['Master agent', 'Agent sekcije'], permissions: [],
    params: paramsOf(MEMORY_TOOL), access: 'write', notes: ['Upisuje se tek kad korisnik potvrdi predlog.']
  });
  const ex = excelTool(allSource);
  out.push({
    name: ex.name, label: 'Pravim Excel fajl', group: 'platform', sectionName: null,
    description: ex.description.split('\nDostupni izvori:')[0],
    usedBy: ['Agent sekcije (i kad ga pozove master)', 'Master agent (samo ako je uključeno)'], permissions: [],
    params: paramsOf(ex), access: 'write',
    notes: ['Izvori su alati sekcija koje korisnik sme da koristi; redovi ne prolaze kroz model (do 5.000 po listu).', 'Fajl se čuva 7 dana i preuzima ga samo vlasnik razgovora.']
  });
  const pdfLabels: Record<string, string> = { [PDF_TOOL_NAMES.read]: 'Čitam PDF', [PDF_TOOL_NAMES.create]: 'Pravim PDF', [PDF_TOOL_NAMES.edit]: 'Menjam PDF' };
  const pdfNotes: Record<string, string[]> = {
    [PDF_TOOL_NAMES.read]: ['Samo PDF-ovi iz istog razgovora: prilozi korisnika (24 h) i PDF-ovi koje je agent napravio (7 dana).', 'Tekst se maskira pre slanja modelu (imena → Z-n); skenirani PDF se čita OCR-om.'],
    [PDF_TOOL_NAMES.create]: ['Izgled platforme (traka sa logom, podnožje sa datumom i brojem strane); font DejaVu (latinica i ćirilica).', 'Tabela može imati izvor (alat sekcije), redovi ne prolaze kroz model (do 2.000).', 'Fajl se čuva 7 dana i preuzima ga samo vlasnik razgovora.'],
    [PDF_TOOL_NAMES.edit]: ['Uvek pravi nov fajl; original ostaje.', 'Postojeći tekst u PDF-u se ne prepravlja; izmena digitalno potpisanog PDF-a poništava potpis.']
  };
  for (const t of pdfTools(allSource, { userId: '', sessionId: '' })) {
    out.push({
      name: t.name, label: pdfLabels[t.name], group: 'platform', sectionName: null,
      description: t.description.replace(/\s*Trenutno u razgovoru nema PDF fajlova\.$/, '').replace(/\s*Dostupni izvori: [^\n]*\./, ''),
      usedBy: ['Agent sekcije (i kad ga pozove master)', 'Master agent (samo ako je uključeno)'], permissions: [],
      params: paramsOf(t), access: t.name === PDF_TOOL_NAMES.read ? 'read' : 'write',
      notes: pdfNotes[t.name]
    });
  }

  // 3. Servisni agenti kao alati (servis_<ključ>), samo za agente koji su povezani sa njima
  const services = db.prepare("SELECT * FROM ai_agents WHERE kind = 'service' ORDER BY name COLLATE NOCASE").all() as AiAgentRow[];
  for (const a of services) {
    const callers = db.prepare('SELECT c.name FROM ai_agent_links l JOIN ai_agents c ON c.id = l.caller_agent_id WHERE l.callee_agent_id = ? ORDER BY c.name').all(a.id) as { name: string }[];
    const io = parseIoSchema(a);
    const hasSchema = !!io.input && io.input.type === 'object' && io.input.properties;
    const def: AiTool = { name: `servis_${a.agent_key}`, description: '', inputSchema: hasSchema ? io.input! : { type: 'object', properties: { zadatak: { type: 'string', description: 'Tekst ili podaci koje agent obrađuje' } }, required: ['zadatak'] } };
    out.push({
      name: def.name, label: `Pozivam servisnog agenta ${a.name}`, group: 'service', sectionName: null,
      description: [a.description, a.capability_card].filter(Boolean).join(' ') || `Servisni agent „${a.name}“.`,
      usedBy: callers.length ? callers.map(c => c.name) : ['Nijedan agent (samo poziv iz koda)'], permissions: [],
      params: paramsOf(def), access: 'model',
      notes: [a.active ? 'Aktivan.' : 'Isključen: agenti ga trenutno ne dobijaju.', 'Veze i ugovor se menjaju u podekranu Servisni agenti.']
    });
  }


  // 4. Ko alat stvarno koristi (filter po sekciji): agent sekcije ili master, prema podešavanjima agenta (F7)
  const agentRows = db.prepare("SELECT a.*, s.permission_key AS skey FROM ai_agents a LEFT JOIN ai_sections s ON s.id = a.section_id WHERE a.kind IN ('master', 'section') AND a.active = 1 ORDER BY a.kind").all() as (AiAgentRow & { skey: string | null })[];
  const masterRow = agentRows.find(a => a.kind === 'master');
  const secAgents = agentRows.filter(a => a.kind === 'section' && a.skey);
  const ms = masterRow ? toolSettings(masterRow) : null;
  const sectionToolKey = new Map<string, string>();
  for (const [key, list] of Object.entries(byKey)) for (const t of list) sectionToolKey.set(t.def.name, key);
  const fastTools = new Set(Object.values(byKey).flat().filter(t => t.fast).map(t => t.def.name));
  const serviceCallers = new Map<string, number[]>();
  for (const a of services) serviceCallers.set(`servis_${a.agent_key}`, (db.prepare('SELECT caller_agent_id AS id FROM ai_agent_links WHERE callee_agent_id = ?').all(a.id) as { id: number }[]).map(x => x.id));
  for (const t of out) {
    const users: ToolUser[] = [];
    for (const a of secAgents) {
      const st = toolSettings(a);
      const key = a.skey!;
      let uses = false; let on = true;
      if (t.group === 'section') { uses = sectionToolKey.get(t.name) === key; on = isOn(st, t.name); }
      else if (t.name === KNOWLEDGE_TOOL.name) { uses = true; on = isOn(st, t.name); }
      else if (t.name === MEMORY_TOOL.name) uses = true;
      else if (t.name === EXCEL_TOOL_NAME) { uses = true; on = isOn(st, EXCEL_TOOL_NAME); }
      else if ((Object.values(PDF_TOOL_NAMES) as string[]).includes(t.name)) { uses = true; on = isOn(st, PDF_GROUP); }
      else if (t.group === 'service') uses = (serviceCallers.get(t.name) || []).includes(a.id);
      if (uses) users.push({ id: key, on });
    }
    if (ms) {
      let uses = false; let on = true;
      if (t.name.startsWith('pitaj_')) uses = true;
      else if (fastTools.has(t.name)) { uses = true; on = isOn(ms, FAST_PATH); }
      else if (t.name === KNOWLEDGE_TOOL.name || t.name === MEMORY_TOOL.name) { uses = true; on = isOn(ms, t.name); }
      else if (t.name === EXCEL_TOOL_NAME) { uses = true; on = isOn(ms, EXCEL_TOOL_NAME); }
      else if (t.name === PDF_TOOL_NAMES.read) uses = true;
      else if (t.name === PDF_TOOL_NAMES.create || t.name === PDF_TOOL_NAMES.edit) { uses = true; on = isOn(ms, PDF_GROUP); }
      if (uses) users.push({ id: 'master', on });
    }
    t.users = users;
  }
  const filters = [
    ...(masterRow ? [{ id: 'master', name: 'Master agent' }] : []),
    ...secAgents.map(a => ({ id: a.skey!, name: secByKey.get(a.skey!)?.name || a.skey! }))
  ];

  return { tools: out, filters, sections: sections.map(s => ({ key: s.permission_key, name: s.name, active: !!s.active, hasAgent: sectionsWithAgent.includes(s) })) };
}
