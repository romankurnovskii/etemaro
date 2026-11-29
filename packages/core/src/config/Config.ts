/**
 * @file Config.ts
 * @description Single-source configuration loader, environment resolver, and runtime settings manager.
 *
 * @features
 * - Loads agent-config.json and resolves env variable references
 * - Validates schema using Zod
 * - Exposes singleton `config` object and config mutation helpers
 *
 */

import fs from 'node:fs'
import {
  AGENT_CONFIG_PATH,
  DEFAULT_AGENT_ID,
  DEFAULT_LLM_BASE_URL,
  MIN_SAFE_BINS_BELOW,
  setMinSafeBinsBelowOverride,
  TOKEN_MINTS,
} from '../shared/constants.js'
import { setDryRun } from '../shared/flags.js'
import type { AppConfig } from '../shared/types.js'
import { numericConfig, resolveEnvString, resolveField } from '../shared/utils.js'
import { isHelpOrInfoCommand, loadAndValidateConfig } from './ConfigValidator.js'
import { DEFAULT_AGENT_CONFIG } from './defaultAgentConfig.js'
import { formatConfigLoadError } from './formatConfigLoadError.js'
import type { ValidatedAgentConfig } from './schema.js'

export class ConfigLoadError extends Error {
  public configPath?: string
  public issues?: any[]

  constructor(message: string, options?: ErrorOptions & { configPath?: string; issues?: any[] }) {
    super(message, options)
    this.name = 'ConfigLoadError'
    if (options?.configPath) this.configPath = options.configPath
    if (options?.issues) this.issues = options.issues
  }
}

/**
 * Keep the strategy bin bounds coherent regardless of how the JSON was edited.
 *
 * `defaultBinsBelow` can drift outside `[minBinsBelow, maxBinsBelow]` after a
 * config override (the shipped default is 35..69, an agent may override to
 * 10..30 while keeping defaultBinsBelow: 35). Every consumer — the system
 * prompt, the tool description and the deploy validator — must see the same
 * clamped numbers.
 */
export function normalizeBinBounds(input: {
  minBinsBelow?: number | null
  maxBinsBelow?: number | null
  defaultBinsBelow?: number | null
}): { minBinsBelow: number; maxBinsBelow: number; defaultBinsBelow: number } {
  const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(Number(input.minBinsBelow ?? MIN_SAFE_BINS_BELOW)))
  const maxBinsBelow = Math.max(minBinsBelow, Math.round(Number(input.maxBinsBelow ?? minBinsBelow)))
  const defaultBinsBelow = Math.min(
    maxBinsBelow,
    Math.max(minBinsBelow, Math.round(Number(input.defaultBinsBelow ?? maxBinsBelow))),
  )
  return { minBinsBelow, maxBinsBelow, defaultBinsBelow }
}

function buildConfig(): AppConfig {
  let loaded: Partial<ValidatedAgentConfig> = {}
  try {
    loaded = loadAndValidateConfig()
  } catch (err: any) {
    if (isHelpOrInfoCommand()) {
      if (process.env.NODE_ENV !== 'test') {
        console.warn(`[config] Warning: using fallback defaults for info/init: ${err.message}`)
      }
    } else {
      const explicitConfig = process.env.AGENT_CONFIG_PATH?.trim() || process.env.AGENT_CONFIG_PATH?.trim()
      const resolvedConfigPath = err?.configPath ?? (explicitConfig ? explicitConfig : AGENT_CONFIG_PATH)
      const baseMessage = explicitConfig
        ? `[config] Fatal: Failed to load explicit configuration from AGENT_CONFIG_PATH="${explicitConfig}": ${err.message}`
        : `[config] Fatal: Failed to load configuration: ${err.message}`
      const formatted = formatConfigLoadError(err, resolvedConfigPath)
      const message = `${baseMessage}\n${formatted}`
      const configError = new ConfigLoadError(message, {
        cause: err,
        configPath: resolvedConfigPath,
        issues: err?.issues ?? err?.cause?.issues ?? [],
      })
      if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
        console.error(formatted)
        process.exit(1)
      }
      throw configError
    }
  }

  const defaultFallback = DEFAULT_AGENT_CONFIG as unknown as ValidatedAgentConfig
  const u = {
    ...defaultFallback,
    ...loaded,
    connection: { ...defaultFallback.connection, ...loaded.connection },
    risk: { ...defaultFallback.risk, ...loaded.risk },
    screening: { ...defaultFallback.screening, ...loaded.screening },
    management: { ...defaultFallback.management, ...loaded.management },
    strategy: { ...defaultFallback.strategy, ...loaded.strategy },
    api: {
      ...defaultFallback.api,
      ...loaded.api,
      meridian: { ...defaultFallback.api?.meridian, ...loaded.api?.meridian },
      lpAgent: { ...defaultFallback.api?.lpAgent, ...loaded.api?.lpAgent },
      hiveMind: { ...defaultFallback.api?.hiveMind, ...loaded.api?.hiveMind },
    },
    llm: { ...defaultFallback.llm, ...loaded.llm },
    chartIndicators: { ...defaultFallback.chartIndicators, ...loaded.chartIndicators },
  } as unknown as ValidatedAgentConfig

  const screeningConfig = (() => {
    const scr = u.screening
    // Both blocks are always fully populated, so every runtime value comes from
    // the config file; nothing is invented in code for the inactive source.
    return {
      entrySource: scr.market.enabled ? 'market' : 'smart_wallets',
      ...scr.common,
      timeframe: scr.market.timeframe,
      category: scr.market.category,
      minTokenFeesSol: scr.market.minTokenFeesSol,
      avoidPvpSymbols: scr.market.avoidPvpSymbols,
      blockPvpSymbols: scr.market.blockPvpSymbols,
      maxBotHoldersPct: scr.market.maxBotHoldersPct,
      maxTop10Pct: scr.market.maxTop10Pct,
      loneCandidateMinDegen: scr.market.loneCandidateMinDegen,
      allowedLaunchpads: scr.market.allowedLaunchpads,
      useDiscordSignals: scr.market.useDiscordSignals,
      discordSignalMode: scr.market.discordSignalMode,
      smartWalletVetoRetryHours: scr.smartWallets.smartWalletVetoRetryHours,
    } as AppConfig['screening']
  })()

  return {
    _version: u._version ?? 7,
    agentId: u.agentId && u.agentId.length > 0 ? u.agentId : DEFAULT_AGENT_ID,
    connection: {
      rpcUrl: u.connection?.rpcUrl ?? '',
      wallet: u.connection?.wallet,
      heliusApiKey: u.connection?.heliusApiKey ?? null,
      telegramBotToken: u.connection?.telegramBotToken ?? null,
      telegramChatId: u.connection?.telegramChatId ?? null,
      telegramAllowedUserIds: u.connection?.telegramAllowedUserIds ?? null,
      telegramEnabled: u.connection?.telegramEnabled ?? true,
      telegramPolling: u.connection?.telegramPolling ?? true,
      dryRun: u.connection?.dryRun ?? false,
      allowSelfUpdate: u.connection?.allowSelfUpdate ?? false,
      ipcPort: u.connection?.ipcPort,
      ipcToken: u.connection?.ipcToken,
      ipcSocketPath: u.connection?.ipcSocketPath,
      ipcHost: u.connection?.ipcHost,
    },
    risk: {
      maxPositions: u.risk.maxPositions,
      maxDeployAmount: u.risk.maxDeployAmount,
    },
    screening: screeningConfig,
    management: {
      minClaimAmount: u.management.minClaimAmount,
      autoSwapAfterClaim: u.management.autoSwapAfterClaim,
      autoSwapRetryAttempts: u.management.autoSwapRetryAttempts,
      autoSwapRetryDelayMs: u.management.autoSwapRetryDelayMs,
      autoSwapInterSwapDelayMs: u.management.autoSwapInterSwapDelayMs,
      haltOnSwapFailure: u.management.haltOnSwapFailure,
      maxFailedSwapsBeforeHalt: u.management.maxFailedSwapsBeforeHalt,
      outOfRangeBinsToClose: u.management.outOfRangeBinsToClose,
      outOfRangeWaitMinutes: u.management.outOfRangeWaitMinutes,
      oorCooldownTriggerCount: u.management.oorCooldownTriggerCount,
      oorCooldownHours: u.management.oorCooldownHours,
      repeatDeployCooldownEnabled: u.management.repeatDeployCooldownEnabled,
      repeatDeployCooldownTriggerCount: u.management.repeatDeployCooldownTriggerCount,
      repeatDeployCooldownHours: u.management.repeatDeployCooldownHours,
      repeatDeployCooldownScope: u.management.repeatDeployCooldownScope,
      repeatDeployCooldownMinFeeEarnedPct: u.management.repeatDeployCooldownMinFeeEarnedPct,
      minVolumeToRebalance: u.management.minVolumeToRebalance,
      stopLossPct: u.management.stopLossPct,
      takeProfitPct: u.management.takeProfitPct,
      minFeePerTvl24h: u.management.minFeePerTvl24h,
      minAgeBeforeYieldCheck: u.management.minAgeBeforeYieldCheck,
      minSolToOpen: u.management.minSolToOpen,
      deployAmountSol: u.management.deployAmountSol,
      gasReserve: u.management.gasReserve,
      positionSizePct: u.management.positionSizePct,
      trailingTakeProfit: u.management.trailingTakeProfit,
      trailingTriggerPct: u.management.trailingTriggerPct,
      trailingDropPct: u.management.trailingDropPct,
      pnlSanityMaxDiffPct: u.management.pnlSanityMaxDiffPct,
      solMode: u.management.solMode,
      sweeperEnabled: u.management.sweeperEnabled ?? true,
      sweeperIntervalMin: u.management.sweeperIntervalMin ?? 15,
      sweeperMinUsd: u.management.sweeperMinUsd ?? 0.02,
      sweeperAlertUsd: u.management.sweeperAlertUsd ?? 1.0,
      sweeperMaxAttempts: u.management.sweeperMaxAttempts ?? 10,
      sweeperAbandonWindowHours: u.management.sweeperAbandonWindowHours ?? 2,
    },
    strategy: {
      activeStrategyId: u.strategy.activeStrategyId,
      strategyMeteora: u.strategy.strategyMeteora,
      ...normalizeBinBounds(u.strategy),
      minSafeBinsBelow: u.strategy.minSafeBinsBelow,
    },
    schedule: {
      managementIntervalMin: u.schedule.managementIntervalMin,
      screeningIntervalMin: u.schedule.screeningIntervalMin,
      healthCheckIntervalMin: u.schedule.healthCheckIntervalMin,
    },
    llm: {
      temperature: u.llm.temperature,
      maxTokens: u.llm.maxTokens,
      maxSteps: u.llm.maxSteps,
      defaultModel: u.llm.defaultModel,
      fallbackModel:
        u.llm && typeof u.llm === 'object'
          ? ((u.llm as { fallbackModel?: string | null }).fallbackModel ?? null)
          : null,
      managementModel: u.llm.managementModel,
      screeningModel: u.llm.screeningModel,
      generalModel: u.llm.generalModel,
      baseUrl: u.llm.baseUrl || DEFAULT_LLM_BASE_URL,
      apiKey: u.llm.apiKey || '',
    },
    darwin: {
      enabled: u.darwin.enabled,
      windowDays: u.darwin.windowDays,
      recalcEvery: u.darwin.recalcEvery,
      boostFactor: u.darwin.boostFactor,
      decayFactor: u.darwin.decayFactor,
      weightFloor: u.darwin.weightFloor,
      weightCeiling: u.darwin.weightCeiling,
      minSamples: u.darwin.minSamples,
    },
    tokens: { ...TOKEN_MINTS },
    api: {
      meridian: {
        enabled: u.api.meridian?.enabled ?? true,
        url: u.api.meridian?.url ?? null,
        publicApiKey: u.api.meridian?.publicApiKey ?? null,
        lpAgentRelayEnabled: u.api.meridian?.lpAgentRelayEnabled ?? false,
      },
      lpAgent: {
        enabled: u.api.lpAgent?.enabled ?? false,
        url: u.api.lpAgent?.url ?? null,
        apiKey: u.api.lpAgent?.apiKey ?? null,
      },
      hiveMind: {
        enabled: u.api.hiveMind?.enabled ?? true,
        url: u.api.hiveMind?.url ?? null,
        apiKey: u.api.hiveMind?.apiKey ?? null,
        agentId: u.api.hiveMind?.agentId ?? null,
        pullMode: u.api.hiveMind?.pullMode ?? 'auto',
      },
    },
    pnl: {
      rpcUrl: u.pnl.rpcUrl ?? '',
      source: u.pnl.source,
      pollIntervalSec: u.pnl.pollIntervalSec,
      depositCacheTtlSec: u.pnl.depositCacheTtlSec,
      confirmTicks: u.pnl.confirmTicks,
    },
    opportunity: {
      enabled: u.opportunity.enabled,
      pollIntervalSec: u.opportunity.pollIntervalSec,
      limit: u.opportunity.limit,
      minScore: u.opportunity.minScore,
      smartWalletScoreBonus: u.opportunity.smartWalletScoreBonus,
      targetVolRatio: u.opportunity.targetVolRatio,
      targetLpCount: u.opportunity.targetLpCount,
      targetFeeRatio: u.opportunity.targetFeeRatio,
      targetLiquidity: u.opportunity.targetLiquidity,
    },
    gmgn: {
      enabled: u.gmgn.enabled,
      apiKey: u.gmgn.apiKey || null,
      baseUrl: u.gmgn.baseUrl as string,
      requestDelayMs: u.gmgn.requestDelayMs,
      maxRetries: u.gmgn.maxRetries,
      feeSource: u.gmgn.feeSource,
    },
    jupiter: {
      apiKey: u.jupiter.apiKey ?? '',
      referralAccount: u.jupiter.referralAccount ?? '',
      referralFeeBps: u.jupiter.referralFeeBps ?? 50,
    },
    indicators: {
      enabled: u.chartIndicators.enabled,
      entryPreset: u.chartIndicators.entryPreset,
      exitPreset: u.chartIndicators.exitPreset,
      rsiLength: u.chartIndicators.rsiLength,
      intervals: u.chartIndicators.intervals,
      candles: u.chartIndicators.candles,
      rsiOversold: u.chartIndicators.rsiOversold,
      rsiOverbought: u.chartIndicators.rsiOverbought,
      requireAllIntervals: u.chartIndicators.requireAllIntervals,
    },
  }
}

export const config: AppConfig = buildConfig()

// Propagate dry-run flag to logger (logger.ts cannot import config due to circular deps)
setDryRun(config.connection.dryRun ?? false)

// Initialize the minSafeBinsBelow override from config
setMinSafeBinsBelowOverride(config.strategy.minSafeBinsBelow)

export function computeDeployAmount(walletSol: number, minViableDeploy?: number): number {
  const reserve = config.management.gasReserve
  const pct = config.management.positionSizePct
  const floor = config.management.deployAmountSol
  const ceil = config.risk.maxDeployAmount
  const deployable = Math.max(0, walletSol - reserve)
  const dynamic = deployable * pct
  const effectiveFloor = minViableDeploy !== undefined && deployable < floor ? Math.min(floor, minViableDeploy) : floor
  const result = Math.min(ceil, Math.max(effectiveFloor, dynamic))
  return parseFloat(result.toFixed(2))
}

/**
 * Dynamically reloads partial screening thresholds from agent-config.json into the active config singleton.
 */
export function reloadScreeningThresholds(): void {
  try {
    // Dynamic reloading can just re-read the nested schema
    if (!fs.existsSync(AGENT_CONFIG_PATH)) return
    const raw = JSON.parse(fs.readFileSync(AGENT_CONFIG_PATH, 'utf8'))

    // Partially parse just what we need or assume the structure
    // Since this is just screening thresholds, we can extract them directly.
    if (raw?.screening) {
      const u = raw.screening as Record<string, any>
      const s = config.screening
      const c = (u.common ?? {}) as Record<string, any>
      const m = u.market?.enabled ? (u.market as Record<string, any>) : null
      const sw = u.smartWallets?.enabled ? (u.smartWallets as Record<string, any>) : null

      // shared gates
      if (c.minFeeActiveTvlRatio != null)
        s.minFeeActiveTvlRatio = resolveField('minFeeActiveTvlRatio', c.minFeeActiveTvlRatio) as number
      if (c.excludeHighSupplyConcentration !== undefined)
        s.excludeHighSupplyConcentration = resolveField(
          'excludeHighSupplyConcentration',
          c.excludeHighSupplyConcentration,
        ) as boolean
      if (c.minOrganic != null) s.minOrganic = resolveField('minOrganic', c.minOrganic) as number
      if (c.minQuoteOrganic != null) s.minQuoteOrganic = resolveField('minQuoteOrganic', c.minQuoteOrganic) as number
      if (c.minHolders != null) s.minHolders = resolveField('minHolders', c.minHolders) as number
      if (c.minMcap != null) s.minMcap = resolveField('minMcap', c.minMcap) as number
      if (c.maxMcap != null) s.maxMcap = resolveField('maxMcap', c.maxMcap) as number
      if (c.minTvl != null) s.minTvl = resolveField('minTvl', c.minTvl) as number
      if (c.maxTvl !== undefined) s.maxTvl = resolveField('maxTvl', c.maxTvl) as number
      if (c.minVolume != null) s.minVolume = resolveField('minVolume', c.minVolume) as number
      if (c.minBinStep != null) s.minBinStep = resolveField('minBinStep', c.minBinStep) as number
      if (c.maxBinStep != null) s.maxBinStep = resolveField('maxBinStep', c.maxBinStep) as number
      if (c.minTokenAgeHours !== undefined)
        s.minTokenAgeHours = resolveField('minTokenAgeHours', c.minTokenAgeHours) as number | null
      if (c.maxTokenAgeHours !== undefined)
        s.maxTokenAgeHours = resolveField('maxTokenAgeHours', c.maxTokenAgeHours) as number | null
      if (c.blockedLaunchpads !== undefined)
        s.blockedLaunchpads = resolveField('blockedLaunchpads', c.blockedLaunchpads) as string[]

      // market-only
      if (m) {
        if (m.minTokenFeesSol != null) s.minTokenFeesSol = resolveField('minTokenFeesSol', m.minTokenFeesSol) as number
        if (m.maxTop10Pct != null) s.maxTop10Pct = resolveField('maxTop10Pct', m.maxTop10Pct) as number
        if (m.timeframe != null) s.timeframe = resolveField('timeframe', m.timeframe) as string
        if (m.category != null) s.category = resolveField('category', m.category) as string
        if (m.avoidPvpSymbols !== undefined)
          s.avoidPvpSymbols = resolveField('avoidPvpSymbols', m.avoidPvpSymbols) as boolean
        if (m.blockPvpSymbols !== undefined)
          s.blockPvpSymbols = resolveField('blockPvpSymbols', m.blockPvpSymbols) as boolean
        if (m.maxBotHoldersPct != null)
          s.maxBotHoldersPct = resolveField('maxBotHoldersPct', m.maxBotHoldersPct) as number
        if (m.allowedLaunchpads !== undefined)
          s.allowedLaunchpads = resolveField('allowedLaunchpads', m.allowedLaunchpads) as string[]
        if (m.loneCandidateMinDegen != null)
          s.loneCandidateMinDegen = resolveField('loneCandidateMinDegen', m.loneCandidateMinDegen) as number
      }

      // smart-wallet-only
      if (sw && sw.smartWalletVetoRetryHours != null)
        s.smartWalletVetoRetryHours = resolveField('smartWalletVetoRetryHours', sw.smartWalletVetoRetryHours) as number
    }

    if (raw?.strategy) {
      const u = raw.strategy
      const minBinsBelow = numericConfig(u.minBinsBelow) ?? config.strategy.minBinsBelow
      const maxBinsBelow = numericConfig(u.maxBinsBelow) ?? config.strategy.maxBinsBelow
      const defaultBinsBelow = numericConfig(u.defaultBinsBelow) ?? config.strategy.defaultBinsBelow ?? maxBinsBelow
      Object.assign(
        config.strategy,
        normalizeBinBounds({
          minBinsBelow: resolveField('minBinsBelow', minBinsBelow) as number,
          maxBinsBelow: resolveField('maxBinsBelow', maxBinsBelow) as number,
          defaultBinsBelow: resolveField('defaultBinsBelow', defaultBinsBelow) as number,
        }),
      )
    }
  } catch {
    /* ignore */
  }
}

/**
 * Re-reads user configuration from disk, evaluates process.env fallbacks,
 * and updates the in-memory `config` singleton in-place.
 *
 * Use this in unit tests or when switching configuration files at runtime.
 */
export function resetConfig(): AppConfig {
  const fresh = buildConfig()
  Object.assign(config, fresh)
  setMinSafeBinsBelowOverride(config.strategy.minSafeBinsBelow)
  setDryRun(config.connection.dryRun ?? false)
  return config
}

function resolveField(_key: string, value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('env.')) {
    return resolveEnvString(value)
  }
  return value
}
