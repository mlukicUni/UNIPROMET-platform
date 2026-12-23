/**
 * Minimalna provera JSON šeme za strukturirane odgovore agenata (ugovor između agenata,
 * ulaz alata). Podržava: type (object/array/string/number/integer/boolean/null), properties,
 * required, items, enum. Ostale ključne reči se ignorišu.
 * Vraća spisak grešaka (prazan = ispravno).
 */
export function validateAgainstSchema(schema: Record<string, any>, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  const type = schema.type as string | string[] | undefined;
  const types = Array.isArray(type) ? type : type ? [type] : [];

  const actual =
    value === null ? 'null'
    : Array.isArray(value) ? 'array'
    : typeof value === 'number' && Number.isInteger(value) ? 'integer'
    : typeof value;

  if (types.length) {
    const ok = types.some(t => t === actual || (t === 'number' && actual === 'integer'));
    if (!ok) return [`${path}: očekivan tip ${types.join('|')}, stigao ${actual}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: vrednost nije među dozvoljenim`);
  }
  if (actual === 'object' && value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of (schema.required as string[] | undefined) || []) {
      if (!(key in obj)) errors.push(`${path}.${key}: nedostaje`);
    }
    const props = (schema.properties || {}) as Record<string, Record<string, any>>;
    for (const [key, sub] of Object.entries(props)) {
      if (key in obj) errors.push(...validateAgainstSchema(sub, obj[key], `${path}.${key}`));
    }
  }
  if (actual === 'array' && schema.items) {
    (value as unknown[]).forEach((item, i) => errors.push(...validateAgainstSchema(schema.items, item, `${path}[${i}]`)));
  }
  return errors;
}
