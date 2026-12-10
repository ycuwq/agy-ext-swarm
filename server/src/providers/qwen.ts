import {
  isPlainRecord,
  isValidObservedModelId,
  safeParseJsonLine,
  summarizeToolCall,
  toNonNegFinite,
  type CliProviderAdapter,
  type ParsedProviderEvent,
} from './shared.js';

// Qwen Code CLI adapter
export const qwenAdapter: CliProviderAdapter = {
  id: 'qwen-code',
  displayName: 'Qwen Code CLI',
  kind: 'builtin',
  command: process.env.QWEN_BIN || 'qwen',
  supportsSessionResume: true,
  supportsStreamEvents: true,
  defaultModel: 'default',
  notes:
    'Uses `qwen -p --output-format stream-json` via stdin with optional `--model`, `--resume <sessionId>`, `--approval-mode plan` (read-only) or `--approval-mode yolo` (write modes).',
  buildInvocation(ctx) {
    const args: string[] = ['-p', '--output-format', 'stream-json'];
    if (ctx.model && ctx.model !== 'default') {
      args.push('--model', ctx.model.trim());
    }
    if (ctx.sessionId) {
      args.push('--resume', ctx.sessionId);
    }
    args.push('--approval-mode', ctx.permissionMode === 'read-only' ? 'plan' : 'yolo');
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

    const sid = ev.session_id ?? ev.sessionId;
    if (typeof sid === 'string' && sid.trim()) {
      out.push({ type: 'session', sessionId: sid.trim() });
    }

    if (ev.type === 'system' || ev.type === 'init') {
      out.push({ type: 'turn_start' });
      if (typeof ev.model === 'string' && isValidObservedModelId(ev.model)) {
        out.push({ type: 'meta', model: ev.model.trim() });
      }
    } else if (ev.type === 'assistant' && isPlainRecord(ev.message)) {
      out.push({ type: 'step_start' });
      const msg = ev.message;
      if (typeof msg.model === 'string' && isValidObservedModelId(msg.model)) {
        out.push({ type: 'meta', model: msg.model.trim() });
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!isPlainRecord(block)) continue;
          if (block.type === 'tool_use') {
            out.push({
              type: 'tool_call',
              summary: summarizeToolCall(block.name, block.input),
            });
          } else if (block.type === 'text' && typeof block.text === 'string') {
            out.push({ type: 'text', text: block.text });
          }
        }
      }
    } else if (ev.type === 'tool_use') {
      out.push({ type: 'step_start' });
      out.push({
        type: 'tool_call',
        summary: summarizeToolCall(ev.tool_name || ev.tool || ev.name, ev.parameters || ev.input),
      });
    } else if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
      out.push({ type: 'text', text: ev.content });
    } else if (ev.type === 'text' && typeof ev.text === 'string') {
      out.push({ type: 'text', text: ev.text });
    } else if (ev.type === 'error') {
      const errObj = isPlainRecord(ev.error) ? ev.error : undefined;
      const msg =
        typeof ev.message === 'string'
          ? ev.message
          : typeof ev.error === 'string'
            ? ev.error
            : errObj && typeof errObj.message === 'string'
              ? errObj.message
              : JSON.stringify(ev);
      out.push({ type: 'error', message: msg });
      out.push({ type: 'final', reasonKind: 'error', errorText: msg });
    } else if (ev.type === 'result') {
      const rawCost =
        typeof ev.total_cost_usd === 'number'
          ? ev.total_cost_usd
          : typeof ev.total_cost_usd === 'string' && ev.total_cost_usd.trim() !== ''
            ? Number(ev.total_cost_usd)
            : Number.NaN;
      const costUsd = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : undefined;
      const usageObj = isPlainRecord(ev.usage)
        ? ev.usage
        : isPlainRecord(ev.stats)
          ? ev.stats
          : undefined;
      if (usageObj) {
        const cacheCreationTokens = toNonNegFinite(usageObj.cache_creation_input_tokens);
        const inputTokens =
          toNonNegFinite(usageObj.input_tokens ?? usageObj.inputTokens) + cacheCreationTokens;
        const cacheReadTokens = toNonNegFinite(
          usageObj.cache_read_input_tokens ?? usageObj.cached ?? usageObj.cacheReadTokens,
        );
        const outputTokens = toNonNegFinite(usageObj.output_tokens ?? usageObj.outputTokens);
        const parsedTotal = toNonNegFinite(usageObj.total_tokens ?? usageObj.totalTokens);
        const totalTokens =
          parsedTotal > 0 ? parsedTotal : inputTokens + cacheReadTokens + outputTokens;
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
      } else if (costUsd !== undefined) {
        out.push({
          type: 'usage',
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd,
        });
      }

      const isError =
        Boolean(ev.is_error) || ev.subtype === 'error' || ev.status === 'error';
      const rawText =
        typeof ev.result === 'string'
          ? ev.result
          : typeof ev.response === 'string'
            ? ev.response
            : typeof ev.text === 'string'
              ? ev.text
              : undefined;
      const errObj = isPlainRecord(ev.error) ? ev.error : undefined;
      const errText = isError
        ? (typeof ev.error === 'string' && ev.error.trim()) ||
          (errObj && typeof errObj.message === 'string' && errObj.message.trim()) ||
          (typeof ev.message === 'string' && ev.message.trim()) ||
          (rawText && rawText.trim() ? rawText : undefined) ||
          'Qwen Code turn failed'
        : undefined;
      out.push({
        type: 'final',
        text: isError ? undefined : rawText,
        reasonKind: isError ? 'error' : 'completed',
        ...(errText ? { errorText: errText } : {}),
      });
    }

    return out;
  },
};
