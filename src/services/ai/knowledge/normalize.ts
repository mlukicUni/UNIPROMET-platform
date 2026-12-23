/**
 * ==========================================================================
 * BAZA ZNANJA - svođenje teksta na isto pismo i mala slova (poglavlje 5 plana, F4)
 * Tekst pri indeksiranju i pitanje pri pretrazi prolaze kroz isto svođenje: ćirilica → latinica,
 * bez dijakritika (č, ć, š, ž, đ), mala slova. Original teksta se nikad ne menja.
 * ==========================================================================
 */

const CYR: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', ђ: 'dj', е: 'e', ж: 'z', з: 'z', и: 'i', ј: 'j', к: 'k', л: 'l', љ: 'lj', м: 'm',
  н: 'n', њ: 'nj', о: 'o', п: 'p', р: 'r', с: 's', т: 't', ћ: 'c', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'c', џ: 'dz', ш: 's'
};

/** Latinica, bez dijakritika, mala slova, jedan razmak */
export function searchNorm(value: unknown): string {
  const s = String(value ?? '').toLowerCase();
  let out = '';
  for (const ch of s) out += CYR[ch] ?? ch;
  return out.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'dj').replace(/\s+/g, ' ').trim();
}

/** Reči koje ne nose značenje pitanja (ne ulaze u upit za pretragu) */
const STOP = new Set([
  'je', 'su', 'sam', 'si', 'smo', 'ste', 'da', 'li', 'se', 'sa', 'za', 'na', 'od', 'do', 'iz', 'u', 'o', 'i', 'a', 'ili', 'ali', 'kao', 'koji', 'koja',
  'koje', 'koga', 'kome', 'kojim', 'sta', 'ko', 'sto', 'kako', 'gde', 'kad', 'kada', 'zasto', 'koliko', 'ima', 'imam', 'mi', 'me', 'ti', 'te', 'nam',
  'vam', 'ne', 'ni', 'bi', 'bih', 'treba', 'mora', 'moze', 'mogu', 'li', 'pa', 'to', 'ta', 'taj', 'ovo', 'ova', 'ovaj', 'bez', 'pri', 'po', 'pod',
  'nad', 'pre', 'posle', 'oko', 'kroz', 'preko', 'izmedju', 'jos', 'vec', 'samo', 'bar', 'neki', 'neka', 'neko', 'nesto', 'svaki', 'sve', 'svi'
]);

/** Nastavci koje stemmer skida (padeži i množina), od najdužeg */
const SUFFIXES = ['ovima', 'evima', 'ovima', 'ovih', 'ovog', 'ovom', 'ovoj', 'ama', 'ima', 'ata', 'ova', 'ove', 'ovi', 'eva', 'eve', 'om', 'em', 'og', 'oj', 'ih', 'im', 'ev', 'a', 'e', 'i', 'o', 'u'];

/** Gruba osnova reči za trigram pretragu (laptopova → laptop, licencni → licencn) */
export function stemWord(w: string): string {
  for (const suf of SUFFIXES) {
    if (w.length - suf.length >= 4 && w.endsWith(suf)) return w.slice(0, -suf.length);
  }
  return w;
}

/**
 * Upit za FTS5 (trigram): osnove reči pitanja spojene sa OR, svaka u navodnicima. Trigram traži podniz od najmanje
 * 3 znaka, pa se kraće reči izostavljaju. Vraća null ako od pitanja ne ostane ništa pretraživo.
 */
export function buildFtsQuery(question: string): { match: string; terms: string[] } | null {
  const words = searchNorm(question).split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !STOP.has(w));
  const terms = [...new Set(words.map(stemWord).filter(w => w.length >= 3))].slice(0, 12);
  if (!terms.length) return null;
  return { match: terms.map(t => `"${t.replace(/"/g, '')}"`).join(' OR '), terms };
}
