import { levelFor } from '../../accessService';
import type { EffectiveAccess } from '../../accessService';
import { EVIDENCIJA_TOOLS } from './evidencija';
import { NAV_TOOLS } from './nav';
import { EPS_TOOLS } from './eps';
import type { DataTool } from './types';

export type { DataTool, ToolEnv } from './types';
export { ToolInputError } from './types';

/** Alati po sekciji (ključ sekcije iz kataloga dozvola). Nova sekcija = nova stavka ovde. */
const SECTION_TOOLS: Record<string, DataTool[]> = {
  evidencija: [...EVIDENCIJA_TOOLS, ...NAV_TOOLS],
  eps: EPS_TOOLS
};

/**
 * Alati koje korisnik sme da koristi u sekciji: alat postoji samo ako ima pravo bar na jednu stavku koju traži.
 * fastOnly = samo alati za prostu pretragu (brza staza master agenta).
 */
export function toolsForUser(sectionKey: string, access: EffectiveAccess, opts: { fastOnly?: boolean } = {}): DataTool[] {
  return (SECTION_TOOLS[sectionKey] || []).filter(t =>
    (!opts.fastOnly || t.fast) && t.anyOf.some(key => levelFor(access, key) !== 'none')
  );
}

/** Svi alati sekcija po ključu sekcije (za pregled alata u AI administraciji) */
export function allSectionTools(): Record<string, DataTool[]> {
  return SECTION_TOOLS;
}

export function hasTools(sectionKey: string): boolean {
  return (SECTION_TOOLS[sectionKey] || []).length > 0;
}
