export {
  DEFAULT_REASONING_EFFORTS_BY_PROVIDER,
  formatModelWithOptions,
  getEffectiveDefaultFastMode,
  getEffectiveDefaultReasoningEffort,
  getReasoningEffortOptionsForModel,
  lookupModelCapability,
  parseEffortFromModelName,
  providerSupportsFastMode,
  providerSupportsReasoningEffort,
  sanitizeReasoningEffort,
} from '../../shared/model-options.js';
export {
  DSH_STORED_CREDENTIALS_OVERLAY_ENTRIES,
  buildDshSiblingCatalogOverlay,
  checkDshModelCatalogReadiness,
  checkDshProfileCatalogPlugins,
  checkDshProfileCredentialReadiness,
  checkDshProfileProviderPlugin,
  detectAgyModels,
  detectAiderModels,
  detectClaudeModels,
  detectCodexModels,
  detectCustomLocalModels,
  detectGeminiModels,
  detectGooseModels,
  detectHermesModels,
  detectOpenCodeModels,
  detectPiModels,
  detectQwenModels,
  formatDshQualifiedModel,
  getDshAccountSignInHint,
  getDshCredentialsPermissionsHint,
  getDshHome,
  getDshMissingCredentialHint,
  getDshNoAdapterHint,
  getDshUnknownModelHint,
  inferAgyModelCapabilities,
  isBuiltinDshModelProvider,
  isValidDshProfileName,
  listDshModels,
  parseClaudeHelpModelAliases,
  parseDshQualifiedModel,
  parseModelsFromCliOutput,
  parsePiListModelsOutput,
  type DshCredentialReadinessOptions,
  type DshCredentialReadinessResult,
  type DshModelCatalogReadiness,
  type DshPatchOverlayEntry,
  type LocalModelsDetection,
} from '../models.js';
export type { DshProfileProviderCheck } from '../types.js';
export {
  buildSpawnCommand,
  expandTemplateArgs,
  isValidObservedModelId,
  quoteWinCmdArg,
  resolveExecutable,
  summarizeToolCall,
  toNonNegFinite,
  type CliProviderAdapter,
  type ParsedProviderEvent,
  type ProviderAbortContext,
  type ProviderAbortResult,
  type ProviderRunContext,
} from './shared.js';
export { dshAdapter } from './dsh.js';
export { claudeAdapter } from './claude.js';
export { codexAdapter } from './codex.js';
export { geminiAdapter } from './gemini.js';
export { agyAdapter } from './agy.js';
export { piAdapter } from './pi.js';
export { hermesAdapter } from './hermes.js';
export { opencodeAdapter } from './opencode.js';
export { qwenAdapter } from './qwen.js';
export { gooseAdapter } from './goose.js';
export { aiderAdapter } from './aider.js';
export { createCustomAdapter } from './custom.js';
export {
  BUILTIN_ADAPTERS,
  applyBuiltinOverride,
  discoverProviderModels,
  getBuiltinAdapter,
  getProviderConfigSnapshot,
  getProviderModels,
  listProviders,
  loadCustomProviders,
  recordObservedProviderDefault,
  resolveDefaultProvider,
  resolveProviderAdapter,
  saveProviderConfigPatch,
  testProviderConnection,
  type ProviderConfigSnapshotOptions,
  type ProviderModelsResult,
  type SaveProviderConfigPatch,
} from './config.js';
export {
  BUILTIN_MODEL_PRICING,
  calcMemberCost,
  calcModelCost,
  collectUnpricedModels,
  convertCurrency,
  convertRateForDisplay,
  normalizeModelPricingCandidates,
  resolveModelPricing,
  type CostCalculation,
  type CostDisplayOptions,
  type CostSource,
  type ResolvedModelPricing,
} from '../../shared/pricing.js';
export {
  loadPricingCatalog,
  parseLiteLlmPricingCatalog,
  parseOpenRouterPricingCatalog,
  pickRelevantCatalogPricing,
  syncPricingCatalog,
  type LoadedPricingCatalog,
} from '../pricing-catalog.js';
export { buildTakeoverCommand } from '../../shared/takeover.js';
export { extractMentions } from '../mentions.js';
export {
  enrichDshFailureReason,
  isRateLimitOrQuotaError,
  pickRoutedTarget,
} from '../runner-routing.js';
export {
  buildAugmentedEnv,
  hydrateWorktree,
  isHostInternalEnvKey,
  loadWorktreeHooksConfig,
  snapshotWorktreeChanges,
  type SnapshotWorktreeResult,
} from '../worktree.js';
export { buildWorkerPrBody } from '../runner-merge.js';
