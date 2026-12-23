/**
 * AI jezgro (src/services/ai): jedino mesto kroz koje ostatak platforme poziva AI.
 * Plan: docs/AI_PLATFORMA_PLAN.md
 */
export { runModel, runAgentLoop, buildSystemParts, stripProviderRaw } from './core';
export type { AiCallOptions, AiCallResult, AiCallContext, AgentLoopOptions, AgentLoopResult, ToolHandler, ToolContext } from './core';
export { computeCostUsd, estimateTokens } from './pricing';
export { checkBudgets, userLimitPercent, getCacheStats, recordRun, newRunId } from './usage';
export type { BudgetCheck, BudgetWarning, RunStatus } from './usage';
export { validateAgainstSchema } from './schema';
export { callService } from './service';
export type { ServiceCallResult, ServiceCallOptions } from './service';
// Provera pečata i potpisa na dokumentu za sekcije platforme (iz koda): vidi docs/AI_PLATFORMA_PLAN.md, F5b
export { checkDocument, DocumentCheckError } from './documentCheck';
export type { CheckOptions } from './documentCheck';
export * from './types';
