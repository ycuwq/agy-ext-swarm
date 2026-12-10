import { sanitizeReasoningEffort } from '../../shared/model-options.js';
import {
  isPlainRecord,
  safeParseJsonLine,
  summarizeToolCall,
  toNonNegFinite,
  type CliProviderAdapter,
  type ParsedProviderEvent,
} from './shared.js';

function extractOpenCodeErrorMessage(ev: Record<string, unknown>): string {
  if (isPlainRecord(ev.error)) {
    if (isPlainRecord(ev.error.data) && typeof ev.error.data.message === 'string' && ev.error.data.message.trim()) {
      return ev.error.data.message.trim();
    }
    if (typeof ev.error.message === 'string' && ev.error.message.trim()) {
      return ev.error.message.trim();
    }
  }
  if (typeof ev.message === 'string' && ev.message.trim()) {
    return ev.message.trim();
  }
  if (typeof ev.error === 'string' && ev.error.trim()) {
    return ev.error.trim();
  }
  return JSON.stringify(ev);
}

// OpenCode CLI adapter
export const opencodeAdapter: CliProviderAdapter = {
  id: 'opencode',
  displayName: 'OpenCode CLI',
  kind: 'builtin',
  command: process.env.OPENCODE_BIN || 'opencode',
  supportsSessionResume: true,
  supportsStreamEvents: true,
  defaultModel: 'default',
  notes:
    'Uses `opencode run --format json` with optional `-m provider/model[#variant]`, `--session <id>`, `--agent plan` for read-only, and `OPENCODE_PERMISSION` auto-allow for write modes.',
  buildInvocation(ctx) {
    const args: string[] = ['run', '--format', 'json'];
    const effort = sanitizeReasoningEffort(ctx.reasoningEffort);
    if (ctx.model && ctx.model !== 'default') {
      let modelArg = ctx.model.trim();
      if (effort && !modelArg.includes('#')) {
        modelArg = `${modelArg}#${effort}`;
      }
      args.push('-m', modelArg);
    }
    if (ctx.sessionId) {
      args.push('--session', ctx.sessionId);
    }
    let env: Record<string, string> | undefined;
    if (ctx.permissionMode === 'read-only') {
      args.push('--agent', 'plan');
    } else {
      env = { OPENCODE_PERMISSION: '{"*":"allow"}' };
    }
    args.push(ctx.prompt);
    return {
      command: this.command,
      args,
      ...(env ? { env } : {}),
    };
  },
  parseStdoutLine(line) {
    const ev = safeParseJsonLine(line);
    if (!ev) return [];
    const out: ParsedProviderEvent[] = [];

    const part = isPlainRecord(ev.part) ? ev.part : undefined;
    const rawSid = ev.sessionID ?? ev.session_id ?? ev.sessionId ?? part?.sessionID;
    if (typeof rawSid === 'string' && rawSid.trim()) {
      out.push({ type: 'session', sessionId: rawSid.trim() });
    }

    if (ev.type === 'step_start') {
      out.push({ type: 'step_start' });
    } else if (ev.type === 'text') {
      const text =
        part && typeof part.text === 'string'
          ? part.text
          : typeof ev.text === 'string'
            ? ev.text
            : undefined;
      if (text) {
        out.push({ type: 'text', text });
      }
    } else if (ev.type === 'tool_use') {
      const state = part && isPlainRecord(part.state) ? part.state : undefined;
      out.push({
        type: 'tool_call',
        summary: summarizeToolCall(part?.tool || ev.tool, state?.input || ev.input),
      });
    } else if (ev.type === 'step_finish') {
      if (part && isPlainRecord(part.tokens)) {
        const t = part.tokens;
        const cache = isPlainRecord(t.cache) ? t.cache : undefined;
        const inputTokens = toNonNegFinite(t.input) + toNonNegFinite(cache?.write);
        const cacheReadTokens = toNonNegFinite(cache?.read);
        const outputTokens = toNonNegFinite(t.output) + toNonNegFinite(t.reasoning);
        const totalTokens = inputTokens + cacheReadTokens + outputTokens;
        const costVal =
          typeof part.cost === 'number' && Number.isFinite(part.cost) && part.cost > 0
            ? part.cost
            : undefined;
        if (totalTokens > 0 || costVal !== undefined) {
          out.push({
            type: 'usage',
            inputTokens,
            cacheReadTokens,
            outputTokens,
            totalTokens,
            ...(costVal !== undefined ? { costUsd: costVal } : {}),
          });
        }
      }
      if (part?.reason === 'stop' || part?.reason === 'end_turn') {
        out.push({ type: 'final', reasonKind: 'completed' });
      }
    } else if (ev.type === 'error') {
      const msg = extractOpenCodeErrorMessage(ev);
      out.push({ type: 'error', message: msg });
      out.push({ type: 'final', reasonKind: 'error', errorText: msg });
    }

    return out;
  },
};
