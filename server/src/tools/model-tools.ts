import { resolve } from 'node:path';
import { z } from 'zod';
import { readHostTelemetry } from '../host/index.js';
import {
  discoverProviderModels,
  getProviderConfigSnapshot,
  getProviderModels,
} from '../providers/index.js';
import { getTemplatesSnapshot } from '../templates.js';
import {
  DEFAULT_STALL_TIMEOUT_SECONDS,
  DEFAULT_TURN_TIMEOUT_SECONDS,
  MAX_STALL_TIMEOUT_SECONDS,
  MAX_TURN_TIMEOUT_SECONDS,
  type BoardMessage,
  type SwarmSnapshot,
} from '../types.js';
import {
  APP_RESOURCE_URI,
  ArenaContestantSchema,
  CustomCommandSchema,
  DESTRUCTIVE_ANNOTATIONS,
  PermissionModeSchema,
  READ_ONLY_ANNOTATIONS,
  RoutingPolicySchema,
  ScopeModeSchema,
  TaskRoutingCategorySchema,
  WRITE_EXTERNAL_ANNOTATIONS,
  WRITE_LOCAL_ANNOTATIONS,
  WorkspaceModeSchema,
  buildBoardSnapshot,
  formatSwarmSummary,
  guardNestedTool,
  redactMemberForModel,
  redactProviderForModel,
  redactSwarmForModel,
  safeTool,
  textResult,
  toCustomProviderConfig,
  toRoutingPolicy,
  type ToolContext,
} from './common.js';

const WAIT_TOTAL_BYTE_BUDGET = 12288;
const WAIT_COMPACT_TEXT_LEN = 300;

function formatWaitMessages(messages: BoardMessage[]): {
  compactMode: boolean;
  messages: Array<BoardMessage & { truncated?: boolean; textLen?: number }>;
} {
  let totalBytes = 0;
  for (const m of messages) {
    if (typeof m.text === 'string') {
      totalBytes += Buffer.byteLength(m.text, 'utf8');
    }
  }
  if (totalBytes <= WAIT_TOTAL_BYTE_BUDGET) {
    return { compactMode: false, messages };
  }
  return {
    compactMode: true,
    messages: messages.map((m) => {
      if (typeof m.text !== 'string' || m.text.length <= WAIT_COMPACT_TEXT_LEN) {
        return m;
      }
      return {
        ...m,
        text: `${m.text.slice(0, WAIT_COMPACT_TEXT_LEN)}...`,
        truncated: true,
        textLen: m.text.length,
      };
    }),
  };
}

export function registerModelTools(ctx: ToolContext): void {
  const { server, store, runtime, dataDir, brainDir } = ctx;

  // 1. ext_swarm_create
  server.registerTool(
    'ext_swarm_create',
    {
      title: 'Create External Swarm',
      description:
        'Create a new AGY Ext Swarm anchored to a workspace directory (auto-detects git repository for worktree isolation and auto-selects an available CLI provider if default_provider is omitted).',
      annotations: WRITE_LOCAL_ANNOTATIONS,
      inputSchema: {
        title: z.string().min(1).describe('Short descriptive title for the swarm.'),
        repo_root: z.string().min(1).describe('Absolute path to the workspace/repository root.'),
        max_concurrency: z
          .number()
          .int()
          .min(1)
          .max(16)
          .optional()
          .describe('Maximum concurrent running CLI worker processes (default 4).'),
        max_hops: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Circuit breaker for autonomous worker-to-worker @mention hops (default 12).'),
        profile: z
          .string()
          .optional()
          .describe('dsh profile name when using dsh workers (default "headless"; never pass "desktop").'),
        default_provider: z
          .string()
          .optional()
          .describe(
            'Default CLI provider ID ("dsh", "claude", "codex", "gemini", "agy", "pi", "hermes", "opencode", "qwen-code", "goose", "aider", or custom ID). Auto-detected if omitted.',
          ),
        active_providers: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Optional multi-select CLI working pool for this swarm (e.g. ["dsh", "claude", "codex"]); workers rotate across this pool when provider is omitted.',
          ),
        routing_policy: RoutingPolicySchema.optional().describe(
          'Optional role routing (writer_providers, reader_providers) and auto_failover policy.',
        ),
        max_cost_usd: z
          .number()
          .min(0)
          .max(10000)
          .optional()
          .describe(
            'Optional soft/hard worker budget cap in USD (0 or omitted = unlimited). Pauses queued turns once estimated worker cost reaches cap.',
          ),
        turn_timeout_seconds: z.number().int().min(0).max(MAX_TURN_TIMEOUT_SECONDS).optional(),
        stall_timeout_seconds: z.number().int().min(0).max(MAX_STALL_TIMEOUT_SECONDS).optional(),
        coordinator_conversation_id: z
          .string()
          .optional()
          .describe(
            'Optional Antigravity conversation ID for main-model Token/Cache telemetry (auto-detected if omitted).',
          ),
      },
    },
    guardNestedTool('ext_swarm_create', async (args) => {
      const state = await runtime.createSwarm({
        title: args.title,
        repoRoot: args.repo_root,
        maxConcurrency: args.max_concurrency,
        maxHops: args.max_hops,
        turnTimeoutSeconds: args.turn_timeout_seconds,
        stallTimeoutSeconds: args.stall_timeout_seconds,
        profile: args.profile,
        defaultProvider: args.default_provider,
        activeProviders: args.active_providers,
        routingPolicy: toRoutingPolicy(args.routing_policy),
        maxCostUsd: args.max_cost_usd,
        coordinatorConversationId: args.coordinator_conversation_id,
      });
      return textResult({
        ok: true,
        swarm: state,
        asyncWaitCommand: runtime.buildAsyncWaitCommand(state.id, {
          since: state.headSeq,
          until: 'all_idle',
        }),
      });
    }),
  );

  // 2. ext_swarm_providers
  server.registerTool(
    'ext_swarm_providers',
    {
      title: 'List CLI Providers',
      description:
        'List built-in (dsh, claude, codex, gemini, agy, pi, hermes, opencode, qwen-code, goose, aider) and custom CLI providers with enabled status, binary availability, configured models, active multi-CLI pool, routing policy, and effective defaultProvider.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        repo_root: z
          .string()
          .optional()
          .describe('Optional workspace root to also inspect <repo>/.agy-ext-swarm/providers.json.'),
        profile: z.string().optional().describe('Optional dsh profile override.'),
      },
    },
    async ({ repo_root, profile }) => {
      const resolvedRepo = repo_root ? resolve(repo_root) : undefined;
      const snap = getProviderConfigSnapshot(dataDir, resolvedRepo, profile || undefined, true);
      const cooldowns = runtime.getActiveCooldowns();
      return textResult({
        defaultProvider: snap.effectiveDefaultProvider,
        configuredDefaultProvider: snap.configuredDefaultProvider,
        activePool: snap.activePool,
        routingPolicy: snap.routingPolicy,
        defaultTurnTimeoutSeconds:
          snap.defaultTurnTimeoutSeconds ?? DEFAULT_TURN_TIMEOUT_SECONDS,
        defaultStallTimeoutSeconds:
          snap.defaultStallTimeoutSeconds ?? DEFAULT_STALL_TIMEOUT_SECONDS,
        globalConfigPath: snap.globalConfigPath,
        globalConfigExists: snap.globalConfigExists,
        needsOnboarding: !store.getUiPrefs().onboardingCompleted && !snap.globalConfigExists,
        repoConfigPath: snap.repoConfigPath,
        repoConfigExists: snap.repoConfigExists,
        ...(Object.keys(cooldowns).length > 0 ? { cooldowns } : {}),
        providers: snap.providers.map(redactProviderForModel),
      });
    },
  );

  // 3. ext_swarm_models
  server.registerTool(
    'ext_swarm_models',
    {
      title: 'List Provider Models',
      description:
        'List available models for a CLI provider (merges configured models with local detection / cordis.patch.yml, falling back to runtime CLI discovery such as `agy models` when empty).',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        provider: z
          .string()
          .optional()
          .describe('CLI provider ID (defaults to auto-detected provider).'),
        profile: z.string().optional().describe('Optional dsh profile override.'),
        repo_root: z.string().optional().describe('Optional workspace root for repo providers.json.'),
      },
    },
    async ({ provider, profile, repo_root }) => {
      const resolvedRepo = repo_root ? resolve(repo_root) : undefined;
      const cleanProfile = profile || undefined;
      let res = getProviderModels(provider, dataDir, resolvedRepo, cleanProfile);
      if (
        res.available &&
        res.configuredModels.length === 0 &&
        (!res.detectedModels || res.detectedModels.length === 0)
      ) {
        const snap = getProviderConfigSnapshot(dataDir, resolvedRepo, cleanProfile, true);
        const desc = snap.providers.find((p) => p.id === res.provider);
        // Repository custom providers can supply executable arguments. Only probe a
        // custom provider through its trusted global configuration.
        const probeRepo = desc?.kind === 'custom' ? undefined : resolvedRepo;
        const probeDesc = probeRepo === resolvedRepo
          ? desc
          : getProviderConfigSnapshot(dataDir, undefined, cleanProfile, true).providers.find(
              (p) => p.id === res.provider && p.command === desc?.command,
            );
        if (
          probeDesc?.available &&
          (res.provider === 'agy' ||
            res.provider === 'opencode' ||
            res.provider === 'pi' ||
            Boolean(probeDesc.listModelsArgs?.length))
        ) {
          const disc = await discoverProviderModels(
            res.provider,
            dataDir,
            probeRepo,
            cleanProfile,
          );
          if (disc.ok && disc.models.length > 0) {
            res = getProviderModels(res.provider, dataDir, resolvedRepo, cleanProfile);
          }
        }
      }
      return textResult(res);
    },
  );

  // 4. ext_swarm_add
  server.registerTool(
    'ext_swarm_add',
    {
      title: 'Add Swarm Worker(s)',
      description:
        'Spawn one headless CLI worker (or a sharded pool <name>-1..<name>-k via tasks) using dsh, claude, codex, gemini, agy, pi, hermes, opencode, qwen-code, goose, aider, or custom_command with git worktree isolation and allowed_files whitelist.',
      annotations: WRITE_EXTERNAL_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        name: z
          .string()
          .min(1)
          .describe('Lowercase worker name (e.g. "parser", "verifier"). Reserved: all, coordinator.'),
        brief: z.string().min(1).describe('Self-contained task brief posted publicly to the board.'),
        tasks: z
          .array(z.string().min(1))
          .optional()
          .describe('Optional per-worker slice targets; spawns <name>-1 through <name>-N.'),
        provider: z
          .string()
          .optional()
          .describe(
            'Single CLI provider ID: "dsh", "claude", "codex", "gemini", "agy", "pi", "hermes", "opencode", "qwen-code", "goose", "aider", "custom", or a custom ID from providers.json.',
          ),
        providers: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Optional multi-select CLI providers: when passed with `tasks`, shards distribute round-robin across CLIs; when passed without `tasks`, launches one worker per selected CLI.',
          ),
        models_by_provider: z
          .record(z.string())
          .optional()
          .describe(
            'Optional per-provider model map (providerId -> modelId) used with multi-select `providers` or pool routing.',
          ),
        custom_command: CustomCommandSchema.describe(
          'Inline custom CLI configuration when spawning any third-party CLI command.',
        ),
        model: z
          .string()
          .optional()
          .describe('Model ID for this worker (omit to use provider default).'),
        reasoning_effort: z
          .string()
          .optional()
          .describe(
            'Optional thinking/reasoning effort level (e.g. "low", "medium", "high", "xhigh", "max", "ultra") for CLIs that support it (codex, claude, dsh, agy, pi, hermes, opencode, aider, custom).',
          ),
        fast_mode: z
          .boolean()
          .optional()
          .describe(
            'Optional fast inference mode override (true = fast/priority tier, false = standard/default tier) for CLIs that support it (codex, claude, custom).',
          ),
        permission_mode: PermissionModeSchema.optional().describe(
          'Sandbox permission preset (default "workspace-write").',
        ),
        workspace: WorkspaceModeSchema.optional().describe(
          'Workspace isolation mode (default "worktree" for writers in git repos).',
        ),
        role: z
          .string()
          .optional()
          .describe('Role label such as "worker", "verifier", or "researcher".'),
        task_type: TaskRoutingCategorySchema.optional().describe(
          'Optional task-scene category ("complex", "coding", "frontend", "review", "research", "batch") for automatic model routing.',
        ),
        allowed_files: z
          .array(z.string().min(1))
          .optional()
          .describe('Optional relative file/directory whitelist mechanically checked after each turn.'),
        scope_mode: ScopeModeSchema.optional().describe(
          'Behavior when edits touch paths outside allowed_files: "enforce" (default; triggers auto-retry and blocks merge) or "warn" (posts warning for coordinator/reviewer without blocking).',
        ),
        verify_commands: z
          .array(z.string().min(1))
          .optional()
          .describe('Optional verification commands the worker must run before reporting [done].'),
        auto_verify: z
          .boolean()
          .optional()
          .describe(
            'Deterministically run verify_commands in worker cwd after each completed turn and post results to the board (default false).',
          ),
        verify_timeout_seconds: z
          .number()
          .int()
          .min(10)
          .max(1800)
          .optional()
          .describe('Per-command timeout in seconds when auto_verify runs verify_commands (10-1800, default 300).'),
        max_verify_retries: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe(
            'Optional self-heal retry count (0-5, default 0). When >0, failed auto_verify or out-of-scope edits automatically resume the worker session to fix before waking coordinator.',
          ),
        depends_on: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Optional upstream worker names that must finish (status=waiting, turns>=1) before this worker unlocks and starts.',
          ),
        arena_group: z.string().optional().describe('Optional arena comparison group label.'),
        turn_timeout_seconds: z.number().int().min(0).max(MAX_TURN_TIMEOUT_SECONDS).optional(),
        stall_timeout_seconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_STALL_TIMEOUT_SECONDS)
          .optional()
          .describe('Optional per-worker stall timeout override in seconds (0 disables; defaults to swarm/provider default).'),
      },
    },
    guardNestedTool('ext_swarm_add', async (args) => {
      const res = await runtime.addWorker({
        swarmId: args.swarm_id,
        name: args.name,
        brief: args.brief,
        tasks: args.tasks,
        provider: args.provider,
        providers: args.providers,
        modelsByProvider: args.models_by_provider,
        customCommand: toCustomProviderConfig(args.custom_command),
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        fastMode: args.fast_mode,
        permissionMode: args.permission_mode,
        workspace: args.workspace,
        role: args.role,
        taskType: args.task_type,
        allowedFiles: args.allowed_files,
        scopeMode: args.scope_mode,
        verifyCommands: args.verify_commands,
        autoVerify: args.auto_verify,
        verifyTimeoutSeconds: args.verify_timeout_seconds,
        maxVerifyRetries: args.max_verify_retries,
        dependsOn: args.depends_on,
        arenaGroup: args.arena_group,
        turnTimeoutSeconds: args.turn_timeout_seconds,
        stallTimeoutSeconds: args.stall_timeout_seconds,
      });
      const currentSwarm = store.getSwarm(res.swarmId);
      return textResult({
        ok: true,
        ...res,
        added: res.added.map(redactMemberForModel),
        asyncWaitCommand: runtime.buildAsyncWaitCommand(res.swarmId, {
          since: currentSwarm.headSeq,
          until: 'all_idle',
        }),
      });
    }),
  );

  // 5. ext_swarm_post
  server.registerTool(
    'ext_swarm_post',
    {
      title: 'Post to Swarm Board',
      description:
        'Post a message as coordinator to the shared board. Mentioning @worker wakes waiting/failed workers (or defers busy ones) and returns delivery status (woken/deferred/skipped).',
      annotations: WRITE_EXTERNAL_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        text: z.string().min(1).describe('Message text; include @name or @all to wake workers.'),
      },
    },
    guardNestedTool('ext_swarm_post', ({ swarm_id, text }) => {
      const { message, delivery } = runtime.postAsCoordinatorWithDelivery(swarm_id, text);
      return textResult({
        ok: true,
        message,
        delivery,
        asyncWaitCommand: runtime.buildAsyncWaitCommand(swarm_id, {
          since: message.seq,
          until: 'all_idle',
        }),
      });
    }),
  );

  // 6. ext_swarm_read
  server.registerTool(
    'ext_swarm_read',
    {
      title: 'Read Swarm Board',
      description: 'Read board messages after sequence number `since` (optionally filtered by `agent`).',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        since: z.number().int().min(0).optional().describe('Return messages with seq > since (default 0).'),
        limit: z.number().int().min(1).max(500).optional().describe('Maximum messages to return (default 100).'),
        agent: z
          .string()
          .optional()
          .describe('Optional sender filter (e.g. a worker name, "coordinator", or "system") to return only posts from that agent.'),
      },
    },
    safeTool(({ swarm_id, since, limit, agent }) => {
      const swarm = store.getSwarm(swarm_id);
      store.drainInbox(swarm.id);
      const maxReturn = limit ?? 100;
      const agentFilter = agent?.trim().toLowerCase();
      const messages = agentFilter
        ? store
            .readBoard(swarm.id, since ?? 0, 0)
            .filter((m) => m.agent.toLowerCase() === agentFilter)
            .slice(-maxReturn)
        : store.readBoard(swarm.id, since ?? 0, maxReturn);
      return textResult({
        swarmId: swarm.id,
        headSeq: swarm.headSeq,
        messages,
      });
    }),
  );

  // 7. ext_swarm_status
  server.registerTool(
    'ext_swarm_status',
    {
      title: 'Swarm Status',
      description:
        'Inspect all workers (provider, status, model, activity, sessionId, token usage, worktree branch, hostTelemetry including native subagents, and optional diff/out-of-scope check).',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        include_diff: z
          .boolean()
          .optional()
          .describe('Include git diff stats and allowed_files violation check for worktrees.'),
      },
    },
    safeTool(async ({ swarm_id, include_diff }) => {
      const res = await runtime.getStatus(swarm_id, include_diff ?? false);
      const hostTelemetry = await readHostTelemetry(
        brainDir,
        res.swarm,
        store.getUiPrefs().observedConversationId,
      );
      const hasActiveWorkers = Object.values(res.swarm.members).some(
        (m) => m.status === 'working' || m.status === 'queued',
      );
      const asyncWaitCommand = hasActiveWorkers
        ? runtime.buildAsyncWaitCommand(res.swarm.id, {
            since: res.swarm.headSeq,
            until: 'all_idle',
          })
        : undefined;
      return textResult({
        ...res,
        swarm: redactSwarmForModel(res.swarm),
        hostTelemetry,
        ...(asyncWaitCommand ? { asyncWaitCommand } : {}),
      });
    }),
  );

  // 8. ext_swarm_wait
  server.registerTool(
    'ext_swarm_wait',
    {
      title: 'Wait on Swarm',
      description:
        'Wait up to 90s for a board post, @coordinator mention, worker completion, or all workers becoming idle. For multi-minute tasks, run the returned `asyncWaitCommand` (`ext-board wait`) as a background command for zero-polling reactive wakeup.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        since: z.number().int().min(0).optional().describe('Board sequence cursor to watch after.'),
        timeout_seconds: z
          .number()
          .min(1)
          .max(90)
          .optional()
          .describe('Maximum seconds to wait (1-90, default 45; use 90 for long-running tasks).'),
        until: z
          .enum(['any_post', 'mentions_coordinator', 'all_idle', 'worker_done'])
          .optional()
          .describe('Wake condition (default "any_post").'),
        worker_name: z.string().optional().describe('Worker name when until="worker_done".'),
      },
    },
    safeTool(async ({ swarm_id, since, timeout_seconds, until, worker_name }) => {
      const res = await runtime.waitForCondition({
        swarmId: swarm_id,
        since,
        timeoutSeconds: timeout_seconds,
        until,
        workerName: worker_name,
      });
      const asyncWaitCommand = res.timedOut
        ? runtime.buildAsyncWaitCommand(res.swarm?.id ?? swarm_id, {
            since: res.swarm?.headSeq ?? since ?? 0,
            until: until ?? 'all_idle',
            workerName: worker_name,
          })
        : undefined;
      const formatted = formatWaitMessages(res.messages);
      return textResult({
        ...res,
        messages: formatted.messages,
        ...(formatted.compactMode ? { compactMode: true } : {}),
        swarm: res.swarm ? redactSwarmForModel(res.swarm) : null,
        ...(asyncWaitCommand ? { asyncWaitCommand } : {}),
      });
    }),
  );

  // 9. ext_swarm_kill
  server.registerTool(
    'ext_swarm_kill',
    {
      title: 'Kill Swarm Worker(s)',
      description:
        'Terminate one worker, a sharded group, or "all", optionally deleting temporary git worktrees and branches.',
      annotations: DESTRUCTIVE_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        name: z.string().min(1).describe('Worker name, group prefix, or "all".'),
        remove_worktree: z
          .boolean()
          .optional()
          .describe('Also remove worker git worktree directory and branch (default false).'),
      },
    },
    guardNestedTool('ext_swarm_kill', async ({ swarm_id, name, remove_worktree }) => {
      const res = await runtime.killWorker(swarm_id, name, remove_worktree ?? false);
      return textResult({ ok: true, ...res });
    }),
  );

  // 10. ext_swarm_update_worker
  server.registerTool(
    'ext_swarm_update_worker',
    {
      title: 'Switch Worker Provider / Model or Retry',
      description:
        'Update provider/model or retry a waiting/failed worker in place while keeping its existing git worktree and branch intact.',
      annotations: WRITE_EXTERNAL_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        name: z.string().min(1).describe('Existing waiting/failed worker name.'),
        provider: z
          .string()
          .optional()
          .describe('New CLI provider ID (clears old CLI sessionId when switching CLIs).'),
        custom_command: CustomCommandSchema.describe(
          'Inline custom CLI config if switching to provider="custom".',
        ),
        stall_timeout_seconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_STALL_TIMEOUT_SECONDS)
          .nullable()
          .optional()
          .describe('Optional per-worker stall timeout override in seconds (0 disables, null clears override).'),
        model: z.string().optional().describe('New model ID to use on this worker.'),
        reasoning_effort: z
          .string()
          .nullable()
          .optional()
          .describe(
            'New reasoning effort level ("low", "medium", "high", "xhigh", "max", "ultra"), or null / "default" to clear override.',
          ),
        fast_mode: z
          .boolean()
          .nullable()
          .optional()
          .describe('Override fast mode (true/false), or null to inherit provider/CLI default.'),
        reset_session: z
          .boolean()
          .optional()
          .describe('Clear stored CLI sessionId/threadId so the next turn starts a fresh conversation while keeping the worktree.'),
        prompt: z.string().optional().describe('Optional follow-up instruction posted to wake the worker.'),
        retry: z
          .boolean()
          .optional()
          .describe(
            'Wake worker immediately (auto-enabled when prompt is provided; set true to retry without a custom prompt).',
          ),
      },
    },
    guardNestedTool('ext_swarm_update_worker', async (args) => {
      const res = await runtime.updateAndRetryWorker({
        swarmId: args.swarm_id,
        name: args.name,
        provider: args.provider,
        customCommand: toCustomProviderConfig(args.custom_command),
        stallTimeoutSeconds: args.stall_timeout_seconds,
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        fastMode: args.fast_mode,
        resetSession: args.reset_session,
        prompt: args.prompt,
        retry: args.retry,
      });
      const asyncWaitCommand = res.queued
        ? runtime.buildAsyncWaitCommand(res.swarmId, {
            since: store.getSwarm(res.swarmId).headSeq,
            until: 'all_idle',
          })
        : undefined;
      return textResult({
        ok: true,
        ...res,
        member: redactMemberForModel(res.member),
        ...(asyncWaitCommand ? { asyncWaitCommand } : {}),
      });
    }),
  );

  // 11. ext_swarm_delete
  server.registerTool(
    'ext_swarm_delete',
    {
      title: 'Delete Swarm',
      description:
        'Terminate any remaining processes, clean up worktrees/branches, and delete a historical swarm record.',
      annotations: DESTRUCTIVE_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        remove_worktrees: z
          .boolean()
          .optional()
          .describe('Remove worker git worktrees and branches (default true).'),
      },
    },
    guardNestedTool('ext_swarm_delete', async ({ swarm_id, remove_worktrees }) => {
      const res = await runtime.deleteSwarm(swarm_id, remove_worktrees ?? true);
      return textResult({ ok: true, ...res });
    }),
  );

  // 12. ext_swarm_export
  server.registerTool(
    'ext_swarm_export',
    {
      title: 'Export Swarm Markdown Report',
      description:
        'Generate a Markdown post-mortem / battle report covering workers, token/cache telemetry, optional cost estimates, diffs, and the full board transcript.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
      },
    },
    safeTool(async ({ swarm_id }) => {
      const swarm = store.getSwarm(swarm_id);
      const hostTelemetry = await readHostTelemetry(
        brainDir,
        swarm,
        store.getUiPrefs().observedConversationId,
      );
      const cfg = getProviderConfigSnapshot(dataDir, swarm.repoRoot, swarm.profile);
      const res = await runtime.exportSwarmMarkdown(swarm.id, hostTelemetry, cfg.pricing, {
        displayCurrency: cfg.displayCurrency,
        usdToCnyRate: cfg.usdToCnyRate,
      });
      return textResult({ ok: true, ...res });
    }),
  );

  // 13. ext_swarm_merge
  server.registerTool(
    'ext_swarm_merge',
    {
      title: 'Preview, Merge, or Create PR for Worker Worktree',
      description:
        'Run zero-side-effect conflict detection (action="preview") using git merge-tree, safely apply a worker worktree branch into target branch (action="apply", modes: squash/cherry-pick/merge), or push and open a GitHub PR via gh (action="pr").',
      annotations: DESTRUCTIVE_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        worker: z.string().min(1).describe('Name of the worktree worker to preview, merge, or create PR for.'),
        action: z
          .enum(['preview', 'apply', 'pr'])
          .optional()
          .describe('preview checks conflicts without modifying working tree (default); apply performs local merge; pr pushes branch and runs gh pr create.'),
        mode: z
          .enum(['squash', 'cherry-pick', 'merge'])
          .optional()
          .describe('Merge strategy when action="apply" (default "squash").'),
        target_branch: z
          .string()
          .optional()
          .describe('Target/base branch name (defaults to currently checked out branch).'),
        commit_message: z.string().optional().describe('Optional custom commit message for squash/merge.'),
        remove_worktree: z
          .boolean()
          .optional()
          .describe('Whether to remove worker worktree and branch after a successful merge (default false).'),
        pr_title: z.string().optional().describe('Optional PR title when action="pr".'),
        pr_body: z.string().optional().describe('Optional PR body when action="pr" (defaults to worker & cross-review summary).'),
        draft: z.boolean().optional().describe('Open PR as draft when action="pr" (default false).'),
        remote: z.string().optional().describe('Git remote to push to when action="pr" (default "origin").'),
      },
    },
    guardNestedTool('ext_swarm_merge', async ({ swarm_id, worker, action, mode, target_branch, commit_message, remove_worktree, pr_title, pr_body, draft, remote }) => {
      const act = action || 'preview';
      if (act === 'preview') {
        const preview = await runtime.previewWorkerMerge({
          swarmId: swarm_id,
          workerName: worker,
          targetBranch: target_branch,
        });
        return textResult({ ok: true, preview });
      }
      if (act === 'pr') {
        const prResult = await runtime.createWorkerPullRequest({
          swarmId: swarm_id,
          workerName: worker,
          baseBranch: target_branch,
          title: pr_title,
          body: pr_body,
          draft,
          remote,
        });
        return textResult({ ok: prResult.created, ...prResult }, !prResult.created);
      }
      const result = await runtime.mergeWorker({
        swarmId: swarm_id,
        workerName: worker,
        targetBranch: target_branch,
        mode,
        commitMessage: commit_message,
        removeWorktreeAfter: remove_worktree,
      });
      return textResult({ ok: result.merged, ...result }, !result.merged);
    }),
  );

  // 14. ext_swarm_arena
  server.registerTool(
    'ext_swarm_arena',
    {
      title: 'Launch Multi-CLI Arena Competition',
      description:
        'Spawn 2+ CLI providers/models side by side in isolated git worktrees to tackle the exact same task cleanly for comparison.',
      annotations: WRITE_EXTERNAL_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        task: z.string().min(1).describe('Shared task specification assigned to every arena contestant.'),
        contestants: z
          .array(ArenaContestantSchema)
          .min(2)
          .describe('List of 2 or more provider/model configurations to race in parallel worktrees.'),
        base_name: z.string().optional().describe('Optional arena group prefix (e.g. "arena-auth").'),
        permission: PermissionModeSchema.optional().describe(
          'Default permission mode for contestants (default "workspace-write").',
        ),
      },
    },
    guardNestedTool('ext_swarm_arena', async ({ swarm_id, task, contestants, base_name, permission }) => {
      const res = await runtime.startArena({
        swarmId: swarm_id,
        task,
        contestants: contestants.map((c) => ({
          name: c.name,
          provider: c.provider,
          model: c.model,
          reasoningEffort: c.reasoning_effort,
          fastMode: c.fast_mode,
          permissionMode: c.permission,
          role: c.role,
        })),
        baseName: base_name,
        permissionMode: permission,
      });
      return textResult({
        ok: true,
        ...res,
        contestants: res.contestants.map(redactMemberForModel),
        asyncWaitCommand: runtime.buildAsyncWaitCommand(res.swarmId, {
          since: store.getSwarm(res.swarmId).headSeq,
          until: 'all_idle',
        }),
      });
    }),
  );

  // 15. ext_swarm_cross_review
  server.registerTool(
    'ext_swarm_cross_review',
    {
      title: 'Cross-Vendor Code Review',
      description:
        'Spawn a read-only reviewer using a different CLI provider (or specified reviewer_provider) to audit target_worker changes.',
      annotations: WRITE_EXTERNAL_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Target swarm ID (defaults to latest swarm).'),
        target_worker: z.string().min(1).describe('Worker whose output and worktree diff should be reviewed.'),
        reviewer_provider: z
          .string()
          .optional()
          .describe('Reviewer CLI provider ID (auto-selects another available provider if omitted).'),
        reviewer_model: z.string().optional().describe('Optional model ID for reviewer.'),
        reviewer_reasoning_effort: z
          .string()
          .optional()
          .describe('Optional reasoning effort level for reviewer.'),
        reviewer_fast_mode: z
          .boolean()
          .optional()
          .describe('Optional fast mode override for reviewer.'),
        reviewer_name: z.string().optional().describe('Optional worker name for the reviewer.'),
        rubric: z.string().optional().describe('Optional custom review checklist or focus areas.'),
      },
    },
    guardNestedTool('ext_swarm_cross_review', async ({ swarm_id, target_worker, reviewer_provider, reviewer_model, reviewer_reasoning_effort, reviewer_fast_mode, reviewer_name, rubric }) => {
      const res = await runtime.startCrossReview({
        swarmId: swarm_id,
        targetWorker: target_worker,
        reviewerProvider: reviewer_provider,
        reviewerModel: reviewer_model,
        reviewerReasoningEffort: reviewer_reasoning_effort,
        reviewerFastMode: reviewer_fast_mode,
        reviewerName: reviewer_name,
        rubric,
      });
      return textResult({
        ok: true,
        ...res,
        reviewer: redactMemberForModel(res.reviewer),
        asyncWaitCommand: runtime.buildAsyncWaitCommand(res.swarmId, {
          since: store.getSwarm(res.swarmId).headSeq,
          until: 'all_idle',
        }),
      });
    }),
  );

  // 16. ext_swarm_templates
  server.registerTool(
    'ext_swarm_templates',
    {
      title: 'List Swarm Team Templates',
      description:
        'List built-in and custom reusable swarm playbooks/templates (merged from global dataDir and repo .agy-ext-swarm/templates.json).',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Optional swarm ID to resolve repo_root.'),
        repo_root: z.string().optional().describe('Optional workspace root to inspect repo templates.'),
      },
    },
    safeTool(({ swarm_id, repo_root }) => {
      const swarm = store.tryGetSwarm(swarm_id);
      return textResult(getTemplatesSnapshot(dataDir, repo_root?.trim() || swarm?.repoRoot));
    }),
  );

  // 17. ext_swarm_apply_template
  server.registerTool(
    'ext_swarm_apply_template',
    {
      title: 'Apply Swarm Team Template',
      description:
        'Instantiate a multi-worker DAG team playbook (optionally creating a new swarm if swarm_id is omitted) with {{goal}} injection.',
      annotations: WRITE_EXTERNAL_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Existing swarm ID (omit + provide repo_root to create one).'),
        template_id: z.string().min(1).describe('Template ID (e.g. "feature-squad", "bug-hunt", "doc-and-test", "review-loop").'),
        goal: z.string().min(1).describe('Shared task goal injected into template worker briefs.'),
        repo_root: z.string().optional().describe('Workspace root when creating a new swarm.'),
        title: z.string().optional().describe('Optional swarm title when creating a new swarm.'),
        provider_overrides: z
          .record(z.string())
          .optional()
          .describe('Optional per-worker provider overrides (workerName -> providerId).'),
        model_overrides: z
          .record(z.string())
          .optional()
          .describe('Optional per-worker model overrides (workerName -> modelId).'),
        reasoning_effort_overrides: z
          .record(z.string().nullable())
          .optional()
          .describe('Optional per-worker reasoning effort overrides (workerName -> effort, or null to clear).'),
        fast_mode_overrides: z
          .record(z.boolean().nullable())
          .optional()
          .describe('Optional per-worker fast mode overrides (workerName -> boolean, or null to clear).'),
        allowed_files_overrides: z
          .record(z.array(z.string()))
          .optional()
          .describe('Optional per-worker allowed_files overrides (workerName -> path patterns/globs).'),
        verify_commands_overrides: z
          .record(z.array(z.string()))
          .optional()
          .describe('Optional per-worker verify_commands overrides (workerName -> shell commands).'),
      },
    },
    guardNestedTool('ext_swarm_apply_template', async ({ swarm_id, template_id, goal, repo_root, title, provider_overrides, model_overrides, reasoning_effort_overrides, fast_mode_overrides, allowed_files_overrides, verify_commands_overrides }) => {
      const res = await runtime.applyTemplate({
        swarmId: swarm_id,
        templateId: template_id,
        goal,
        repoRoot: repo_root,
        title,
        providerOverrides: provider_overrides,
        modelOverrides: model_overrides,
        reasoningEffortOverrides: reasoning_effort_overrides,
        fastModeOverrides: fast_mode_overrides,
        allowedFilesOverrides: allowed_files_overrides,
        verifyCommandsOverrides: verify_commands_overrides,
      });
      return textResult({
        ok: true,
        ...res,
        added: res.added.map(redactMemberForModel),
        asyncWaitCommand: runtime.buildAsyncWaitCommand(res.swarmId, {
          since: store.getSwarm(res.swarmId).headSeq,
          until: 'all_idle',
        }),
      });
    }),
  );

  // 18. ext_swarm_open_board (MCP App entrypoint)
  server.registerTool(
    'ext_swarm_open_board',
    {
      title: 'AGY Ext Swarm Board',
      description:
        'Open the live AGY Ext Swarm board, topology replay, workers, and token usage cockpit in the interactive MCP App view.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        swarm_id: z.string().optional().describe('Optional swarm ID to focus (defaults to latest swarm).'),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'AGY Ext Swarm' },
            { type: 'global', title: 'AGY Ext Swarm' },
          ],
        },
      },
    },
    async ({ swarm_id }) => {
      const snapshot = await buildBoardSnapshot(ctx, {
        swarmId: swarm_id,
        messageLimit: 200,
        includeDiff: false,
      });
      const safeSnapshot = {
        ...snapshot,
        swarm: snapshot.swarm ? redactSwarmForModel(snapshot.swarm) : null,
        providerConfig: snapshot.providerConfig
          ? {
              ...snapshot.providerConfig,
              providers: snapshot.providerConfig.providers.map((p) => redactProviderForModel(p)),
            }
          : undefined,
      };
      if (!snapshot.swarm) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'No AGY Ext Swarm has been created yet. Use ext_swarm_create to start one.',
            },
          ],
          structuredContent: safeSnapshot as Record<string, unknown>,
        };
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: formatSwarmSummary(snapshot as SwarmSnapshot),
          },
        ],
        structuredContent: safeSnapshot as unknown as Record<string, unknown>,
      };
    },
  );
}
