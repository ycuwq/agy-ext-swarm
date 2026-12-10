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

// Hermes Agent CLI adapter
export const hermesAdapter: CliProviderAdapter = {
  id: 'hermes',
  displayName: 'Hermes Agent',
  kind: 'builtin',
  command: process.env.HERMES_BIN || 'hermes',
  supportsSessionResume: true,
  supportsStreamEvents: true,
  defaultModel: 'default',
  notes:
    'Uses `hermes chat --query-file - --oneshot --format stream-json` with `--in <cwd>`, `-m`, `--reasoning`, and `--yolo --accept-hooks` on session creation, and `--resume <sessionId>` on resume.',
  buildInvocation(ctx) {
    const args: string[] = [
      'chat',
      '--query-file',
      '-',
      '--oneshot',
      '--format',
      'stream-json',
    ];
    if (ctx.sessionId) {
      args.push('--resume', ctx.sessionId);
    } else {
      if (ctx.cwd) {
        args.push('--in', ctx.cwd);
      }
      if (ctx.model && ctx.model !== 'default') {
        args.push('-m', ctx.model.trim());
      }
      const effort = sanitizeReasoningEffort(ctx.reasoningEffort);
      if (effort) {
        args.push('--reasoning', effort);
      }
      if (ctx.permissionMode !== 'read-only') {
        args.push('--yolo', '--accept-hooks');
      }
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

    if (typeof ev.session_id === 'string' && ev.session_id.trim()) {
      out.push({ type: 'session', sessionId: ev.session_id.trim() });
    }

    if (ev.type === 'system' && ev.subtype === 'init') {
      out.push({ type: 'turn_start' });
      if (typeof ev.model === 'string' && isValidObservedModelId(ev.model)) {
        out.push({ type: 'meta', model: ev.model.trim() });
      }
    } else if (ev.type === 'tool_use') {
      out.push({ type: 'step_start' });
      out.push({
        type: 'tool_call',
        summary: summarizeToolCall(ev.name || ev.tool, ev.input),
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
    } else if (ev.type === 'result') {
      if (isPlainRecord(ev.tokens)) {
        const t = ev.tokens;
        const inputTokens = toNonNegFinite(t.input) + toNonNegFinite(t.cache_write);
        const cacheReadTokens = toNonNegFinite(t.cache_read);
        const outputTokens = toNonNegFinite(t.output);
        const parsedTotal = toNonNegFinite(t.total);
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
      }
      const isError =
        (typeof ev.exit_code === 'number' && ev.exit_code !== 0) || Boolean(ev.error);
      const rawText = typeof ev.text === 'string' ? ev.text : undefined;
      const errText = isError
        ? (typeof ev.error === 'string' && ev.error.trim()) ||
          rawText ||
          'Hermes turn failed'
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
