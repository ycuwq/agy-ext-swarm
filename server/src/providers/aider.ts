import { sanitizeReasoningEffort } from '../../shared/model-options.js';
import {
  isValidObservedModelId,
  toNonNegFinite,
  type CliProviderAdapter,
  type ParsedProviderEvent,
} from './shared.js';

function stripAnsi(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g, '');
}

function parseScaledTokenCount(raw: string): number {
  const m = /^([0-9]+(?:\.[0-9]+)?)\s*([kKmM]?)$/.exec(raw.trim());
  if (!m) return 0;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const suffix = m[2].toLowerCase();
  const mult = suffix === 'k' ? 1000 : suffix === 'm' ? 1_000_000 : 1;
  return Math.round(num * mult);
}

// Aider CLI adapter
export const aiderAdapter: CliProviderAdapter = {
  id: 'aider',
  displayName: 'Aider CLI',
  kind: 'builtin',
  command: process.env.AIDER_BIN || 'aider',
  supportsSessionResume: true,
  supportsStreamEvents: false,
  defaultModel: 'default',
  notes:
    'Uses `aider --yes-always --no-auto-commits --no-pretty --no-stream --message <prompt>`, `--chat-mode ask` for read-only, `--reasoning-effort`, and `--restore-chat-history` for worktree session continuity.',
  buildInvocation(ctx) {
    const args: string[] = [
      '--yes-always',
      '--no-auto-commits',
      '--no-pretty',
      '--no-stream',
    ];
    if (ctx.model && ctx.model !== 'default') {
      args.push('--model', ctx.model.trim());
    }
    const effort = sanitizeReasoningEffort(ctx.reasoningEffort);
    if (effort) {
      args.push('--reasoning-effort', effort);
    }
    if (ctx.permissionMode === 'read-only') {
      args.push('--chat-mode', 'ask');
    }
    if (ctx.sessionId) {
      args.push('--restore-chat-history');
    }
    args.push('--message', ctx.prompt);
    return {
      command: this.command,
      args,
    };
  },
  parseStdoutLine(line) {
    const clean = stripAnsi(line).trim();
    if (!clean) return [];
    const out: ParsedProviderEvent[] = [];

    const modelMatch = /^(?:Main\s+)?Model:\s+([^\s(]+)/i.exec(clean);
    if (modelMatch && isValidObservedModelId(modelMatch[1])) {
      out.push({ type: 'meta', model: modelMatch[1].trim() });
    }

    if (/\bTokens:/i.test(clean)) {
      const sentMatch = /([0-9]+(?:\.[0-9]+)?\s*[kKmM]?)\s+sent\b/i.exec(clean);
      const cacheReadMatch = /([0-9]+(?:\.[0-9]+)?\s*[kKmM]?)\s+cache\s+read\b/i.exec(clean);
      const receivedMatch = /([0-9]+(?:\.[0-9]+)?\s*[kKmM]?)\s+received\b/i.exec(clean);
      const inputTokens = sentMatch ? parseScaledTokenCount(sentMatch[1]) : 0;
      const cacheReadTokens = cacheReadMatch ? parseScaledTokenCount(cacheReadMatch[1]) : 0;
      const outputTokens = receivedMatch ? parseScaledTokenCount(receivedMatch[1]) : 0;
      const totalTokens = inputTokens + cacheReadTokens + outputTokens;

      const costMatch = /\bCost:\s*\$([0-9]+(?:\.[0-9]+)?)\s+message\b/i.exec(clean);
      const rawCost = costMatch ? toNonNegFinite(costMatch[1]) : 0;
      const costUsd = rawCost > 0 ? rawCost : undefined;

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

    return out;
  },
  finalizeOutput(stdoutAll) {
    const clean = stripAnsi(stdoutAll).trim();
    return {
      finalText: clean,
      sessionId: 'chat-history',
    };
  },
};
