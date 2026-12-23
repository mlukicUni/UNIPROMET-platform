import type { Section } from './parse';

/**
 * BAZA ZNANJA - deljenje teksta na delove (oko 1000 znakova, najviše 1500). Deo ne prelazi granicu odeljka
 * (strana PDF-a, poglavlje), pa je oznaka mesta uvek tačna. Svaki sledeći deo preuzima kratak kraj prethodnog
 * (do 150 znakova) da se činjenica na granici ne izgubi.
 */
export interface Chunk { text: string; label: string }

const TARGET = 1000;
const MAX = 1500;
const OVERLAP = 150;

function splitLong(line: string): string[] {
  if (line.length <= MAX) return [line];
  const out: string[] = [];
  const sentences = line.split(/(?<=[.!?…;:])\s+/);
  let cur = '';
  for (const s of sentences) {
    if ((cur + ' ' + s).length > TARGET && cur) { out.push(cur); cur = s; } else cur = cur ? cur + ' ' + s : s;
    while (cur.length > MAX) { // reč bez tačke: seče se na razmaku
      const cut = cur.lastIndexOf(' ', MAX);
      const at = cut > MAX / 2 ? cut : MAX;
      out.push(cur.slice(0, at)); cur = cur.slice(at).trim();
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function chunkSections(sections: Section[]): Chunk[] {
  const chunks: Chunk[] = [];
  for (const sec of sections) {
    const lines = sec.text.split('\n').map(l => l.trim()).filter(Boolean).flatMap(splitLong);
    let cur: string[] = [];
    let len = 0;
    let carry = '';
    const flush = () => {
      if (!cur.length) return;
      const text = (carry ? carry + '\n' : '') + cur.join('\n');
      chunks.push({ text, label: sec.label });
      const last = cur[cur.length - 1];
      carry = last.length <= OVERLAP ? last : last.slice(-OVERLAP);
      cur = []; len = 0;
    };
    for (const line of lines) {
      if (len + line.length > TARGET && cur.length) flush();
      cur.push(line);
      len += line.length + 1;
    }
    flush();
  }
  return chunks;
}
