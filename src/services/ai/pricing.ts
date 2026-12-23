import type { AiModelRow } from '../../db/aiDb';
import type { AiUsage } from './types';

/**
 * Cena poziva u $, računata u trenutku poziva iz cena u ai_models i upisana uz poziv
 * (kasnija promena cenovnika ne menja istoriju). Cene su po 1M tokena.
 *
 * Ako model ima dvostepenu cenu po dužini upita (Haiku 5.5: do 100K tokena običan cenovnik,
 * iznad toga višestruko), množilac važi za ceo upit kad je ulaz (običan + keš) iznad praga.
 */
export function computeCostUsd(model: AiModelRow, usage: AiUsage): number {
  const promptTokens = usage.inputTokens + usage.cacheWriteTokens + usage.cacheReadTokens;
  const multiplier = model.long_prompt_threshold > 0 && promptTokens > model.long_prompt_threshold
    ? model.long_prompt_multiplier
    : 1;
  const write5m = Math.max(0, usage.cacheWriteTokens - usage.cacheWrite1hTokens);
  const cost =
    usage.inputTokens * model.price_input +
    write5m * model.price_cache_write +
    usage.cacheWrite1hTokens * model.price_cache_write_1h +
    usage.cacheReadTokens * model.price_cache_read +
    usage.outputTokens * model.price_output;
  return (cost * multiplier) / 1_000_000;
}

/** Procena tokena iz teksta (srpski latinica ~3 znaka po tokenu); samo za procene, nikad za obračun */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}
