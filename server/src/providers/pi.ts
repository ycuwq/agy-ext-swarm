import { sanitizeReasoningEffort } from '../../shared/model-options.js';
import {
  isPlainRecord,
  isValidObservedModelId,
  safeParseJsonLine,
  summarizeToolCall,
  toNonNegFinite,
  type CliProviderAdapter,
  type ParsedProviderEvent,
} from './shared.js';

function extractPiErrorMessage(source: Record<string, unknown>, fallback: string): string {
  if (typeof source.errorMessage === 'string' && source.errorMessage.trim()) {
    return source.errorMessage.trim();
  }
  if (typeof source.error === 'string' && source.error.trim()) {
    return source.error.trim();
  }
  if (isPlainRecord(source.error) && typeof source.error.errorMessage === 'string' && source.error.errorMessage.trim()) {
    return source.error.errorMessage.trim();
  }
  if (isPlainRecord(source.error) && typeof source.error.message === 'string' && source.error.message.trim()) {
    return source.error.message.trim();
  }
  if (typeof source.message === 'string' && source.message.trim()) {
    return source.message.trim();
  }
  return fallback;
}

function extractPiAssistantText(msg: Record<string, unknown>): string | undefined {
  if (!Array.isArray(msg.content)) return undefined;
  const chunks: string[] = [];
  for (const block of msg.content) {
    if (isPlainRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text) {
      chunks.push(block.text);
    }
  }
  return chunks.length > 0 ? chunks.join('') : undefined;
}

// Pi Coding Agent CLI adapter
export const piAdapter: CliProviderAdapter = {
  id: 'pi',
  displayName: 'Pi Coding Agent',
  kind: 'builtin',
  command: process.env.PI_BIN || 'pi',
  supportsSessionResume: true,
  supportsStreamEvents: true,
  defaultModel: 'default',
  notes:
    'Uses `pi --print --mode json` via stdin with optional `--model`, `--thinking`, `--session <id>`, and `--tools read,grep,find,ls` in read-only mode.',
  buildInvocation(ctx) {
    const args: string[] = ['--print', '--mode', 'json'];
    const rawModel = ctx.model && ctx.model !== 'default' ? ctx.model.trim() : '';
    if (rawModel) {
      args.push('--model', rawModel);
    }
    const effort = sanitizeReasoningEffort(ctx.reasoningEffort);
    if (effort && !/:(off|minimal|low|medium|high|xhigh|max)$/i.test(rawModel)) {
      args.push('--thinking', effort);
    }
    if (ctx.sessionId) {
      args.push('--session', ctx.sessionId);
    }
    if (ctx.permissionMode === 'read-only') {
      args.push('--tools', 'read,grep,find,ls');
    }
    return {
      command: this.command,
      args,
      stdinText: ctx.prompt,
    };
  },
  parseStdoutLine(line) {
    const ev = safeParseJsonLine(line);
    if (!ev) return [];
    const out: ParsedProviderEvent[] = [];

    if (ev.type === 'session' && typeof ev.id === 'string' && ev.id.trim()) {
      out.push({ type: 'session', sessionId: ev.id.trim() });
    } else if (ev.type === 'agent_start') {
      out.push({ type: 'turn_start' });
    } else if (ev.type === 'turn_start') {
      out.push({ type: 'step_start' });
    } else if (ev.type === 'tool_execution_start') {
      out.push({
        type: 'tool_call',
        summary: summarizeToolCall(ev.toolName, ev.args),
      });
    } else if (ev.type === 'message_update' && isPlainRecord(ev.assistantMessageEvent)) {
      const ame = ev.assistantMessageEvent;
      if (ame.type === 'text_delta' && typeof ame.delta === 'string' && ame.delta) {
        out.push({ type: 'text', text: ame.delta });
      } else if (ame.type === 'error') {
        const msg = extractPiErrorMessage(ame, 'Pi stream error');
        out.push({ type: 'error', message: msg });
        out.push({ type: 'final', reasonKind: 'error', errorText: msg });
      }
    } else if (ev.type === 'message_end' && isPlainRecord(ev.message) && ev.message.role === 'assistant') {
      const msg = ev.message;
      const rawModel = typeof msg.model === 'string' ? msg.model.trim() : '';
      const rawProvider = typeof msg.provider === 'string' ? msg.provider.trim() : '';
      const qualifiedModel =
        rawModel && isValidObservedModelId(rawModel)
          ? rawProvider && !rawModel.includes('/')
            ? `${rawProvider}/${rawModel}`
            : rawModel
          : undefined;
      const reasoningEffort = sanitizeReasoningEffort(
        msg.thinkingLevel ?? msg.providerThinkingLevel,
      );
      if (qualifiedModel || reasoningEffort) {
        out.push({
          type: 'meta',
          ...(qualifiedModel ? { model: qualifiedModel } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        });
      }

      if (isPlainRecord(msg.usage)) {
        const u = msg.usage;
        const inputTokens = toNonNegFinite(u.input) + toNonNegFinite(u.cacheWrite);
        const cacheReadTokens = toNonNegFinite(u.cacheRead);
        const outputTokens = toNonNegFinite(u.output);
        const parsedTotal = toNonNegFinite(u.totalTokens);
        const totalTokens =
          parsedTotal > 0 ? parsedTotal : inputTokens + cacheReadTokens + outputTokens;
        const rawCost = isPlainRecord(u.cost) ? Number(u.cost.total) : Number.NaN;
        const costUsd = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : undefined;
        if (totalTokens > 0 || costUsd !== undefined) {
          out.push({
            type: 'usage',
            inputTokens,
            cacheReadTokens,
            outputTokens,
            totalTokens,
            ...(costUsd !== undefined ? { costUsd } : {}),
          });
        }
      }

      if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
        const errText = extractPiErrorMessage(msg, `Pi turn ${msg.stopReason}`);
        out.push({ type: 'error', message: errText });
        out.push({ type: 'final', reasonKind: 'error', errorText: errText });
      }
    } else if (ev.type === 'agent_end' && ev.willRetry !== true) {
      const messages = Array.isArray(ev.messages) ? ev.messages : [];
      let lastAssistant: Record<string, unknown> | undefined;
      for (let i = messages.length - 1; i >= 0; i--) {
        const candidate = messages[i];
        if (isPlainRecord(candidate) && candidate.role === 'assistant') {
          lastAssistant = candidate;
          break;
        }
      }
      if (
        lastAssistant &&
        (lastAssistant.stopReason === 'error' || lastAssistant.stopReason === 'aborted')
      ) {
        const errText = extractPiErrorMessage(
          lastAssistant,
          `Pi turn ${String(lastAssistant.stopReason)}`,
        );
        out.push({ type: 'error', message: errText });
        out.push({ type: 'final', reasonKind: 'error', errorText: errText });
      } else {
        const text = lastAssistant ? extractPiAssistantText(lastAssistant) : undefined;
        out.push({
          type: 'final',
          ...(text ? { text } : {}),
          reasonKind: 'completed',
        });
      }
    }

    return out;
  },
};
