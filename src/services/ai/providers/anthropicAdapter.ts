import Anthropic from '@anthropic-ai/sdk';
import {
  AiBlock, AiMessage, AiProviderError, AiToolCall, AiStopReason,
  ProviderAdapter, ProviderRunRequest, ProviderRunResult
} from '../types';

/**
 * ==========================================================================
 * AI JEZGRO - Anthropic API adapter (@anthropic-ai/sdk)
 * Glavni provajder. Ključ se čita iz promenljive okruženja čiji naziv piše u
 * ai_providers.api_key_env (u bazi nema ključeva). Odgovor stiže u delovima
 * (streaming), alati i strukturirani odgovori su podržani, keš se postavlja
 * po slojevima pravila (tačka keša) i na rep razgovora.
 *
 * Modeli 5.5 i 5.6: razmišljanje je uvek uključeno (parametar thinking se ne šalje),
 * dubina se kontroliše samo parametrom effort; forsirani tool_choice nije
 * dozvoljen, pa se uvek koristi 'auto'.
 * ==========================================================================
 */

export interface AnthropicAdapterConfig {
  apiKeyEnv: string;
  baseUrl?: string;
}

const clientCache = new Map<string, Anthropic>();

function getClient(cfg: AnthropicAdapterConfig): Anthropic {
  const apiKey = (process.env[cfg.apiKeyEnv] || '').trim();
  if (!apiKey) {
    throw new AiProviderError(`Nedostaje ${cfg.apiKeyEnv} u .env fajlu servera.`, 'not_configured');
  }
  const cacheKey = `${cfg.apiKeyEnv}|${cfg.baseUrl || ''}`;
  let client = clientCache.get(cacheKey);
  if (!client) {
    client = new Anthropic({
      apiKey,
      ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}),
      // Jedan ponovni pokušaj SDK-a; dalje odlučuje jezgro (rok poziva, prelazak na rezervu)
      maxRetries: 1
    });
    clientCache.set(cacheKey, client);
  }
  return client;
}

/** Nazivi modela koje provajder trenutno nudi (za noćnu proveru da li je neki model ukinut) */
export async function listRemoteModelIds(cfg: AnthropicAdapterConfig): Promise<string[]> {
  const client = getClient(cfg);
  const ids: string[] = [];
  for await (const m of client.models.list({ limit: 100 })) ids.push(m.id);
  return ids;
}

/** Neutralna poruka -> poruka Anthropic API-ja */
function toApiMessage(m: AiMessage, providerType: string, model: string): Anthropic.MessageParam {
  // Izvorni odgovor (sa blokovima razmišljanja) vraća se nepromenjen istom modelu u petlji sa alatima
  if (m.role === 'assistant' && m.providerRaw && m.providerRaw.providerType === providerType && m.providerRaw.model === model) {
    return { role: 'assistant', content: m.providerRaw.content as Anthropic.ContentBlockParam[] };
  }
  if (m.role === 'system') {
    return { role: 'system', content: typeof m.content === 'string' ? m.content : (m.content as AiBlock[]).map(b => (b.type === 'text' ? b.text : '')).join('\n') };
  }
  if (typeof m.content === 'string') return { role: m.role, content: m.content };

  const blocks: Anthropic.ContentBlockParam[] = [];
  for (const b of m.content as AiBlock[]) {
    switch (b.type) {
      case 'text':
        if (b.text) blocks.push({ type: 'text', text: b.text });
        break;
      case 'tool_use':
        blocks.push({ type: 'tool_use', id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> });
        break;
      case 'tool_result':
        blocks.push({ type: 'tool_result', tool_use_id: b.toolUseId, content: b.content, ...(b.isError ? { is_error: true } : {}) });
        break;
      case 'image':
        blocks.push({ type: 'image', source: { type: 'base64', media_type: b.mediaType as 'image/png', data: b.data } });
        break;
      case 'document':
        blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b.data }, ...(b.title ? { title: b.title } : {}) });
        break;
    }
  }
  return { role: m.role as 'user' | 'assistant', content: blocks };
}

function classifyError(err: unknown, partialText: string): AiProviderError {
  if (err instanceof AiProviderError) return err;
  if (err instanceof Anthropic.APIUserAbortError) return new AiProviderError('Poziv je prekinut.', 'stopped', partialText);
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new AiProviderError('Anthropic API nije odgovorio na vreme.', 'timeout', partialText);
  if (err instanceof Anthropic.APIConnectionError) {
    return new AiProviderError(`Veza ka Anthropic API-ju nije uspela: ${err.message}`, 'network', partialText);
  }
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new AiProviderError('Anthropic API je odbio ključ.', 'auth', partialText, err.status);
  }
  if (err instanceof Anthropic.RateLimitError) return new AiProviderError('Anthropic API: ograničenje broja zahteva.', 'rate_limit', partialText, 429);
  if (err instanceof Anthropic.APIError) {
    const status = err.status ?? 0;
    const msg = String(err.message || '');
    if (status === 400 && /credit balance/i.test(msg)) return new AiProviderError('Kredit na Anthropic nalogu je potrošen.', 'no_credit', partialText, status);
    if (status === 529 || /overloaded/i.test(msg)) return new AiProviderError('Anthropic API je preopterećen.', 'overloaded', partialText, status);
    if (status >= 500) return new AiProviderError(`Anthropic API greška ${status}.`, 'server', partialText, status);
    return new AiProviderError(`Anthropic API odbio zahtev (${status}): ${msg.slice(0, 300)}`, 'bad_request', partialText, status);
  }
  return new AiProviderError(`Neočekivana greška: ${(err as Error)?.message || err}`, 'server', partialText);
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly type = 'anthropic';

  constructor(private readonly cfg: AnthropicAdapterConfig) {}

  async run(req: ProviderRunRequest): Promise<ProviderRunResult> {
    const client = getClient(this.cfg);
    const cacheControl = { type: 'ephemeral' as const, ttl: req.cacheTtl };

    // Sistemski deo: slojevi po piramidi, tačka keša na kraju stabilnog dela
    const system: Anthropic.TextBlockParam[] = req.system
      .filter(p => p.text.trim())
      .map(p => ({ type: 'text' as const, text: p.text, ...(p.cacheBreakpoint ? { cache_control: cacheControl } : {}) }));

    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: req.model,
      max_tokens: req.maxTokens,
      messages: req.messages.map(m => toApiMessage(m, this.type, req.model)),
      // Automatski keš za rastući rep razgovora; isti rok kao tačka keša (duži rokovi moraju ići prvi)
      cache_control: cacheControl,
      output_config: {
        ...(req.effort ? { effort: req.effort } : {}),
        ...(req.responseSchema ? { format: { type: 'json_schema' as const, schema: req.responseSchema } } : {})
      }
    };
    if (system.length) params.system = system;
    if (req.tools?.length) {
      params.tools = req.tools.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
        ...(t.strict && t.inputSchema.additionalProperties === false ? { strict: true } : {})
      }));
      params.tool_choice = { type: 'auto' };
    }

    let streamed = '';
    try {
      const stream = client.messages.stream(params, { signal: req.signal, timeout: req.timeoutMs });
      stream.on('text', delta => {
        streamed += delta;
        req.onDelta?.(delta);
      });
      const msg = await stream.finalMessage();

      let text = '';
      const toolCalls: AiToolCall[] = [];
      for (const block of msg.content) {
        if (block.type === 'text') text += block.text;
        else if (block.type === 'tool_use') toolCalls.push({ id: block.id, name: block.name, input: block.input });
      }

      const u = msg.usage;
      const stopReason: AiStopReason =
        msg.stop_reason === 'end_turn' || msg.stop_reason === 'stop_sequence' ? 'end_turn'
        : msg.stop_reason === 'tool_use' ? 'tool_use'
        : msg.stop_reason === 'max_tokens' ? 'max_tokens'
        : msg.stop_reason === 'refusal' ? 'refusal'
        // Modeli 5.6: odgovor ili poziv alata nije uspeo da se uklopi u zadatu šemu; sadržaj se ne koristi
        : (msg.stop_reason as string) === 'schema_enforcement_failed' ? 'schema_failed'
        : 'other';

      return {
        text,
        toolCalls,
        usage: {
          inputTokens: u.input_tokens || 0,
          cacheWriteTokens: u.cache_creation_input_tokens || 0,
          cacheWrite1hTokens: u.cache_creation?.ephemeral_1h_input_tokens || 0,
          cacheReadTokens: u.cache_read_input_tokens || 0,
          outputTokens: u.output_tokens || 0
        },
        model: msg.model,
        requestId: msg.id,
        stopReason,
        refusalCategory: stopReason === 'refusal' ? ((msg as any).stop_details?.category ?? null) : undefined,
        raw: msg.content as unknown[]
      };
    } catch (err) {
      throw classifyError(err, streamed);
    }
  }
}
