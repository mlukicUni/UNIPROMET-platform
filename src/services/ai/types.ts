/**
 * ==========================================================================
 * AI JEZGRO - neutralni tipovi (poglavlje 3 plana)
 * Poruke, alati i odgovori su u našem formatu; adapter provajdera ih prevodi
 * u format provajdera i nazad. Zato promena provajdera ne dira bazu.
 * ==========================================================================
 */

/* ---------- Poruke ---------- */
export type AiBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; content: string; isError?: boolean }
  // Prilozi: model poruka ih predviđa unapred, sama funkcija dolazi kasnije
  | { type: 'image'; mediaType: string; data: string }
  | { type: 'document'; mediaType: string; data: string; title?: string };

export interface AiMessage {
  /** 'system' = operativna napomena usred razgovora (npr. pravila su ažurirana); mora doći posle poruke korisnika */
  role: 'user' | 'assistant' | 'system';
  content: string | AiBlock[];
  /**
   * Izvorni sadržaj odgovora provajdera (npr. blokovi razmišljanja). Čuva se samo u memoriji
   * dok traje petlja sa alatima i vraća se istom provajderu; nikad se ne upisuje u bazu.
   */
  providerRaw?: { providerType: string; model: string; content: unknown[] };
}

/* ---------- Alati ---------- */
export interface AiTool {
  name: string;
  description: string;
  /** JSON šema ulaza (type: object, additionalProperties: false) */
  inputSchema: Record<string, unknown>;
  /** Stroga šema (garantovano ispravni argumenti). API ograničava ukupan broj opcionih parametara (24), pa samo za alate sa malo opcija. */
  strict?: boolean;
}

export interface AiToolCall {
  id: string;
  name: string;
  input: unknown;
}

/* ---------- Pravila po piramidi (redosled = redosled za keš) ---------- */
export type AiLayerKind = 'global' | 'master' | 'section' | 'role' | 'knowledge' | 'memory';

/** Redosled slojeva u sistemskom delu; sve što je promenljivo ide iza stabilnog dela */
export const LAYER_ORDER: AiLayerKind[] = ['global', 'master', 'section', 'role', 'knowledge', 'memory'];

export interface AiSystemLayer {
  kind: AiLayerKind;
  text: string;
  /** Oznaka pravila u bazi (npr. instruction:3), sa verzijom ide u ai_runs */
  ref?: string;
  version?: number;
  /** false = menja se od upita do upita (npr. pronađeni delovi znanja, memorija): ide posle tačke keša */
  cacheable?: boolean;
}

/* ---------- Poziv provajdera ---------- */
export type AiEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ProviderSystemPart {
  text: string;
  /** Tačka keša: ovaj deo i sve pre njega se keširaju */
  cacheBreakpoint?: boolean;
}

export interface ProviderRunRequest {
  /** Tačan naziv modela kod provajdera (npr. claude-haiku-5-5) */
  model: string;
  system: ProviderSystemPart[];
  messages: AiMessage[];
  tools?: AiTool[];
  effort?: AiEffort;
  maxTokens: number;
  /** JSON šema traženog oblika odgovora (strukturirani odgovor) */
  responseSchema?: Record<string, unknown>;
  cacheTtl: '5m' | '1h';
  signal?: AbortSignal;
  /** Rok poziva u ms (adapter ga dodaje i na sopstvene mrežne pozive) */
  timeoutMs: number;
  onDelta?: (text: string) => void;
}

export interface AiUsage {
  inputTokens: number;
  cacheWriteTokens: number;
  /** Deo cacheWriteTokens koji je upisan sa rokom od 1 h */
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export type AiStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'schema_failed' | 'other';

export interface ProviderRunResult {
  text: string;
  toolCalls: AiToolCall[];
  usage: AiUsage;
  /** Model koji je zaista odgovorio */
  model: string;
  requestId: string;
  stopReason: AiStopReason;
  refusalCategory?: string | null;
  /** Izvorni sadržaj odgovora za vraćanje istom provajderu u petlji sa alatima */
  raw?: unknown[];
}

/** Vrste grešaka provajdera; od njih zavisi da li se prelazi na rezervu */
export type AiErrorKind =
  | 'not_configured'  // nema ključa / CLI-ja
  | 'auth'            // ključ odbijen
  | 'no_credit'       // kredit potrošen
  | 'rate_limit'
  | 'overloaded'
  | 'server'
  | 'network'
  | 'timeout'
  | 'stopped'         // korisnik je prekinuo
  | 'unsupported'     // adapter ne ume traženo (npr. alati kod CLI-ja)
  | 'bad_request';

export class AiProviderError extends Error {
  constructor(
    message: string,
    public readonly kind: AiErrorKind,
    /** Tekst koji je već stigao do korisnika pre greške (delimičan odgovor) */
    public readonly partialText = '',
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = 'AiProviderError';
  }

  /** Ima smisla pokušati rezervni provajder (problem je do provajdera, ne do zahteva) */
  get fallbackEligible(): boolean {
    return ['not_configured', 'auth', 'no_credit', 'rate_limit', 'overloaded', 'server', 'network', 'timeout'].includes(this.kind);
  }
}

export interface ProviderAdapter {
  readonly type: string;
  /** Može li adapter da izvrši traženo (alati, strukturirani odgovor); inače greška 'unsupported' */
  run(req: ProviderRunRequest): Promise<ProviderRunResult>;
}
