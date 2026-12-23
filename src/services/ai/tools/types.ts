import type { EffectiveAccess } from '../../accessService';
import type { AiTool } from '../types';

/**
 * Alati sekcijskih agenata (samo za čitanje). Svaki alat zna koje stavke kataloga dozvola traži:
 * alat postoji za korisnika samo ako ima pravo bar na jednu od njih, a pri izvršenju se pravo proverava opet.
 */
export interface ToolEnv {
  access: EffectiveAccess;
  /** Razgovor: za tokene (maskiranje) */
  sessionId: string;
  /** Izvoz u Excel: alat vraća do ovoliko redova umesto uobičajenih 50 (podaci idu u fajl, ne modelu) */
  exportRows?: number;
  /** F7: najviše redova koji idu modelu (podešavanje agenta; bez toga 50) */
  maxRows?: number;
}

export interface DataTool {
  def: AiTool;
  /** Stavke kataloga (npr. evidencija.oprema); dovoljno je pravo na jednu */
  anyOf: string[];
  /** Brza staza: alat sme da dobije i master agent (prosta pretraga) */
  fast?: boolean;
  /** Samo agent sekcije: master agent ga ne dobija ni kao izvor za Excel/PDF (npr. NAV alati) */
  sectionOnly?: boolean;
  /** Kratak opis za prikaz toka rada korisniku, npr. „Pretražujem opremu“ */
  label: string;
  run(input: any, env: ToolEnv): Promise<unknown>;
}

export class ToolInputError extends Error {}
