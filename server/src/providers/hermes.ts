import { execFile } from 'node:child_process';
import { sanitizeReasoningEffort } from '../../shared/model-options.js';
import { buildAugmentedEnv } from '../worktree.js';
import {
  buildSpawnCommand,
  isPlainRecord,
  isValidObservedModelId,
  resolveExecutable,
  safeParseJsonLine,
  stripAnsi,
  summarizeToolCall,
  toNonNegFinite,
  type CliProviderAdapter,
  type ParsedProviderEvent,
  type ProviderAbortContext,
  type ProviderAbortResult,
} from './shared.js';

function parseAttachPayload(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const direct = safeParseJsonLine(trimmed);
  if (direct) return direct;
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const parsed = safeParseJsonLine(lines[i].trim());
    if (parsed) return parsed;
  }
  return null;
}

function runHermesGatewayAttach(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string }> {
  const resolvedCmd = resolveExecutable(command) || command;
  const attachTimeoutSec = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
  const spawnCmd = buildSpawnCommand(resolvedCmd, [
    'gateway',
    'attach',
    '--json',
    '--timeout',
    attachTimeoutSec,
  ]);
  return new Promise((resolveAttach) => {
    execFile(
      spawnCmd.command,
      spawnCmd.args,
      {
        cwd,
        env,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024,
        ...(spawnCmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (err, stdout) => {
        resolveAttach({
          ok: !err,
          stdout: typeof stdout === 'string' ? stdout : String(stdout || ''),
        });
      },
    );
  });
}

async function sendHermesGatewayInterrupt(
  url: string,
  expectedProtocol: string,
  protocols: string[],
  sessionId: string,
  timeoutMs: number,
): Promise<ProviderAbortResult> {
  const WsCtor = globalThis.WebSocket;
  let ws: WebSocket | undefined;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();

  let settleOpen: ((err?: Error) => void) | undefined;
  const openPromise = new Promise<void>((resolve, reject) => {
    let done = false;
    settleOpen = (err?: Error) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve();
    };
  });

  const failAll = (err: Error) => {
    settleOpen?.(err);
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.reject(err);
    }
  };

  try {
    timer = setTimeout(() => {
      closed = true;
      failAll(new Error(`Hermes gateway RPC timed out after ${timeoutMs}ms`));
      try {
        ws?.close();
      } catch {
        // Ignore close failure on timeout
      }
    }, timeoutMs);
    timer.unref?.();

    ws = protocols.length > 0 ? new WsCtor(url, protocols) : new WsCtor(url);
    ws.addEventListener('open', () => settleOpen?.());
    ws.addEventListener('error', () => failAll(new Error('Hermes gateway WebSocket error')));
    ws.addEventListener('close', () => {
      closed = true;
      failAll(new Error('Hermes gateway WebSocket closed'));
    });
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string' || !event.data) return;
      const frame = safeParseJsonLine(event.data);
      if (!frame || typeof frame.id !== 'number') return;
      const entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      if ('error' in frame && isPlainRecord(frame.error)) {
        const errObj = frame.error;
        const dataObj = isPlainRecord(errObj.data) ? errObj.data : undefined;
        const reason = typeof dataObj?.reason === 'string' ? dataObj.reason : undefined;
        const message = typeof errObj.message === 'string' ? errObj.message : undefined;
        entry.reject(new Error(reason || message || 'request_failed'));
      } else {
        entry.resolve(isPlainRecord(frame.result) ? frame.result : {});
      }
    });

    await openPromise;
    if (expectedProtocol && ws.protocol && ws.protocol !== expectedProtocol) {
      return { confirmedStopped: false, detail: 'Hermes gateway subprotocol mismatch.' };
    }

    const rpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (closed || !ws || ws.readyState !== WsCtor.OPEN) {
        return Promise.reject(new Error('Hermes gateway WebSocket is not open'));
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          ws!.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        } catch (err) {
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };

    let targetSid = sessionId;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const snap = await rpc('session.resume', { session_id: targetSid, omit_messages: true });
      if (snap.running === false) {
        return {
          confirmedStopped: true,
          detail:
            attempt === 0
              ? 'Hermes gateway session already idle.'
              : 'Hermes gateway turn settled before interrupt.',
        };
      }
      if (typeof snap.stored_session_id === 'string' && snap.stored_session_id.trim()) {
        targetSid = snap.stored_session_id.trim();
      }
      const gen = snap.execution_generation;
      if (typeof gen !== 'number' || !Number.isFinite(gen)) {
        return {
          confirmedStopped: false,
          detail: 'Hermes gateway session missing execution_generation.',
        };
      }
      try {
        await rpc('session.interrupt', { session_id: targetSid, execution_generation: gen });
        return {
          confirmedStopped: true,
          detail: `Interrupted Hermes gateway session ${targetSid} (gen=${gen}).`,
        };
      } catch (err) {
        if (attempt === 0 && err instanceof Error && /stale_generation/i.test(err.message)) {
          continue;
        }
        throw err;
      }
    }
    return { confirmedStopped: false, detail: 'Hermes gateway interrupt failed: stale_generation.' };
  } catch (err) {
    return {
      confirmedStopped: false,
      detail: `Hermes gateway interrupt failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (timer) clearTimeout(timer);
    try {
      if (ws && (ws.readyState === WsCtor.CONNECTING || ws.readyState === WsCtor.OPEN)) {
        ws.close();
      }
    } catch {
      // Ignore close errors
    }
  }
}

// Hermes Agent CLI adapter
export const hermesAdapter: CliProviderAdapter = {
  id: 'hermes',
  displayName: 'Hermes Agent',
  kind: 'builtin',
  command: process.env.HERMES_BIN || 'hermes',
  supportsSessionResume: true,
  supportsStreamEvents: true,
  defaultModel: 'default',
  defaultStallTimeoutSeconds: 900,
  notes:
    'Uses `hermes chat --query-file - --oneshot --format stream-json` with `--in <cwd>`, `-m`, `--reasoning`, and `--yolo --accept-hooks` on session creation, `--resume <sessionId>` on resume, early stderr `Session:` capture, and Gateway `session.interrupt` on abort.',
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
  parseStderrLine(line) {
    const clean = stripAnsi(line).trim();
    if (!clean) return [];
    const m = /^(?:Session|session_id):\s*(\S+)\s*$/.exec(clean);
    if (!m?.[1]) return [];
    const sid = m[1].trim();
    if (!sid || /^(?:none|null|\(none\)|unknown)$/i.test(sid)) return [];
    return [{ type: 'session', sessionId: sid }];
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
        const rawInput = toNonNegFinite(t.input);
        const cacheReadTokens = toNonNegFinite(t.cache_read);
        const cacheWriteTokens = toNonNegFinite(t.cache_write);
        const outputTokens = toNonNegFinite(t.output);
        const parsedTotal = toNonNegFinite(t.total);

        // Disambiguate Hermes Gateway inclusive prompt_tokens (`input = uncached + cache_read + cache_write`,
        // where `total == input + output`) vs legacy in-process exclusive `input_tokens`
        // (`total == input + cache_read + cache_write + output`).
        const inclusiveTotal = rawInput + outputTokens;
        const exclusiveTotal = rawInput + cacheReadTokens + cacheWriteTokens + outputTokens;
        let inputIncludesCache = false;
        if (cacheReadTokens > 0 || cacheWriteTokens > 0) {
          if (parsedTotal > 0) {
            inputIncludesCache =
              rawInput >= cacheReadTokens &&
              Math.abs(parsedTotal - inclusiveTotal) <= Math.abs(parsedTotal - exclusiveTotal);
          } else {
            inputIncludesCache = rawInput >= cacheReadTokens + cacheWriteTokens;
          }
        }

        // Swarm TokenUsage contract: `inputTokens` is non-cache-read input (uncached + cache_write),
        // disjoint from `cacheReadTokens`.
        const inputTokens = inputIncludesCache
          ? Math.max(0, rawInput - cacheReadTokens)
          : rawInput + cacheWriteTokens;
        const totalTokens =
          parsedTotal > 0 ? parsedTotal : inputTokens + cacheReadTokens + outputTokens;

        const rawCost =
          typeof ev.cost_usd === 'number'
            ? ev.cost_usd
            : typeof ev.estimated_cost_usd === 'number'
              ? ev.estimated_cost_usd
              : Number.NaN;
        const costUsd = Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : undefined;

        if (totalTokens > 0 || costUsd !== undefined) {
          out.push({
            type: 'usage',
            inputTokens,
            cacheReadTokens,
            outputTokens,
            totalTokens,
            ...(costUsd !== undefined ? { costUsd } : {}),
            cumulative: true,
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
  async onAbortTurn(ctx: ProviderAbortContext): Promise<ProviderAbortResult> {
    const sessionId = ctx.sessionId?.trim();
    if (!sessionId) {
      return {
        confirmedStopped: false,
        detail: 'Hermes session_id unavailable before abort; background gateway turn may still be running.',
      };
    }
    if (typeof globalThis.WebSocket !== 'function') {
      return {
        confirmedStopped: false,
        detail: 'WebSocket client unavailable to interrupt Hermes gateway session.',
      };
    }

    const totalBudgetMs = Math.max(1500, ctx.timeoutMs ?? 8000);
    const deadline = Date.now() + totalBudgetMs;
    const attachTimeoutMs = Math.min(5000, Math.max(1000, Math.floor(totalBudgetMs * 0.6)));
    const attachRes = await runHermesGatewayAttach(
      this.command,
      ctx.cwd,
      buildAugmentedEnv(ctx.env),
      attachTimeoutMs,
    );
    const payload = parseAttachPayload(attachRes.stdout);
    if (payload?.state === 'absent') {
      return { confirmedStopped: true, detail: 'Hermes gateway is not running.' };
    }

    const url = typeof payload?.url === 'string' ? payload.url.trim() : '';
    const expectedProtocol =
      typeof payload?.protocol === 'string' ? payload.protocol.trim() : '';
    const protocols = Array.isArray(payload?.protocols)
      ? payload.protocols.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];

    if (!attachRes.ok || !url || !/^wss?:\/\//i.test(url) || protocols.length === 0) {
      return {
        confirmedStopped: false,
        detail: 'Could not attach to Hermes gateway to interrupt session.',
      };
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs < 500) {
      return {
        confirmedStopped: false,
        detail: 'Timed out before connecting to Hermes gateway.',
      };
    }
    return sendHermesGatewayInterrupt(url, expectedProtocol, protocols, sessionId, remainingMs);
  },
};
