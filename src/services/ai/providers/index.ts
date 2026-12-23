import type { AiProviderRow } from '../../../db/aiDb';
import { AiProviderError, ProviderAdapter } from '../types';
import { AnthropicAdapter } from './anthropicAdapter';
import { ClaudeCliAdapter } from './claudeCliAdapter';

/** Adapter za provajdera iz baze. Tipovi: anthropic, claude_cli; openai_compat (lokalni LLM) dolazi kasnije. */
export function createAdapter(provider: AiProviderRow): ProviderAdapter {
  switch (provider.type) {
    case 'anthropic':
      return new AnthropicAdapter({ apiKeyEnv: provider.api_key_env, baseUrl: provider.base_url || undefined });
    case 'claude_cli':
      return new ClaudeCliAdapter({ tokenEnv: provider.api_key_env || 'CLAUDE_CODE_OAUTH_TOKEN' });
    default:
      throw new AiProviderError(`Adapter za provajdera "${provider.type}" još nije napravljen.`, 'unsupported');
  }
}
