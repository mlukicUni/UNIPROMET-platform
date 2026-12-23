import { getDb } from '../../../db/sqlite';
import { buildFtsQuery } from './normalize';

/**
 * ==========================================================================
 * BAZA ZNANJA - sloj za pretragu (poglavlje 5 plana, F4)
 * "pretraži znanje za pitanje u sekcijama koje korisnik sme da vidi": prava pristupa se primenjuju PRE
 * rangiranja (pretražuju se samo delovi znanja povezanih sa dozvoljenim sekcijama/agentima), a rezultat su
 * samo objavljene verzije čiji je „važi od“ prošao. Pozadina je zamenljiva: sada FTS5 (trigram, reči),
 * u fazi F4b se dodaje vektorska pretraga i hibridno spajanje (nikad samo vektori).
 * ==========================================================================
 */
export interface SearchScope {
  /** Sekcije čije znanje korisnik sme da vidi */
  sectionIds: number[];
  /** Agenti (npr. servisni) čije znanje je dozvoljeno */
  agentIds?: number[];
  /** Pretraga bez provere prava (samo za Super admina u AI administraciji) */
  unrestricted?: boolean;
}

export interface KnowledgeHit {
  chunkId: number;
  knowledgeId: number;
  version: number;
  title: string;
  label: string;
  type: string;
  text: string;
  context: string;
  hasOriginal: boolean;
  /** Manje je bolje (bm25) */
  rank: number;
}

export interface SearchBackend {
  name: string;
  search(question: string, scope: SearchScope, limit: number): KnowledgeHit[];
}

/** Najslabiji dozvoljeni pogodak u odnosu na najbolji (bm25 je negativan: manje je bolje) */
const RELEVANCE_RATIO = 0.4;

/** FTS5 trigram pretraga po rečima (osnovama reči), uz filter prava pre rangiranja */
class FtsBackend implements SearchBackend {
  name = 'fts5-trigram';

  search(question: string, scope: SearchScope, limit: number): KnowledgeHit[] {
    const q = buildFtsQuery(question);
    if (!q) return [];
    const params: unknown[] = [q.match];
    let acl = '';
    if (!scope.unrestricted) {
      const sec = scope.sectionIds.filter(n => Number.isInteger(n));
      const ag = (scope.agentIds || []).filter(n => Number.isInteger(n));
      if (!sec.length && !ag.length) return [];
      const parts: string[] = [];
      if (sec.length) parts.push(`(l.target_type = 'section' AND l.target_id IN (${sec.join(',')}))`);
      if (ag.length) parts.push(`(l.target_type = 'agent' AND l.target_id IN (${ag.join(',')}))`);
      acl = `AND k.id IN (SELECT l.knowledge_id FROM ai_knowledge_links l WHERE ${parts.join(' OR ')})`;
    }
    params.push(Math.min(Math.max(limit, 1), 50));
    const rows = getDb().prepare(`
      SELECT c.id AS chunkId, c.knowledge_id AS knowledgeId, c.version, k.title, k.type, c.page_label AS label, c.text, c.context_sentence AS context,
             (ver.original_path <> '') AS hasOriginal, bm25(ai_knowledge_fts) AS rank
      FROM ai_knowledge_fts f
      JOIN ai_knowledge_chunks c ON c.id = f.rowid
      JOIN ai_knowledge k ON k.id = c.knowledge_id AND c.version = k.published_version
      JOIN ai_knowledge_versions ver ON ver.knowledge_id = k.id AND ver.version = c.version
      WHERE ai_knowledge_fts MATCH ?
        AND k.always_in_context = 0
        AND (k.valid_from IS NULL OR k.valid_from = '' OR k.valid_from <= date('now'))
        ${acl}
      ORDER BY rank LIMIT ?
    `).all(...params) as any[];
    // Slabiji pogoci od 40 % najboljeg se odbacuju: u kontekst idu samo delovi koji zaista odgovaraju na pitanje
    const best = rows.length ? rows[0].rank : 0;
    const kept = best < 0 ? rows.filter(r => r.rank <= best * RELEVANCE_RATIO) : rows;
    return kept.map(r => ({ ...r, hasOriginal: !!r.hasOriginal }));
  }
}

let backend: SearchBackend = new FtsBackend();

/** Zamena pozadine (F4b: hibridna pretraga) bez izmene ostatka sistema */
export function setSearchBackend(b: SearchBackend): void { backend = b; }
export function getSearchBackendName(): string { return backend.name; }

export function searchKnowledge(question: string, scope: SearchScope, limit = 5): KnowledgeHit[] {
  return backend.search(question, scope, limit);
}

/** Podaci o delovima po ID-ju (za test skup: koji izvori su pronađeni) */
export function chunkSources(ids: number[]): { chunkId: number; knowledgeId: number; title: string; label: string }[] {
  if (!ids.length) return [];
  const list = [...new Set(ids)].filter(n => Number.isInteger(n));
  if (!list.length) return [];
  return getDb().prepare(`
    SELECT c.id AS chunkId, c.knowledge_id AS knowledgeId, k.title, c.page_label AS label
    FROM ai_knowledge_chunks c JOIN ai_knowledge k ON k.id = c.knowledge_id WHERE c.id IN (${list.join(',')})
  `).all() as any[];
}

/** Da li korisnik sme da vidi znanje (original, delove): povezano je sa sekcijom ili agentom koji su mu dozvoljeni */
export function canSeeKnowledge(knowledgeId: number, scope: SearchScope): boolean {
  if (scope.unrestricted) return true;
  const sec = scope.sectionIds.filter(n => Number.isInteger(n));
  const ag = (scope.agentIds || []).filter(n => Number.isInteger(n));
  const parts: string[] = [];
  if (sec.length) parts.push(`(target_type = 'section' AND target_id IN (${sec.join(',')}))`);
  if (ag.length) parts.push(`(target_type = 'agent' AND target_id IN (${ag.join(',')}))`);
  if (!parts.length) return false;
  return !!getDb().prepare(`SELECT 1 FROM ai_knowledge_links WHERE knowledge_id = ? AND (${parts.join(' OR ')}) LIMIT 1`).get(knowledgeId);
}
