import fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getMinSafeBinsBelow } from '../shared/constants.js'
import { scaleScreeningToTimeframe } from '../shared/utils.js'
import { config } from './Config.js'
import { DEFAULT_AGENT_CONFIG, defaultAgentConfigStr } from './defaultAgentConfig.js'
import { type AgentConfigRaw, AgentConfigSchema } from './schema.js'

// Pool febu-SOL (2CVn...) fee/active-TVL from the Meteora Pool Discovery API.
const FEE_ACTIVE_TVL_RATIO_5M = 0.02540134632532999

describe('fee/active-TVL gate timeframe scaling', () => {
  it('scales the fee floor to the screening timeframe', () => {
    expect(scaleScreeningToTimeframe('5m').minFeeActiveTvlRatio).toBe(0.02)
    expect(scaleScreeningToTimeframe('24h').minFeeActiveTvlRatio).toBe(2.0)
  })

  it('config default for 5m matches the scaled floor (not the old static 0.05)', () => {
    // Only valid when agent-config.json does not override minFeeActiveTvlRatio.
    if (process.env.FORCE_RAW_SCREENING_DEFAULT) return
    expect(config.screening.timeframe).toBe('5m')
    expect(config.screening.minFeeActiveTvlRatio).toBe(0.02)
    expect(config.screening.minFeeActiveTvlRatio).not.toBe(0.05)
  })

  it('passes a profitable 5m pool (0.0254%) against the scaled 0.02 floor', () => {
    expect(FEE_ACTIVE_TVL_RATIO_5M).toBeGreaterThanOrEqual(config.screening.minFeeActiveTvlRatio)
  })
})

describe('minSafeBinsBelow config override', () => {
  it('exposes minSafeBinsBelow in strategy config', () => {
    expect(config.strategy.minSafeBinsBelow).toBeDefined()
    expect(typeof config.strategy.minSafeBinsBelow).toBe('number')
  })

  it('getMinSafeBinsBelow returns the configured value', () => {
    expect(getMinSafeBinsBelow()).toBe(config.strategy.minSafeBinsBelow)
  })

  it('default minSafeBinsBelow is 10 (matches example config)', () => {
    expect(config.strategy.minSafeBinsBelow).toBe(10)
    expect(getMinSafeBinsBelow()).toBe(10)
  })
})

describe('schema versioning', () => {
  it('exposes schema _version in AppConfig', () => {
    expect(config._version).toBeDefined()
    expect(typeof config._version).toBe('number')
    expect(config._version).toBeGreaterThanOrEqual(1)
  })
})

describe('screening entrySource config', () => {
  it('defaults entrySource to market or smart_wallets', () => {
    expect(config.screening.entrySource).toBeDefined()
    expect(['market', 'smart_wallets']).toContain(config.screening.entrySource)
  })
})

describe('top-level agentId support', () => {
  it('exposes agentId in AppConfig', () => {
    expect(config.agentId !== undefined).toBe(true)
  })
})

describe('hiveMind agentId support', () => {
  let mockReadFileSync: ReturnType<typeof vi.fn>
  let mockExistsSync: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.resetModules()

    mockExistsSync = vi.fn((path: string) => {
      if (path.endsWith('agent-config.json')) return true
      return true
    })

    const baseConfig = JSON.parse(defaultAgentConfigStr)

    mockReadFileSync = vi.fn((path: string, _encoding: string) => {
      if (path.endsWith('agent-config.json') || path.endsWith('agent-default.json')) {
        return JSON.stringify({
          ...baseConfig,
          agentId: 'local-top-level-agent',
          api: {
            ...baseConfig.api,
            hiveMind: {
              ...baseConfig.api.hiveMind,
              agentId: 'nested-hive-agent',
              url: 'https://hive.example.com',
              apiKey: 'hive-key',
            },
          },
        })
      }
      return ''
    })

    vi.doMock('node:fs', () => ({
      default: {
        existsSync: mockExistsSync,
        readFileSync: mockReadFileSync,
      },
      existsSync: mockExistsSync,
      readFileSync: mockReadFileSync,
    }))
  })

  afterEach(() => {
    vi.doUnmock('node:fs')
    vi.resetModules()
    vi.restoreAllMocks()
  })

  it('exposes hiveMind.agentId from nested config when top-level agentId is present', async () => {
    const { config: testConfig } = await import('./Config.js')
    expect(testConfig.agentId).toBe('local-top-level-agent')
    expect(testConfig.api.hiveMind.agentId).toBe('nested-hive-agent')
  })

  it('falls back to agent-default agentId when top-level agentId is null or empty', async () => {
    const baseConfig = JSON.parse(defaultAgentConfigStr)
    mockReadFileSync.mockImplementation((path: string, _encoding: string) => {
      if (path.endsWith('agent-config.json') || path.endsWith('agent-default.json')) {
        return JSON.stringify({
          ...baseConfig,
          agentId: null,
          api: {
            ...baseConfig.api,
            hiveMind: {
              ...baseConfig.api.hiveMind,
              agentId: 'hive-only-agent',
              url: 'https://hive.example.com',
              apiKey: 'hive-key',
            },
          },
        })
      }
      return ''
    })

    const { config: testConfig } = await import('./Config.js')
    expect(testConfig.agentId).toBe('agent-default')
    expect(testConfig.api.hiveMind.agentId).toBe('hive-only-agent')
  })
})

describe('fail-closed config load and validation behavior', () => {
  const originalConfigPath = process.env.AGENT_CONFIG_PATH
  const originalSkipEnv = process.env.ETEMARO_SKIP_ENV_VALIDATION

  afterEach(() => {
    if (originalConfigPath === undefined) {
      delete process.env.AGENT_CONFIG_PATH
    } else {
      process.env.AGENT_CONFIG_PATH = originalConfigPath
    }
    if (originalSkipEnv === undefined) {
      delete process.env.ETEMARO_SKIP_ENV_VALIDATION
    } else {
      process.env.ETEMARO_SKIP_ENV_VALIDATION = originalSkipEnv
    }
    vi.doUnmock('node:fs')
    vi.resetModules()
    vi.restoreAllMocks()
  })

  it('throws ConfigLoadError when an explicit AGENT_CONFIG_PATH does not exist', async () => {
    vi.resetModules()
    process.env.AGENT_CONFIG_PATH = '/path/to/nonexistent/custom-config.json'

    let error: any
    try {
      await import('./Config.js')
    } catch (e) {
      error = e
    }

    expect(error).toBeDefined()
    expect(error.name).toBe('ConfigLoadError')
    expect(error.message).toMatch(/Fatal: Failed to load explicit configuration from AGENT_CONFIG_PATH/)
  })

  it('throws ConfigLoadError when an explicit AGENT_CONFIG_PATH contains corrupted JSON', async () => {
    vi.resetModules()
    process.env.AGENT_CONFIG_PATH = '/path/to/corrupted-config.json'

    vi.doMock('node:fs', () => ({
      default: {
        existsSync: () => true,
        readFileSync: () => '{"invalid json: true',
      },
      existsSync: () => true,
      readFileSync: () => '{"invalid json: true',
    }))

    let error: any
    try {
      await import('./Config.js')
    } catch (e) {
      error = e
    }

    expect(error).toBeDefined()
    expect(error.name).toBe('ConfigLoadError')
    expect(error.message).toMatch(/Failed to parse corrupted-config\.json/)
  })

  it('throws ConfigLoadError when an explicit AGENT_CONFIG_PATH fails schema validation', async () => {
    vi.resetModules()
    process.env.AGENT_CONFIG_PATH = '/path/to/invalid-schema.json'

    vi.doMock('node:fs', () => ({
      default: {
        existsSync: () => true,
        readFileSync: () => JSON.stringify({ _version: 'not-a-number' }),
      },
      existsSync: () => true,
      readFileSync: () => JSON.stringify({ _version: 'not-a-number' }),
    }))

    let error: any
    try {
      await import('./Config.js')
    } catch (e) {
      error = e
    }

    expect(error).toBeDefined()
    expect(error.name).toBe('ConfigLoadError')
    expect(error.message).toMatch(/invalid-schema\.json has invalid or missing fields/)
  })

  it('throws ConfigLoadError when default agent-config.json contains corrupted JSON without explicit AGENT_CONFIG_PATH', async () => {
    vi.resetModules()
    delete process.env.AGENT_CONFIG_PATH

    vi.doMock('node:fs', () => ({
      default: {
        existsSync: (p: string) => p.endsWith('agent-config.json'),
        readFileSync: () => '{"corrupted": true,',
      },
      existsSync: (p: string) => p.endsWith('agent-config.json'),
      readFileSync: () => '{"corrupted": true,',
    }))

    let error: any
    try {
      await import('./Config.js')
    } catch (e) {
      error = e
    }

    expect(error).toBeDefined()
    expect(error.name).toBe('ConfigLoadError')
    expect(error.message).toMatch(/Failed to parse agent-config\.json/)
  })

  it('bypasses fatal error and falls back when ETEMARO_SKIP_ENV_VALIDATION is enabled for info/help commands', async () => {
    vi.resetModules()
    process.env.AGENT_CONFIG_PATH = '/path/to/nonexistent/custom-config.json'
    process.env.ETEMARO_SKIP_ENV_VALIDATION = '1'

    const { config: testConfig } = await import('./Config.js')
    expect(testConfig).toBeDefined()
    expect(testConfig.strategy).toBeDefined()
  })
})

describe('DEFAULT_AGENT_CONFIG template parity and validation', () => {
  it('defaultAgentConfigStr accurately serializes DEFAULT_AGENT_CONFIG', () => {
    const parsed = JSON.parse(defaultAgentConfigStr)
    expect(parsed).toEqual(DEFAULT_AGENT_CONFIG)
  })

  it('validates DEFAULT_AGENT_CONFIG against AgentConfigSchema with mock env', () => {
    const mockEnv = {
      HELIUS_API_KEY: 'test-helius',
      LLM_BASE_URL: 'https://openrouter.ai/api/v1',
      LLM_API_KEY: 'test-llm',
      LLM_MODEL: 'test-model',
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_CHAT_ID: '123456',
      TELEGRAM_ALLOWED_USER_IDS: '123456',
      DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY: 'test-key',
      GMGN_API_KEY: 'test-gmgn',
      JUPITER_API_KEY: 'test-jup',
    }

    const originalEnv = { ...process.env }
    Object.assign(process.env, mockEnv)

    try {
      const result = AgentConfigSchema.safeParse(DEFAULT_AGENT_CONFIG)
      expect(result.success).toBe(true)
    } finally {
      process.env = originalEnv
    }
  })

  it('rejects unknown top-level keys (strict schema)', () => {
    const mockEnv = {
      HELIUS_API_KEY: 'test-helius',
      LLM_BASE_URL: 'https://openrouter.ai/api/v1',
      LLM_API_KEY: 'test-llm',
      LLM_MODEL: 'test-model',
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_CHAT_ID: '123456',
      TELEGRAM_ALLOWED_USER_IDS: '123456',
      DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY: 'test-key',
      GMGN_API_KEY: 'test-gmgn',
      JUPITER_API_KEY: 'test-jup',
    }
    const originalEnv = { ...process.env }
    Object.assign(process.env, mockEnv)

    try {
      const configWithUnknown = { ...DEFAULT_AGENT_CONFIG, unknownTopLevelKey: 'should-fail' }
      const result = AgentConfigSchema.safeParse(configWithUnknown)
      expect(result.success).toBe(false)
      if (!result.success) {
        const unrecognizedIssue = result.error.issues.find(
          (i: any) => i.code === 'unrecognized_keys' && Array.isArray(i.keys) && i.keys.includes('unknownTopLevelKey'),
        )
        expect(unrecognizedIssue).toBeDefined()
      }
    } finally {
      process.env = originalEnv
    }
  })

  it('rejects unknown nested keys inside a section (strict schema)', () => {
    const mockEnv = {
      HELIUS_API_KEY: 'test-helius',
      LLM_BASE_URL: 'https://openrouter.ai/api/v1',
      LLM_API_KEY: 'test-llm',
      LLM_MODEL: 'test-model',
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_CHAT_ID: '123456',
      TELEGRAM_ALLOWED_USER_IDS: '123456',
      DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY: 'test-key',
      GMGN_API_KEY: 'test-gmgn',
      JUPITER_API_KEY: 'test-jup',
    }
    const originalEnv = { ...process.env }
    Object.assign(process.env, mockEnv)

    try {
      const configWithUnknownNested = {
        ...DEFAULT_AGENT_CONFIG,
        risk: {
          ...DEFAULT_AGENT_CONFIG.risk,
          unknownRiskField: 99,
        },
      }
      const result = AgentConfigSchema.safeParse(configWithUnknownNested)
      expect(result.success).toBe(false)
      if (!result.success) {
        const unrecognizedIssue = result.error.issues.find(
          (i: any) => i.code === 'unrecognized_keys' && Array.isArray(i.keys) && i.keys.includes('unknownRiskField'),
        )
        expect(unrecognizedIssue).toBeDefined()
      }
    } finally {
      process.env = originalEnv
    }
  })

  describe('resetConfig helper', () => {
    it('resets in-memory config singleton and keeps object reference identical', async () => {
      const { config, resetConfig } = await import('./Config.js')
      const originalTimeframe = config.screening.timeframe

      // Temporarily mutate in place
      config.screening.timeframe = '1h'
      expect(config.screening.timeframe).toBe('1h')

      // Call resetConfig to reload
      const res = resetConfig()
      expect(res).toBe(config)
      expect(config.screening.timeframe).toBe(originalTimeframe)
    })
  })

  describe('legacy RPC migration', () => {
    const originalEnv = { ...process.env }
    const originalUserConfigPath = process.env.AGENT_CONFIG_PATH

    afterEach(() => {
      process.env = { ...originalEnv }
      if (originalUserConfigPath) {
        process.env.AGENT_CONFIG_PATH = originalUserConfigPath
      } else {
        delete process.env.AGENT_CONFIG_PATH
      }
    })

    it('migrates legacy hardcoded primary RPC to .env value when they differ', async () => {
      const { loadAndValidateConfig } = await import('./ConfigValidator.js')
      const tmpPath = `/tmp/etemaro-test-config-${Date.now()}.json`
      const fullConfig = JSON.parse(defaultAgentConfigStr)
      fullConfig.connection.rpcUrl = 'https://pump.helius-rpc.com'
      fullConfig.pnl = { ...(fullConfig.pnl || {}), source: 'rpc', rpcUrl: 'https://pump.helius-rpc.com' }
      fs.writeFileSync(tmpPath, JSON.stringify(fullConfig))
      process.env.AGENT_CONFIG_PATH = tmpPath
      process.env.RPC_URL = 'https://mainnet.helius-rpc.com/?api-key=test-key'

      const result = loadAndValidateConfig()

      expect(result.connection?.rpcUrl).toBe('https://mainnet.helius-rpc.com/?api-key=test-key')
      expect(result.pnl?.rpcUrl).toBe('https://mainnet.helius-rpc.com/?api-key=test-key')
    })

    it('does not migrate when .env RPC_URL matches legacy default', async () => {
      const { loadAndValidateConfig } = await import('./ConfigValidator.js')
      const tmpPath = `/tmp/etemaro-test-config-${Date.now()}.json`
      const fullConfig = JSON.parse(defaultAgentConfigStr)
      fullConfig.connection.rpcUrl = 'https://pump.helius-rpc.com'
      fs.writeFileSync(tmpPath, JSON.stringify(fullConfig))
      process.env.AGENT_CONFIG_PATH = tmpPath
      process.env.RPC_URL = 'https://pump.helius-rpc.com'

      const result = loadAndValidateConfig()

      expect(result.connection?.rpcUrl).toBe('https://pump.helius-rpc.com')
    })

    it('does not migrate when .env RPC_URL is unset', async () => {
      const { loadAndValidateConfig } = await import('./ConfigValidator.js')
      const tmpPath = `/tmp/etemaro-test-config-${Date.now()}.json`
      const fullConfig = JSON.parse(defaultAgentConfigStr)
      fullConfig.connection.rpcUrl = 'https://pump.helius-rpc.com'
      fs.writeFileSync(tmpPath, JSON.stringify(fullConfig))
      process.env.AGENT_CONFIG_PATH = tmpPath
      delete process.env.RPC_URL

      const result = loadAndValidateConfig()

      expect(result.connection?.rpcUrl).toBe('https://pump.helius-rpc.com')
    })

    it('ships a literal public RPC default so onboarding works with RPC_URL unset', async () => {
      delete process.env.RPC_URL

      const cfg = JSON.parse(defaultAgentConfigStr)

      expect(cfg.connection.rpcUrl).toBe('https://api.mainnet-beta.solana.com')
      const res = AgentConfigSchema.safeParse(cfg)
      expect(res.success).toBe(true)
    })

    it('still lets an explicit RPC_URL override the shipped public default', async () => {
      const { loadAndValidateConfig } = await import('./ConfigValidator.js')
      const tmpPath = `/tmp/etemaro-test-config-${Date.now()}.json`
      const fullConfig = JSON.parse(defaultAgentConfigStr)
      fs.writeFileSync(tmpPath, JSON.stringify(fullConfig))
      process.env.AGENT_CONFIG_PATH = tmpPath
      process.env.RPC_URL = 'https://mainnet.helius-rpc.com/?api-key=test-key'

      const result = loadAndValidateConfig()

      expect(result.connection?.rpcUrl).toBe('https://mainnet.helius-rpc.com/?api-key=test-key')
    })

    it('keeps the public default when RPC_URL is set to the same value', async () => {
      const { loadAndValidateConfig } = await import('./ConfigValidator.js')
      const tmpPath = `/tmp/etemaro-test-config-${Date.now()}.json`
      const fullConfig = JSON.parse(defaultAgentConfigStr)
      fs.writeFileSync(tmpPath, JSON.stringify(fullConfig))
      process.env.AGENT_CONFIG_PATH = tmpPath
      process.env.RPC_URL = 'https://api.mainnet-beta.solana.com'

      const result = loadAndValidateConfig()

      expect(result.connection?.rpcUrl).toBe('https://api.mainnet-beta.solana.com')
    })
  })

  describe('pnl RPC resolution', () => {
    const originalEnv = { ...process.env }
    const LEGACY_RPC = 'https://pump.helius-rpc.com'
    const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com'

    // Pin connection.rpcUrl to a literal so these cases exercise pnl resolution only.
    type MutableConfig = AgentConfigRaw & { connection: NonNullable<AgentConfigRaw['connection']> }
    function baseConfig(): MutableConfig {
      const fullConfig = JSON.parse(defaultAgentConfigStr) as MutableConfig
      fullConfig.connection.rpcUrl = 'https://primary.example-rpc.com'
      return fullConfig
    }

    afterEach(() => {
      process.env = { ...originalEnv }
    })

    it('resolves env.PNL_RPC_URL when PNL_RPC_URL is set', () => {
      const fullConfig = baseConfig()
      expect(fullConfig.pnl.rpcUrl).toBe('env.PNL_RPC_URL')
      process.env.PNL_RPC_URL = 'https://pnl.example-rpc.com'

      const parsed = AgentConfigSchema.parse(fullConfig)

      expect(parsed.pnl.rpcUrl).toBe('https://pnl.example-rpc.com')
    })

    it('falls back to RPC_URL when PNL_RPC_URL is unset', () => {
      const fullConfig = baseConfig()
      delete process.env.PNL_RPC_URL
      process.env.RPC_URL = 'https://primary.example-rpc.com'

      const parsed = AgentConfigSchema.parse(fullConfig)

      expect(parsed.pnl.rpcUrl).toBe('https://primary.example-rpc.com')
    })

    it('falls back to the public endpoint when neither PNL_RPC_URL nor RPC_URL is set', () => {
      const fullConfig = baseConfig()
      delete process.env.PNL_RPC_URL
      delete process.env.RPC_URL

      const parsed = AgentConfigSchema.parse(fullConfig)

      expect(parsed.pnl.rpcUrl).toBe(PUBLIC_RPC)
    })

    it('replaces a legacy hardcoded pnl RPC with the public endpoint when no override exists', () => {
      const fullConfig = baseConfig()
      fullConfig.pnl.rpcUrl = LEGACY_RPC
      delete process.env.PNL_RPC_URL
      delete process.env.RPC_URL

      const parsed = AgentConfigSchema.parse(fullConfig)

      expect(parsed.pnl.rpcUrl).toBe(PUBLIC_RPC)
    })

    it('ignores a legacy RPC_URL value when falling back', () => {
      const fullConfig = baseConfig()
      delete process.env.PNL_RPC_URL
      process.env.RPC_URL = LEGACY_RPC

      const parsed = AgentConfigSchema.parse(fullConfig)

      expect(parsed.pnl.rpcUrl).toBe(PUBLIC_RPC)
    })

    it('leaves an explicitly configured pnl rpcUrl untouched', () => {
      const fullConfig = baseConfig()
      fullConfig.pnl.rpcUrl = 'https://dedicated.example-rpc.com'

      const parsed = AgentConfigSchema.parse(fullConfig)

      expect(parsed.pnl.rpcUrl).toBe('https://dedicated.example-rpc.com')
    })

    it('resolves a missing pnl.rpcUrl through the same precedence', () => {
      const omitted = baseConfig()
      delete omitted.pnl.rpcUrl
      delete process.env.PNL_RPC_URL
      process.env.RPC_URL = 'https://primary.example-rpc.com'

      expect(AgentConfigSchema.parse(omitted).pnl.rpcUrl).toBe('https://primary.example-rpc.com')

      delete process.env.RPC_URL
      expect(AgentConfigSchema.parse(omitted).pnl.rpcUrl).toBe(PUBLIC_RPC)
    })
  })

  describe('shipped defaults never reference a dead RPC host', () => {
    const DEAD_HOST = 'pump.helius-rpc.com'
    const repoRoot = new URL('../../../../', import.meta.url)

    it('default agent config points pnl at env.PNL_RPC_URL', () => {
      expect(defaultAgentConfigStr).not.toContain(DEAD_HOST)
      expect(JSON.parse(defaultAgentConfigStr).pnl.rpcUrl).toBe('env.PNL_RPC_URL')
    })

    it('example template points pnl at env.PNL_RPC_URL', () => {
      const templatePath = new URL('config/templates/agent-config.example.json', repoRoot)
      const raw = fs.readFileSync(templatePath, 'utf8')

      expect(raw).not.toContain(DEAD_HOST)
      expect(JSON.parse(raw).pnl.rpcUrl).toBe('env.PNL_RPC_URL')
    })

    it('.env.example documents PNL_RPC_URL', () => {
      const raw = fs.readFileSync(new URL('.env.example', repoRoot), 'utf8')

      expect(raw).not.toContain(DEAD_HOST)
      expect(raw).toMatch(/^PNL_RPC_URL=/m)
    })
  })

  describe('direct model configuration and formatConfigLoadError', () => {
    it('resolves direct model without requiring LLM_MODEL env var', async () => {
      const { AgentConfigSchema } = await import('./schema.js')
      const baseConfig = JSON.parse(defaultAgentConfigStr)
      baseConfig.llm.defaultModel = 'anthropic/claude-3.5-sonnet'
      // Set role models to reference an unset env var
      baseConfig.llm.managementModel = 'env.UNSET_LLM_MODEL'
      baseConfig.llm.screeningModel = 'env.UNSET_LLM_MODEL'
      baseConfig.llm.generalModel = 'env.UNSET_LLM_MODEL'

      const parsed = AgentConfigSchema.parse(baseConfig)
      expect(parsed.llm.defaultModel).toBe('anthropic/claude-3.5-sonnet')
      expect(parsed.llm.managementModel).toBe('anthropic/claude-3.5-sonnet')
      expect(parsed.llm.screeningModel).toBe('anthropic/claude-3.5-sonnet')
      expect(parsed.llm.generalModel).toBe('anthropic/claude-3.5-sonnet')
    })

    it('resolves model alias without requiring LLM_MODEL env var', async () => {
      const { AgentConfigSchema } = await import('./schema.js')
      const baseConfig = JSON.parse(defaultAgentConfigStr)
      delete baseConfig.llm.defaultModel
      baseConfig.llm.model = 'openai/gpt-4o'
      baseConfig.llm.managementModel = 'env.UNSET_LLM_MODEL'

      const parsed = AgentConfigSchema.parse(baseConfig)
      expect(parsed.llm.defaultModel).toBe('openai/gpt-4o')
      expect(parsed.llm.managementModel).toBe('openai/gpt-4o')
    })

    it('formats config load error pointing to exact json file path and instructs user how to set env or edit directly', async () => {
      const { formatConfigLoadError } = await import('./formatConfigLoadError.js')
      const error = {
        name: 'ConfigLoadError',
        configPath: '/Users/r/test/agent-config.json',
        issues: [
          {
            path: ['llm', 'defaultModel'],
            message: 'Environment variable LLM_MODEL is not set',
          },
        ],
      }
      const output = formatConfigLoadError(error)
      expect(output).toContain('/Users/r/test/agent-config.json')
      expect(output).toContain('Field "llm.defaultModel" requires environment variable: LLM_MODEL')
      expect(output).toContain('Set the environment variable in your .env file or system environment:')
      expect(output).toContain('LLM_MODEL=<value>')
      expect(output).toContain('OR update the value directly in your configuration file:')
      expect(output).toContain('/Users/r/test/agent-config.json')
    })
  })

  describe('computeDeployAmount', () => {
    it('returns standard deploy floor when wallet has sufficient balance', async () => {
      const { computeDeployAmount, config } = await import('./Config.js')
      const floor = config.management.deployAmountSol
      const reserve = config.management.gasReserve

      // With wallet having enough for reserve + floor, should return at least floor
      const result = computeDeployAmount(floor + reserve + 0.01)
      expect(result).toBeGreaterThanOrEqual(floor)
    })

    it('scales down to minViableDeploy when wallet balance is near threshold and minViableDeploy provided', async () => {
      const { computeDeployAmount, config } = await import('./Config.js')
      const floor = config.management.deployAmountSol
      const reserve = config.management.gasReserve
      const minViable = Math.max(0.05, floor * 0.8)

      // Wallet has less than reserve + floor, but enough for reserve + minViable
      const walletSol = reserve + minViable + 0.001
      const withoutAdaptive = computeDeployAmount(walletSol)
      const withAdaptive = computeDeployAmount(walletSol, minViable)

      expect(withoutAdaptive).toBe(floor)
      expect(withAdaptive).toBe(parseFloat(minViable.toFixed(2)))
    })

    it('does not scale below minViableDeploy if wallet is near threshold', async () => {
      const { computeDeployAmount, config } = await import('./Config.js')
      const floor = config.management.deployAmountSol
      const reserve = config.management.gasReserve
      const minViable = Math.max(0.05, floor * 0.8)

      const result = computeDeployAmount(reserve + minViable, minViable)
      expect(result).toBe(parseFloat(minViable.toFixed(2)))
    })
  })
})
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { config, reloadScreeningThresholds } from './Config.js'
import * as fs from 'node:fs'

describe('reloadScreeningThresholds', () => {
  const originalExistsSync = fs.existsSync
  const originalReadFileSync = fs.readFileSync

  beforeEach(() => {
    vi.spyOn(fs, 'existsSync').mockImplementation(() => true)
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      return JSON.stringify({
        screening: {
          common: {
            minFeeActiveTvlRatio: 0.42,
          },
        },
      })
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    // Restore original functions in case other tests rely on them
    ;(fs.existsSync as any) = originalExistsSync
    ;(fs.readFileSync as any) = originalReadFileSync
  })

  it('updates config.screening fields based on file changes', () => {
    // Ensure initial value is not the test value
    expect(config.screening.minFeeActiveTvlRatio).not.toBe(0.42)

    // Invoke the reload function
    reloadScreeningThresholds()

    // Verify the config was updated
    expect(config.screening.minFeeActiveTvlRatio).toBe(0.42)
  })
})
