import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { config } from '../../config/Config.js'
import { log } from '../../shared/logger.js'
import * as NotificationSink from './NotificationSink.js'
import {
  createLiveMessage,
  editMessage,
  isEnabled,
  isTelegramConfigured,
  notifyClose,
  notifyDeploy,
  notifyLiquidationAlert,
  notifyOutOfRange,
  notifySwap,
  notifySwapError,
  notifyTransactionError,
  sendMessage,
  setChatId,
  splitTelegramText,
  startPolling,
  stopPolling,
  summarizeToolResult,
  TELEGRAM_MAX_CHARS,
  withDryRunTag,
} from './TelegramAdapter.js'

vi.mock('./NotificationSink.js', () => ({
  notify: vi.fn(),
}))

vi.mock('../../shared/logger.js', () => ({
  log: vi.fn(),
}))

describe('TelegramAdapter notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setChatId(null)
    delete process.env.TELEGRAM_BOT_TOKEN
    delete process.env.TELEGRAM_CHAT_ID
    delete process.env.TELEGRAM_ALLOWED_USER_IDS
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('notifySwap formats message with USD amount when provided', async () => {
    await notifySwap({
      inputSymbol: 'Council',
      outputSymbol: 'SOL',
      amountIn: '1250',
      amountOut: '0.0240 SOL',
      tx: '5K8x7q1234567890abcdef',
      amountUsd: 4.52,
    })

    expect(NotificationSink.notify).toHaveBeenCalledWith(
      'swap',
      '🔄',
      'Swapped Council → SOL',
      'In: 1250 (~$4.52) | Out: 0.0240 SOL\nTx: 5K8x7q1234567890...',
    )
  })

  it('notifySwap formats message without USD amount when not provided', async () => {
    await notifySwap({
      inputSymbol: 'Council',
      outputSymbol: 'SOL',
      amountIn: '1250',
      amountOut: '0.0240 SOL',
      tx: '5K8x7q1234567890abcdef',
    })

    expect(NotificationSink.notify).toHaveBeenCalledWith(
      'swap',
      '🔄',
      'Swapped Council → SOL',
      'In: 1250 | Out: 0.0240 SOL\nTx: 5K8x7q1234567890...',
    )
  })

  it('summarizeToolResult reports scanned vs shortlisted for get_top_candidates', () => {
    expect(
      summarizeToolResult('get_top_candidates', {
        candidates: [{ name: 'STACY-SOL' }],
        total_screened: 6,
        filtered_examples: [{ name: 'fone-SOL' }, { name: 'TOAD-SOL' }],
      }),
    ).toBe('6 scanned / 1 shortlisted')
  })

  it('summarizeToolResult does not say 0 candidates when pools were scanned but none shortlisted', () => {
    expect(
      summarizeToolResult('get_top_candidates', {
        candidates: [],
        total_screened: 0,
        filtered_examples: [
          { name: 'fone-SOL' },
          { name: 'TOAD-SOL' },
          { name: 'GTA6-SOL' },
          { name: 'Morty-SOL' },
          { name: 'GHOST-SOL' },
        ],
      }),
    ).toBe('5 scanned / 0 shortlisted')
  })

  it('summarizeToolResult reserves 0 candidates for a truly empty fetch', () => {
    expect(summarizeToolResult('get_top_candidates', { candidates: [] })).toBe('0 candidates')
  })

  it('notifySwapError formats failure alert', async () => {
    await notifySwapError({
      inputSymbol: 'Council',
      outputSymbol: 'SOL',
      reason: 'Slippage exceeded',
    })

    expect(NotificationSink.notify).toHaveBeenCalledWith(
      'swap_error',
      '⚠️',
      'Auto-swap failed: Council → SOL',
      'Reason: Slippage exceeded',
    )
  })

  it('notifySwapError includes source, amount, attempts and abandoned context when provided', async () => {
    await notifySwapError({
      inputSymbol: 'JubJub',
      outputSymbol: 'SOL',
      reason: 'Failed to get quotes',
      source: 'sweeper',
      amount: 0.000001,
      attempts: 1,
      abandoned: true,
    })

    expect(NotificationSink.notify).toHaveBeenCalledWith(
      'swap_error',
      '⚠️',
      'Auto-swap failed: JubJub → SOL',
      expect.stringMatching(/Source: sweeper[\s\S]*Amount: 0\.000001[\s\S]*Attempts: 1[\s\S]*no further retries/i),
    )
  })

  it('notifyTransactionError formats failure alert for failed transaction execution', async () => {
    await notifyTransactionError({
      type: 'deploy',
      pair: 'SOL/USDC',
      reason: 'Transaction simulation failed: Custom program error 0x1',
    })

    expect(NotificationSink.notify).toHaveBeenCalledWith(
      'tx_error',
      '❌',
      'Transaction Failed: DEPLOY | SOL/USDC',
      expect.stringContaining('Custom program error 0x1'),
    )
  })

  it('summarizeToolResult formats swap_token and swap_all_tokens_to_sol', () => {
    expect(
      summarizeToolResult('swap_token', {
        tx: '5K8x7q1234567890abcdef',
        amount_in: 10,
        amount_out: 0.1,
      }),
    ).toBe('tx 5K8x7q12...')

    expect(
      summarizeToolResult('swap_all_tokens_to_sol', {
        swapped: 3,
        total: 3,
        failed: 0,
      }),
    ).toBe('swapped 3/3')
  })

  it('resolves Telegram credentials from config when config.connection has resolved values', async () => {
    const origChatId = config.connection?.telegramChatId
    const origToken = config.connection?.telegramBotToken
    if (config.connection) {
      config.connection.telegramChatId = '987654'
      config.connection.telegramBotToken = 'env_bot_token_123'
    }

    try {
      expect(isEnabled()).toBe(true)
      expect(isTelegramConfigured()).toBe(true)

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 111 } }),
      } as any)

      const res = await sendMessage('Test config values')
      expect(res).toBeDefined()
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.telegram.org/botenv_bot_token_123/sendMessage',
        expect.objectContaining({
          body: JSON.stringify({ chat_id: '987654', text: withDryRunTag('Test config values') }),
        }),
      )
    } finally {
      if (config.connection) {
        config.connection.telegramChatId = origChatId
        config.connection.telegramBotToken = origToken
      }
    }
  })

  it('silently ignores 400 "message is not modified" errors without logging telegram_error', async () => {
    config.connection.telegramBotToken = 'test_token'
    config.connection.telegramChatId = '123456'

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 400,
      text: async () =>
        'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message',
    } as any)

    const res = await editMessage('Duplicate content', 555)
    expect(res).toBeNull()
    expect(log).not.toHaveBeenCalledWith('telegram_error', expect.any(String))
  })

  it('logs telegram_error for other 400 errors (e.g. chat not found)', async () => {
    config.connection.telegramBotToken = 'test_token'
    config.connection.telegramChatId = '123456'

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => 'Bad Request: chat not found',
    } as any)

    const res = await editMessage('Content', 555)
    expect(res).toBeNull()
    expect(log).toHaveBeenCalledWith('telegram_error', expect.stringContaining('400: Bad Request: chat not found'))
  })

  it('createLiveMessage debounces rapid toolStart/toolFinish events and skips identical text', async () => {
    config.connection.telegramBotToken = 'test_token'
    config.connection.telegramChatId = '123456'

    const editPayloads: string[] = []
    let sendCalls = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init: any) => {
      const urlStr = String(url)
      if (urlStr.includes('sendMessage')) {
        sendCalls++
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { message_id: 999 } }),
        } as any
      }
      if (urlStr.includes('editMessageText')) {
        const body = JSON.parse(init.body)
        editPayloads.push(body.text)
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { message_id: 999 } }),
        } as any
      }
      return { ok: true, json: async () => ({ ok: true }) } as any
    })

    const live = await createLiveMessage('Live Title', 'Intro')
    expect(live).not.toBeNull()
    expect(sendCalls).toBe(1)

    if (live) {
      // Dispatch multiple rapid updates synchronously
      await live.toolStart('get_wallet_balance')
      await live.toolFinish('get_wallet_balance', { sol: 5 }, true)
      await live.toolStart('swap_token')
      await live.toolFinish('swap_token', { tx: 'tx_abc' }, true)

      // Immediately after rapid events (before 800ms timer), no edits sent yet
      expect(editPayloads.length).toBe(0)

      // Wait for debounce timer (800ms) to flush
      await new Promise((resolve) => setTimeout(resolve, 950))

      // Exactly 1 batched edit was sent for the rapid burst
      expect(editPayloads.length).toBe(1)
      expect(editPayloads[0]).toContain('get wallet balance')
      expect(editPayloads[0]).toContain('swap token')

      // Finalize flushes final text
      await live.finalize('Completed.')
      expect(editPayloads.length).toBe(2)
      expect(editPayloads[1]).toContain('Completed.')
    }
  })

  it('notifies even if live message is active (regression)', async () => {
    config.connection.telegramBotToken = 'test_token'
    config.connection.telegramChatId = '123456'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 111 } }),
    } as any)

    const live = await createLiveMessage('Title', 'Intro')
    expect(live).not.toBeNull()

    // Now call all notify* functions
    await notifyDeploy({ pair: 'BTC/SOL', amountSol: 1, position: 'pos1', tx: 'tx1' })
    expect(NotificationSink.notify).toHaveBeenCalledWith('deploy', '✅', 'Deployed BTC/SOL', expect.any(String))

    await notifyClose({ pair: 'BTC/SOL', pnlUsd: 1, pnlPct: 1 })
    expect(NotificationSink.notify).toHaveBeenCalledWith('close', '🔒', 'Closed BTC/SOL', expect.any(String))

    await notifySwap({ inputSymbol: 'SOL', outputSymbol: 'BTC', amountIn: '1', amountOut: '0.01', tx: 'tx2' })
    expect(NotificationSink.notify).toHaveBeenCalledWith('swap', '🔄', 'Swapped SOL → BTC', expect.any(String))

    await notifySwapError({ inputSymbol: 'SOL', outputSymbol: 'BTC', reason: 'Error' })
    expect(NotificationSink.notify).toHaveBeenCalledWith('swap_error', '⚠️', expect.any(String), expect.any(String))

    await notifyLiquidationAlert({ mint: 'mint', amount: 1 })
    expect(NotificationSink.notify).toHaveBeenCalledWith(
      'liquidation_alert',
      '🚨',
      expect.any(String),
      expect.any(String),
    )

    await notifyOutOfRange({ pair: 'BTC/SOL', minutesOOR: 5 })
    expect(NotificationSink.notify).toHaveBeenCalledWith('oor', '⚠️', 'Out of Range: BTC/SOL', expect.any(String))

    await notifyTransactionError({ type: 'swap', reason: 'Failed', tx: 'tx3' })
    expect(NotificationSink.notify).toHaveBeenCalledWith('tx_error', '❌', expect.any(String), expect.any(String))

    await live?.finalize('Done')
  })

  it('notifyDeploy formats pool metrics and fails closed when position/tx proof is missing', async () => {
    config.connection.telegramBotToken = 'test_token'
    config.connection.telegramChatId = '123456'
    let sentText = ''
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url: any, init: any) => {
      const body = JSON.parse(init?.body || '{}')
      sentText = body.text || ''
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 112 } }),
      } as any
    })

    // Case 1: All pool metrics provided
    await notifyDeploy({
      pair: 'JACK/SOL',
      amountSol: 0.5,
      position: '4xK9pLmN12345678',
      tx: '3F242bcWa3Swdqiy12345678',
      priceRange: { min: 0.0012, max: 0.0048 },
      rangeCoverage: { downside_pct: 12.5, upside_pct: 25.0, width_pct: 37.5 },
      binStep: 20,
      baseFee: 0.25,
    })

    expect(sentText).toContain('✅ Deployed JACK/SOL')
    expect(sentText).toContain('Amount: 0.5 SOL')
    expect(sentText).toContain('Price range: 0.001200 – 0.004800')
    expect(sentText).toContain('Range cover: 12.50% downside | 25.00% upside | 37.50% total')
    expect(sentText).toContain('Bin step: 20  |  Base fee: 0.25%')
    expect(sentText).toContain('Position: 4xK9pLmN...')
    expect(sentText).toContain('Tx: 3F242bcWa3Swdqiy...')

    // Case 2: a missing proof-of-execution must fail closed — never fabricate "unknown"
    sentText = ''
    await expect(
      notifyDeploy({
        pair: 'UNKNOWN/SOL',
        amountSol: 0.1,
        position: undefined as unknown as string,
        tx: undefined as unknown as string,
      }),
    ).rejects.toThrow(/proof-of-execution/i)
    expect(sentText).toBe('')
  })
})

describe('TelegramAdapter long messages (#140)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    config.connection.telegramBotToken = 'test_token'
    config.connection.telegramChatId = '123456'
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (config.connection) {
      config.connection.telegramBotToken = undefined
      config.connection.telegramChatId = undefined
    }
  })

  const okFetch = () =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { message_id: 1 } }),
        }) as any,
    )

  // Ignore chat-action pings: only text-bearing calls are assertions targets.
  const bodies = (spy: { mock: { calls: any[][] } }) =>
    spy.mock.calls.map(([, init]) => JSON.parse(String(init?.body))).filter((body) => typeof body.text === 'string')

  it('leaves short text as a single chunk', () => {
    expect(splitTelegramText('hello')).toEqual(['hello'])
  })

  it('splits on paragraph boundaries and keeps every character', () => {
    const paragraph = `${'word '.repeat(120)}end.`
    const text = Array.from({ length: 12 }, () => paragraph).join('\n\n')

    const chunks = splitTelegramText(text)

    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_MAX_CHARS)
    expect(chunks.join('').replace(/\s+/g, ' ')).toBe(text.replace(/\s+/g, ' '))
  })

  it('hard-cuts a single unbroken token longer than the limit', () => {
    const chunks = splitTelegramText('x'.repeat(TELEGRAM_MAX_CHARS * 2 + 10))
    expect(chunks).toHaveLength(3)
    expect(chunks.join('')).toHaveLength(TELEGRAM_MAX_CHARS * 2 + 10)
  })

  it('sends a long message as several messages instead of truncating', async () => {
    const fetchSpy = okFetch()
    const text = `START\n${'line\n'.repeat(2000)}END`

    await sendMessage(text)

    const sent = bodies(fetchSpy)
    expect(sent.length).toBeGreaterThan(1)
    for (const body of sent) expect(body.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_CHARS)
    expect(sent[0]?.text).toContain('START')
    expect(sent.at(-1)?.text).toContain('END')
  })

  it('edits the first chunk and sends the overflow as follow-up messages', async () => {
    const fetchSpy = okFetch()

    await editMessage(`HEAD\n${'line\n'.repeat(2000)}TAIL`, 77)

    const calls = fetchSpy.mock.calls
    expect(String(calls[0]?.[0])).toContain('/editMessageText')
    expect(bodies(fetchSpy)[0]?.text).toContain('HEAD')
    const followUps = calls.slice(1)
    expect(followUps.length).toBeGreaterThan(0)
    for (const [url] of followUps) expect(String(url)).toContain('/sendMessage')
    expect(bodies(fetchSpy).at(-1)?.text).toContain('TAIL')
  })

  it('delivers the full report from a live message instead of the truncated preview', async () => {
    const fetchSpy = okFetch()
    const live = await createLiveMessage('Screening', 'Working...')
    expect(live).not.toBeNull()

    const report = `REPORT-START\n${'detail\n'.repeat(2000)}REPORT-END`
    await live?.finalize(report)

    const sent = bodies(fetchSpy)
    for (const body of sent) expect(body.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_CHARS)
    expect(sent.at(-1)?.text).toContain('REPORT-END')
  })
})

describe('TelegramAdapter reply_to_message parsing (#338)', () => {
  let dir: string
  let origDataDir: string | undefined
  let origAllowedUserIds: string | null | undefined

  function inboundUpdate(updateId: number, message: Record<string, unknown>): any {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        result: [{ update_id: updateId, message: { message_id: updateId * 10, ...message } }],
      }),
    }
  }

  async function captureFirstUpdate(update: any): Promise<any[]> {
    const received: any[] = []
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(update)
    startPolling(async (msg) => {
      received.push(msg)
      stopPolling()
    })
    for (let i = 0; i < 100 && received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    return received
  }

  beforeEach(() => {
    vi.clearAllMocks()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-reply-'))
    origDataDir = process.env.ETEMARO_DATA_DIR
    origAllowedUserIds = config.connection?.telegramAllowedUserIds
    process.env.ETEMARO_DATA_DIR = dir
    config.connection.telegramBotToken = 'test_token'
    config.connection.telegramAllowedUserIds = ''
    setChatId('123456')
  })

  afterEach(() => {
    stopPolling()
    vi.unstubAllGlobals()
    config.connection.telegramAllowedUserIds = origAllowedUserIds ?? ''
    if (origDataDir !== undefined) process.env.ETEMARO_DATA_DIR = origDataDir
    else delete process.env.ETEMARO_DATA_DIR
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('normalizes reply_to_message text into replyToMessage on the inbound message', async () => {
    const received = await captureFirstUpdate(
      inboundUpdate(42, {
        chat: { id: 123456, type: 'private' },
        from: { id: 7, first_name: 'Roman' },
        text: 'Why undefined?',
        reply_to_message: {
          message_id: 99,
          from: { id: 1, first_name: 'Etemaro', username: 'etemaro_bot' },
          text: '✅ Deployed JACK/SOL\nPosition: undefined',
        },
      }),
    )

    expect(received).toHaveLength(1)
    expect(received[0].text).toBe('Why undefined?')
    expect(received[0].replyToMessage).toEqual({
      text: '✅ Deployed JACK/SOL\nPosition: undefined',
      from: { id: 1, first_name: 'Etemaro', username: 'etemaro_bot' },
      messageId: 99,
    })
  })

  it('falls back to the replied message caption when text is absent', async () => {
    const received = await captureFirstUpdate(
      inboundUpdate(43, {
        chat: { id: 123456, type: 'private' },
        from: { id: 7, first_name: 'Roman' },
        text: 'What was entry price?',
        reply_to_message: { message_id: 100, caption: 'Position closed: JACK/SOL' },
      }),
    )

    expect(received[0].replyToMessage?.text).toBe('Position closed: JACK/SOL')
    expect(received[0].replyToMessage?.messageId).toBe(100)
  })

  it('leaves replyToMessage undefined for non-reply messages and blank quoted text', async () => {
    const plain = await captureFirstUpdate(
      inboundUpdate(44, {
        chat: { id: 123456, type: 'private' },
        from: { id: 7, first_name: 'Roman' },
        text: 'Status?',
      }),
    )
    expect(plain[0].replyToMessage).toBeUndefined()

    const blankQuote = await captureFirstUpdate(
      inboundUpdate(45, {
        chat: { id: 123456, type: 'private' },
        from: { id: 7, first_name: 'Roman' },
        text: 'Hm?',
        reply_to_message: { message_id: 101, text: '   ', from: { id: 1 } },
      }),
    )
    expect(blankQuote[0].replyToMessage).toEqual({ text: undefined, from: { id: 1 }, messageId: 101 })
  })
})
