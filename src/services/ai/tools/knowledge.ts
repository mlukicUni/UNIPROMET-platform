import { maskText } from '../masking';
import { searchKnowledge, SearchScope } from '../knowledge/search';
import type { AiTool } from '../types';
import type { ToolHandler } from '../core';

/**
 * ==========================================================================
 * AI - alat „pretraži znanje“ (F4): u kontekst ubacuje samo najrelevantnije delove dokumenata i znanja
 * povezanih sa sekcijama koje korisnik sme da vidi. Svaki deo nosi izvor (dokument + strana ili poglavlje)
 * i vezu do originala. Tekst delova prolazi kroz maskiranje imena i matičnih brojeva.
 * ==========================================================================
 */
export const KNOWLEDGE_TOOL: AiTool = {
  name: 'pretrazi_znanje',
  description: 'Pretražuje bazu znanja (dokumenta, uputstva, procedure, opisi) i vraća najrelevantnije delove sa izvorom (dokument i strana ili poglavlje). Koristi za pitanja o procedurama, pravilima, značenju pojmova i uputstvima, a ne za podatke o opremi. Upit napiši svojim rečima, sa ključnim pojmovima.',
  inputSchema: {
    type: 'object',
    properties: {
      upit: { type: 'string', description: 'Šta se traži, ključni pojmovi (npr. „razduženje laptopa“)' },
      limit: { type: 'integer', description: 'Najviše delova (1-8, podrazumevano 5)' }
    },
    required: ['upit'], additionalProperties: false
  }
};

const MAX_CHUNK_CHARS = 1500;

export function knowledgeHandler(scope: SearchScope, sessionId: string, onChunks: (ids: number[]) => void, onOut?: (text: string) => void): ToolHandler {
  return async (input) => {
    const query = String(input?.upit ?? '').trim().slice(0, 300);
    if (!query) return { content: 'Upit je prazan.', isError: true };
    const limit = Math.min(Math.max(Math.round(Number(input?.limit) || 5), 1), 8);
    const hits = searchKnowledge(query, scope, limit);
    onChunks(hits.map(h => h.chunkId));
    const parts = await Promise.all(hits.map(async h => ({
      id_dela: h.chunkId,
      izvor: h.label ? `${h.title}, ${h.label}` : h.title,
      kontekst: h.context ? await maskText(h.context, sessionId) : undefined,
      tekst: await maskText(h.text.length > MAX_CHUNK_CHARS ? h.text.slice(0, MAX_CHUNK_CHARS) + '…' : h.text, sessionId),
      veza_izvor: h.hasOriginal ? `uni:znanje/${h.knowledgeId}/${h.version}` : undefined
    })));
    const out = JSON.stringify({
      pronadjeno: parts.length,
      delovi: parts,
      napomena: parts.length
        ? 'Odgovori samo na osnovu ovih delova i navedi izvor. Ako delovi ne odgovaraju na pitanje, reci da u bazi znanja nema odgovora.'
        : 'Nema dovoljno povezanih delova u bazi znanja za ovaj upit. Ne izmišljaj odgovor.'
    });
    onOut?.(out);
    return out;
  };
}
