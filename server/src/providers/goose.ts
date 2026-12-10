import {
  isPlainRecord,
  safeParseJsonLine,
  summarizeToolCall,
  toNonNegFinite,
  type CliProviderAdapter,
  type ParsedProviderEvent,
} from './shared.js';

// Goose CLI adapter
export const gooseAdapter: CliProviderAdapter = {
  id: 'goose',
  displayName: 'Goose CLI',
  kind: 'builtin',
  command: process.env.GOOSE_BIN || 'goose',
  supportsSessionResume: true,
  supportsStreamEvents: true,
  defaultModel: 'default',
  notes:
    'Uses `goose run --output-format stream-json --text <prompt>` with optional `--model`, `--resume --name <sessionId>`, and `GOOSE_MODE=chat|auto`.',
  buildInvocation(ctx) {
    const args: string[] = ['run', '--output-format', 'stream-json'];
    if (ctx.model && ctx.model !== 'default') {
      args.push('--model', ctx.model.trim());
    }
    if (ctx.sessionId) {
      args.push('--resume', '--name', ctx.sessionId);
    }
    args.push('--text', ctx.prompt);
    return {
      command: this.command,
      args,
      env: {
        GOOSE_MODE: ctx.permissionMode === 'read-only' ? 'chat' : 'auto',
      },
    };
  },
  parseStdoutLine(line) {
    const ev = safeParseJsonLine(line);
    if (!ev) return [];
    const out: ParsedProviderEvent[] = [];

    const sessionObj = isPlainRecord(ev.session) ? ev.session : undefined;
    const sid = ev.session_id ?? ev.sessionId ?? sessionObj?.id ?? sessionObj?.name;
    if (typeof sid === 'string' && sid.trim()) {
      out.push({ type: 'session', sessionId: sid.trim() });
    }

    if (ev.type === 'message' && isPlainRecord(ev.message)) {
      const msg = ev.message;
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        out.push({ type: 'step_start' });
        for (const item of msg.content) {
          if (!isPlainRecord(item)) continue;
          if (item.type === 'text' && typeof item.text === 'string' && item.text) {
            out.push({ type: 'text', text: item.text });
          } else if (item.type === 'toolRequest') {
            const rawTc = isPlainRecord(item.toolCall) ? item.toolCall : undefined;
            const tc = rawTc && isPlainRecord(rawTc.value) ? rawTc.value : rawTc;
            out.push({
              type: 'tool_call',
              summary: summarizeToolCall(
                tc?.name || item.name,
                tc?.arguments || item.arguments,
              ),
            });
          } else if (item.type === 'tool_use') {
            out.push({
              type: 'tool_call',
              summary: summarizeToolCall(item.name, item.input),
            });
          }
        }
      }
    } else if (ev.type === 'tool_use' || ev.type === 'tool_call') {
      out.push({ type: 'step_start' });
      out.push({
        type: 'tool_call',
        summary: summarizeToolCall(ev.tool || ev.tool_name || ev.name, ev.input || ev.arguments),
      });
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
    } else if (ev.type === 'complete' || ev.type === 'result') {
      const usageObj = isPlainRecord(ev.usage) ? ev.usage : undefined;
      const inputTokens = toNonNegFinite(usageObj?.input_tokens ?? usageObj?.inputTokens);
      const cacheReadTokens = toNonNegFinite(
        usageObj?.cache_read_tokens ?? usageObj?.cacheReadTokens,
      );
      const outputTokens = toNonNegFinite(usageObj?.output_tokens ?? usageObj?.outputTokens);
      const parsedTotal = toNonNegFinite(
        ev.total_tokens ?? usageObj?.total_tokens ?? usageObj?.totalTokens,
      );
      const totalTokens =
        parsedTotal > 0 ? parsedTotal : inputTokens + cacheReadTokens + outputTokens;
      if (totalTokens > 0) {
        out.push({
          type: 'usage',
          inputTokens,
          cacheReadTokens,
          outputTokens,
          totalTokens,
        });
      }

      const isError =
        ev.is_error === true || ev.status === 'error' || Boolean(ev.error);
      const rawText =
        typeof ev.text === 'string'
          ? ev.text
          : typeof ev.result === 'string'
            ? ev.result
            : undefined;
      const errObj = isPlainRecord(ev.error) ? ev.error : undefined;
      const errText = isError
        ? (typeof ev.error === 'string' && ev.error.trim()) ||
          (errObj && typeof errObj.message === 'string' && errObj.message.trim()) ||
          (typeof ev.message === 'string' && ev.message.trim()) ||
          (rawText && rawText.trim() ? rawText : undefined) ||
          'Goose turn failed'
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
