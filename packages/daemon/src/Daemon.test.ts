import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { __setStateFilePath, dataPath, type IpcStateSnapshot, STATE_FILENAME, trackPosition } from '@etemaro/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Daemon, type DaemonAdapters, getDeterministicCloseRule } from './Daemon.js'
import { AgentSupervisor } from './server/AgentSupervisor.js'

function createMockAdapters(): DaemonAdapters {
  return {
    meteora: {
      getMyPositions: vi.fn().mockResolvedValue({ positions: [], total_positions: 0 }),
      closePosition: vi.fn().mockResolvedValue({ success: true }),
      getActiveBin: vi.fn().mockResolvedValue({ activeId: 100 }),
    },
    wallet: {
      getWalletBalances: vi.fn().mockResolvedValue({ sol: 5, tokens: [] }),
    },
    screening: {
      getTopCandidates: vi.fn().mockResolvedValue({ candidates: [] }),
      degenScore: vi.fn().mockReturnValue(50),
      getPoolDetail: vi.fn().mockResolvedValue({}),
    },
    toolExecutor: {
      executeTool: vi.fn().mockResolvedValue({ success: true }),
      registerCronRestarter: vi.fn(),
    },
    telegram: {
      startPolling: vi.fn(),
      stopPolling: vi.fn(),
      sendMessage: vi.fn().mockResolvedValue({}),
      sendMessageWithButtons: vi.fn().mockResolvedValue({}),
      editMessage: vi.fn().mockResolvedValue({}),
      editMessageWithButtons: vi.fn().mockResolvedValue({}),
      answerCallbackQuery: vi.fn().mockResolvedValue({}),
      notifyOutOfRange: vi.fn().mockResolvedValue({}),
      notifyDeploy: vi.fn().mockResolvedValue({}),
      isEnabled: vi.fn().mockReturnValue(false),
      createLiveMessage: vi.fn().mockResolvedValue(null),
    },
    briefing: {
      generateBriefing: vi.fn().mockResolvedValue('briefing'),
    },
    hivemind: {
      bootstrapHiveMind: vi.fn().mockResolvedValue({}),
      ensureAgentId: vi.fn().mockReturnValue('agent-123'),
      getHiveMindPullMode: vi.fn().mockReturnValue('manual'),
      isHiveMindEnabled: vi.fn().mockReturnValue(false),
      pullHiveMindLessons: vi.fn().mockResolvedValue([]),
      pullHiveMindPresets: vi.fn().mockResolvedValue([]),
      registerHiveMindAgent: vi.fn().mockResolvedValue({}),
      startHiveMindBackgroundSync: vi.fn(),
    },
    domain: {
      validateActiveStrategy: vi.fn(),
      getActiveStrategy: vi.fn().mockReturnValue({ smartWalletListId: 'alpha' }),
      listSmartWallets: vi.fn().mockReturnValue({ wallets: [] }),
      recordPositionSnapshot: vi.fn(),
      recallForPool: vi.fn().mockReturnValue(null),
      addPoolNote: vi.fn(),
      checkSmartWalletsOnPool: vi.fn().mockResolvedValue({ in_pool: [] }),
      getTokenNarrative: vi.fn().mockResolvedValue({}),
      getTokenInfo: vi.fn().mockResolvedValue({}),
      stageSignals: vi.fn(),
      getWeightsSummary: vi.fn().mockReturnValue('weights'),
      appendDecision: vi.fn(),
    },
    agentLoopDeps: {} as any,
  }
}
let testDataDir: string
let originalEtemaroDataDir: string | undefined

beforeEach(() => {
  testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etemaro-daemon-global-test-'))
  originalEtemaroDataDir = process.env.ETEMARO_DATA_DIR
  process.env.ETEMARO_DATA_DIR = testDataDir
})

afterEach(() => {
  if (originalEtemaroDataDir !== undefined) {
    process.env.ETEMARO_DATA_DIR = originalEtemaroDataDir
  } else {
    delete process.env.ETEMARO_DATA_DIR
  }
  if (fs.existsSync(testDataDir)) {
    fs.rmSync(testDataDir, { recursive: true, force: true })
  }
})

describe('Daemon — Concurrency & Mutex Guards', () => {
  let adapters: DaemonAdapters
  let daemon: Daemon

  beforeEach(() => {
    vi.clearAllMocks()
    adapters = createMockAdapters()
    daemon = new Daemon(adapters)
  })

  it('runManagementCycle skips when managementBusy is true', async () => {
    ;(daemon as any).managementBusy = true

    const res = await daemon.runManagementCycle()
    expect(res).toBeNull()
    expect(adapters.meteora.getMyPositions).not.toHaveBeenCalled()
  })

  it('runManagementCycle skips when pnlPollBusy is true', async () => {
    ;(daemon as any).pnlPollBusy = true

    const res = await daemon.runManagementCycle()
    expect(res).toBeNull()
    expect(adapters.meteora.getMyPositions).not.toHaveBeenCalled()
  })

  it('runManagementCycle runs when not busy and resets managementBusy on completion', async () => {
    expect((daemon as any).managementBusy).toBe(false)
    expect((daemon as any).pnlPollBusy).toBe(false)

    adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({
      total_positions: 0,
      positions: [],
    })

    const res = await daemon.runManagementCycle({ silent: true })
    expect(res).toContain('No open positions')
    expect((daemon as any).managementBusy).toBe(false)
  })

  it('preserves existing managementBusy state when executing PnL poll action', async () => {
    const actionPositions = [
      {
        position: 'pos_xyz',
        pool: 'pool_123',
        pair: 'SOL-USDC',
        pnl_pct: -6.5,
      },
    ]
    const actionMap = new Map([['pos_xyz', { action: 'CLOSE', rule: 'stop_loss', reason: 'Stop loss hit' }]])

    // Case 1: managementBusy was FALSE before
    ;(daemon as any).managementBusy = false
    const wasManagementBusy = (daemon as any).managementBusy
    ;(daemon as any).managementBusy = true
    try {
      await daemon.executeManagementActions(actionPositions, actionMap, {})
    } finally {
      ;(daemon as any).managementBusy = wasManagementBusy
    }
    expect((daemon as any).managementBusy).toBe(false)

    // Case 2: managementBusy was TRUE before (e.g. nested call)
    ;(daemon as any).managementBusy = true
    const wasManagementBusy2 = (daemon as any).managementBusy
    ;(daemon as any).managementBusy = true
    try {
      await daemon.executeManagementActions(actionPositions, actionMap, {})
    } finally {
      ;(daemon as any).managementBusy = wasManagementBusy2
    }
    expect((daemon as any).managementBusy).toBe(true)
  })

  it('calls getMyPositions only once during runManagementCycle and calculates remaining positions in memory', async () => {
    const mockPositions = [
      {
        position: 'pos_1',
        pool: 'pool_1',
        pair: 'SOL-USDC',
        pnl_pct: -55.0, // triggers stop loss close (default stopLossPct is -50)
        unclaimed_fees_usd: 0,
        total_value_usd: 100,
        in_range: true,
      },
    ]

    adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({
      total_positions: 1,
      positions: mockPositions,
    })
    adapters.toolExecutor.executeTool = vi.fn().mockResolvedValue({ success: true })
    const runScreeningSpy = vi.spyOn(daemon, 'runScreeningCycle').mockResolvedValue(null)

    // Set cooldown to past so screening can trigger
    ;(daemon as any).screeningLastTriggered = 0

    await daemon.runManagementCycle({ silent: true })

    // getMyPositions should only be called once at start of cycle, NOT at the end
    expect(adapters.meteora.getMyPositions).toHaveBeenCalledTimes(1)
    expect(runScreeningSpy).toHaveBeenCalledTimes(1)
  })

  it('atomically prevents concurrent runManagementCycle executions', async () => {
    let resolveFirst: any
    adapters.meteora.getMyPositions = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        }),
    )

    // Start cycle 1
    const p1 = daemon.runManagementCycle({ silent: true })
    // Attempt concurrent cycle 2 immediately
    const p2 = daemon.runManagementCycle({ silent: true })

    // p2 should immediately return null because lock is held synchronously
    const res2 = await p2
    expect(res2).toBeNull()

    // Resolve cycle 1
    resolveFirst({ total_positions: 0, positions: [] })
    const res1 = await p1
    expect(res1).toContain('No open positions')

    // Lock is now released, a subsequent call succeeds
    adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ total_positions: 0, positions: [] })
    const res3 = await daemon.runManagementCycle({ silent: true })
    expect(res3).toContain('No open positions')
  })

  it('atomically prevents concurrent runScreeningCycle executions', async () => {
    let resolvePositions: any
    adapters.meteora.getMyPositions = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePositions = resolve
        }),
    )

    // Start screening 1
    const p1 = daemon.runScreeningCycle({ silent: true })
    // Attempt concurrent screening 2 immediately
    const p2 = daemon.runScreeningCycle({ silent: true })

    // p2 should immediately return null because screeningBusy lock is held synchronously
    const res2 = await p2
    expect(res2).toBeNull()

    // Resolve screening 1 pre-checks
    resolvePositions({ total_positions: 5, positions: [] }) // exceeds max positions, skips
    const res1 = await p1
    expect(res1).toContain('max positions reached')

    // Lock is released after completion
    expect((daemon as any).screeningBusy).toBe(false)
  })

  it('releases lock cleanly even when runManagementCycle throws', async () => {
    adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({
      total_positions: 1,
      positions: [{ position: 'pos_1', pool: 'pool_1', pair: 'SOL-USDC' }],
    })
    adapters.domain.recordPositionSnapshot = vi.fn().mockImplementation(() => {
      throw new Error('State explosion')
    })

    const res = await daemon.runManagementCycle({ silent: true })
    expect(res).toContain('Management cycle failed: State explosion')
    expect((daemon as any).managementBusy).toBe(false)
  })

  it('releases lock cleanly even when runScreeningCycle throws', async () => {
    adapters.meteora.getMyPositions = vi.fn().mockRejectedValue(new Error('Screening RPC explosion'))

    const res = await daemon.runScreeningCycle({ silent: true })
    expect(res).toContain('Screening cycle failed: Screening RPC explosion')
    expect((daemon as any).screeningBusy).toBe(false)
  })

  it('runScreeningCycle aborts without screening when the position fetch is degraded', async () => {
    adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({
      positions: [],
      total_positions: 0,
      error: 'Portfolio API 429: Too many requests',
      degraded: true,
    })

    const res = await daemon.runScreeningCycle({ silent: true })

    expect(res).toContain('Position state unknown')
    expect(adapters.screening.getTopCandidates).not.toHaveBeenCalled()
    expect((daemon as any).screeningBusy).toBe(false)
  })

  it('parses and persists structured rejected candidate rationales on NO DEPLOY screening decision', async () => {
    adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ total_positions: 0, positions: [] })
    adapters.wallet.getWalletBalances = vi.fn().mockResolvedValue({ sol: 10, tokens: [] })
    adapters.screening.getTopCandidates = vi.fn().mockResolvedValue({
      candidates: [
        { pool: 'pool_1', name: 'TOKEN1/SOL', base: { mint: 'mint_1' }, bin_step: 100 },
        { pool: 'pool_2', name: 'TOKEN2/SOL', base: { mint: 'mint_2' }, bin_step: 100 },
      ],
      filtered_examples: [{ name: 'EARLY_FILTERED/SOL', reason: 'volume too low' }],
    })
    adapters.domain.parseRejectedCandidates = (content: string) => {
      if (content.includes('TOKEN1/SOL: low fees')) {
        return ['TOKEN1/SOL: low fees', 'TOKEN2/SOL: PvP conflict']
      }
      return []
    }

    const screeningReportContent = `
⛔ NO DEPLOY

Cycle finished with no valid entry.

BEST LOOKING CANDIDATE
TOKEN1/SOL

WHY SKIPPED
Candidates failed qualitative thresholds.

REJECTED
- TOKEN1/SOL: low fees
- TOKEN2/SOL: PvP conflict
`

    vi.spyOn(await import('@etemaro/core'), 'agentLoop').mockResolvedValueOnce({
      content: screeningReportContent,
      steps: [],
      toolCalls: [],
      finalAnswer: screeningReportContent,
    } as any)

    const res = await daemon.runScreeningCycle({ silent: true })
    expect(res).toContain('⛔ NO DEPLOY')
    expect(adapters.domain.appendDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'no_deploy',
        actor: 'SCREENER',
        summary: 'LLM chose no deploy',
        rejected: expect.arrayContaining([
          'TOKEN1/SOL: low fees',
          'TOKEN2/SOL: PvP conflict',
          'EARLY_FILTERED/SOL: volume too low',
        ]),
      }),
    )
  })

  it('logs cron_error and reports unknown state when getMyPositions fails in runManagementCycle', async () => {
    const screenSpy = vi.spyOn(daemon as any, 'runScreeningCycle').mockResolvedValue(null)
    adapters.meteora.getMyPositions = vi.fn().mockRejectedValue(new Error('RPC rate limited'))

    const res = await daemon.runManagementCycle({ silent: true })

    expect(res).toBe('Position state unknown — management cycle skipped.')
    expect(screenSpy).not.toHaveBeenCalled()
    expect((daemon as any).managementBusy).toBe(false)
  })

  it('skips management and screening when the portfolio fetch degrades', async () => {
    const screenSpy = vi.spyOn(daemon as any, 'runScreeningCycle').mockResolvedValue(null)
    ;(daemon as any).screeningLastTriggered = 0
    adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({
      positions: [],
      total_positions: 0,
      error: 'Portfolio API 429: Too many requests',
      degraded: true,
    })

    const res = await daemon.runManagementCycle({ silent: true })

    expect(res).toBe('Position state unknown — management cycle skipped.')
    expect(screenSpy).not.toHaveBeenCalled()
    expect((daemon as any).screeningLastTriggered).toBe(0)
  })

  it('keeps the last known positions when a fetch degrades instead of treating the wallet as flat', async () => {
    const known = [{ position: 'PosKnown', pool: 'PoolKnown', pair: 'KNOWN-SOL' }]
    ;(daemon as any).latestLivePositions = known
    adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({
      positions: [],
      total_positions: 0,
      error: 'Portfolio API 429: Too many requests',
      degraded: true,
    })

    await daemon.runManagementCycle({ silent: true })

    expect((daemon as any).latestLivePositions).toBe(known)
  })

  it('still reports no open positions when the portfolio is genuinely empty', async () => {
    const screenSpy = vi.spyOn(daemon as any, 'runScreeningCycle').mockResolvedValue(null)
    adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ positions: [], total_positions: 0 })

    const res = await daemon.runManagementCycle({ silent: true })

    expect(res).toBe('No open positions.')
    expect(screenSpy).toHaveBeenCalled()
  })

  it('logs telegram_warn and handles error gracefully when sendTelegramSafe fails', async () => {
    adapters.telegram.isEnabled = () => true
    adapters.telegram.sendMessage = vi.fn().mockRejectedValue(new Error('Network offline'))

    // Should not throw even when sendMessage rejects
    await expect((daemon as any).sendTelegramSafe('Test message')).resolves.toBeNull()
  })
})

describe('getDeterministicCloseRule suspect PnL handling', () => {
  const mgmtConfig: any = {
    stopLossPct: -10,
    takeProfitPct: 20,
    outOfRangeBinsToClose: 5,
    outOfRangeWaitMinutes: 30,
    minFeePerTvl24h: 1,
  }

  it('skips stop loss close rule when untracked position has deep negative PnL but retains value', () => {
    // Position is active on-chain, not tracked in state.json, but has USD value during an RPC glitch
    const rule = getDeterministicCloseRule(
      {
        position: 'PosUntrackedGlitch',
        pair: 'SOL/USDC',
        pnl_pct: -99.9,
        total_value_usd: 25.0,
      },
      mgmtConfig,
    )
    expect(rule).toBeNull()
  })

  it('triggers stop loss close rule when untracked position has legitimate negative PnL exceeding threshold', () => {
    const rule = getDeterministicCloseRule(
      {
        position: 'PosUntrackedRealLoss',
        pair: 'SOL/USDC',
        pnl_pct: -15.0,
        total_value_usd: 25.0,
      },
      mgmtConfig,
    )
    expect(rule).toEqual({
      action: 'CLOSE',
      rule: 1,
      reason: 'stop loss (pnl=-15.00% threshold=-10%)',
    })
  })

  it('triggers stop loss close rule when deep negative PnL has zero value', () => {
    const rule = getDeterministicCloseRule(
      {
        position: 'PosRuggedZeroValue',
        pair: 'RUG/SOL',
        pnl_pct: -99.9,
        total_value_usd: 0,
        amount_sol: 0,
      },
      mgmtConfig,
    )
    expect(rule).toEqual({
      action: 'CLOSE',
      rule: 1,
      reason: 'stop loss (pnl=-99.90% threshold=-10%)',
    })
  })
})

describe('Telegram /stop & Busy Cycle Queue Draining (#236)', () => {
  let adapters: DaemonAdapters
  let daemon: Daemon
  let exitSpy: any

  beforeEach(() => {
    vi.clearAllMocks()
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any)
    adapters = createMockAdapters()
    adapters.telegram.isEnabled = () => true
    daemon = new Daemon(adapters)
  })

  it('AC-1: queues /stop during active management cycle and shuts down on lock release', async () => {
    const shutdownSpy = vi.spyOn(daemon as any, 'shutdown')
    ;(daemon as any).managementBusy = true

    // Receive /stop while management is busy
    await (daemon as any).telegramHandler({ text: '/stop' })

    expect(adapters.telegram.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('⏳ Queued (1 in queue): "/stop"'),
    )
    expect(shutdownSpy).not.toHaveBeenCalled()
    expect((daemon as any).telegramQueue.length).toBe(1)

    // Release management lock
    ;(daemon as any).releaseLock('management')
    // Wait microtasks
    await new Promise((r) => setTimeout(r, 10))

    expect(adapters.telegram.sendMessage).toHaveBeenCalledWith('🛑 Shutting down agent...')
    expect(shutdownSpy).toHaveBeenCalledWith('telegram /stop')
  })

  it('AC-2: queues /stop during active screening cycle and shuts down on lock release', async () => {
    const shutdownSpy = vi.spyOn(daemon as any, 'shutdown')
    ;(daemon as any).screeningBusy = true

    await (daemon as any).telegramHandler({ text: '/stop' })
    expect(shutdownSpy).not.toHaveBeenCalled()

    // Release screening lock
    ;(daemon as any).releaseLock('screening')
    await new Promise((r) => setTimeout(r, 10))

    expect(adapters.telegram.sendMessage).toHaveBeenCalledWith('🛑 Shutting down agent...')
    expect(shutdownSpy).toHaveBeenCalledWith('telegram /stop')
  })

  it('AC-3: queues /stop during active pnlPoll and shuts down on lock release', async () => {
    const shutdownSpy = vi.spyOn(daemon as any, 'shutdown')
    ;(daemon as any).pnlPollBusy = true

    await (daemon as any).telegramHandler({ text: '/stop' })
    expect(shutdownSpy).not.toHaveBeenCalled()

    // Release pnlPoll lock
    ;(daemon as any).releaseLock('pnlPoll')
    await new Promise((r) => setTimeout(r, 10))

    expect(adapters.telegram.sendMessage).toHaveBeenCalledWith('🛑 Shutting down agent...')
    expect(shutdownSpy).toHaveBeenCalledWith('telegram /stop')
  })

  it('AC-4: queues /stop during active opportunityPoll and shuts down on lock release', async () => {
    const shutdownSpy = vi.spyOn(daemon as any, 'shutdown')
    ;(daemon as any).opportunityPollBusy = true

    await (daemon as any).telegramHandler({ text: '/stop' })
    expect(shutdownSpy).not.toHaveBeenCalled()

    // Release opportunityPoll lock
    ;(daemon as any).releaseLock('opportunityPoll')
    await new Promise((r) => setTimeout(r, 10))

    expect(adapters.telegram.sendMessage).toHaveBeenCalledWith('🛑 Shutting down agent...')
    expect(shutdownSpy).toHaveBeenCalledWith('telegram /stop')
  })

  it('AC-5: prioritizes /stop over other queued commands and prevents remaining queue execution', async () => {
    const shutdownSpy = vi.spyOn(daemon as any, 'shutdown').mockImplementation(async () => {
      ;(daemon as any).shuttingDown = true
    })
    ;(daemon as any).managementBusy = true

    // Queue /screen, /stop, /positions
    await (daemon as any).telegramHandler({ text: '/screen' })
    await (daemon as any).telegramHandler({ text: '/stop' })
    await (daemon as any).telegramHandler({ text: '/positions' })

    expect((daemon as any).telegramQueue.length).toBe(3)
    expect(shutdownSpy).not.toHaveBeenCalled()

    // Release lock to trigger drain
    ;(daemon as any).releaseLock('management')
    await new Promise((r) => setTimeout(r, 10))

    // /stop was prioritized and triggered shutdown
    expect(shutdownSpy).toHaveBeenCalledWith('telegram /stop')
    expect((daemon as any).shuttingDown).toBe(true)

    // Remaining queued commands were NOT executed after shutdown
    expect((daemon as any).telegramQueue.length).toBe(2)
  })

  it('drainTelegramQueue is single-flighted', async () => {
    let resolveFirstHandler!: () => void
    const firstHandlerPromise = new Promise<void>((resolve) => {
      resolveFirstHandler = resolve
    })

    const originalHandler = (daemon as any).telegramHandler.bind(daemon)
    ;(daemon as any).telegramHandler = vi.fn().mockImplementation(async (msg: any) => {
      if ((daemon as any).telegramHandler.mock.calls.length === 1) {
        await firstHandlerPromise
      }
      return originalHandler(msg)
    })

    ;(daemon as any).telegramQueue = [{ text: '/help' }, { text: '/help' }]

    const drain1 = (daemon as any).drainTelegramQueue()
    await new Promise((r) => setTimeout(r, 10))

    expect((daemon as any).draining).toBe(true)
    expect((daemon as any).telegramHandler).toHaveBeenCalledTimes(1)

    const drain2 = (daemon as any).drainTelegramQueue()
    await new Promise((r) => setTimeout(r, 10))

    // drain2 returned immediately; no additional handler calls
    expect((daemon as any).telegramHandler).toHaveBeenCalledTimes(1)

    resolveFirstHandler()
    await drain1
    await drain2

    expect((daemon as any).telegramQueue.length).toBe(0)
  })

  it('concurrent releaseLock calls do not interleave telegram handlers', async () => {
    let currentConcurrent = 0
    let maxConcurrent = 0
    const originalHandler = (daemon as any).telegramHandler.bind(daemon)
    ;(daemon as any).telegramHandler = vi.fn().mockImplementation(async (msg: any) => {
      currentConcurrent++
      maxConcurrent = Math.max(maxConcurrent, currentConcurrent)
      await originalHandler(msg)
      currentConcurrent--
      return undefined
    })

    ;(daemon as any).telegramQueue = [{ text: '/positions' }, { text: '/status' }]

    ;(daemon as any).managementBusy = true
    ;(daemon as any).pnlPollBusy = true

    // Release both locks in same tick — each fires drainTelegramQueue
    ;(daemon as any).releaseLock('management')
    ;(daemon as any).releaseLock('pnlPoll')

    await new Promise((r) => setTimeout(r, 100))

    // Handlers must have run strictly one at a time
    expect(maxConcurrent).toBe(1)
    expect((daemon as any).telegramQueue.length).toBe(0)
  })

  it('AC-6: queues /stop during free-form chat and shuts down on chat completion', async () => {
    const shutdownSpy = vi.spyOn(daemon as any, 'shutdown')
    ;(daemon as any).busy = true

    await (daemon as any).telegramHandler({ text: '/stop' })
    expect(shutdownSpy).not.toHaveBeenCalled()

    // Simulate chat finally block
    ;(daemon as any).busy = false
    await (daemon as any).drainTelegramQueue()

    expect(adapters.telegram.sendMessage).toHaveBeenCalledWith('🛑 Shutting down agent...')
    expect(shutdownSpy).toHaveBeenCalledWith('telegram /stop')
  })

  it('AC-7: executes immediate shutdown when idle', async () => {
    const shutdownSpy = vi.spyOn(daemon as any, 'shutdown')

    await (daemon as any).telegramHandler({ text: '/stop' })

    expect(adapters.telegram.sendMessage).toHaveBeenCalledWith('🛑 Shutting down agent...')
    expect(shutdownSpy).toHaveBeenCalledWith('telegram /stop')
    expect((daemon as any).telegramQueue.length).toBe(0)
  })

  it('AC-8: shuttingDown flag prevents cycle execution and lock acquisition', async () => {
    ;(daemon as any).shuttingDown = true

    expect((daemon as any).acquireLock('management')).toBe(false)
    expect((daemon as any).acquireLock('screening')).toBe(false)
    expect((daemon as any).acquireLock('pnlPoll')).toBe(false)
    expect((daemon as any).acquireLock('opportunityPoll')).toBe(false)

    const mgmtRes = await daemon.runManagementCycle()
    expect(mgmtRes).toBeNull()

    const screenRes = await daemon.runScreeningCycle()
    expect(screenRes).toBeNull()
  })

  it('AC-9: drains full queue without starving /stop at the tail', async () => {
    const shutdownSpy = vi.spyOn(daemon as any, 'shutdown')
    ;(daemon as any).managementBusy = true

    await (daemon as any).telegramHandler({ text: '/status' })
    await (daemon as any).telegramHandler({ text: '/config' })
    await (daemon as any).telegramHandler({ text: '/positions' })
    await (daemon as any).telegramHandler({ text: '/help' })
    await (daemon as any).telegramHandler({ text: '/stop' })

    expect((daemon as any).telegramQueue.length).toBe(5)

    ;(daemon as any).releaseLock('management')
    await new Promise((r) => setTimeout(r, 10))

    expect(shutdownSpy).toHaveBeenCalledWith('telegram /stop')
  })

  it('resets the swap-failure circuit through the shared command handler', async () => {
    const reply = await (daemon as any).processCommandOrChat('/reset-halt', 'cli')

    expect(reply).toMatch(/^Swap-failure circuit (reset|already clear)/)
  })

  it('advertises the swap-failure reset command in help', () => {
    expect((daemon as any).formatHelpText()).toContain('/reset-halt')
  })

  it('Edge Case 1: handles concurrent /stop without duplicate shutdown', async () => {
    const shutdownSpy = vi.spyOn(daemon as any, 'shutdown')

    await (daemon as any).telegramHandler({ text: '/stop' })
    await (daemon as any).telegramHandler({ text: '/stop' })

    expect(shutdownSpy).toHaveBeenCalledTimes(1)
  })

  it('Edge Case 4: shutdown proceeds cleanly even if sendMessage fails or throws', async () => {
    adapters.telegram.sendMessage = vi.fn().mockRejectedValue(new Error('Network offline'))
    const stopPollingSpy = vi.spyOn(adapters.telegram, 'stopPolling')

    await (daemon as any).shutdown('telegram /stop')

    expect((daemon as any).shuttingDown).toBe(true)
    expect(stopPollingSpy).toHaveBeenCalled()
    expect(exitSpy).toHaveBeenCalledWith(0)
  })
})

describe('Telegram Queue Persistence & Safety Guards (#237 / #244)', () => {
  let daemon: Daemon
  let adapters: DaemonAdapters
  let tempDir: string
  let origDataDir: string | undefined

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etemaro-daemon-test-'))
    origDataDir = process.env.ETEMARO_DATA_DIR
    process.env.ETEMARO_DATA_DIR = tempDir

    adapters = createMockAdapters()
    adapters.telegram.isEnabled = vi.fn().mockReturnValue(true)
    daemon = new Daemon(adapters)
    vi.clearAllMocks()
  })

  afterEach(() => {
    if (origDataDir !== undefined) {
      process.env.ETEMARO_DATA_DIR = origDataDir
    } else {
      delete process.env.ETEMARO_DATA_DIR
    }
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
    vi.useRealTimers()
  })

  it('AC-1: enqueuing messages persists them to disk, and draining updates disk state', async () => {
    const queuePath = (daemon as any).getTelegramQueuePath()
    // Verify that queuePath uses the isolated temp directory
    expect(queuePath.startsWith(tempDir)).toBe(true)

    // Start with empty queue on disk
    ;(daemon as any).telegramQueue = []
    ;(daemon as any).saveTelegramQueue()

    // Enqueue message while management is busy
    ;(daemon as any).managementBusy = true
    await (daemon as any).telegramHandler({ text: '/help' })

    expect((daemon as any).telegramQueue.length).toBe(1)
    const { loadJsonFile } = await import('@etemaro/core')
    const onDisk1 = loadJsonFile<any[]>(queuePath, [])
    expect(onDisk1.length).toBe(1)
    expect(onDisk1[0].text).toBe('/help')

    // Release lock and drain queue
    ;(daemon as any).managementBusy = false
    await (daemon as any).drainTelegramQueue()

    expect((daemon as any).telegramQueue.length).toBe(0)
    const onDisk2 = loadJsonFile<any[]>(queuePath, [])
    expect(onDisk2.length).toBe(0)
  })

  it('AC-2: startup restores safe read-only queries and drains them when idle', async () => {
    const queuePath = (daemon as any).getTelegramQueuePath()
    const { saveJsonFile } = await import('@etemaro/core')
    saveJsonFile(queuePath, [{ text: '/help' }, { text: '/config' }, { text: '/positions' }])

    const freshDaemon = new Daemon(adapters)
    ;(freshDaemon as any).loadTelegramQueue()

    expect((freshDaemon as any).telegramQueue.length).toBe(3)

    await (freshDaemon as any).drainTelegramQueue()

    expect((freshDaemon as any).telegramQueue.length).toBe(0)
    expect(adapters.telegram.sendMessage).toHaveBeenCalled()
  })

  it('AC-3: startup discards stale /stop and prevents shutdown boot-loop', async () => {
    const queuePath = (daemon as any).getTelegramQueuePath()
    const { saveJsonFile } = await import('@etemaro/core')
    saveJsonFile(queuePath, [{ text: '/stop' }])

    const freshDaemon = new Daemon(adapters)
    const shutdownSpy = vi.spyOn(freshDaemon as any, 'shutdown')
    ;(freshDaemon as any).loadTelegramQueue()

    // /stop must be discarded upon load
    expect((freshDaemon as any).telegramQueue.length).toBe(0)

    await (freshDaemon as any).drainTelegramQueue()
    expect(shutdownSpy).not.toHaveBeenCalled()
  })

  it('AC-4: startup discards stale mutating trading commands and free-form prompts', async () => {
    const queuePath = (daemon as any).getTelegramQueuePath()
    const { saveJsonFile } = await import('@etemaro/core')
    saveJsonFile(queuePath, [
      { text: '/close 1' },
      { text: '/closeall' },
      { text: '/deploy 1' },
      { text: '/set 1 hold' },
      { text: '/setcfg stopLossPct 10' },
      { text: 'deploy 5 sol to pool xyz' },
      { text: '/status' },
    ])

    const freshDaemon = new Daemon(adapters)
    ;(freshDaemon as any).loadTelegramQueue()

    // Only read-only /status should be restored; all mutating commands discarded
    expect((freshDaemon as any).telegramQueue.length).toBe(1)
    expect((freshDaemon as any).telegramQueue[0].text).toBe('/status')
  })

  it('AC-5: disables queue loading and timer scheduling when telegram is disabled', async () => {
    adapters.telegram.isEnabled = vi.fn().mockReturnValue(false)
    const queuePath = (daemon as any).getTelegramQueuePath()
    const { saveJsonFile } = await import('@etemaro/core')
    saveJsonFile(queuePath, [{ text: '/status' }])

    const disabledDaemon = new Daemon(adapters)
    ;(disabledDaemon as any).loadTelegramQueue()
    expect((disabledDaemon as any).telegramQueue.length).toBe(0)

    ;(disabledDaemon as any).startTelegramDrainTimer()
    expect((disabledDaemon as any).telegramDrainInterval).toBeNull()

    const drainSpy = vi.spyOn(disabledDaemon as any, 'drainTelegramQueue')
    await (disabledDaemon as any).drainTelegramQueue()
    expect(drainSpy).toHaveBeenCalled()
  })

  it('AC-6: autonomous periodic drain timer executes drain on 5s interval', async () => {
    vi.useFakeTimers()
    const drainSpy = vi.spyOn(daemon as any, 'drainTelegramQueue').mockResolvedValue(undefined)

    ;(daemon as any).startTelegramDrainTimer()
    expect((daemon as any).telegramDrainInterval).not.toBeNull()

    // Calling start again is idempotent
    const initialInterval = (daemon as any).telegramDrainInterval
    ;(daemon as any).startTelegramDrainTimer()
    expect((daemon as any).telegramDrainInterval).toBe(initialInterval)

    // Advance fake timers by 5000ms
    vi.advanceTimersByTime(5000)
    expect(drainSpy).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(5000)
    expect(drainSpy).toHaveBeenCalledTimes(2)

    ;(daemon as any).stopTelegramDrainTimer()
    expect((daemon as any).telegramDrainInterval).toBeNull()
    vi.useRealTimers()
  })

  it('AC-7: shutdown and stopCronJobs clear timer and clear persisted queue', async () => {
    const queuePath = (daemon as any).getTelegramQueuePath()
    const { loadJsonFile } = await import('@etemaro/core')

    ;(daemon as any).startTelegramDrainTimer()
    expect((daemon as any).telegramDrainInterval).not.toBeNull()

    daemon.stopCronJobs()
    expect((daemon as any).telegramDrainInterval).toBeNull()

    ;(daemon as any).telegramQueue = [{ text: '/status' }]
    ;(daemon as any).saveTelegramQueue()
    ;(daemon as any).startTelegramDrainTimer()
    expect((daemon as any).telegramDrainInterval).not.toBeNull()

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any)
    await (daemon as any).shutdown('test')
    expect((daemon as any).telegramDrainInterval).toBeNull()
    expect((daemon as any).telegramQueue.length).toBe(0)
    expect(loadJsonFile<any[]>(queuePath, ['not_empty'])).toEqual([])
    exitSpy.mockRestore()
  })

  describe('Capital Starvation Prevention & Adaptive Sizing', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      adapters = createMockAdapters()
      daemon = new Daemon(adapters)
    })

    afterEach(async () => {
      const { config } = await import('@etemaro/core')
      config.connection.dryRun = true
    })

    it('allows screening when SOL is near threshold but above adaptive minimum', async () => {
      const { config } = await import('@etemaro/core')
      config.connection.dryRun = false

      adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ positions: [], total_positions: 0 })
      adapters.wallet.getWalletBalances = vi.fn().mockResolvedValue({
        sol: 0.19,
        tokens: [],
      })
      adapters.screening.getTopCandidates = vi.fn().mockResolvedValue({ candidates: [] })

      const res = await daemon.runScreeningCycle({ silent: true })
      expect(res).not.toBeNull()
      expect(adapters.screening.getTopCandidates).toHaveBeenCalled()
    })

    it('triggers auto-sweep when SOL is below threshold and wallet has swappable tokens', async () => {
      const { config } = await import('@etemaro/core')
      config.connection.dryRun = false

      adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ positions: [], total_positions: 0 })
      adapters.wallet.getWalletBalances = vi
        .fn()
        .mockResolvedValueOnce({
          sol: 0.12,
          tokens: [{ mint: 'mint_abc', symbol: 'DUST', balance: 100, usd: 5 }],
        })
        .mockResolvedValueOnce({
          sol: 0.22,
          tokens: [],
        })
      adapters.screening.getTopCandidates = vi.fn().mockResolvedValue({ candidates: [] })

      const res = await daemon.runScreeningCycle({ silent: true })
      expect(res).not.toBeNull()
      expect(adapters.toolExecutor.executeTool).toHaveBeenCalledWith('swap_all_tokens_to_sol', {})
      expect(adapters.wallet.getWalletBalances).toHaveBeenCalledTimes(2)
    })

    it('alerts and suppresses screening when SOL is genuinely starved after auto-sweep failure', async () => {
      const { config } = await import('@etemaro/core')
      config.connection.dryRun = false

      adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ positions: [], total_positions: 0 })
      adapters.wallet.getWalletBalances = vi.fn().mockResolvedValue({
        sol: 0.12,
        tokens: [{ mint: 'mint_abc', symbol: 'DUST', balance: 100, usd: 5 }],
      })
      adapters.telegram.isEnabled = vi.fn().mockReturnValue(true)
      adapters.toolExecutor.executeTool = vi.fn().mockRejectedValue(new Error('swap failed'))

      const res = await daemon.runScreeningCycle({ silent: true })
      expect(res).toContain('insufficient SOL')
      expect(adapters.telegram.sendMessage).toHaveBeenCalledWith(expect.stringContaining('Trading paused'))
      expect((daemon as any).screeningStarvedUntil).toBeGreaterThan(Date.now())
    })

    it('suppresses subsequent screening cycles during starvation cooldown', async () => {
      const { config } = await import('@etemaro/core')
      config.connection.dryRun = false

      ;(daemon as any).screeningStarvedUntil = Date.now() + 10 * 60 * 1000
      adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ positions: [], total_positions: 0 })

      const res = await daemon.runScreeningCycle({ silent: true })
      expect(res).toBeNull()
      expect(adapters.screening.getTopCandidates).not.toHaveBeenCalled()
    })

    it('skips auto-sweep when no swappable tokens are available', async () => {
      const { config } = await import('@etemaro/core')
      config.connection.dryRun = false

      adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ positions: [], total_positions: 0 })
      adapters.wallet.getWalletBalances = vi.fn().mockResolvedValue({
        sol: 0.12,
        tokens: [
          { mint: 'So11111111111111111111111111111111111111111', symbol: 'SOL', balance: 0, usd: 0 },
          { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', balance: 0, usd: 0 },
        ],
      })

      const res = await daemon.runScreeningCycle({ silent: true })
      expect(res).toContain('insufficient SOL')
      expect(adapters.toolExecutor.executeTool).not.toHaveBeenCalled()
    })

    it('allows manual screening (silent: false) to bypass starvation cooldown and clears cooldown on sufficient balance', async () => {
      const { config } = await import('@etemaro/core')
      config.connection.dryRun = false

      ;(daemon as any).screeningStarvedUntil = Date.now() + 10 * 60 * 1000
      adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ positions: [], total_positions: 0 })
      adapters.wallet.getWalletBalances = vi.fn().mockResolvedValue({
        sol: 0.25,
        tokens: [],
      })
      adapters.screening.getTopCandidates = vi.fn().mockResolvedValue({ candidates: [] })

      const res = await daemon.runScreeningCycle({ silent: false })
      expect(res).not.toBeNull()
      expect(adapters.screening.getTopCandidates).toHaveBeenCalled()
      expect((daemon as any).screeningStarvedUntil).toBe(0)
    })

    it('passes adaptive deploy amount to smart wallet screening when balance is near threshold', async () => {
      const { config } = await import('@etemaro/core')
      config.connection.dryRun = false
      const origSource = config.screening.entrySource
      config.screening.entrySource = 'smart_wallets'

      adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ positions: [], total_positions: 0 })
      adapters.wallet.getWalletBalances = vi.fn().mockResolvedValue({
        sol: 0.19,
        tokens: [],
      })
      const smartSpy = vi.spyOn(daemon, 'runSmartWalletScreening').mockResolvedValue('OK')

      try {
        await daemon.runScreeningCycle({ silent: true })
        expect(smartSpy).toHaveBeenCalled()
        const callArgs = smartSpy.mock.calls[0]?.[0] as any
        expect(callArgs?.deployAmount).toBeLessThan(config.management.deployAmountSol)
      } finally {
        config.screening.entrySource = origSource
      }
    })

    it('skips auto-sweep when token has 0 USD value (treated as dust)', async () => {
      const { config } = await import('@etemaro/core')
      config.connection.dryRun = false

      adapters.meteora.getMyPositions = vi.fn().mockResolvedValue({ positions: [], total_positions: 0 })
      adapters.wallet.getWalletBalances = vi.fn().mockResolvedValue({
        sol: 0.12,
        tokens: [{ mint: 'dead_token_mint', symbol: 'SCAM', balance: 1000, usd: 0 }],
      })

      const res = await daemon.runScreeningCycle({ silent: true })
      expect(res).toContain('insufficient SOL')
      expect(adapters.toolExecutor.executeTool).not.toHaveBeenCalled()
    })
  })
})

describe('Telegram reply_to_message context injection (#338)', () => {
  let adapters: DaemonAdapters
  let daemon: Daemon

  beforeEach(() => {
    vi.clearAllMocks()
    adapters = createMockAdapters()
    adapters.telegram.isEnabled = () => true
    daemon = new Daemon(adapters)
  })

  async function stubAgentLoop(content = 'Because the position address was missing.') {
    const core = await import('@etemaro/core')
    return vi.spyOn(core, 'agentLoop').mockResolvedValue({
      content,
      steps: [],
      toolCalls: [],
      finalAnswer: content,
    } as any)
  }

  it('AC3: prefixes the agent prompt with the quoted reply and persists it to sessionHistory', async () => {
    const loopSpy = await stubAgentLoop()

    await (daemon as any).telegramHandler({
      text: 'Why undefined?',
      replyToMessage: {
        text: '✅ Deployed JACK/SOL\nPosition: undefined',
        from: { id: 1, first_name: 'Etemaro' },
        messageId: 99,
      },
    })

    const expectedPrompt =
      '[Replying to Telegram message: "✅ Deployed JACK/SOL Position: undefined"]\n\nWhy undefined?'
    expect(loopSpy).toHaveBeenCalledWith(
      expectedPrompt,
      expect.any(Number),
      expect.any(Array),
      'GENERAL',
      expect.anything(),
      null,
      expect.any(Object),
    )
    expect((daemon as any).sessionHistory).toEqual([
      { role: 'user', content: expectedPrompt },
      { role: 'assistant', content: 'Because the position address was missing.' },
    ])
  })

  it('AC4: live progress intro surfaces the replied snippet', async () => {
    await stubAgentLoop('ok')
    const live = {
      toolStart: vi.fn().mockResolvedValue(undefined),
      toolFinish: vi.fn().mockResolvedValue(undefined),
      finalize: vi.fn().mockResolvedValue(undefined),
      fail: vi.fn().mockResolvedValue(undefined),
    }
    adapters.telegram.createLiveMessage = vi.fn().mockResolvedValue(live)

    await (daemon as any).telegramHandler({
      text: 'Why did you close this?',
      replyToMessage: { text: '🔒 Closed JACK/SOL PnL: -$3.20' },
    })

    expect(adapters.telegram.createLiveMessage).toHaveBeenCalledWith(
      '🤖 Live Update',
      expect.stringContaining('Replying to: "🔒 Closed JACK/SOL PnL: -$3.20"'),
    )
    expect(live.finalize).toHaveBeenCalledWith('ok')
  })

  it('passes the plain prompt and keeps history unchanged when the message is not a reply', async () => {
    const loopSpy = await stubAgentLoop('plain')

    await (daemon as any).telegramHandler({ text: 'Status?' })

    expect(loopSpy.mock.calls[0]?.[0]).toBe('Status?')
    expect((daemon as any).sessionHistory[0]).toEqual({ role: 'user', content: 'Status?' })
    expect(adapters.telegram.createLiveMessage).toHaveBeenCalledWith('🤖 Live Update', 'Request: Status?')
  })

  it('collapses multi-line quoted replies into a single-line snippet', async () => {
    const loopSpy = await stubAgentLoop()

    await (daemon as any).telegramHandler({
      text: 'Explain',
      replyToMessage: { text: 'Line one\n\tLine   two' },
    })

    expect(loopSpy.mock.calls[0]?.[0]).toBe('[Replying to Telegram message: "Line one Line two"]\n\nExplain')
  })
})

describe('Daemon — orphan reaping is host-only', () => {
  afterEach(() => {
    delete process.env.ETEMARO_INSTANCE_ID
    vi.restoreAllMocks()
  })

  it('does not reap when running as a spawned agent (would kill siblings)', async () => {
    const reapSpy = vi.spyOn(AgentSupervisor.prototype, 'reapOrphans').mockReturnValue(0)
    process.env.ETEMARO_INSTANCE_ID = 'agent-child'

    const daemon = new Daemon(createMockAdapters())
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    try {
      await daemon.start({ tty: false, hostOnly: true })
      expect(reapSpy).not.toHaveBeenCalled()
    } finally {
      await daemon.stop()
      exitSpy.mockRestore()
    }
  })

  it('reaps on the console host', async () => {
    const reapSpy = vi.spyOn(AgentSupervisor.prototype, 'reapOrphans').mockReturnValue(0)
    delete process.env.ETEMARO_INSTANCE_ID

    const daemon = new Daemon(createMockAdapters())
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    try {
      await daemon.start({ tty: false, hostOnly: true })
      expect(reapSpy).toHaveBeenCalledTimes(1)
    } finally {
      await daemon.stop()
      exitSpy.mockRestore()
    }
  })
})

describe('Daemon — host-only mode', () => {
  it('serves the console without starting any agent runtime', async () => {
    const adapters = createMockAdapters()
    const daemon = new Daemon(adapters)

    await daemon.start({ tty: false, hostOnly: true })

    // No cycles, no Telegram, no hivemind, no cron restart hook.
    expect(adapters.telegram.startPolling).not.toHaveBeenCalled()
    expect(adapters.toolExecutor.registerCronRestarter).not.toHaveBeenCalled()
    expect(adapters.hivemind.bootstrapHiveMind).not.toHaveBeenCalled()
    expect(adapters.hivemind.startHiveMindBackgroundSync).not.toHaveBeenCalled()
    expect(adapters.briefing.generateBriefing).not.toHaveBeenCalled()
    expect((daemon as any).cronStarted).toBeFalsy()

    // shutdown() ends with process.exit; keep the test process alive.
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    try {
      await daemon.stop()
    } finally {
      exitSpy.mockRestore()
    }
  })
})

describe('Daemon — live telemetry is matched per position, not per pool', () => {
  const POOL = 'SamePoolAddress1111111111111111111111111111'
  const POS_ALPHA = 'PositionAlpha11111111111111111111111111111'
  const POS_BRAVO = 'PositionBravo11111111111111111111111111111'

  let adapters: DaemonAdapters
  let daemon: Daemon
  let statePath: string

  function trackedRecord(fields: Record<string, unknown>) {
    return {
      pool: POOL,
      pool_name: 'ALPHA/SOL',
      strategy: 'bid_ask',
      amount_sol: 1,
      initial_value_usd: 100,
      pnl_usd: 0,
      pnl_pct: 0,
      deployed_at: '2026-01-01T00:00:00.000Z',
      closed: false,
      ...fields,
    }
  }

  function writeState(positions: Record<string, unknown>) {
    fs.writeFileSync(
      statePath,
      JSON.stringify({ positions, recentEvents: [], lastUpdated: null, pendingLiquidations: {} }),
      'utf8',
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
    adapters = createMockAdapters()
    daemon = new Daemon(adapters)
    statePath = path.join(testDataDir, STATE_FILENAME)
    __setStateFilePath(statePath)
  })

  afterEach(() => {
    __setStateFilePath(dataPath(STATE_FILENAME))
  })

  it('routes each same-pool position its own live telemetry', () => {
    writeState({
      [POS_ALPHA]: trackedRecord({ position: POS_ALPHA }),
      [POS_BRAVO]: trackedRecord({ position: POS_BRAVO }),
    })
    ;(daemon as any).latestLivePositions = [
      {
        position: POS_ALPHA,
        pool: POOL,
        pair: 'ALPHA/SOL',
        pnl_true_usd: 5,
        pnl_usd: 5,
        pnl_pct: 5.5,
        total_value_true_usd: 105,
        total_value_usd: 105,
        unclaimed_fees_true_usd: 1.5,
        unclaimed_fees_usd: 1.5,
      },
      {
        position: POS_BRAVO,
        pool: POOL,
        pair: 'ALPHA/SOL',
        pnl_true_usd: -2,
        pnl_usd: -2,
        pnl_pct: -2.25,
        total_value_true_usd: 98,
        total_value_usd: 98,
        unclaimed_fees_true_usd: 0.25,
        unclaimed_fees_usd: 0.25,
      },
    ]
    const broadcastState = vi.fn()
    ;(daemon as any).ipcServer = { broadcastState }

    ;(daemon as any).broadcastIpcState()

    expect(broadcastState).toHaveBeenCalledTimes(1)
    const snapshot: IpcStateSnapshot = broadcastState.mock.calls[0]?.[0]
    const byAddress = new Map(snapshot.positions.map((p) => [p.positionAddress, p]))
    expect(byAddress.size).toBe(2)
    expect(byAddress.get(POS_ALPHA)).toMatchObject({
      poolAddress: POOL,
      pnlUsd: 5,
      pnlPct: 5.5,
      valueUsd: 105,
      unclaimedFeesUsd: 1.5,
    })
    expect(byAddress.get(POS_BRAVO)).toMatchObject({
      poolAddress: POOL,
      pnlUsd: -2,
      pnlPct: -2.25,
      valueUsd: 98,
      unclaimedFeesUsd: 0.25,
    })
  })

  it('keeps the pool fallback for a tracked position with no discriminator', () => {
    writeState({
      [POS_ALPHA]: trackedRecord({ position: POS_ALPHA }),
      legacyWithoutAddress: trackedRecord({ pool: POOL, initial_value_usd: 42 }),
    })
    ;(daemon as any).latestLivePositions = [
      {
        position: POS_ALPHA,
        pool: POOL,
        pair: 'ALPHA/SOL',
        pnl_true_usd: 5,
        pnl_usd: 5,
        pnl_pct: 5.5,
        total_value_true_usd: 105,
        total_value_usd: 105,
      },
    ]
    const broadcastState = vi.fn()
    ;(daemon as any).ipcServer = { broadcastState }

    ;(daemon as any).broadcastIpcState()

    const snapshot: IpcStateSnapshot = broadcastState.mock.calls[0]?.[0]
    const byAddress = new Map(snapshot.positions.map((p) => [p.positionAddress, p]))
    expect(byAddress.get(POS_ALPHA)).toMatchObject({ pnlPct: 5.5, valueUsd: 105 })
    // No `position` field on the record: the pre-existing pool match still applies.
    expect(byAddress.get('')).toMatchObject({ poolAddress: POOL, pnlPct: 5.5, valueUsd: 105 })
  })
})

describe('IPC live asset composition', () => {
  it('keeps same-pool positions isolated and omits unavailable token balances', () => {
    for (const position of ['split-a', 'split-b', 'split-c']) {
      trackPosition({
        position,
        pool: 'shared-pool',
        pool_name: 'X/Y',
        strategy: 'test',
        amount_sol: 1,
        active_bin: 0,
        bin_step: 1,
        volatility: 0,
        fee_tvl_ratio: 0,
        organic_score: 0,
        initial_value_usd: 100,
      })
    }
    const daemon = new Daemon(createMockAdapters()) as any
    const broadcastState = vi.fn()
    daemon.ipcServer = { broadcastState }
    const a = { tokenXAmount: 100, tokenYAmount: 2, tokenXPercent: 33.33 }
    const b = { tokenXAmount: 0, tokenYAmount: 5, tokenXPercent: 0 }
    daemon.latestLivePositions = [
      { position: 'split-b', pool: 'shared-pool', assetSplit: b },
      { position: 'split-a', pool: 'shared-pool', assetSplit: a },
    ]
    daemon.broadcastIpcState()
    const positions = broadcastState.mock.calls[0]?.[0].positions
    expect(positions.find((p: any) => p.positionAddress === 'split-a').assetSplit).toEqual(a)
    expect(positions.find((p: any) => p.positionAddress === 'split-b').assetSplit).toEqual(b)
    expect(positions.find((p: any) => p.positionAddress === 'split-c').assetSplit).toBeUndefined()
    daemon.latestLivePositions = []
    daemon.broadcastIpcState()
    expect(broadcastState.mock.calls[1]?.[0].positions.every((p: any) => !p.assetSplit)).toBe(true)
  })
})

describe('Daemon — legacy live-position compatibility', () => {
  const POOL = 'LegacyPoolAddress11111111111111111111111111111'
  const POS_ALPHA = 'LegacyPositionAlpha11111111111111111111111111'
  const POS_BRAVO = 'LegacyPositionBravo11111111111111111111111111'

  let daemon: any
  let statePath: string

  function trackedRecord(fields: Record<string, unknown>) {
    return {
      pool: POOL,
      pool_name: 'LEGACY/SOL',
      strategy: 'bid_ask',
      amount_sol: 1,
      initial_value_usd: 100,
      pnl_usd: 0,
      pnl_pct: 0,
      deployed_at: '2026-01-01T00:00:00.000Z',
      closed: false,
      ...fields,
    }
  }

  function writeState(positions: Record<string, unknown>) {
    fs.writeFileSync(
      statePath,
      JSON.stringify({ positions, recentEvents: [], lastUpdated: null, pendingLiquidations: {} }),
      'utf8',
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
    daemon = new Daemon(createMockAdapters()) as any
    statePath = path.join(testDataDir, STATE_FILENAME)
    __setStateFilePath(statePath)
  })

  afterEach(() => {
    __setStateFilePath(dataPath(STATE_FILENAME))
  })

  it('keeps legacy address-less live telemetry in the filtered set and aggregate PnL', () => {
    writeState({
      addressed: trackedRecord({ position: POS_ALPHA, pool: 'another-pool' }),
    })
    daemon.latestLivePositions = [
      {
        pool: POOL,
        pnl_usd: 12.34,
        total_value_usd: 112.34,
        unclaimed_fees_usd: 1.2,
      },
    ]
    const broadcastState = vi.fn()
    daemon.ipcServer = { broadcastState }

    daemon.broadcastIpcState()

    expect(daemon.latestLivePositions).toHaveLength(1)
    const snapshot: IpcStateSnapshot = broadcastState.mock.calls[0]?.[0]
    expect(snapshot.totalPnlUsd).toBe(12.34)
    expect(snapshot.unclaimedFeesUsd).toBe(1.2)
  })

  it('keeps two address-keyed live records in the same pool distinct', () => {
    writeState({
      alpha: trackedRecord({ position: POS_ALPHA }),
      bravo: trackedRecord({ position_address: POS_BRAVO }),
    })
    daemon.latestLivePositions = [
      { position: POS_ALPHA, pool: POOL, pnl_usd: 5 },
      { position_address: POS_BRAVO, pool: POOL, pnl_usd: -2 },
    ]
    daemon.ipcServer = { broadcastState: vi.fn() }

    daemon.broadcastIpcState()

    expect(daemon.latestLivePositions).toHaveLength(2)
    expect(daemon.latestLivePositions.map((lp: any) => lp.position ?? lp.position_address).sort()).toEqual(
      [POS_ALPHA, POS_BRAVO].sort(),
    )
  })

  it('uses pool_address to resolve telemetry for an address-less tracked record', () => {
    writeState({
      legacy: trackedRecord({ pool: undefined, pool_address: POOL, pnl_usd: -99, initial_value_usd: 1 }),
    })
    daemon.latestLivePositions = [
      {
        pool: POOL,
        pair: 'LEGACY/SOL',
        pnl_true_usd: 7.89,
        pnl_usd: 7.89,
        total_value_true_usd: 107.89,
        total_value_usd: 107.89,
      },
    ]
    const broadcastState = vi.fn()
    daemon.ipcServer = { broadcastState }

    daemon.broadcastIpcState()

    const snapshot: IpcStateSnapshot = broadcastState.mock.calls[0]?.[0]
    expect(snapshot.positions).toHaveLength(1)
    expect(snapshot.positions[0]).toMatchObject({ pnlUsd: 7.89, valueUsd: 107.89 })
  })

  it('derives tokenSymbol from position_address when no display label is available', () => {
    writeState({
      legacyAlias: trackedRecord({ position_address: POS_ALPHA, pool_name: undefined }),
    })
    daemon.latestLivePositions = []
    const broadcastState = vi.fn()
    daemon.ipcServer = { broadcastState }

    daemon.broadcastIpcState()

    const snapshot: IpcStateSnapshot = broadcastState.mock.calls[0]?.[0]
    expect(snapshot.positions[0]?.tokenSymbol).toBe(POS_ALPHA.slice(0, 8))
  })

  it('passes through a summary without assetSplit without throwing', () => {
    writeState({
      withoutSplit: trackedRecord({ position: POS_ALPHA }),
    })
    daemon.latestLivePositions = [{ position: POS_ALPHA, pool: POOL, pnl_usd: 0 }]
    const broadcastState = vi.fn()
    daemon.ipcServer = { broadcastState }

    expect(() => daemon.broadcastIpcState()).not.toThrow()

    const snapshot: IpcStateSnapshot = broadcastState.mock.calls[0]?.[0]
    expect(snapshot.positions[0]?.assetSplit).toBeUndefined()
    expect(snapshot.positions[0]?.assetSplit ?? '—').toBe('—')
  })
})
