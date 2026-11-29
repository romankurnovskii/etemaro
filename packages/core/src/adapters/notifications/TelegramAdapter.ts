/**
 * @file TelegramAdapter.ts
 * @description Telegram bot interface for outbound alerts, live action progress, and inbound command/control.
 *
 * @features
 * - Sends trade deployment, position closure, and swap notifications
 * - Manages interactive live progress messages and command polling
 * - Provides environment-safe chat ID persistence and authorization checks
 *
 * @dependencies fetch, NotificationSink, Config
 * @sideEffects Long polling and HTTP requests to Telegram Bot API
 */

import fs from 'node:fs'
import { config } from '../../config/Config.js'
import type { DeployNotification } from '../../ports/notifications.js'
import { AGENT_CONFIG_PATH, dataPath } from '../../shared/constants.js'
import { getDryRun } from '../../shared/flags.js'
import { log } from '../../shared/logger.js'
import { loadJsonFile, saveJsonFile } from '../../shared/utils.js'
import { sleep } from '../../utils/time.js'
import { notify } from './NotificationSink.js'

function getEffectiveToken(): string | null {
  const cfgToken = config.connection?.telegramBotToken
  return cfgToken && !cfgToken.startsWith('env.') ? cfgToken : null
}

function getEffectiveChatId(): string | null {
  if (chatId) return chatId
  const cfgChatId = config.connection?.telegramChatId
  return cfgChatId && !cfgChatId.startsWith('env.') ? cfgChatId : null
}

function getBase(): string | null {
  const token = getEffectiveToken()
  return token ? `https://api.telegram.org/bot${token}` : null
}

function getAllowedUserIds(): Set<string> {
  const raw = config.connection?.telegramAllowedUserIds || ''
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim())
      .filter((id) => Boolean(id) && !id.startsWith('env.')),
  )
}

let chatId: string | null = null
let _offset = 0
let _seenUpdates = new Set<number>()
let _polling = false
let _liveMessageDepth = 0
let _warnedMissingChatId = false
let _warnedMissingAllowedUsers = false

// ─── chatId persistence ──────────────────────────────────────────
function resolveChatId(): string | null {
  return getEffectiveChatId()
}

function loadChatId(): void {
  chatId = resolveChatId()
}

function saveChatId(id: string): void {
  try {
    if (typeof fs?.writeFileSync !== 'function') return
    if (config.connection) {
      config.connection.telegramChatId = id
    }
    const cfg = loadJsonFile<Record<string, unknown>>(AGENT_CONFIG_PATH, {})
    const connection =
      cfg.connection && typeof cfg.connection === 'object' && !Array.isArray(cfg.connection)
        ? (cfg.connection as Record<string, unknown>)
        : {}
    connection.telegramChatId = id
    cfg.connection = connection
    saveJsonFile(AGENT_CONFIG_PATH, cfg)
  } catch (e: any) {
    log('telegram_error', `Failed to persist chatId: ${e.message}`)
  }
}

loadChatId()

interface IncomingTelegramMessage {
  chat?: { id: number | string; type?: string }
  from?: { id: number; first_name?: string; username?: string }
  text?: string
  isCallback?: boolean
  callbackQueryId?: string
  callbackData?: string
  messageId?: number
  replyToMessage?: {
    text?: string
    from?: { id: number; first_name?: string; username?: string }
    messageId?: number
  }
}

function isAuthorizedIncomingMessage(msg: IncomingTelegramMessage): boolean {
  const incomingChatId = String(msg.chat?.id || '')
  const senderUserId = msg.from?.id != null ? String(msg.from.id) : null
  const chatType = msg.chat?.type || 'unknown'
  const allowedUserIds = getAllowedUserIds()

  if (!chatId) {
    if (!_warnedMissingChatId) {
      log(
        'telegram_warn',
        'Ignoring inbound Telegram messages because TELEGRAM_CHAT_ID / agent-config.telegramChatId is not configured. Auto-registration is disabled for safety.',
      )
      _warnedMissingChatId = true
    }
    return false
  }

  if (incomingChatId !== String(chatId)) return false

  if (chatType !== 'private' && allowedUserIds.size === 0) {
    if (!_warnedMissingAllowedUsers) {
      log(
        'telegram_warn',
        'Ignoring group Telegram messages because TELEGRAM_ALLOWED_USER_IDS is not configured. Set explicit allowed user IDs for command/control.',
      )
      _warnedMissingAllowedUsers = true
    }
    return false
  }

  if (allowedUserIds.size > 0) {
    if (!senderUserId || !allowedUserIds.has(senderUserId)) return false
  }

  return true
}

// ─── Core send ───────────────────────────────────────────────────
export function isEnabled(): boolean {
  if (config.connection?.telegramEnabled === false) return false
  return !!getEffectiveToken()
}

export function isTelegramConfigured(): boolean {
  return isEnabled()
}

interface TelegramApiResponse {
  ok: boolean
  result?: any
  description?: string
}

/** Prefix applied to every outgoing message while the agent is in dry-run. */
export const DRY_RUN_PREFIX = '🧪 DRY RUN'

/**
 * Tag a message as simulated. Applied at the transport layer so no notify* helper
 * can forget it — a dry-run message must never read as a live one.
 */
export function withDryRunTag(text: string): string {
  if (!getDryRun()) return text
  if (text.startsWith(DRY_RUN_PREFIX)) return text
  return `${DRY_RUN_PREFIX}\n${text}`
}

/** Telegram Bot API limit for `sendMessage` / `editMessageText`. */
export const TELEGRAM_MAX_CHARS = 4096

/**
 * Split text into Telegram-sized chunks without dropping anything.
 *
 * Prefers paragraph, then line, then word boundaries; a hard cut only happens
 * when a single word is longer than the limit. Each chunk is returned without
 * stripping its own content — only the whitespace at the split point goes.
 */
export function splitTelegramText(text: string, limit: number = TELEGRAM_MAX_CHARS): string[] {
  const body = String(text ?? '')
  if (body.length <= limit) return [body]
  const chunks: string[] = []
  let rest = body
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let cut = limit
    for (const separator of ['\n\n', '\n', ' ']) {
      const index = window.lastIndexOf(separator)
      // Keep the separator in this chunk so `chunks.join('')` is lossless.
      if (index > 0) {
        cut = Math.min(limit, index + separator.length)
        break
      }
    }
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest.length > 0) chunks.push(rest)
  return chunks
}

/** Chunks sized so the dry-run tag added by postTelegram still fits the limit. */
function telegramChunks(text: string): string[] {
  const tagLength = getDryRun() ? `${DRY_RUN_PREFIX}\n`.length : 0
  return splitTelegramText(String(text), Math.max(1, TELEGRAM_MAX_CHARS - tagLength))
}

/**
 * Send `text` as one or more messages. `decorate` runs per chunk so callers can
 * attach a keyboard to the last message.
 */
async function sendChunked(
  text: string,
  decorate: (chunk: string, index: number, total: number) => Record<string, unknown> = () => ({}),
): Promise<TelegramApiResponse | null> {
  const chunks = telegramChunks(text)
  let last: TelegramApiResponse | null = null
  for (const [index, chunk] of chunks.entries()) {
    last = await postTelegram('sendMessage', { text: chunk, ...decorate(chunk, index, chunks.length) })
  }
  return last
}

async function postTelegram(method: string, body: Record<string, unknown>): Promise<TelegramApiResponse | null> {
  const token = getEffectiveToken()
  const currentChatId = getEffectiveChatId()
  const base = getBase()
  if (!token || !currentChatId || !base) return null
  // Tag text payloads once, here, so every send/edit path is covered and the
  // 4096-char limit still applies to the final string.
  const taggedBody = typeof body.text === 'string' ? { ...body, text: withDryRunTag(body.text).slice(0, 4096) } : body
  try {
    const res = await fetch(`${base}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: currentChatId, ...taggedBody }),
    })
    if (!res.ok) {
      const err = await res.text()
      if (res.status === 401) {
        log(
          'telegram_error',
          `${method} 401 Unauthorized — check TELEGRAM_BOT_TOKEN in .env (invalid, revoked, or encrypted without .envrypt key)`,
        )
      } else if (res.status === 400 && err.toLowerCase().includes('message is not modified')) {
        // Safe to ignore — message content was identical
      } else {
        log('telegram_error', `${method} ${res.status}: ${err.slice(0, 200)}`)
      }
      return null
    }
    return (await res.json()) as TelegramApiResponse
  } catch (e: any) {
    log('telegram_error', `${method} failed: ${e.message}`)
    return null
  }
}

async function postTelegramRaw(method: string, body: Record<string, unknown>): Promise<TelegramApiResponse | null> {
  const token = getEffectiveToken()
  const base = getBase()
  if (!token || !base) return null
  try {
    const res = await fetch(`${base}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      const err = await res.text()
      if (res.status === 401) {
        log(
          'telegram_error',
          `${method} 401 Unauthorized — check TELEGRAM_BOT_TOKEN in .env (invalid, revoked, or encrypted without .envrypt key)`,
        )
      } else {
        log('telegram_error', `${method} ${res.status}: ${err.slice(0, 200)}`)
      }
      return null
    }
    return (await res.json()) as TelegramApiResponse
  } catch (e: any) {
    log('telegram_error', `${method} failed: ${e.message}`)
    return null
  }
}

export async function sendMessage(text: string): Promise<TelegramApiResponse | null> {
  notify('message', '💬', text.slice(0, 80), text)
  if (!getEffectiveToken() || !getEffectiveChatId()) return null
  return sendChunked(text)
}

/**
 * Send a plain-text message to Telegram without emitting a desktop-sink entry.
 *
 * Used by the notify* wrappers (notifyDeploy, notifyClose, ...) which already emit
 * typed desktop notifications via notify() and must not double-emit the generic
 * 'message' sink entry that sendMessage() produces.
 */
async function sendPlain(text: string): Promise<TelegramApiResponse | null> {
  if (!getEffectiveToken() || !getEffectiveChatId()) return null
  return sendChunked(text)
}

interface InlineKeyboardButton {
  text: string
  callback_data?: string
  url?: string
}

export async function sendMessageWithButtons(
  text: string,
  inlineKeyboard: InlineKeyboardButton[][],
): Promise<TelegramApiResponse | null> {
  if (!getEffectiveToken() || !getEffectiveChatId()) return null
  return sendChunked(text, (_chunk, index, total) =>
    index === total - 1 ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {},
  )
}

export async function editMessage(text: string, messageId: number): Promise<TelegramApiResponse | null> {
  if (!getEffectiveToken() || !getEffectiveChatId() || !messageId) return null
  const [head, ...rest] = telegramChunks(text)
  const first = await postTelegram('editMessageText', { message_id: messageId, text: head })
  // Telegram cannot edit a message past 4096 chars, so the overflow is sent as
  // follow-up messages rather than dropped.
  for (const chunk of rest) await postTelegram('sendMessage', { text: chunk })
  return first
}

export async function editMessageWithButtons(
  text: string,
  messageId: number,
  inlineKeyboard: InlineKeyboardButton[][],
): Promise<TelegramApiResponse | null> {
  if (!getEffectiveToken() || !getEffectiveChatId() || !messageId) return null
  const [head, ...rest] = telegramChunks(text)
  const keyboard = { reply_markup: { inline_keyboard: inlineKeyboard } }
  const first = await postTelegram('editMessageText', {
    message_id: messageId,
    text: head,
    ...(rest.length === 0 ? keyboard : {}),
  })
  for (let index = 0; index < rest.length; index++) {
    const isLast = index === rest.length - 1
    await postTelegram('sendMessage', { text: rest[index], ...(isLast ? keyboard : {}) })
  }
  return first
}

export async function answerCallbackQuery(
  callbackQueryId: string,
  text: string = '',
): Promise<TelegramApiResponse | null> {
  if (!getEffectiveToken() || !callbackQueryId) return null
  return postTelegramRaw('answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    ...(text ? { text: String(text).slice(0, 200) } : {}),
  })
}

export function hasActiveLiveMessage(): boolean {
  return _liveMessageDepth > 0
}

function createTypingIndicator(): { stop: () => void } {
  if (!getEffectiveToken() || !getEffectiveChatId()) {
    return { stop() {} }
  }

  let stopped = false
  let timer: any = null

  async function tick(): Promise<void> {
    if (stopped) return
    try {
      await postTelegram('sendChatAction', { action: 'typing' })
    } catch (err: any) {
      log('telegram_warn', `Typing indicator failed: ${err?.message || err}`)
    }
    if (stopped) return
    timer = setTimeout(() => {
      tick().catch(() => null)
    }, 5000)
  }

  tick().catch(() => null)

  return {
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}

export function formatCandidateScanSummary(result: any): string {
  const shortlisted = Array.isArray(result?.candidates)
    ? result.candidates.length
    : Array.isArray(result?.pools)
      ? result.pools.length
      : 0
  const filtered = Array.isArray(result?.filtered_examples) ? result.filtered_examples.length : 0
  const reported = Number(result?.total_screened)
  const inferred = shortlisted + filtered
  const scanned = Number.isFinite(reported) && reported > 0 ? Math.max(reported, inferred) : inferred
  if (scanned <= 0 && shortlisted <= 0) return '0 candidates'
  return `${scanned} scanned / ${shortlisted} shortlisted`
}

function toolLabel(name: string): string {
  const labels: Record<string, string> = {
    get_token_info: 'get token info',
    get_token_narrative: 'get token narrative',
    get_token_holders: 'get token holders',
    get_top_candidates: 'get top candidates',
    get_pool_detail: 'get pool detail',
    get_active_bin: 'get active bin',
    deploy_position: 'deploy position',
    close_position: 'close position',
    claim_fees: 'claim fees',
    swap_token: 'swap token',
    swap_all_tokens_to_sol: 'swap all tokens to SOL',
    update_config: 'update config',
    get_my_positions: 'get positions',
    get_meteora_positions: 'get Meteora positions',
    get_wallet_balance: 'get wallet balance',
    get_portfolio_summary: 'get portfolio summary',
    check_smart_wallets_on_pool: 'check smart wallets',
    study_top_lpers: 'study top LPers',
    get_top_lpers: 'get top LPers',
    search_pools: 'search pools',
    discover_pools: 'discover pools',
  }
  return labels[name] || name.replace(/_/g, ' ')
}

export function summarizeToolResult(name: string, result: any): string {
  if (!result) return ''
  if (result.error) return result.error
  if (result.reason && result.blocked) return result.reason
  switch (name) {
    case 'deploy_position':
      return result.position ? `position ${String(result.position).slice(0, 8)}...` : 'submitted'
    case 'close_position':
      return result.success ? 'closed' : result.reason || 'failed'
    case 'claim_fees':
      return result.claimed_amount != null ? `claimed ${result.claimed_amount}` : 'done'
    case 'swap_token':
      return result.tx
        ? `tx ${String(result.tx).slice(0, 8)}...`
        : result.message || (result.success ? 'done' : 'failed')
    case 'swap_all_tokens_to_sol':
      return result.swapped != null ? `swapped ${result.swapped}/${result.total ?? result.swapped}` : 'done'
    case 'update_config':
      return Object.keys(result.applied || {}).join(', ') || 'updated'
    case 'get_top_candidates':
    case 'discover_pools':
      return formatCandidateScanSummary(result)
    case 'get_my_positions':
    case 'get_meteora_positions':
      return `${result.total_positions ?? result.positions?.length ?? 0} positions`
    case 'get_wallet_balance':
      return `${result.sol ?? '?'} SOL ($${result.total_usd ?? 0})`
    case 'get_portfolio_summary':
      return `$${result.total_net_worth_usd ?? 0} total`
    case 'study_top_lpers':
    case 'get_top_lpers':
      return `${result.lpers?.length ?? 0} LPers`
    default:
      return result.success === false ? 'failed' : 'done'
  }
}

export interface LiveMessage {
  toolStart: (name: string) => Promise<void>
  toolFinish: (name: string, result: any, success: boolean) => Promise<void>
  note: (text: string) => Promise<void>
  finalize: (finalText: string) => Promise<void>
  fail: (errorText: string) => Promise<void>
}

export async function createLiveMessage(title: string, intro: string = 'Starting...'): Promise<LiveMessage | null> {
  if (!getEffectiveToken() || !getEffectiveChatId()) return null
  const typing = createTypingIndicator()

  const state = {
    title,
    intro,
    toolLines: [] as string[],
    footer: '',
    messageId: null as number | null,
    lastRenderedText: '' as string,
    flushTimer: null as any,
    flushPromise: null as Promise<any> | null,
    flushRequested: false,
  }

  function render(): string {
    const sections = [state.title]
    if (state.intro) sections.push(state.intro)
    if (state.toolLines.length > 0) sections.push(state.toolLines.join('\n'))
    if (state.footer) sections.push(state.footer)
    return sections.join('\n\n')
  }

  /**
   * Progress text shown in the live message. Telegram cannot edit past 4096
   * chars, so the preview is capped with a visible marker — the complete text is
   * still delivered by finalize().
   */
  function renderPreview(): string {
    const full = render()
    if (full.length <= TELEGRAM_MAX_CHARS) return full
    return `${full.slice(0, TELEGRAM_MAX_CHARS - 48)}\n… (live preview truncated)`
  }

  async function flushNow(): Promise<void> {
    state.flushTimer = null
    state.flushRequested = false
    const text = renderPreview()
    if (state.lastRenderedText === text && state.messageId) {
      return
    }
    if (!state.messageId) {
      const sent = await sendMessage(text)
      state.messageId = sent?.result?.message_id ?? null
      state.lastRenderedText = text
      return
    }
    state.lastRenderedText = text
    await editMessage(text, state.messageId)
  }

  function scheduleFlush(delay: number = 800): void {
    if (state.flushTimer) {
      state.flushRequested = true
      return
    }
    state.flushTimer = setTimeout(() => {
      state.flushPromise = flushNow().catch(() => null)
    }, delay)
  }

  async function upsertToolLine(name: string, icon: string, suffix: string = ''): Promise<void> {
    const label = toolLabel(name)
    const line = `${icon} ${label}${suffix ? ` ${suffix}` : ''}`
    const idx = state.toolLines.findIndex((entry) => entry.includes(` ${label}`))
    if (idx >= 0) state.toolLines[idx] = line
    else state.toolLines.push(line)
    scheduleFlush()
  }

  _liveMessageDepth += 1
  await flushNow()

  return {
    async toolStart(name: string): Promise<void> {
      await upsertToolLine(name, 'ℹ️', '...')
    },
    async toolFinish(name: string, result: any, success: boolean): Promise<void> {
      const icon = success ? '✅' : '❌'
      const summary = summarizeToolResult(name, result)
      await upsertToolLine(name, icon, summary ? `— ${summary}` : '')
    },
    async note(text: string): Promise<void> {
      state.intro = text
      scheduleFlush()
    },
    async finalize(finalText: string): Promise<void> {
      try {
        if (state.flushTimer) {
          clearTimeout(state.flushTimer)
          state.flushTimer = null
        }
        if (state.flushPromise) await state.flushPromise
        state.footer = finalText
        if (render().length > TELEGRAM_MAX_CHARS) {
          // Keep the live message readable, then deliver the report in full.
          state.footer = '📄 Full report follows.'
          await flushNow()
          await sendPlain(finalText)
          return
        }
        await flushNow()
      } finally {
        _liveMessageDepth = Math.max(0, _liveMessageDepth - 1)
        typing.stop()
      }
    },
    async fail(errorText: string): Promise<void> {
      try {
        if (state.flushTimer) {
          clearTimeout(state.flushTimer)
          state.flushTimer = null
        }
        if (state.flushPromise) await state.flushPromise
        state.footer = `❌ ${errorText}`
        await flushNow()
      } finally {
        _liveMessageDepth = Math.max(0, _liveMessageDepth - 1)
        typing.stop()
      }
    },
  }
}

// ─── Long polling ────────────────────────────────────────────────

/**
 * Normalize a Telegram `reply_to_message` payload (text or caption) into the
 * inbound message shape used by the daemon. Returns undefined when there is
 * nothing to quote.
 */
function normalizeReplyToMessage(reply: any): IncomingTelegramMessage['replyToMessage'] {
  if (!reply) return undefined
  const raw = typeof reply.text === 'string' ? reply.text : reply.caption
  const text = typeof raw === 'string' && raw.trim() ? raw : undefined
  return { text, from: reply.from, messageId: reply.message_id }
}

async function poll(onMessage: (msg: IncomingTelegramMessage) => Promise<void>): Promise<void> {
  while (_polling) {
    const base = getBase()
    if (!base) {
      await sleep(5000)
      continue
    }
    try {
      const res = await fetch(`${base}/getUpdates?offset=${_offset}&timeout=30`, {
        signal: AbortSignal.timeout(35_000),
      })
      if (!res.ok) {
        await sleep(5000)
        continue
      }
      const data = (await res.json()) as any
      for (const update of data.result || []) {
        _offset = update.update_id + 1
        if (_seenUpdates.has(update.update_id)) {
          log('telegram_warn', `Skipping already-processed Telegram update ${update.update_id} (duplicate delivery).`)
          continue
        }
        _seenUpdates.add(update.update_id)
        const callback = update.callback_query
        if (callback?.data && callback?.message) {
          const callbackMsg: IncomingTelegramMessage = {
            chat: callback.message.chat,
            from: callback.from,
            text: callback.data,
          }
          if (!isAuthorizedIncomingMessage(callbackMsg)) continue
          await onMessage({
            ...callbackMsg,
            isCallback: true,
            callbackQueryId: callback.id,
            callbackData: callback.data,
            messageId: callback.message.message_id,
          })
          continue
        }
        const msg = update.message
        if (!msg?.text) continue
        if (!isAuthorizedIncomingMessage(msg)) continue
        await onMessage({
          ...msg,
          replyToMessage: normalizeReplyToMessage(msg.reply_to_message),
        })
      }
      if (data.result?.length) saveOffsetState()
    } catch (e: any) {
      if (!e.message?.includes('aborted')) {
        log('telegram_error', `Poll error: ${e.message}`)
      }
      await sleep(5000)
    }
  }
}

interface BotCommand {
  command: string
  description: string
}

const BOT_COMMANDS: BotCommand[] = [
  { command: 'help', description: 'Show commands' },
  { command: 'status', description: 'Wallet + positions snapshot' },
  { command: 'wallet', description: 'Wallet, deploy amount, HiveMind status' },
  { command: 'positions', description: 'List open positions' },
  { command: 'pool', description: 'Detailed info for one open position' },
  { command: 'close', description: 'Close one position by index' },
  { command: 'closeall', description: 'Close all open positions' },
  { command: 'set', description: 'Set note/instruction on position' },
  { command: 'config', description: 'Show important runtime config' },
  { command: 'settings', description: 'Button menu for common config' },
  { command: 'setcfg', description: 'Update persisted config key' },
  { command: 'screen', description: 'Refresh deterministic candidate list' },
  { command: 'candidates', description: 'Show latest cached candidates' },
  { command: 'deploy', description: 'Deploy candidate by cached index' },
  { command: 'briefing', description: 'Morning briefing' },
  { command: 'hive', description: 'HiveMind sync status' },
  { command: 'pause', description: 'Stop cron cycles' },
  { command: 'resume', description: 'Start cron cycles again' },
  { command: 'stop', description: 'Shut down agent' },
]

async function registerCommands(): Promise<void> {
  const base = getBase()
  if (!base) return
  try {
    await fetch(`${base}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands: BOT_COMMANDS }),
    })
    log('telegram', 'Bot commands registered')
  } catch (e: any) {
    log('telegram_warn', `Failed to register bot commands: ${e.message}`)
  }
}

interface TelegramOffsetState {
  offset: number
  seen: number[]
}

const MAX_SEEN_UPDATES = 500

/** Read the persisted getUpdates offset + recently handled update ids. */
export function readTelegramOffset(file: string): TelegramOffsetState {
  try {
    const state = loadJsonFile<Partial<TelegramOffsetState>>(file, {})
    return {
      offset: Number(state.offset) || 0,
      seen: Array.isArray(state.seen) ? state.seen.filter((n): n is number => typeof n === 'number') : [],
    }
  } catch {
    return { offset: 0, seen: [] }
  }
}

/** Persist the offset state so a restart does not replay already-handled updates. */
export function writeTelegramOffset(file: string, state: TelegramOffsetState): void {
  try {
    saveJsonFile(file, { offset: state.offset, seen: state.seen.slice(-MAX_SEEN_UPDATES) })
  } catch {
    /* best-effort */
  }
}

function offsetFilePath(): string {
  return dataPath('telegram_offset.json')
}

function loadOffsetState(): void {
  const state = readTelegramOffset(offsetFilePath())
  _offset = state.offset
  _seenUpdates = new Set(state.seen)
}

function saveOffsetState(): void {
  writeTelegramOffset(offsetFilePath(), { offset: _offset, seen: [..._seenUpdates] })
}

export function startPolling(onMessage: (msg: IncomingTelegramMessage) => Promise<void>): void {
  if (!getEffectiveToken()) return
  loadChatId()
  if (!chatId) {
    log(
      'telegram_warn',
      'TELEGRAM_CHAT_ID not set in .env or agent-config.telegramChatId — outbound notifications and inbound control disabled until configured.',
    )
  }
  _polling = true
  loadOffsetState()
  poll(onMessage) // fire-and-forget
  registerCommands()
  log('telegram', `Bot polling started (offset ${_offset}, ${_seenUpdates.size} recent ids)`)
}

export function stopPolling(): void {
  _polling = false
}

// ─── Notification helpers ────────────────────────────────────────
/**
 * Proof-of-execution guard. A deploy notification asserts that an on-chain
 * position exists; the position address and the tx signature are the proof.
 * Both are always present on a genuine success, so a missing one means there
 * was no transaction — never render it as a "Deployed" message.
 */
function assertDeployProof(position: string, tx: string): void {
  if (!position || !tx) {
    throw new Error(
      'notifyDeploy called without proof-of-execution: position and tx are both required (an unconfirmed deploy must not be reported as Deployed)',
    )
  }
}

export async function notifyDeploy({
  pair,
  amountSol,
  position,
  tx,
  priceRange,
  rangeCoverage,
  binStep,
  baseFee,
}: DeployNotification): Promise<void> {
  assertDeployProof(position, tx)
  const priceStr = priceRange
    ? `Price range: ${priceRange.min < 0.0001 ? priceRange.min.toExponential(3) : priceRange.min.toFixed(6)} – ${priceRange.max < 0.0001 ? priceRange.max.toExponential(3) : priceRange.max.toFixed(6)}\n`
    : ''
  const coverageStr = rangeCoverage
    ? `Range cover: ${fmtPct(rangeCoverage.downside_pct)} downside | ${fmtPct(rangeCoverage.upside_pct)} upside | ${fmtPct(rangeCoverage.width_pct)} total\n`
    : ''
  const poolStr =
    binStep || baseFee ? `Bin step: ${binStep ?? '?'}  |  Base fee: ${baseFee != null ? `${baseFee}%` : '?'}\n` : ''
  const posFormatted = `${position.slice(0, 8)}...`
  const txFormatted = `${tx.slice(0, 16)}...`
  const body = `Amount: ${amountSol} SOL\n${priceStr}${coverageStr}${poolStr}Position: ${posFormatted} | Tx: ${txFormatted}`
  notify('deploy', '✅', `Deployed ${pair}`, body)
  await sendPlain(
    `✅ Deployed ${pair}\n` +
      `Amount: ${amountSol} SOL\n` +
      priceStr +
      coverageStr +
      poolStr +
      `Position: ${posFormatted}\n` +
      `Tx: ${txFormatted}`,
  )
}

interface NotifyCloseArgs {
  pair: string
  pnlUsd: number
  pnlPct: number
  status?: 'realized' | 'closed_pending_swap' | 'abandoned_loss'
  solReceived?: number
}

export async function notifyClose({ pair, pnlUsd, pnlPct, status, solReceived }: NotifyCloseArgs): Promise<void> {
  const sign = pnlUsd >= 0 ? '+' : ''
  let body: string
  if (status === 'closed_pending_swap') {
    body = `PnL: ${sign}$${(pnlUsd ?? 0).toFixed(2)} (${sign}${(pnlPct ?? 0).toFixed(2)}% paper)\n⏳ Base tokens awaiting liquidation to SOL`
  } else {
    const solText = solReceived ? `\nCash: ${solReceived.toFixed(4)} SOL` : ''
    body = `PnL: ${sign}$${(pnlUsd ?? 0).toFixed(2)} (${sign}${(pnlPct ?? 0).toFixed(2)}%)${solText}`
  }
  notify('close', '🔒', `Closed ${pair}`, body)
  await sendPlain(`🔒 Closed ${pair}\n${body}`)
}

interface NotifySwapArgs {
  inputSymbol: string
  outputSymbol: string
  amountIn: string
  amountOut: string
  tx: string
  amountUsd?: number | null
}

export async function notifySwap({
  inputSymbol,
  outputSymbol,
  amountIn,
  amountOut,
  tx,
  amountUsd,
}: NotifySwapArgs): Promise<void> {
  const usdPart = amountUsd != null && !Number.isNaN(Number(amountUsd)) ? ` (~$${Number(amountUsd).toFixed(2)})` : ''
  const body = `In: ${amountIn ?? '?'}${usdPart} | Out: ${amountOut ?? '?'}\nTx: ${tx?.slice(0, 16)}...`
  notify('swap', '🔄', `Swapped ${inputSymbol} → ${outputSymbol}`, body)
  await sendPlain(
    `🔄 Swapped ${inputSymbol} → ${outputSymbol}\n` +
      `In: ${amountIn ?? '?'}${usdPart} | Out: ${amountOut ?? '?'}\n` +
      `Tx: ${tx?.slice(0, 16)}...`,
  )
}

export async function notifySwapError({
  inputSymbol,
  outputSymbol,
  reason,
  source,
  amount,
  attempts,
  abandoned,
}: {
  inputSymbol: string
  outputSymbol: string
  reason?: string
  source?: string
  amount?: number
  attempts?: number
  abandoned?: boolean
}): Promise<void> {
  const lines = [`Reason: ${reason || 'Unknown error'}`]
  if (source) lines.push(`Source: ${source}`)
  if (typeof amount === 'number') lines.push(`Amount: ${amount}`)
  if (typeof attempts === 'number') lines.push(`Attempts: ${attempts}`)
  if (abandoned) lines.push('Status: abandoned — no further retries')
  const body = lines.join('\n')
  notify('swap_error', '⚠️', `Auto-swap failed: ${inputSymbol} → ${outputSymbol}`, body)
  await sendPlain(`⚠️ Auto-swap failed: ${inputSymbol} → ${outputSymbol}\n${body}`)
}

export async function notifyLiquidationAlert({
  symbol,
  mint,
  amount,
  usd,
  reason,
  attempts,
}: {
  symbol?: string
  mint: string
  amount: number
  usd?: number | null
  reason?: string
  attempts?: number
}): Promise<void> {
  const tokenLabel = symbol || mint.slice(0, 8)
  const usdLabel = usd != null ? ` (~$${usd.toFixed(2)})` : ''
  const attemptsLabel = attempts ? ` after ${attempts} attempts` : ''
  const title = `🚨 Stranded Token Alert: ${tokenLabel}${usdLabel}`
  const body =
    `Base token left unliquidated in wallet${attemptsLabel}.\n` +
    `Mint: ${mint}\n` +
    `Amount: ${amount}\n` +
    `Reason: ${reason || 'Liquidation failed across all routes'}\n` +
    'Manual intervention recommended before liquidity drains.'
  notify('liquidation_alert', '🚨', title, body)
  await sendPlain(`${title}\n${body}`)
}

interface NotifyOutOfRangeArgs {
  pair: string
  minutesOOR: number
}

export async function notifyOutOfRange({ pair, minutesOOR }: NotifyOutOfRangeArgs): Promise<void> {
  const body = `Been OOR for ${minutesOOR} minutes`
  notify('oor', '⚠️', `Out of Range: ${pair}`, body)
  await sendPlain(`⚠️ Out of Range ${pair}\n${body}`)
}

export async function notifyTransactionError({
  type,
  pair,
  position,
  reason,
  tx,
}: {
  type: string
  pair?: string
  position?: string
  reason: string
  tx?: string
}): Promise<void> {
  const identifier = pair || (position ? position.slice(0, 8) : 'unknown')
  const title = `Transaction Failed: ${type.toUpperCase()} | ${identifier}`
  const details = tx ? `Reason: ${reason}\nTx: ${tx.slice(0, 16)}...` : `Reason: ${reason}`
  notify('tx_error', '❌', title, details)
  await sendPlain(`❌ ${title}\n${details}`)
}

function fmtPct(value: number): string {
  const n = Number(value)
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : '?'
}

// ─── Expose chatId for other adapters ──────────────────────────
export function getChatId(): string | null {
  return chatId
}

export function setChatId(id: string | null): void {
  chatId = id
  if (id) {
    saveChatId(id)
  }
}
