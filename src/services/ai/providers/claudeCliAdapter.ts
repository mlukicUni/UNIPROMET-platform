import crypto from 'crypto';
import { runAgent, checkLimits, resolveCli } from './claudeCliRunner';
import {
  AiBlock, AiMessage, AiProviderError, ProviderAdapter, ProviderRunRequest, ProviderRunResult
} from '../types';

/**
 * ==========================================================================
 * AI JEZGRO - Claude CLI rezervni adapter
 * Koristi se samo kad Anthropic API ne radi ili nema kredita (ili kad ga Super admin
 * postavi kao glavni). Radi bez sesija u CLI-ju: istorija razgovora dolazi iz naše baze
 * i šalje se u samom upitu, pa promena provajdera ne dira bazu.
 *
 * Ograničenja rezerve (po planu): bez alata; prilozi (slika, PDF) samo uz jednokratan
 * zadatak, ne i u razgovoru; strukturirani odgovor se traži uputstvom, a ispravnost proverava jezgro. Radi na pretplati, pa je obračun cene 0.
 * ==========================================================================
 */

export interface ClaudeCliAdapterConfig {
  /** Naziv promenljive sa tokenom (CLAUDE_CODE_OAUTH_TOKEN) */
  tokenEnv: string;
}

function blocksToText(content: string | AiBlock[]): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const b of content) {
    if (b.type === 'text') parts.push(b.text);
    else throw new AiProviderError('Claude CLI rezerva ne podržava alate i priloge.', 'unsupported');
  }
  return parts.join('\n');
}

/** Istorija iz naše baze u jedan tekstualni upit (poslednja poruka korisnika je pitanje) */
function renderPrompt(messages: AiMessage[]): string {
  // Poruka sa ulogom 'system' na kraju je napomena uz poslednje pitanje
  const tail = messages[messages.length - 1];
  const note = tail.role === 'system' ? `\n\n[Sistem]: ${blocksToText(tail.content)}` : '';
  const real = tail.role === 'system' ? messages.slice(0, -1) : messages;
  if (real.length === 1) return blocksToText(real[0].content) + note;
  const label = (r: string) => (r === 'user' ? 'Korisnik' : r === 'system' ? 'Sistem' : 'Asistent');
  const lines = real.slice(0, -1).map(m => `[${label(m.role)}]: ${blocksToText(m.content)}`);
  const last = real[real.length - 1];
  return `Dosadašnji razgovor:\n${lines.join('\n\n')}\n\nNova poruka korisnika, na nju odgovori:\n${blocksToText(last.content)}${note}`;
}

/** Prilozi jednokratnog zadatka: izdvajaju se iz jedine poruke, a ostatak ostaje tekst */
function splitAttachments(messages: AiMessage[]): { messages: AiMessage[]; attachments: Record<string, unknown>[] } {
  if (messages.length !== 1 || typeof messages[0].content === 'string') return { messages, attachments: [] };
  const attachments: Record<string, unknown>[] = [];
  const rest: AiBlock[] = [];
  for (const b of messages[0].content) {
    if (b.type === 'document' || b.type === 'image') {
      attachments.push({ type: b.type, source: { type: 'base64', media_type: b.mediaType, data: b.data } });
    } else rest.push(b);
  }
  return { messages: [{ ...messages[0], content: rest }], attachments };
}

export class ClaudeCliAdapter implements ProviderAdapter {
  readonly type = 'claude_cli';

  constructor(private readonly cfg: ClaudeCliAdapterConfig) {}

  async run(req: ProviderRunRequest): Promise<ProviderRunResult> {
    if (req.tools?.length) throw new AiProviderError('Claude CLI rezerva ne podržava alate.', 'unsupported');
    if (!(process.env[this.cfg.tokenEnv] || '').trim()) {
      throw new AiProviderError(`Nedostaje ${this.cfg.tokenEnv} u .env fajlu servera.`, 'not_configured');
    }
    if (!resolveCli()) throw new AiProviderError('Claude CLI nije instaliran na serveru.', 'not_configured');

    let system = req.system.map(p => p.text).filter(t => t.trim()).join('\n\n');
    if (req.responseSchema) {
      system += `\n\nOdgovori ISKLJUČIVO jednim JSON objektom koji odgovara ovoj šemi, bez ikakvog teksta van JSON-a:\n${JSON.stringify(req.responseSchema)}`;
    }
    const { messages, attachments } = splitAttachments(req.messages);
    const prompt = renderPrompt(messages);

    // Jedinstven "vlasnik" po pozivu: ograničenje istovremenih procesa (RAM) važi, a pozivi se ne gaze
    const owner = `ai-core:${crypto.randomUUID()}`;
    const busy = checkLimits(owner);
    if (busy) throw new AiProviderError(busy, 'overloaded');

    let handle;
    try {
      handle = runAgent(owner, prompt, system, null, false, req.model, req.effort || 'medium',
        { onDelta: t => req.onDelta?.(t) }, { timeoutMs: req.timeoutMs, attachments });
    } catch (err) {
      throw new AiProviderError((err as Error).message, 'not_configured');
    }
    const onAbort = () => handle.stop();
    if (req.signal) {
      if (req.signal.aborted) handle.stop();
      else req.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const r = await handle.promise;
      if (r.status === 'stopped') throw new AiProviderError('Poziv je prekinut.', 'stopped', r.text);
      if (r.status === 'timeout') throw new AiProviderError('Claude CLI nije odgovorio na vreme.', 'timeout', r.text);
      if (r.status === 'error') throw new AiProviderError(r.error || 'Greška Claude CLI-ja.', 'server', r.text);
      return {
        text: r.text,
        toolCalls: [],
        usage: {
          inputTokens: r.usage?.inputTokens || 0,
          cacheWriteTokens: r.usage?.cacheWriteTokens || 0,
          cacheWrite1hTokens: 0,
          cacheReadTokens: r.usage?.cacheReadTokens || 0,
          outputTokens: r.usage?.outputTokens || 0
        },
        model: r.model || req.model,
        requestId: '',
        stopReason: 'end_turn'
      };
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
    }
  }
}
