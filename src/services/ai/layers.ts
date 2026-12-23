import { getDb } from '../../db/sqlite';
import { AiAgentRow, getPublishedInstructions } from '../../db/aiDb';
import type { AiSystemLayer } from './types';

/**
 * ==========================================================================
 * AI JEZGRO - slaganje slojeva pravila za agenta iz baze (piramida, poglavlje 3 plana)
 *   1. globalna pravila  2. pravila master agenta  3. pravila sekcije
 *   4. pravila agenta (uloga servisnog agenta)  5. znanje "uvek u kontekstu"
 * Memorija korisnika (6) i pronađeni delovi znanja dodaju se u pozivu (F3/F4).
 * Pravila su uvek objavljena verzija; za probni upit jedna stavka može biti zamenjena nacrtom.
 * ==========================================================================
 */
export interface LayerOverride {
  instructionId: number;
  content: string;
  /** Broj verzije nacrta (samo za prikaz u ai_runs) */
  version: number;
}

function instructionLayers(
  level: 'global' | 'master' | 'section' | 'agent',
  scopeId: number,
  kind: AiSystemLayer['kind'],
  override?: LayerOverride
): AiSystemLayer[] {
  const out: AiSystemLayer[] = [];
  const seen = new Set<number>();
  for (const ins of getPublishedInstructions(level, scopeId)) {
    seen.add(ins.instructionId);
    if (override && override.instructionId === ins.instructionId) {
      out.push({ kind, text: override.content, ref: `instruction:${ins.instructionId}`, version: override.version });
    } else {
      out.push({ kind, text: ins.content, ref: `instruction:${ins.instructionId}`, version: ins.version });
    }
  }
  // Pravilo koje još nema objavljenu verziju (probni upit nad prvim nacrtom)
  if (override && !seen.has(override.instructionId)) {
    const row = getDb().prepare('SELECT level, scope_id FROM ai_instructions WHERE id = ?').get(override.instructionId) as
      { level: string; scope_id: number } | undefined;
    if (row && row.level === level && row.scope_id === scopeId) {
      out.push({ kind, text: override.content, ref: `instruction:${override.instructionId}`, version: override.version });
    }
  }
  return out;
}

/** Znanje označeno „uvek u kontekstu", povezano sa sekcijom ili agentom: objavljena verzija, važi od <= danas */
function alwaysKnowledgeLayers(agent: AiAgentRow): AiSystemLayer[] {
  const rows = getDb().prepare(`
    SELECT DISTINCT k.id, k.title, v.content, k.published_version
    FROM ai_knowledge k
    JOIN ai_knowledge_versions v ON v.knowledge_id = k.id AND v.version = k.published_version AND v.status = 'objavljeno'
    JOIN ai_knowledge_links l ON l.knowledge_id = k.id
    WHERE k.always_in_context = 1
      AND (k.valid_from IS NULL OR k.valid_from = '' OR k.valid_from <= date('now'))
      AND ((l.target_type = 'agent' AND l.target_id = ?) OR (l.target_type = 'section' AND l.target_id = ?))
    ORDER BY k.id
  `).all(agent.id, agent.section_id ?? -1) as { id: number; title: string; content: string; published_version: number }[];
  return rows.map(r => ({
    kind: 'knowledge' as const,
    text: `### ${r.title}\n${r.content}`,
    ref: `knowledge:${r.id}`,
    version: r.published_version
  }));
}

export function buildAgentLayers(agent: AiAgentRow, override?: LayerOverride): AiSystemLayer[] {
  const layers: AiSystemLayer[] = [];
  layers.push(...instructionLayers('global', 0, 'global', override));
  if (agent.kind === 'master') layers.push(...instructionLayers('master', 0, 'master', override));
  if (agent.section_id) layers.push(...instructionLayers('section', agent.section_id, 'section', override));
  layers.push(...instructionLayers('agent', agent.id, 'role', override));
  layers.push(...alwaysKnowledgeLayers(agent));
  return layers;
}
