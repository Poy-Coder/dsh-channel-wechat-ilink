/**
 * DSH channel framework (host half) — Feishu today, any IM by adding a provider.
 *
 * Transport (WebSocket/HTTP, uploads, card primitives, message parsing) lives in
 * `providers/<id>.js`; this file owns channel behavior:
 *
 *   - tools: wechat_send_message / wechat_send_file / wechat_channel_status
 *   - inbound: provider event → verbatim user message in one DSH session
 *   - outbound: the turn's answer streams into a card and closes on `turn/end`
 *   - sessions: target resolution, `/new`, workspace attach, naming, permissions
 *
 * Adding another IM: implement the contract documented in `providers/feishu.js`,
 * register the factory in `providers/registry.js`, then set `provider: '<id>'`.
 *
 * Settings precedence (per provider), highest first:
 *   1. the row `config` in cordis.patch.yml (non-empty fields only)
 *   2. the environment (FEISHU_APP_ID / FEISHU_APP_SECRET)
 *   3. the credentials file <DSH_HOME>/feishu-channel.json
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'

import z from '@deepseek-ai/schemastery'

import { resolveProvider, providerIds } from './providers/registry.js'
import { CARD_ELEMENT_ID, credentialsFilePath } from './providers/feishu.js'
import { refreshVersionCache, updateNotice, versionCachePath } from './lib/update.js'
import { splitForPost } from './providers/post.js'

// Transport helpers stay importable from the package entry so tests and other
// callers did not have to move when the adapter was split out.
export {
  attachmentKind,
  closeCard,
  createCard,
  downloadMessageFile,
  downloadMessageImage,
  imageExtension,
  inboundFilesDir,
  parseFileContent,
  parseImageContent,
  parseInboundEvent,
  parsePostContent,
  parseTextContent,
  resolveSettings,
  sendAttachment,
  sendCard,
  sendTextMessage,
  stripMentions,
  tenantToken,
  updateCardText,
} from './providers/feishu.js'

export { providerIds, registerProvider, resolveProvider } from './providers/registry.js'

export const name = 'wechat-channel'
export const inject = ['tools']

/**
 * Row configuration schema: Settings renders these fields and rejects a bad
 * value before the plugin activates. Provider-specific knobs (appId/appSecret/
 * region/defaultChatId) stay optional here because the credentials store and
 * `~/.dsh/feishu-channel.json` remain valid sources.
 */
export const Config = z.object({
  provider: z.string().default('feishu').description('Transport adapter id (see providers/registry.js).'),
  enabled: z.boolean().default(true).description('Register the channel tools at all.'),
  inboundEnabled: z.boolean().default(false).description('Open the long connection and accept messages from the IM.'),
  sessionId: z.string().default('').description('DSH session inbound messages are delivered to.'),
  sessionMode: z.union([z.const('resume'), z.const('create'), z.const('off')]).default('resume')
    .description('resume reuses the stored session; create makes one when it is missing; off never activates one.'),
  allowedUsers: z.array(z.string()).default([]).description('Sender ids allowed to drive this channel; empty means anyone.'),
  workspacePath: z.string().default('').description('Workspace directory that owns this channel\u2019s sessions.'),
  cwd: z.string().default('').description('Working directory for sessions this channel creates.'),
  preset: z.string().default('').description('Agent preset to mount for resumed/created sessions.'),
  idleReleaseMinutes: z.number().default(30).description('Minutes of quiet before the plugin hands its agent back; 0 keeps it alive.'),
  notifyOnNew: z.boolean().default(true).description('Reply on the IM when /new creates a session.'),
  streamingCards: z.boolean().default(true).description('Stream answers into a card; off sends plain text.'),
  reconcile: z.boolean().default(true)
    .description('Catch-up poll: pull recent history on a timer to notice a socket that answers pings but delivers nothing. Turn it off to spend no quota at all — a silently deaf socket then goes unnoticed until someone reports it.'),
  answerMode: z.union([z.const('card'), z.const('native')]).default('card')
    .description('card: the answer lives in the streaming card (default). native: the card shows only progress, and each step\'s answer goes out as a native rich-text message — copyable, searchable, forwardable, and never split mid-answer.'),
  textProgressSeconds: z.number().default(30)
    .description('Channels without editable messages (WeChat): seconds without answer text before one progress message is pushed; 0 disables progress messages. Raise it if 30s feels chatty.'),
  typingRenewSeconds: z.number().default(5)
    .description('WeChat: resend the typing indicator every N seconds while a turn runs. The protocol indicator expires; the reference client renews every 5 s. 0 sends it once per turn.'),
  wsPingTimeoutSeconds: z.number().default(60)
    .description('Feishu long connection: seconds without a pong or inbound frame after a ping before the socket is treated as dead and reconnected. 0 disables the watchdog (a half-open socket then goes unnoticed).'),
  streamIntervalMs: z.number().default(900)
    .description('Channels without editable messages (WeChat): refresh interval of the live answer bubble in milliseconds. Larger is gentler on the connection, smaller looks smoother.'),
  autoReply: z.boolean().default(true).description('Deliver each turn\u2019s answer back to the originating chat.'),
  questionCards: z.boolean().default(true).description('Answer ask_user_question in Feishu with an interactive card (buttons plus a text-reply fallback).'),
  approvalPrompts: z.boolean().default(true)
    .description('Ask the chat to approve tool calls that need permission, instead of letting an unattended turn stall on an approval nobody can click. No reply counts as a refusal.'),
  approvalTimeoutSeconds: z.number().default(300)
    .description('How long an approval prompt waits for a reply before it is treated as refused.'),
  questionTimeoutSeconds: z.number().default(600).description('Seconds a question card waits for an answer before it is skipped; 0 waits forever.'),
  thinking: z.boolean().default(true).description('Show the native thinking process (reasoning and tool calls) during a turn.'),
  thinkingHidden: z.boolean().default(false).description('Hide the thinking process once the turn finishes.'),
  reactions: z.boolean().default(true).description('Acknowledge an inbound message with a reaction while the turn runs.'),
  permissionPreset: z.string().default('')
    .description('Permission preset forced on this channel\'s sessions, e.g. workspace-write or danger-full-access. Empty (the default) leaves the session policy alone — set it explicitly, because a schema default that changes between versions silently downgrades existing profiles.'),
  applyPermissionPreset: z.boolean().default(true).description('Turn the permission preset switch off.'),
  region: z.union([z.const('feishu'), z.const('lark')]).default('feishu').description('Feishu China or Lark international.'),
  appId: z.string().default('').description('Optional app id; prefer the credentials store or credentials file.'),
  appSecret: z.string().default('').description('Optional app secret; prefer the credentials store or credentials file.'),
  botToken: z.string().default('').description('WeChat (iLink) bot token; prefer ~/.dsh/wechat-channel.json written by scripts/wechat-login.mjs.'),
  accountId: z.string().default('').description('WeChat (iLink) bot account id (ilink_bot_id) paired with botToken.'),
  accounts: z.array(z.object({
    id: z.string().default(''),
    label: z.string().default(''),
    accountId: z.string().default(''),
    botToken: z.string().default(''),
    appId: z.string().default(''),
    appSecret: z.string().default(''),
    region: z.string().default(''),
    defaultChatId: z.string().default(''),
    allowedUsers: z.array(z.string()).default([]),
  })).default([])
    .description('多账号：微信条目填 accountId/botToken（botToken 也可在 wechat-accounts.json），飞书条目填 appId/appSecret。每个账号独立状态文件、独立会话，并在 workspacePath 下单独建子工作区。留空保持单账号行为。'),
  baseUrl: z.string().default('').description('Transport base URL override (iLink API host for WeChat); empty uses the provider default.'),
  defaultChatId: z.string().default('').description('Destination used when a tool call omits receiveId.'),
  logFile: z.string().default('').description('Inbound diagnostics log path.'),
  readyNotice: z.boolean().default(true).description('Send one "channel ready" message to the default chat after the inbound long connection comes up.'),
  readyNoticeCooldownHours: z.number().default(12)
    .description('Suppress the ready message when the same plugin version already announced itself within this many hours (restarts are frequent during setup; 0 always sends).'),
  problemNotices: z.boolean().default(true).description('Push a Feishu note explaining the cause when a turn fails, a message cannot be delivered, or the long connection stays down.'),
  mirrorUserMessages: z.boolean().default(true).description('Post messages typed outside Feishu (desktop GUI) into the owning chat, as "来自桌面端：<text>".'),
  logLevel: z.union([z.const('debug'), z.const('info'), z.const('warn'), z.const('error')])
    .default('info')
    .description('Minimum severity written to the diagnostics log.'),
  stateFile: z.string().default('').description('Channel state path (current session, chat memory).'),
  inboundFilesDir: z.string().default('').description('Where inbound images are saved.'),
})

/** The provider the running channel speaks through; set once in `apply`. */
let activeProvider

/**
 * Per-channel identity.
 *
 * Two channels (Feishu + WeChat) can run side by side only when everything they
 * own has its own name: workspace, state/log files, session-title prefix and
 * tool names. Every user-visible channel name in this package comes from here,
 * so a WeChat row never has to pretend it is Feishu.
 */
const CHANNEL_PROFILES = {
  // `publishName` is the npm name, which differs from the local package name: the
  // repository package is `dsh-feishu-channel` while the published one is
  // `dsh-channel-feishu`, and the version check must ask the registry for the latter.
  feishu: { label: '飞书', fileSlug: 'feishu', workspaceName: 'dsh-feishu', sessionPrefix: '飞书会话', toolPrefix: 'feishu', publishName: 'dsh-channel-feishu' },
  wechat: { label: '微信', fileSlug: 'wechat', workspaceName: 'dsh-wechat', sessionPrefix: '微信会话', toolPrefix: 'wechat', publishName: 'dsh-channel-wechat-ilink' },
}

export function channelProfile(config = {}) {
  const raw = String(config?.provider ?? '').trim()
  const id = (raw || 'feishu').toLowerCase()
  const known = CHANNEL_PROFILES[id]
  if (known) return { id, ...known }
  // An unknown provider still gets a stable identity: a filesystem-safe slug for
  // paths and tool names, and its spelling as the human label.
  const safe = id.replace(/[^a-z0-9-]/g, '') || 'channel'
  return { id, label: raw || id, fileSlug: safe, workspaceName: `dsh-${safe}`, sessionPrefix: `${raw || id} 会话`, toolPrefix: safe }
}

/** DSH home: the directory this channel keeps its state, log and credential files in. */
function dshHomeDir() {
  return String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
}

function provider() {
  if (!activeProvider) throw new Error('channel provider is not initialized')
  return activeProvider
}

const firstNonEmpty = (...values) => {
  for (const value of values) {
    const text = String(value ?? '').trim()
    if (text) return text
  }
  return ''
}

/**
 * Collect every configuration problem before touching the network, so one call
 * reports credentials and destination together instead of one at a time.
 */
function requireReadiness(settings, args) {
  const problems = []
  if (!settings.appId || !settings.appSecret) {
    problems.push(
      'missing appId/appSecret (row config, FEISHU_APP_ID / FEISHU_APP_SECRET, '
      + `or ${credentialsFilePath()})`,
    )
  }
  let target
  try {
    target = destination(settings, args)
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error))
  }
  if (problems.length > 0) throw new Error(`channel not ready: ${problems.join('; ')}`)
  return target
}

function destination(settings, args) {
  const receiveId = firstNonEmpty(args.receiveId, settings.defaultChatId)
  if (!receiveId) {
    throw new Error(
      'No destination: pass receiveId in the tool call, set defaultChatId in the row config, '
      + 'or add defaultChatId to the credentials file.',
    )
  }
  const declared = String(args.receiveIdType ?? '').trim()
  const receiveIdType = declared || (receiveId.startsWith('oc_') ? 'chat_id' : 'open_id')
  return { receiveId, receiveIdType }
}

// ---------------------------------------------------------------------------
// Outbound delivery
//
// The channel is a transport, not a prompt convention: an inbound message is
// forwarded exactly as the human typed it, and the answer travels back through
// this section instead of through a "reply to chat X with tool Y" instruction
// that would otherwise sit in the conversation log forever.
//
//   - chat memory: which Feishu chat each DSH session came from
//   - streaming card: one CardKit entity per turn, fed cumulative text
//   - finalize: `turn/end` closes the card (or falls back to a text message)
// ---------------------------------------------------------------------------

const CARD_FLUSH_MS = 200
const MAX_CARD_UPDATES = 240
const MAX_REPLY_CHARS = 15_000
const CHAT_MEMORY = new Map()
const turns = new Map()

// `agent/assistant-stream` is published on the agent's own context, so a
// plugin-level listener never receives it; subscribe once per agent.
const streamWatchers = new Map()
/** Last turn seen in a `start` frame — `chunk` and `end` frames do not carry one. */
const streamTurn = new Map()
let streamFrames = 0
const streamChunks = { text: 0, reasoning: 0, other: 0 }
let flushScheduled = 0
let flushRan = 0
const observeStats = { mismatch: 0, noFrame: 0, start: 0, end: 0, chunk: 0 }
let lastObserve = ''
let lastStreamShape = ''
// One channel runtime per account: streaming, questions and approvals resolve
// through the config that owns the session, not through a single global.
const channelRuntimes = new Map()
const runtimeKeyOf = (config) => channelStatePath(config ?? {})
function setChannelRuntime(config, runtime) { channelRuntimes.set(runtimeKeyOf(config), runtime) }
function channelRuntimeFor(config) { return channelRuntimes.get(runtimeKeyOf(config)) }
function anyChannelRuntime() {
  const all = [...channelRuntimes.values()]
  return all.length > 0 ? all[all.length - 1] : undefined
}

const describeShape = (value) => {
  if (value === null || value === undefined) return String(value)
  if (typeof value !== 'object') return typeof value
  const keys = Object.keys(value).slice(0, 12)
  const parts = keys.map((key) => {
    const inner = value[key]
    if (inner === null || inner === undefined) return `${key}:${String(inner)}`
    return `${key}:${typeof inner === 'object' ? 'obj' : typeof inner}`
  })
  return `{${parts.join(',')}}`
}

/** Counters for `/status` and the diagnostics log. */
export function streamStats() {
  return {
    frames: streamFrames,
    watchers: streamWatchers.size,
    textChunks: streamChunks.text,
    reasoningChunks: streamChunks.reasoning,
    otherChunks: streamChunks.other,
    flushScheduled,
    flushRan,
    mismatch: observeStats.mismatch,
    noFrame: observeStats.noFrame,
    start: observeStats.start,
    end: observeStats.end,
    chunk: observeStats.chunk,
  }
}

/** Subscribe the channel to one agent's live token stream (idempotent). */
export function watchAgentStreams(agent, runtime = anyChannelRuntime()) {
  const session = agent?.session
  const id = session?.id ?? agent?.id
  if (!id || streamWatchers.has(id)) return false
  if (typeof agent?.ctx?.on !== 'function') return false
  // Only the channel's own sessions matter: the target session, or any session
  // living in the channel's workspace.
  const config = runtime?.config ?? {}
  const target = String(config.sessionId ?? '').trim() || (runtime ? currentSessionId(config) : '')
  const workspace = runtime ? normalizePath(workspacePathFor(config)) : ''
  const relevant = (target && id === target) || (workspace && normalizePath(session?.header?.cwd) === workspace)
  if (!relevant) return false
  try {
    const off = agent.ctx.on('agent/assistant-stream', (payload) => {
      streamFrames += 1
      if (streamFrames === 1) {
        lastStreamShape = `payload=${describeShape(payload)} frame=${describeShape(payload?.frame)}`
        logInbound(runtime?.config ?? {}, { event: 'debug', result: 'stream-shape', shape: lastStreamShape })
      }
      // `start` carries turn/step; `chunk` and `end` do not, so remember it.
      const frame = payload?.frame
      if (frame?.type === 'start' && Number.isFinite(frame.turn)) streamTurn.set(id, frame.turn)
      const turn = Number.isFinite(frame?.turn) ? frame.turn : streamTurn.get(id)
      // DSH emits `{ frame, agent }`; the session id comes from this
      // subscription, so a payload without `agent` still resolves.
      if (runtime) observeAssistantStream(runtime.ctx, runtime.config, payload, id, turn)
    })
    streamWatchers.set(id, off)
    return true
  } catch {
    return false
  }
}

function disposeAgentStreams() {
  for (const off of streamWatchers.values()) {
    try { off?.() } catch { /* ignore */ }
  }
  streamWatchers.clear()
  streamTurn.clear()
}


function replyTargetOf(config, sessionId) {
  return CHAT_MEMORY.get(sessionId) || defaultChatIdOf(config)
}

/** Remember where a session came from, in memory and in the channel state file. */
function rememberChat(config, sessionId, { chatId, senderId }) {
  if (!sessionId || !chatId) return
  CHAT_MEMORY.set(sessionId, chatId)
  if (CHAT_MEMORY.size > 64) CHAT_MEMORY.delete(CHAT_MEMORY.keys().next().value)
  try {
    const state = readChannelState(config)
    const chats = { ...(state.chats ?? {}), [sessionId]: { chatId, senderId: String(senderId ?? ''), at: Date.now() } }
    // A message arriving from a chat proves the bot is in it, so a chat that was
    // once marked dead is usable again.
    const stale = String(state.staleDefaultChatId ?? '').trim()
    writeChannelState(config, { chats, ...(stale && stale === chatId ? { staleDefaultChatId: '' } : {}) })
  } catch {
    // Chat memory is a convenience; never let it block delivery.
  }
}

/** Restore the persisted session→chat map (survives restarts). */
function loadChatMemory(config) {
  let state = {}
  try { state = readChannelState(config) } catch { state = {} }
  for (const [sessionId, info] of Object.entries(state.chats ?? {})) {
    const chatId = String(info?.chatId ?? '').trim()
    if (sessionId && chatId) CHAT_MEMORY.set(sessionId, chatId)
  }
}

/** The config whose state file belongs to one account id (the row config if unknown). */
function scopeForAccountId(config, accountId) {
  const wanted = String(accountId ?? '').trim()
  if (!wanted) return config
  for (const account of allChannelAccounts(config)) {
    if (account.id === wanted || account.accountId === wanted || account.appId === wanted) {
      return configForAccount(config, account)
    }
  }
  return config
}

/**
 * The default chat this deployment may send to.
 *
 * A Feishu chat id belongs to the app that was added to it, so after a re-scan
 * creates a new app the remembered `defaultChatId` names a conversation the bot is
 * not in: every send answers 230002 "Bot/User can NOT be out of the chat" while the
 * long connection still reports ready (issue #10). The login script clears the value
 * on an app change; this covers a value that came from the row config or from a
 * credentials file written before that fix — it is ignored until it changes, and
 * the status report says why.
 */
function usableChatTarget(config, accountId, chatId) {
  const target = String(chatId ?? '').trim()
  if (!target) return ''
  try {
    if (String(readChannelState(scopeForAccountId(config, accountId)).staleDefaultChatId ?? '').trim() === target) {
      return ''
    }
  } catch { /* an unreadable state file must not block sending */ }
  return target
}

/** The default chat, or '' when the remembered one belongs to a previous app. */
export function defaultChatIdOf(config, accountId = config?.accountId) {
  let chatId = ''
  try {
    chatId = String(provider().settings(accountId)?.defaultChatId ?? '').trim()
  } catch { chatId = '' }
  return usableChatTarget(config, accountId, chatId)
}

/** Feishu's answer for "the bot is not a member of that chat". */
const BOT_NOT_IN_CHAT = 230002
const isBotNotInChat = (error) => errorText(error).includes(String(BOT_NOT_IN_CHAT))

/**
 * Forget a session→chat binding the bot can no longer post into.
 *
 * 230002 is not transient: the bot was removed from the chat, or the chat belongs
 * to a previous app. Keeping the binding makes every later reply fail the same way,
 * so drop it — the next message from a chat that does work rebinds it — and mark it
 * as a dead default when it is the configured one.
 * @returns {number} bindings forgotten
 */
export function forgetChatTarget(config, chatId) {
  const target = String(chatId ?? '').trim()
  if (!target) return 0
  for (const [sessionId, id] of [...CHAT_MEMORY]) {
    if (id === target) CHAT_MEMORY.delete(sessionId)
  }
  let forgotten = 0
  try {
    const state = readChannelState(config)
    const chats = state.chats && typeof state.chats === 'object' ? state.chats : {}
    const kept = {}
    let changed = false
    for (const [sessionId, info] of Object.entries(chats)) {
      if (String(info?.chatId ?? '').trim() === target) { changed = true; forgotten += 1; continue }
      kept[sessionId] = info
    }
    if (changed) writeChannelState(config, { chats: kept })
    const configured = String(provider().settings(config.accountId)?.defaultChatId ?? '').trim()
    if (configured === target && String(state.staleDefaultChatId ?? '').trim() !== target) {
      writeChannelState(config, { staleDefaultChatId: target, staleDefaultChatAt: Date.now() })
    }
  } catch { /* best effort: the caller still rethrows the original error */ }
  logInbound(config, {
    event: 'outbound', result: 'chat-unreachable', level: 'warn', chatId: target, forgottenSessions: forgotten,
  })
  return forgotten
}

/**
 * Clear the stale marker once something proves the chat is reachable again.
 *
 * The marker is written on a single 230002, but that error can be transient (or
 * the chat can be re-opened) while the socket stays ready. Only evidence about
 * the *same* chat clears it: a successful status probe, a successful send, or
 * an inbound event from that chat. A failed or inconclusive check must leave it
 * alone, and the configured chat id itself is never rewritten here.
 *
 * @param {object} config scope config whose state file owns the marker
 * @param {string} chatId the chat proved reachable
 * @param {string} source where the proof came from, for the diagnostics log
 * @returns {boolean} true when a stale marker was cleared
 */
export function noteChatReachable(config, chatId, source = '') {
  const target = String(chatId ?? '').trim()
  if (!target) return false
  try {
    const state = readChannelState(config)
    if (String(state.staleDefaultChatId ?? '').trim() !== target) return false
    const cleared = writeChannelState(config, { staleDefaultChatId: '', staleDefaultChatAt: 0 })
    if (cleared) {
      logInbound(config, {
        event: 'channel', result: 'default-chat-recovered', chatId: target, source: String(source || 'unknown'),
      })
    }
    return cleared
  } catch {
    return false
  }
}

/**
 * Re-probe a default chat marked stale by a failed send.
 *
 * `provider.checkStatus` has already verified that the bot can read the chat in
 * question (Feishu's `probeChatUsable` returns `defaultChatUsable: true` only
 * for an explicit successful history pull). Anything else — an unreachable
 * chat, a scope error, a network failure, a provider without the probe — keeps
 * the marker and returns false. The caller decides when to ask again.
 *
 * @param {object} config scope config whose state file owns the marker
 * @returns {Promise<boolean>} true when a probe cleared the stale marker
 */
export async function recoverStaleDefaultChat(config, signal) {
  let stale = ''
  try { stale = String(readChannelState(config).staleDefaultChatId ?? '').trim() } catch { return false }
  if (!stale) return false
  try {
    if (typeof provider().checkStatus !== 'function') return false
    const result = await provider().checkStatus(signal, config.accountId)
    if (result?.defaultChatUsable !== true) return false
    return noteChatReachable(config, result.defaultChatId || stale, 'recovery-probe')
  } catch {
    return false
  }
}

/**
 * Watch outbound sends for a dead chat target.
 *
 * Every outbound path (mirror, card attach, plain reply, attachments, thinking
 * process) goes through the provider, so wrapping it once covers all of them,
 * including the tools. The wrapper only observes failures and rethrows untouched.
 */
function guardDeadChatTargets(config, active) {
  if (!active || typeof active !== 'object') return
  const observe = (accountId, chatId, error) => {
    try {
      if (!isBotNotInChat(error)) return
      forgetChatTarget(scopeForAccountId(config, accountId), chatId)
    } catch { /* never mask the provider's own error */ }
  }
  const wrap = (owner, method, chatOf) => {
    const original = owner?.[method]
    if (typeof original !== 'function') return
    owner[method] = async function guarded(...args) {
      let result
      try {
        result = await original.apply(this, args)
      } catch (error) {
        observe(args[0]?.accountId, chatOf(args[0]), error)
        throw error
      }
      // The same call succeeding is proof the earlier 230002 is over. Clear
      // the marker in the state file that owns this account's chat id.
      try {
        noteChatReachable(scopeForAccountId(config, args[0]?.accountId), chatOf(args[0]), 'send-ok')
      } catch { /* a bookkeeping failure must never fail a sent message */ }
      return result
    }
  }
  wrap(active, 'sendText', (input) => input?.chatId)
  wrap(active, 'sendRichText', (input) => input?.chatId)
  wrap(active, 'sendAttachment', (input) => input?.chatId)
  wrap(active, 'cotCreate', (input) => input?.chatId)
  wrap(active.card, 'attach', (input) => input?.chatId)
}

/**
 * Drop the state that belongs to a previous Feishu app.
 *
 * open_id and chat_id are scoped to one app, so a re-scan that creates a new app
 * invalidates everything the channel remembered: the session→chat map, the bound
 * owner and the queued inbound messages all name the old app, where the new bot is
 * not a member. Left in place, the status read "ready" while every send failed with
 * 230002 and every inbound message was dropped as `sender not in allowedUsers`
 * (issue #10). Recording which app owns the state makes the next app switch
 * self-healing. The allowlist itself is the operator's decision: it is reported,
 * never rewritten.
 * @returns {boolean} true when stale state was dropped
 */
export function reconcileAppScope(config) {
  let appId = ''
  let defaultChatId = ''
  try {
    const settings = provider().settings(config.accountId) ?? {}
    appId = String(settings.appId ?? '').trim()
    defaultChatId = String(settings.defaultChatId ?? '').trim()
  } catch { return false }
  if (!appId) return false
  let state = {}
  try { state = readChannelState(config) } catch { return false }
  const recorded = String(state.appId ?? '').trim()
  if (recorded === appId) return false
  if (!recorded) {
    // First start after this field existed: it names the app the state belongs to.
    writeChannelState(config, { appId })
    return false
  }
  const chats = state.chats && typeof state.chats === 'object' ? state.chats : {}
  for (const sessionId of Object.keys(chats)) CHAT_MEMORY.delete(sessionId)
  // The session→chat map, the owner and the queue name ids of the previous login,
  // so they go for every provider. Whether the *default chat* died with it is a
  // provider question: a Feishu chat_id belongs to the app (dead), a WeChat default
  // chat is the person's user id (may still work from a new bot).
  const scoped = provider().defaultChatScopedToLogin !== false
  const staleDefaultChatId = scoped
    ? (defaultChatId || String(state.staleDefaultChatId ?? '').trim())
    : ''
  writeChannelState(config, {
    appId,
    chats: {},
    owner: undefined,
    pendingInbound: [],
    staleDefaultChatId,
    ...(staleDefaultChatId ? { staleDefaultChatAt: Date.now() } : {}),
    appChangedFrom: recorded,
    appChangedAt: Date.now(),
  })
  logInbound(config, {
    event: 'channel', result: 'app-changed', level: 'warn',
    appId, previousAppId: recorded, droppedChats: Object.keys(chats).length,
    ...(staleDefaultChatId ? { staleDefaultChatId } : {}),
  })
  return true
}

/** Session events arrive hot; the state file is read at most once a second. */
let activeCache = { key: '', value: '', at: 0 }
function activeSessionId(config) {
  const key = `${channelStatePath(config ?? {})}|${String(config?.sessionId ?? '')}`
  const now = Date.now()
  if (activeCache.key === key && now - activeCache.at < 1_000) return activeCache.value
  activeCache = { key, value: currentSessionId(config), at: now }
  return activeCache.value
}
function invalidateActiveSession() {
  activeCache = { key: '', value: '', at: 0 }
}

function turnRecord(sessionId, turn) {
  const key = `${sessionId}|${turn}`
  let record = turns.get(key)
  if (record) return record
  record = {
    key, sessionId, turn,
    committed: '', stepStream: '', stepBlocks: new Set(),
    card: undefined, cardFailed: false, sentByTool: false, lastCardText: '', updates: 0,
    backoffUntil: 0, cardCreating: undefined, timer: undefined, lastSentAt: 0, phase: 'thinking',
    activity: '', toolSteps: 0, startedAt: Date.now(), heartbeat: undefined, footerText: '等待回答',
  }
  turns.set(key, record)
  if (turns.size > 64) {
    const oldest = turns.keys().next().value
    if (oldest !== key) turns.delete(oldest)
  }
  return record
}

function textOfMessage(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

/** Shown from turn start until the first answer token arrives. */
const THINKING_TEXT = '思考中…'

/** Footer once the answer text starts streaming (the card opens on 等待回答). */
const FOOTER_STREAMING = '回复中'

/** How often the placeholder card refreshes its elapsed time while thinking. */
const PROGRESS_HEARTBEAT_MS = 10_000

/** The answer text committed so far, without any placeholder. */
function answerTextOf(record) {
  const head = String(record.committed ?? '').trimEnd()
  const tail = String(record.stepStream ?? '')
  return [head, tail].filter(Boolean).join(head && tail ? '\n\n' : '')
}

/**
 * Placeholder body for a turn that has no answer yet.
 *
 * A tool-heavy turn can spend minutes before the first token, and a card that
 * only says 思考中… looks frozen. The placeholder therefore names the tool that
 * is running, counts the calls, and ticks the elapsed time.
 */
export function progressText(record, now = Date.now()) {
  const lines = [THINKING_TEXT]
  const seconds = Math.max(0, Math.round((now - (record?.startedAt ?? now)) / 1000))
  const meta = []
  // What the user can act on: which tool is running, how many ran, how long it has
  // been. A live card is already on screen, so no "type /why" pointer here — that
  // belongs to plain-text channels, which only get one bubble every few minutes.
  if (record?.activity) meta.push(`正在执行 ${record.activity}`)
  if ((record?.toolSteps ?? 0) > 0) meta.push(`已调用 ${record.toolSteps} 个工具`)
  if (seconds >= 5) meta.push(`已用时 ${seconds}s`)
  if (meta.length > 0) lines.push('', `<font color="grey">${meta.join(' · ')}</font>`)
  return lines.join('\n')
}

/**
 * One line answering "why has nothing come back yet".
 *
 * Deliberately terse: the two things a waiting person wants are what it is doing and
 * whether anything is wrong. Everything else (queue depth, retry counts, session ids)
 * belongs in `/status` and the log, not in a chat bubble.
 */
export function whyText(config, sessionId, now = Date.now()) {
  const record = liveTurnOf(sessionId)
  if (!record) return '当前没有正在跑的回合 · 正常'
  const seconds = Math.max(0, Math.round((now - (record.startedAt ?? now)) / 1000))
  const what = record.activity
    ? `正在执行 ${record.activity}`
    : record.phase === 'answering' ? '正在输出回答' : '正在思考'
  return `${what} · ${seconds}s · ${whyNote(config, sessionId, record)}`
}

/** The live turn record of one session, if a turn is running. */
function liveTurnOf(sessionId) {
  if (!sessionId) return undefined
  let latest
  for (const record of turns.values()) {
    if (record.sessionId !== sessionId) continue
    if (record.closed) continue
    if (!latest || Number(record.turn ?? 0) > Number(latest.turn ?? 0)) latest = record
  }
  return latest
}

/** `正常`, or the one thing that is actually wrong. */
function whyNote(config, sessionId, record) {
  if ([...pendingApprovals.values()].some((item) => item.sessionId === sessionId && !item.done)) return '等待你的批准'
  if ([...pendingQuestions.values()].some((item) => item.sessionId === sessionId && !item.done)) return '等待你的回答'
  if (record?.cardFailed) return '卡片发送失败，已改用文字'
  return '正常'
}

/**
 * Deliver one step's answer as a native rich-text message.
 *
 * In `native` mode the card shows only progress, and the answer arrives as a normal
 * message: copyable, searchable, forwardable, and never truncated at a card boundary.
 * A multi-step turn therefore reads as several messages in order, which is exactly
 * what a long task looks like to the person following it.
 */
async function sendNativeAnswer(ctx, config, record, text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return false
  const chatId = replyTargetOf(config, record.sessionId)
  if (!chatId) return false
  if (typeof provider().sendRichText !== 'function') return false
  let delivered = 0
  for (const post of splitForPost(trimmed)) {
    try {
      const sent = await provider().sendRichText({ chatId, post, accountId: config.accountId })
      delivered += 1
      logInbound(config, {
        event: 'answer', result: 'sent', sessionId: record.sessionId, turn: record.turn,
        mode: 'native', messageId: String(sent?.messageId ?? ''),
      })
    } catch (error) {
      logInbound(config, {
        event: 'answer', result: 'post-failed', sessionId: record.sessionId, turn: record.turn,
        reason: errorText(error),
      })
      // One fallback, and only for a part that never landed: plain text is worse
      // than a rich message but far better than silence.
      try {
        await provider().sendText({ chatId, text: plainTextFromMarkdown(trimmed), accountId: config.accountId })
        delivered += 1
      } catch (fallbackError) {
        warnTo(ctx, `native answer failed: ${errorText(fallbackError)}`)
        return delivered > 0
      }
      break
    }
  }
  return delivered > 0
}

/** The text a card/text reply should carry right now: committed steps + live deltas. */
function replyText(record) {
  // native answers leave the card to the progress line only: the answer itself is
  // delivered as its own message the moment each step finishes.
  if (record?.nativeAnswer) return progressText(record)
  const joined = answerTextOf(record)
  if (!joined) return record.phase === 'answering' ? '' : progressText(record)
  if (joined.length <= MAX_REPLY_CHARS) return joined
  return `${joined.slice(0, MAX_REPLY_CHARS)}\n\n…（内容过长，已截断）`
}

/**
 * Last-resort plain-text rendering: a text message is not markdown, so the
 * fallback strips the syntax instead of showing `**bold**` and `## heading`.
 */
export function plainTextFromMarkdown(text) {
  return String(text ?? '')
    .replace(/^#{1,6}\s+/gm, '')
    // A picture in a plain-text message would arrive as raw `![alt](path)`, and a
    // local path means nothing in the chat: name it instead of pasting the syntax.
    .replace(/!\[([^\]\n]*)\]\([^)\n]*\)/g, (_, alt) => {
      const label = String(alt ?? '').trim()
      return label ? `[图片：${label}]` : '[图片]'
    })
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`{1,3}([^`]+)`{1,3}/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .replace(/^\s*>\s?/gm, '')
    .trim()
}

function summaryOf(text) {  const line = String(text ?? '').split('\n').map((value) => value.trim()).find(Boolean) ?? 'DSH'
  return line.length > 40 ? `${line.slice(0, 40)}…` : line
}

/**
 * Create the turn's card exactly once, even when several flushes race: without
 * the single-flight guard two in-flight flushes each created a card, the chat
 * rate limit kicked in (230020), and the reply fell back to text as well.
 */
async function ensureCard(record, ctx, config) {
  if (record.card) return record.card
  if (record.cardFailed) return undefined
  if (record.cardCreating) return await record.cardCreating
  const chatId = replyTargetOf(config, record.sessionId)
  if (!chatId) return undefined
  const text = replyText(record)
  record.cardCreating = (async () => {
    const attempt = async () => {
      const cardId = await provider().card.create({ text, summary: summaryOf(text), accountId: config.accountId })
      const messageId = await provider().card.attach({ chatId, cardId, accountId: config.accountId })
      return { cardId, messageId }
    }
    try {
      let created
      try {
        created = await attempt()
      } catch (error) {
        // A single network blip used to lose the whole card; treat it like a
        // rate limit and retry once.
        if (!isRateLimited(error) && !isTransientNetworkError(error)) throw error
        // Chat-level limits are transient: wait once and retry before giving up.
        await new Promise((resolve) => { const t = setTimeout(resolve, 1_500); t.unref?.() })
        created = await attempt()
      }
      record.card = { cardId: created.cardId, messageId: created.messageId, sequence: 1 }
      record.lastCardText = text
      record.lastSentAt = Date.now()
      // Remember the card on disk too: if the process dies mid-turn, the next start
      // can close that card instead of leaving 「思考中…」 on screen forever.
      writeRuntimeMarker(config, {
        activeTurn: {
          sessionId: record.sessionId,
          turn: record.turn,
          at: Date.now(),
          cardId: created.cardId,
          messageId: created.messageId,
          chatId,
        },
      })
      logInbound(config, {
        event: 'card', result: 'created', sessionId: record.sessionId, turn: record.turn,
        cardId: created.cardId, messageId: created.messageId, chatId,
      })
      return record.card
    } catch (error) {
      record.cardFailed = true
      warnTo(ctx, `streaming card failed, will fall back to text: ${errorText(error)}`)
      logInbound(config, {
        event: 'card', result: 'create-failed', sessionId: record.sessionId, turn: record.turn, reason: errorText(error),
      })
      return undefined
    } finally {
      record.cardCreating = undefined
    }
  })()
  return await record.cardCreating
}

/** Keep the placeholder card's elapsed time moving while the turn has no text. */
function startProgressHeartbeat(record, ctx, config) {
  if (record.heartbeat) return
  const timer = setInterval(() => {
    // Stop the moment this turn is no longer live: a disposed plugin leaves its
    // records behind, and a surviving 10 s heartbeat would log forever.
    if (!turns.has(record.key) || record.cardFailed || !record.card || record.phase !== 'thinking') {
      clearInterval(timer)
      if (record.heartbeat === timer) record.heartbeat = undefined
      return
    }
    scheduleCardFlush(record, ctx, config)
  }, PROGRESS_HEARTBEAT_MS)
  timer.unref?.()
  record.heartbeat = timer
}

/** Drop every per-turn timer; a disposed plugin must leave nothing ticking. */
function disposeTurnTimers() {
  for (const record of turns.values()) {
    if (record.timer) { clearTimeout(record.timer); record.timer = undefined }
    if (record.heartbeat) { clearInterval(record.heartbeat); record.heartbeat = undefined }
  }
  turns.clear()
}

/** Coalesce stream deltas: one Feishu write per CARD_FLUSH_MS at most. */
function scheduleCardFlush(record, ctx, config) {
  // The turn is over: `finalizeTurn` owns the card and writes the last text.
  if (record.closed) return
  if (record.timer) return
  // Feishu documents ~8 card writes/second; 200 ms keeps us well under it, and a
  // rate-limit answer pushes the next write out by the backoff instead of
  // spamming.
  if (record.updates >= MAX_CARD_UPDATES) return
  flushScheduled += 1
  const delay = Math.max(
    0,
    CARD_FLUSH_MS - (Date.now() - record.lastSentAt),
    (record.backoffUntil ?? 0) - Date.now(),
  )
  record.timer = setTimeout(() => {
    record.timer = undefined
    void flushCard(record, ctx, config)
  }, delay)
  record.timer.unref?.()
}

const isRateLimited = (error) => /230020|frequency limit|rate limit/i.test(String(error?.message ?? error))
/** Feishu rejected a stale sequence number: another write bumped it first. */
const isSequenceConflict = (error) => /300317|sequence number compare failed/i.test(String(error?.message ?? error))
/** A one-off network blip that is worth one retry before losing the card. */
const isTransientNetworkError = (error) => /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network error/i.test(String(error?.message ?? error))

/**
 * Feishu closes a streaming card after a while; further element writes get 300309.
 *
 * `200850 card streaming timeout` is the same event seen from the other side: the card
 * stopped accepting streaming writes. It must be classified here too, otherwise the
 * first timeout takes the "give up" branch, sets `cardFailed`, and the recovery path
 * below can never run — which is exactly what a 19-minute turn hit on 2026-11-24.
 */
const isStreamingClosed = (error) => /300309|200850|streaming mode is closed|card streaming timeout/i.test(String(error?.message ?? error))

/**
 * Serialize every write to one card.
 *
 * Feishu numbers writes per card entity and rejects one whose sequence is not
 * greater than the last application (`300317 sequence number compare failed`).
 * The 200 ms flush timer and `finalizeTurn` both write to the same entity: with
 * two requests in flight, Feishu can receive the later-numbered one first and
 * the earlier one dies. When that earlier one is the close, the turn ends as
 * two cards — the stale streaming card plus a re-posted answer. One FIFO chain
 * per card makes "allocation order === delivery order" structural.
 */
function cardWrite(record, task) {
  const next = (record.writeChain ?? Promise.resolve()).then(task)
  record.writeChain = next.then(() => {}, () => {})
  return next
}

/**
 * One streaming write: content, then the footer flip.
 *
 * Runs inside `cardWrite`, so no close can slip in between these two writes,
 * and re-checks `record.closed` because `finalizeTurn` may have taken the card
 * while this task was queued.
 */
async function writeProgressCard(record, card, text) {
  if (record.closed) return
  let retried = false
  for (;;) {
    try {
      card.sequence += 1
      await provider().card.update({ cardId: card.cardId, content: text, sequence: card.sequence })
      break
    } catch (error) {
      // Another write bumped the sequence first: retry once with a fresh number
      // instead of freezing the card mid-answer (the "回答烂尾" symptom).
      if (!isSequenceConflict(error) || retried) throw error
      retried = true
    }
  }
  record.lastCardText = text
  record.updates = (record.updates ?? 0) + 1
  record.lastSentAt = Date.now()
  // The footer opens on 等待回答 (nothing has streamed yet) and switches here
  // the first time real answer text lands.
  if (record.phase === 'answering' && record.footerText !== FOOTER_STREAMING) {
    try {
      card.sequence += 1
      await provider().card.update({
        cardId: card.cardId,
        content: `<font color="grey">${FOOTER_STREAMING}</font>`,
        sequence: card.sequence,
        elementId: 'note_1',
      })
      record.footerText = FOOTER_STREAMING
    } catch { /* footer is cosmetic */ }
  }
}

async function flushCard(record, ctx, config) {
  flushRan += 1
  const text = replyText(record)
  if (!text.trim()) return
  // Coalesce: a flush scheduled while one is already queued only repeats the
  // same text, and a second concurrent PATCH would fight over the sequence.
  if (record.flushing) {
    record.flushPending = true
    return
  }
  const card = await ensureCard(record, ctx, config)
  if (!card) return
  if (text === record.lastCardText) return
  record.flushing = true
  try {
    await cardWrite(record, () => writeProgressCard(record, card, text))
  } catch (error) {
    if (isRateLimited(error)) {
      // Keep the card: slow down instead of dropping to text, which would need
      // another message and hit the same limit.
      record.backoffUntil = Date.now() + 2_000
      logInbound(config, {
        event: 'card', result: 'rate-limited', sessionId: record.sessionId, turn: record.turn, sequence: card.sequence,
      })
    } else if (isStreamingClosed(error) && (record.recreations ?? 0) < 6) {
      // Feishu closes a streaming card after roughly ten to twenty minutes; a long turn
      // then loses its card. Start a fresh one and keep writing there instead of
      // degrading to a plain-text message (which would print raw markdown). Six
      // recreations cover roughly two hours; `cardFailed` must be cleared or `ensureCard`
      // refuses to build the replacement.
      record.recreations = (record.recreations ?? 0) + 1
      record.card = undefined
      record.cardFailed = false
      record.lastCardText = ''
      record.backoffUntil = Date.now() + 1_000
      logInbound(config, {
        event: 'card', result: 'streaming-closed', sessionId: record.sessionId, turn: record.turn,
        recreation: record.recreations, reason: errorText(error),
      })
      scheduleCardFlush(record, ctx, config)
    } else {
      record.cardFailed = true
      warnTo(ctx, `card text update failed: ${errorText(error)}`)
      logInbound(config, {
        event: 'card', result: 'update-failed', sessionId: record.sessionId, turn: record.turn, reason: errorText(error),
      })
    }
  } finally {
    record.flushing = false
    if (record.flushPending) {
      record.flushPending = false
      scheduleCardFlush(record, ctx, config)
    }
  }
}

/**
 * Post a finished answer as its own card so it lands below the question cards,
 * and turn the original turn card into a pointer to it.
 */
async function postAnswerBelow(ctx, config, chatId, record, text) {
  try {
    const cardId = await provider().card.create({ text, summary: summaryOf(text), accountId: config.accountId })
    await provider().card.attach({ chatId, cardId, accountId: config.accountId })
    // This card is born complete, so its footer never claims to be waiting.
    try {
      await provider().card.update({
        cardId, content: '<font color="grey">完成</font>', sequence: 1, elementId: 'note_1',
      })
    } catch { /* footer is cosmetic */ }
    await provider().card.close({ cardId, sequence: 2, summary: summaryOf(text) })
    if (record.card) {
      const prior = record.card
      try {
        // The pointer text goes through the same card chain as any late delta:
        // it is the last write this card will ever take.
        await cardWrite(record, async () => {
          prior.sequence += 1
          await provider().card.update({
            cardId: prior.cardId,
            content: '<font color="grey">本轮回答见下方 ↓</font>',
            sequence: prior.sequence,
          })
          prior.sequence += 1
          await provider().card.close({
            cardId: prior.cardId, sequence: prior.sequence, summary: '回答见下方',
          })
        })
      } catch { /* the new card already carries the answer */ }
    }
    return cardId
  } catch (error) {
    warnTo(ctx, `posting the answer below the questions failed: ${errorText(error)}`)
    return ''
  }
}

/**
 * The last writes of a turn: land the full text, flip the footer, freeze the card.
 *
 * `replay` is only true on the first attempt. The engine can hand over the whole
 * answer in one burst, which would land as a single jump; replaying it in slices
 * keeps the "typing" illusion. A retry must not replay — the reader has already
 * watched it once.
 */
async function applyFinalCard(record, card, text, replay) {
  const shown = String(record.lastCardText ?? '').length
  const burst = replay && (record.updates ?? 0) < 8 && text.length > 80 && shown < text.length
  if (burst) {
    // ~10 characters per tick, 150 ms apart, with the network round trip
    // subtracted so the cadence does not stretch to RTT + sleep.
    const tick = 150
    const size = Math.max(6, Math.ceil(text.length / 40))
    for (let end = Math.min(shown + size, text.length); end < text.length; end += size) {
      const started = Date.now()
      card.sequence += 1
      await provider().card.update({
        cardId: card.cardId, content: text.slice(0, end), sequence: card.sequence,
      })
      record.updates = (record.updates ?? 0) + 1
      const spent = Date.now() - started
      await new Promise((resolve) => { const t = setTimeout(resolve, Math.max(0, tick - spent)); t.unref?.() })
    }
    record.lastCardText = ''
  }
  if (text !== record.lastCardText) {
    card.sequence += 1
    await provider().card.update({ cardId: card.cardId, content: text, sequence: card.sequence })
    record.lastCardText = text
  }
  // Footer flips from "streaming" to "done" before the card freezes.
  try {
    card.sequence += 1
    await provider().card.update({
      cardId: card.cardId,
      content: '<font color="grey">完成</font>',
      sequence: card.sequence,
      elementId: 'note_1',
    })
  } catch { /* footer is cosmetic */ }
  card.sequence += 1
  try {
    await provider().card.close({
      cardId: card.cardId, sequence: card.sequence, summary: summaryOf(text),
    })
  } catch (error) {
    // The final write is the one that must land: back off once, then retry.
    // A single network blip used to lose the whole card; treat it like a rate
    // limit and retry once.
    if (!isRateLimited(error) && !isTransientNetworkError(error)) throw error
    await new Promise((resolve) => { const t = setTimeout(resolve, 1_500); t.unref?.() })
    card.sequence += 1
    await provider().card.close({
      cardId: card.cardId, sequence: card.sequence, summary: summaryOf(text),
    })
  }
}

/**
 * Close the turn card, retrying the one failure that means "still alive".
 *
 * A sequence conflict means another write landed at Feishu first; the card has
 * not been closed, so closing again with a higher number finishes it. Anything
 * else (a dead streaming entity, a revoked permission) is left to the caller,
 * which re-posts the answer as a fresh card.
 */
async function writeFinalCard(record, card, text) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await cardWrite(record, () => applyFinalCard(record, card, text, attempt === 0))
    } catch (error) {
      if (!isSequenceConflict(error) || attempt >= 2) throw error
    }
  }
}

/**
 * Close one turn: finish the card that already carries the answer, or send the
 * answer as a plain text message when cards are off or unavailable.
 */
export async function finalizeTurn(ctx, config, sessionId, turn, reason) {
  const key = `${sessionId}|${turn}`
  const record = turns.get(key)
  if (!record) return
  turns.delete(key)
  // From here the turn card belongs to this function. A delta that arrives late
  // must not queue another streaming write behind (or ahead of) the close.
  record.closed = true
  if (record.timer) {
    clearTimeout(record.timer)
    record.timer = undefined
  }
  if (record.heartbeat) {
    clearInterval(record.heartbeat)
    record.heartbeat = undefined
  }
  // Drop the acknowledgement reaction now that the turn is over.
  const ack = ackReactions.get(sessionId)
  if (ack) {
    ackReactions.delete(sessionId)
    void provider().removeReaction(ack).catch(() => {})
  }
  const text = replyText(record).trim()
  const chatId = replyTargetOf(config, sessionId)
  const cardsOn = config.streamingCards !== false
  const failure = failureTextOf(reason)

  // A turn that failed *after* producing part of an answer still ships that part,
  // so the failure needs its own line — otherwise the cut-off reads as an ending.
  if (failure && text) {
    void notifyProblem(config, {
      key: `turn:${sessionId}`,
      title: '这一轮中途出错了',
      detail: `会话 ${sessionId.slice(0, 22)} 第 ${turn} 轮：${failure}\n`
        + '上面是出错前已经生成的部分，重发那条消息可以重试。',
      chatId,
    })
  }

  // Nothing but the placeholder: finish the card with the cause instead of
  // leaving a "thinking" card open forever.
  if (!answerTextOf(record).trim()) {
    if (cardsOn && record.card) {
      const note = failure ? `⚠️ 这一轮出错了：${failure}` : '（没有产生文字回答）'
      const card = record.card
      try {
        await cardWrite(record, async () => {
          card.sequence += 1
          await provider().card.update({ cardId: card.cardId, content: note, sequence: card.sequence })
          card.sequence += 1
          await provider().card.close({ cardId: card.cardId, sequence: card.sequence, summary: note })
        })
        logInbound(config, {
          event: 'card', result: 'closed', sessionId, turn, cardId: card.cardId,
          chars: 0, updates: record.updates ?? 0, note: failure ? 'failed' : 'empty',
        })
        return
      } catch (error) {
        warnTo(ctx, `card close (empty) failed: ${errorText(error)}`)
      }
    }
    if (failure && chatId) {
      try {
        await sendChannelText(config, chatId, `这一轮出错了：${failure}\n重发那条消息可以重试。`)
      } catch { /* best effort */ }
    }
    return
  }

  // native mode: every step already went out as its own message, so the card only
  // closes itself — writing the progress line into it as "the answer" would be a lie.
  if (record.nativeAnswer) {
    if (failure) {
      void notifyProblem(config, {
        key: `turn:${sessionId}`,
        title: '这一轮中途出错了',
        detail: `会话 ${sessionId.slice(0, 22)} 第 ${turn} 轮：${failure}\n`
          + '上面是出错前已经发出的部分，重发那条消息可以重试。',
        chatId,
      })
    }
    if (cardsOn && record.card) {
      const card = record.card
      try {
        // Only the footer moves: writing an empty body is rejected by Feishu
        // ("99992402 field validation failed"), which used to abort the whole close
        // and leave the card frozen on 回复中.
        await cardWrite(record, async () => {
          card.sequence += 1
          await provider().card.update({
            cardId: card.cardId,
            content: failure ? '<font color="grey">出错</font>' : '<font color="grey">完成</font>',
            sequence: card.sequence,
            elementId: 'note_1',
          })
          card.sequence += 1
          await provider().card.close({
            cardId: card.cardId,
            sequence: card.sequence,
            summary: failure ? '这一轮出错' : '已完成',
          })
        })
        logInbound(config, {
          event: 'card', result: 'closed', sessionId, turn, cardId: card.cardId,
          updates: record.updates ?? 0, mode: 'native',
        })
      } catch (error) {
        logInbound(config, { event: 'card', result: 'close-failed', sessionId, turn, reason: errorText(error) })
      }
    }
    return
  }

  // A turn that asked a question posted its question cards *below* the turn
  // card, so updating the turn card would land the answer above them and read as
  // silence. Post the answer as a fresh card underneath instead.
  if (cardsOn && record.askedQuestion && chatId) {
    const posted = await postAnswerBelow(ctx, config, chatId, record, text)
    if (posted) {
      logInbound(config, {
        event: 'card', result: 'answered-below', sessionId, turn, cardId: posted,
        chars: text.length, turnCard: record.card?.cardId ?? '',
      })
      return
    }
  }

  if (cardsOn) {
    const card = await ensureCard(record, ctx, config)
    if (card) {
      try {
        await writeFinalCard(record, card, text)
        logInbound(config, {
          event: 'card', result: 'closed', sessionId, turn, cardId: card.cardId, chars: text.length,
          updates: record.updates ?? 0,
        })
        return
      } catch (error) {
        warnTo(ctx, `card finalize failed: ${errorText(error)}`)
        logInbound(config, { event: 'card', result: 'close-failed', sessionId, turn, reason: errorText(error) })
        // Last resort: a dead streaming card (Feishu closes them after ~10
        // minutes) must not degrade to a plain-text message, because markdown
        // would show up as raw source. Post the answer as its own fresh card.
        const posted = await postAnswerBelow(ctx, config, chatId, record, text)
        if (posted) {
          logInbound(config, {
            event: 'card', result: 'reposted', sessionId, turn, cardId: posted, chars: text.length,
          })
          return
        }
      }
    }
  }

  if (record.sentByTool) {
    logInbound(config, {
      event: 'reply', result: 'skipped', reason: `already sent through ${channelProfile(config).toolPrefix}_send_message`, sessionId, turn,
    })
    return
  }
  if (!chatId) {
    logInbound(config, { event: 'reply', result: 'skipped', reason: 'no chat for session', sessionId, turn })
    return
  }
  try {
    await sendChannelText(config, chatId, plainTextFromMarkdown(text))
    logInbound(config, { event: 'reply', result: 'sent', sessionId, turn, chatId, chars: text.length })
  } catch (error) {
    warnTo(ctx, `reply delivery failed: ${errorText(error)}`)
    logInbound(config, { event: 'reply', result: 'error', sessionId, turn, reason: errorText(error) })
  }
}

/** Durable-log feed: commit each step's text, then close the turn. */
export function observeSessionEvent(ctx, config, session, event) {
  // Any session in the Feishu workspace gets the channel's policy before its
  // tools run — including one opened from the GUI, not just inbound ones.
  if (event?.type === 'turn/start') applyWorkspacePermissionPreset(ctx, config, session)
  const target = activeSessionId(config)
  if (!target || session?.id !== target) return
  const data = event?.data ?? {}
  if (event.type === 'turn/start') {
    const record = turnRecord(target, data.turn)
    // Remember the in-flight turn on disk: if the process dies now, the next
    // start can tell the chat which answer was lost.
    writeRuntimeMarker(config, { activeTurn: { sessionId: target, turn: data.turn, at: Date.now() } })
    // In `native` mode the card is a progress display only; each step's answer
    // becomes its own message. Decided once here so every later path reads one flag.
    record.nativeAnswer = config?.answerMode === 'native'
    // Thinking process first (its create round trip overlaps the model's time to
    // first token), then the card placeholder.
    ensureCotRun(ctx, config, target, data.turn)
    void ensureCard(record, ctx, config).catch(() => {})
    startProgressHeartbeat(record, ctx, config)
    return
  }
  if (event.type === 'tool/call') {
    if (data.name === `${channelProfile(config).toolPrefix}_send_message`) turnRecord(target, data.turn).sentByTool = true
    const record = turnRecord(target, data.turn)
    // The card placeholder names the running tool, so a long tool phase still
    // shows progress instead of a frozen 思考中….
    record.activity = String(data.name ?? '')
    record.toolSteps = (record.toolSteps ?? 0) + 1
    scheduleCardFlush(record, ctx, config)
    const run = cotRuns.get(`${target}|${data.turn}`)
    if (run) {
      if (run.reasoningOpen) {
        run.reasoningOpen = false
        cotEnqueue(run, cotEvent('REASONING_MESSAGE_END', { messageId: `reasoning-${data.turn}` }))
      }
      cotEnqueue(run,
        cotEvent('TOOL_CALL_START', {
          toolCallId: data.callId, icon: 'default', title: String(data.name ?? 'tool'), toolCallName: data.name,
        }),
        cotEvent('TOOL_CALL_ARGS', { toolCallId: data.callId, delta: String(data.arguments ?? '') }),
        cotEvent('TOOL_CALL_END', { toolCallId: data.callId }))
    }
    return
  }
  if (event.type === 'tool/result') {
    const record = turnRecord(target, data.turn)
    if (record.activity) {
      record.activity = ''
      scheduleCardFlush(record, ctx, config)
    }
    const run = cotRuns.get(`${target}|${data.turn}`)
    if (run) {
      const text = textOfMessage(data.message)
      cotEnqueue(run, cotEvent('TOOL_CALL_RESULT', {
        messageId: `result-${data.callId}`,
        toolCallId: data.callId,
        role: 'tool',
        content: { type: 'code', code: text.slice(0, 1500) },
        ...(data.error ? { error: String(data.error.code ?? 'error') } : {}),
      }))
    }
    return
  }
  if (event.type === 'assistant/message') {
    const record = turnRecord(target, data.turn)
    const text = textOfMessage(data.message)
    if (!text) return
    record.phase = 'answering'
    if (record.heartbeat) {
      clearInterval(record.heartbeat)
      record.heartbeat = undefined
    }
    record.committed = record.committed ? `${record.committed}\n\n${text}` : text
    record.stepStream = ''
    record.stepBlocks = new Set()
    // Each step is a self-contained piece of the answer. In `native` mode it goes out
    // immediately as its own message — that is what makes a multi-step turn readable
    // while it runs, instead of a single wall of text at the end.
    if (record.nativeAnswer) {
      void sendNativeAnswer(ctx, config, record, text).catch(() => {})
      return
    }
    scheduleCardFlush(record, ctx, config)
    return
  }
  if (event.type === 'turn/end') {
    writeRuntimeMarker(config, { activeTurn: undefined })
    finishCotRun(config, target, data.turn, data.reason?.kind === 'error'
      ? (data.reason.error?.message ?? 'turn failed')
      : undefined)
    void finalizeTurn(ctx, config, target, data.turn, data.reason)
  }
}

/** Live stream feed: typewriter updates inside the current turn's card. */
export function observeAssistantStream(ctx, config, payload, sessionId, turnHint) {
  // DSH's emit carries `{ frame, agent }`; tests and older callers may pass `{ agent, frame }`.
  const agentId = sessionId ?? payload?.agent?.id ?? payload?.id
  const target = activeSessionId(config)
  if (!target || agentId !== target) {
    observeStats.mismatch += 1
    lastObserve = `mismatch target=${target} agent=${agentId}`
    return
  }
  const frame = payload?.frame
  if (!frame) {
    observeStats.noFrame += 1
    lastObserve = `no-frame keys=${describeShape(payload)}`
    return
  }
  // `chunk`/`end` frames carry no turn; the caller supplies the one from `start`.
  const turn = Number.isFinite(turnHint) ? turnHint : frame.turn
  if (!Number.isFinite(turn)) {
    observeStats.noFrame += 1
    lastObserve = `no-turn type=${String(frame.type)} keys=${describeShape(frame)}`
    return
  }
  const record = turnRecord(agentId, turn)
  if (frame.type === 'start') {
    observeStats.start += 1
    record.stepStream = ''
    return
  }
  if (frame.type !== 'chunk') {
    observeStats.end += 1
    lastObserve = `non-chunk type=${String(frame.type)}`
    return
  }
  observeStats.chunk += 1
  const chunk = frame.chunk
  // Reasoning goes to the native thinking process; only text builds the answer.
  if (chunk?.type === 'reasoning-delta') {
    streamChunks.reasoning += 1
    appendCotReasoning(cotRuns.get(`${target}|${turn}`) ?? ensureCotRun(ctx, config, target, turn), chunk.text)
    return
  }
  if (chunk?.type === 'block-end' && chunk.block?.type === 'reasoning') {
    streamChunks.reasoning += 1
    appendCotReasoning(cotRuns.get(`${target}|${turn}`) ?? ensureCotRun(ctx, config, target, turn), chunk.block.text)
    return
  }
  // `text-delta` is text by definition, so no block bookkeeping is needed —
  // requiring a prior block-start dropped every incremental update on the floor.
  if (chunk?.type !== 'text-delta') {
    streamChunks.other += 1
    return
  }
  streamChunks.text += 1
  record.phase = 'answering'
  record.stepStream += chunk.text
  scheduleCardFlush(record, ctx, config)
}

// ---------------------------------------------------------------------------
// Thinking process (native CoT) and acknowledgement reactions
//
// A thinking process is its own Feishu message: POST opens it, PUT appends
// AG-UI events, RUN_FINISHED closes it. It carries the reasoning and tool
// activity, never the answer — that stays in the streaming card.
// ---------------------------------------------------------------------------

// Feishu measures the event payload in bytes, not UTF-16 units: a 4096-char
// Chinese delta is ~12 KB and the API rejects the whole batch. Stay well under.
const COT_EVENT_MAX_BYTES = 3000
const COT_BATCH = 50
const COT_REASONING_PIECE_CHARS = 400
const cotRuns = new Map()
const ackReactions = new Map()
let cotStamp = 0

const byteLengthOf = (text) => Buffer.byteLength(String(text ?? ''), 'utf8')

/** Shrink the largest string field until the encoded event fits the byte budget. */
function clampCotContent(content) {
  const source = content && typeof content === 'object' ? content : {}
  let encoded = JSON.stringify(source)
  if (byteLengthOf(encoded) <= COT_EVENT_MAX_BYTES) return encoded
  const clone = { ...source }
  for (const key of ['delta', 'code', 'content', 'message', 'arguments', 'title']) {
    if (typeof clone[key] !== 'string') continue
    let value = clone[key]
    let guard = 0
    while (value && byteLengthOf(JSON.stringify({ ...clone, [key]: value })) > COT_EVENT_MAX_BYTES && guard < 24) {
      value = value.slice(0, Math.floor(value.length * 0.7))
      guard += 1
    }
    if (value.length < clone[key].length) clone.truncated = true
    clone[key] = value
  }
  encoded = JSON.stringify(clone)
  return byteLengthOf(encoded) <= COT_EVENT_MAX_BYTES ? encoded : JSON.stringify({ truncated: true })
}

/** Encode one AG-UI event with a strictly increasing timestamp and a byte-bounded payload. */
export function cotEvent(type, content) {
  cotStamp = Math.max(Date.now(), cotStamp + 1)
  return {
    event_type: type,
    content: clampCotContent(content),
    timestamp: String(cotStamp),
  }
}

async function cotDrain(run) {
  const handle = await run.opening
  if (!handle) {
    run.pending.length = 0
    return
  }
  while (run.pending.length > 0) {
    const batch = run.pending.splice(0, COT_BATCH)
    try {
      await provider().cotWrite({ cotId: handle.cotId, messageId: handle.messageId, events: batch, accountId: run.config?.accountId })
    } catch (error) {
      run.pending.length = 0
      logInbound(run.config ?? {}, {
        event: 'cot', result: 'write-failed', reason: errorText(error), sessionId: run.sessionId, turn: run.turn,
      })
      break
    }
  }
}

function cotEnqueue(run, ...events) {
  if (run.finished && events.every((event) => event.event_type !== 'RUN_FINISHED' && event.event_type !== 'RUN_ERROR')) return
  run.pending.push(...events)
  run.draining = run.draining.then(() => cotDrain(run)).catch(() => {})
}

/** Open (once per turn) the thinking process; failures are presentation-only. */
export function ensureCotRun(ctx, config, sessionId, turn) {
  if (config.thinking === false) return undefined
  const key = `${sessionId}|${turn}`
  const existing = cotRuns.get(key)
  if (existing) return existing
  const chatId = replyTargetOf(config, sessionId)
  const run = {
    sessionId, turn, chatId, config, reasoningOpen: false, finished: false,
    pending: [], draining: Promise.resolve(),
    opening: (async () => {
      if (!chatId) return undefined
      try {
        const handle = await provider().cotCreate({ chatId, hidden: config.thinkingHidden === true, accountId: config.accountId })
        logInbound(config, {
          event: 'cot', result: 'opened', sessionId, turn, cotId: handle.cotId, messageId: handle.messageId,
        })
        return handle
      } catch (error) {
        logInbound(config, { event: 'cot', result: 'open-failed', reason: errorText(error), sessionId, turn })
        return undefined
      }
    })(),
  }
  cotRuns.set(key, run)
  cotEnqueue(run, cotEvent('RUN_STARTED', { threadId: chatId, runId: `turn-${turn}` }))
  return run
}

/** Close the run: a finished run, or the failure that ended the turn. */
export function finishCotRun(config, sessionId, turn, failure) {
  const key = `${sessionId}|${turn}`
  const run = cotRuns.get(key)
  if (!run || run.finished) return
  run.finished = true
  cotRuns.delete(key)
  if (run.reasoningOpen) {
    run.reasoningOpen = false
    cotEnqueue(run, cotEvent('REASONING_MESSAGE_END', { messageId: `reasoning-${turn}` }))
  }
  cotEnqueue(run, failure
    ? cotEvent('RUN_ERROR', { message: String(failure).slice(0, 500), code: 'TURN_FAILED' })
    : cotEvent('RUN_FINISHED', { threadId: run.chatId, runId: `turn-${turn}`, status: 'done' }))
}

/** Reasoning text goes into the thinking process, never into the answer card. */
function appendCotReasoning(run, text) {
  if (!run || !text) return
  const messageId = `reasoning-${run.turn}`
  if (!run.reasoningOpen) {
    run.reasoningOpen = true
    cotEnqueue(run, cotEvent('REASONING_MESSAGE_START', { messageId, role: 'reasoning' }))
  }
  // One event per bounded slice: a single whole-block reasoning delta can be far
  // past the API's byte budget, and the platform rejects the entire batch.
  let rest = String(text)
  while (rest) {
    const piece = rest.slice(0, COT_REASONING_PIECE_CHARS)
    rest = rest.slice(piece.length)
    cotEnqueue(run, cotEvent('REASONING_MESSAGE_CONTENT', { messageId, delta: piece }))
  }
}

const sendMessageTool = (config) => ({
  name: `${channelProfile(config).toolPrefix}_send_message`,
  description:
    `Send a plain-text message through the dedicated DSH ${channelProfile(config).label} bot. `
    + `The channel already delivers the final answer of every ${channelProfile(config).label}-originated turn back `
    + 'automatically, so do NOT call this just to reply in that conversation. Use it to push '
    + `something to a DIFFERENT ${channelProfile(config).label} chat, or when explicit delivery is requested. `
    + '`text` is required; omit `receiveId` to use the configured defaultChatId. '
    + `Returns the ${channelProfile(config).label} message id.`,
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Message body, plain text (UTF-8).' },
      receiveId: {
        type: 'string',
        description: 'Destination id (chat_id like oc_..., or open_id/user_id/email of the receiver).',
      },
      receiveIdType: {
        type: 'string',
        enum: ['chat_id', 'open_id', 'user_id', 'email', 'union_id'],
        description: 'How to interpret receiveId. Defaults to chat_id for oc_... ids, else open_id.',
      },
    },
    required: ['text'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        messageId: { type: 'string' },
        chatId: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    render(args, value) {
      const label = channelProfile(config).label
      if (!value?.ok) return [{ type: 'text', text: `${label}发送失败: ${value?.error ?? 'unknown error'}` }]
      return [{
        type: 'text',
        text: `已发送到${label}${value.chatId ? ` (chat ${value.chatId})` : ''}: ${args.text}`,
      }]
    },
  },
  async execute(args, exec) {
    const accountId = accountIdForExec(config, exec)
    const sessionId = String(exec?.agent?.session?.id ?? exec?.agent?.id ?? '').trim()
    let settings = await provider().settingsAsync(accountId)
    // A default chat left over from a previous app is not a destination (issue #10).
    settings = { ...settings, defaultChatId: usableChatTarget(config, accountId, settings?.defaultChatId) }
    if (!settings?.defaultChatId) {
      const remembered = chatOfSession(config, sessionId)
      if (remembered) settings = { ...settings, defaultChatId: remembered }
    }
    const target = requireReadiness(settings, args)
    return await provider().sendText({ chatId: target.receiveId, text: String(args.text), accountId }, exec?.signal)
  },
})

const sendFileTool = (config) => ({
  name: `${channelProfile(config).toolPrefix}_send_file`,
  description:
    `Upload and send one local file through the ${channelProfile(config).label} bot: pictures (png/jpg/webp/gif/bmp) go as `
    + 'image messages, everything else (pdf/docx/xlsx/pptx/zip/mp4/text…) as file messages. '
    + 'Use it to deliver generated documents, screenshots, exports, or logs the user asked for. '
    + '`path` must name an existing file (images ≤ 10 MB, other files ≤ 30 MB).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path of the local file to send.' },
      name: { type: 'string', description: `File name to show in ${channelProfile(config).label} (defaults to the path basename).` },
      receiveId: {
        type: 'string',
        description: 'Destination id (chat_id like oc_..., or open_id/user_id/email of the receiver).',
      },
      receiveIdType: {
        type: 'string',
        enum: ['chat_id', 'open_id', 'user_id', 'email', 'union_id'],
        description: 'How to interpret receiveId. Defaults to chat_id for oc_... ids, else open_id.',
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        kind: { type: 'string' },
        name: { type: 'string' },
        bytes: { type: 'number' },
        messageId: { type: 'string' },
      },
      required: ['ok'],
      additionalProperties: true,
    },
    render(_args, value) {
      const label = channelProfile(config).label
      if (!value?.ok) return [{ type: 'text', text: `${label}附件发送失败: ${value?.error ?? 'unknown error'}` }]
      const size = Number(value.bytes ?? 0)
      const human = size >= 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`
      return [{ type: 'text', text: `已发送到${label}（${value.kind}）：${value.name} · ${human}` }]
    },
  },
  async execute(args, exec) {
    const accountId = accountIdForExec(config, exec)
    const sessionId = String(exec?.agent?.session?.id ?? exec?.agent?.id ?? '').trim()
    let settings = await provider().settingsAsync(accountId)
    settings = { ...settings, defaultChatId: usableChatTarget(config, accountId, settings?.defaultChatId) }
    if (!settings?.defaultChatId) {
      const remembered = chatOfSession(config, sessionId)
      if (remembered) settings = { ...settings, defaultChatId: remembered }
    }
    const target = requireReadiness(settings, args)
    return await provider().sendAttachment(
      { chatId: target.receiveId, path: args.path, name: args.name, accountId },
      exec?.signal,
    )
  },
})

/**
 * What the operator (or another agent) should do next, derived from live state.
 * Installing used to be trial and error; the tool now names the missing step.
 */
function nextStepsOf(config, result, inbound) {
  const steps = []
  if (!result?.configured) {
    steps.push(
      `写凭据：把 appId / appSecret 放进 ${credentialsFilePath()}（UTF-8 无 BOM），`
      + '或设环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET',
    )
  }
  if (result?.configured && !result?.tokenOk) {
    steps.push('取 token 失败：核对 appId / appSecret、region（国际版用 lark），确认应用已发布并开通机器人能力')
  }
  if (config?.enabled !== false && config?.inboundEnabled !== true) {
    steps.push(`入站未开启：在 profile 的 cordis.patch.yml 给 ${channelProfile(config ?? {}).fileSlug}-channel 行设 inboundEnabled: true，然后重启 DSH`)
  }
  if (config?.inboundEnabled === true && !inbound?.ready) {
    steps.push(`入站长连接未就绪：确认没有另一个${channelProfile(config ?? {}).label}插件用同一个 App 在连接（会互相抢事件），然后重启 DSH`)
  }
  if (!String(result?.defaultChatId ?? '').trim()) {
    steps.push('没有默认会话：把 defaultChatId（oc_ 开头）写进凭据文件，或在行 config 里设置')
  }
  if (!String(currentSessionId(config ?? {}) ?? '').trim()
    && String(config?.sessionMode ?? 'resume').toLowerCase() !== 'create') {
    steps.push(`还没有会话：给 ${channelProfile(config ?? {}).fileSlug}-channel 行设 sessionMode: create，第一条${channelProfile(config ?? {}).label}消息会自动开一个会话`)
  }
  return steps
}

/**
 * Warnings for a channel whose remembered identities do not match the app in use.
 *
 * Feishu scopes open_id and chat_id to one app. A re-scan that creates a new app
 * leaves the profile's allowedUsers and the credentials' defaultChatId pointing at
 * the previous app: inbound is dropped as "not in allowedUsers" and every send
 * answers 230002, while the long connection still reports ready (issue #10). The
 * channel heals what it can on its own; these lines name what only the operator can
 * change — the allowlist and the default chat.
 * @returns {string[]} warning lines, empty when everything matches
 */
export function appScopeWarnings(config, settings = {}) {
  const warnings = []
  const label = channelProfile(config ?? {}).label
  const row = channelProfile(config ?? {}).fileSlug
  const wechat = String(config?.provider ?? 'feishu').trim().toLowerCase() === 'wechat'
  const allowed = Array.isArray(config?.allowedUsers)
    ? config.allowedUsers.map((value) => String(value).trim()).filter(Boolean)
    : []
  const ownerId = String(settings.ownerOpenId ?? settings.userId ?? '').trim()
  if (allowed.length > 0 && ownerId && !allowed.includes(ownerId)) {
    warnings.push(wechat
      ? `allowedUsers 里没有当前微信登录账号 ${ownerId}：user id 由登录决定，重新扫码后旧名单可能不再匹配。`
        + `请把 profile 里 ${row}-channel 行的 allowedUsers 改成这个 id（主人仍可入站）。`
      : `allowedUsers 里没有当前${label}应用的主人 ${ownerId}：open_id 按应用分配，换应用后旧名单不再匹配。`
        + `请把 profile 里 ${row}-channel 行的 allowedUsers 改成这个 open_id（主人仍可入站）。`)
  }
  const defaultChatId = String(settings.defaultChatId ?? '').trim()
  const stale = String(readChannelState(config ?? {}).staleDefaultChatId ?? '').trim()
  if (defaultChatId && stale === defaultChatId) {
    warnings.push(
      `默认会话 ${defaultChatId} 属于上一个应用（机器人不在里面），已停止使用：`
      + '请在凭据文件里更新 defaultChatId，或重新扫码。',
    )
  }
  return warnings
}

const statusTool = (config) => ({
  name: `${channelProfile(config).toolPrefix}_channel_status`,
  description:
    `Report the DSH ${channelProfile(config).label} channel state: whether app credentials are present, which region and `
    + 'default destination are configured, and whether a tenant access token can be obtained.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  output: {
    schema: {
      type: 'object',
      properties: {
        configured: { type: 'boolean' },
        tokenOk: { type: 'boolean' },
        region: { type: 'string' },
        baseUrl: { type: 'string' },
        appId: { type: 'string' },
        defaultChatId: { type: 'string' },
        ownerOpenId: { type: 'string' },
        defaultChatUsable: { type: 'boolean' },
        defaultChatError: { type: 'string' },
        warnings: { type: 'array', items: { type: 'string' } },
        autoReply: { type: 'boolean' },
        streamingCards: { type: 'boolean' },
        permissionPreset: { type: 'string' },
        inboundReady: { type: 'boolean' },
        inboundTransport: { type: 'string' },
        inboundError: { type: 'string' },
        lastInboundAt: { type: 'number' },
        sessionId: { type: 'string' },
        workspacePath: { type: 'string' },
        streamFrames: { type: 'number' },
        streamWatchers: { type: 'number' },
        textChunks: { type: 'number' },
        reasoningChunks: { type: 'number' },
        otherChunks: { type: 'number' },
        flushScheduled: { type: 'number' },
        flushRan: { type: 'number' },
        streamShape: { type: 'string' },
        error: { type: 'string' },
        version: { type: 'string' },
        nextSteps: { type: 'array', items: { type: 'string' } },
      },
      required: ['configured', 'tokenOk'],
      additionalProperties: true,
    },
    render(_args, value) {
      const steps = Array.isArray(value?.nextSteps) && value.nextSteps.length > 0
        ? `\n下一步：\n${value.nextSteps.map((step, index) => `${index + 1}. ${step}`).join('\n')}`
        : ''
      const profile = channelProfile(config)
      const isWechat = profile.id === 'wechat'
      if (!value?.configured) {
        return [{ type: 'text', text: `${profile.label}通道未配置。${value?.error ?? ''}`.trim() + steps }]
      }
      const head = value.tokenOk
        ? (isWechat
          ? `${profile.label}通道已配置，bot token 有效。`
          : `${profile.label}通道已配置，tenant_access_token 获取成功。`)
        : `${profile.label}通道已配置，但 token 校验失败: ${value.error ?? 'unknown error'}`
      const inbound = value.inboundReady
        ? (isWechat ? '入站长轮询：已就绪' : '入站长连接：已就绪')
        : `${isWechat ? '入站长轮询' : '入站长连接'}：未就绪${value.inboundError ? `（${value.inboundError}）` : ''}`
      const identity = isWechat
        ? `账号=${value.accountId || '(none)'} 默认会话=${value.defaultChatId || '(none)'}`
        : `appId=${value.appId || '(env/file)'} region=${value.region} defaultChatId=${value.defaultChatId || '(none)'}`
          + ` owner=${value.ownerOpenId || '(unknown)'}`
      const warnings = Array.isArray(value.warnings) ? value.warnings.filter(Boolean) : []
      const warningText = warnings.length > 0 ? `\n${warnings.map((line) => `⚠️ ${line}`).join('\n')}` : ''
      const last = value.lastInboundAt
        ? new Date(value.lastInboundAt).toLocaleString('zh-CN')
        : '(还没收到过)'
      return [{
        type: 'text',
        text: `${head}\n${identity}\n${inbound}${warningText}`
          + `\n会话=${value.sessionId || '(none)'} 工作区=${value.workspacePath || '(none)'} `
          + `自动回传=${value.autoReply ? 'on' : 'off'} ${isWechat ? '分条发送' : '流式卡片'}=${value.streamingCards ? 'on' : 'off'}`
          + `\n最近入站=${last}`
          + `\n流式帧=${value.streamFrames ?? 0} 订阅=${value.streamWatchers ?? 0}`
          + ` 文本块=${value.textChunks ?? 0} 思考块=${value.reasoningChunks ?? 0} 其它=${value.otherChunks ?? 0}`
          + `\n卡片调度=${value.flushScheduled ?? 0} 实跑=${value.flushRan ?? 0}`
          + (value.streamShape ? `\n首帧结构=${value.streamShape}` : '')
          + `\n观察：不符=${value.observeMismatch ?? 0} 无帧=${value.observeNoFrame ?? 0}`
          + ` start=${value.observeStart ?? 0} end=${value.observeEnd ?? 0} chunk=${value.observeChunk ?? 0}`
          + (value.lastObserve ? `\n最近=${value.lastObserve}` : '')
          + `\n版本=${value.version || '(unknown)'}`
          + (Array.isArray(value.nextSteps) && value.nextSteps.length > 0
            ? `\n下一步：\n${value.nextSteps.map((step, index) => `${index + 1}. ${step}`).join('\n')}`
            : ''),
      }]
    },
  },
  async execute(_args, exec) {
    const accountId = accountIdForExec(config, exec)
    const account = channelAccounts(config)
      .find((item) => item.id === accountId || item.accountId === accountId || item.appId === accountId)
    const scopeConfig = account ? configForAccount(config, account) : config
    const inbound = inboundSnapshot()
    const result = await provider().checkStatus(exec?.signal, accountId)
    // A successful probe proves the chat is reachable again: clear a stale
    // marker before warnings and reply routing read the state below.
    if (result?.defaultChatUsable === true) {
      noteChatReachable(scopeForAccountId(config, accountId), result.defaultChatId, 'status-probe')
    }
    // A channel can be "ready" and still be unable to deliver: a re-scan that
    // creates a new app leaves the old chat and the old open_ids behind while the
    // long connection reconnects fine (issue #10). Report that here, where the
    // operator looks, instead of only in the log.
    const allowed = Array.isArray(scopeConfig.allowedUsers)
      ? scopeConfig.allowedUsers.map((value) => String(value).trim()).filter(Boolean)
      : []
    const ownerId = String(result.ownerOpenId ?? '').trim()
    const defaultChatId = String(result.defaultChatId ?? '').trim()
    const warnings = appScopeWarnings(scopeConfig, { ownerOpenId: ownerId, defaultChatId })
    if (result.defaultChatUsable === false) {
      warnings.push(
        `默认会话 ${defaultChatId} 不可用：${result.defaultChatError || '机器人不在该会话里'}。`
        + '换应用后旧会话会失效：给机器人发一条消息重新绑定，或把机器人拉回那个会话。',
      )
    }
    const state = {
      ...result,
      ownerOpenId: ownerId,
      allowedUsers: allowed,
      warnings,
      autoReply: config.autoReply !== false,
      streamingCards: config.streamingCards !== false,
      permissionPreset: config.applyPermissionPreset === false
        ? ''
        : String(config.permissionPreset ?? ''),
      inboundReady: Boolean(inbound.ready),
      inboundTransport: String(inbound.transport ?? ''),
      inboundError: String(inbound.error ?? ''),
      lastInboundAt: Number(inbound.lastInboundAt ?? 0),
      sessionId: String(currentSessionId(scopeConfig) ?? ''),
      workspacePath: workspacePathFor(scopeConfig),
      ...(account ? { account: account.label || account.id } : {}),
      provider: provider().id,
      streamFrames: streamStats().frames,
      streamWatchers: streamStats().watchers,
      textChunks: streamStats().textChunks,
      reasoningChunks: streamStats().reasoningChunks,
      otherChunks: streamStats().otherChunks,
      flushScheduled: streamStats().flushScheduled,
      flushRan: streamStats().flushRan,
      streamShape: lastStreamShape,
      lastObserve,
      observeMismatch: observeStats.mismatch,
      observeNoFrame: observeStats.noFrame,
      observeStart: observeStats.start,
      observeEnd: observeStats.end,
      observeChunk: observeStats.chunk,
      version: PLUGIN_VERSION,
      // The pair that matters after a DSH upgrade: what the plugin claims to
      // support, and what it is actually running on.
      dshVersion: dshRuntimeVersion(),
      dshRange: PLUGIN_DSH_RANGE,
    }
    return { ...state, nextSteps: nextStepsOf(config, state, inbound) }
  },
})

/**
 * The inbound message body. Deliberately the human's own words: routing, origin
 * and the reply path live in the plugin's sidecar state, never in the prompt.
 */
export function inboundUserText(text) {
  return String(text ?? '').trim()
}

const INBOUND_DEDUPE_LIMIT = 256

function warnTo(ctx, message) {
  try {
    ctx?.logger?.warn?.(`[feishu-channel] ${message}`)
  } catch {
    // logging must never break message delivery
  }
}

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
/**
 * Dedicated workspace for channel-created sessions, so they show up under their
 * own group in the GUI's workspace list instead of polluting a personal one.
 */
/**
 * Dedicated workspace for channel-created sessions, so they show up under their
 * own group in the GUI's workspace list instead of polluting a personal one.
 *
 * The name comes from the channel profile: Feishu sessions group under 飞书,
 * WeChat sessions under 微信, and the two never share a directory unless the row
 * config points them at the same `workspacePath`.
 */
export function defaultWorkspacePath(config, platform = process.platform) {
  const dirName = channelProfile(config).fileSlug
  const home = homedir()
  if (platform !== 'win32') {
    // DSH_HOME is where the rest of this plugin already keeps state, credentials
    // and logs. Defaulting sessions to `~/dsh/<slug>` puts them on the root
    // filesystem, which is the wrong disk on small-eMMC hosts (issue #2).
    const configuredHome = String(process.env.DSH_HOME ?? '').trim()
    if (configuredHome) return join(configuredHome, 'dsh', dirName)
    return join(home, 'dsh', dirName)
  }
  const systemDrive = String(process.env.SystemDrive ?? 'C:').trim().toLowerCase()
  const installDrive = (() => {
    const dir = String(process.env.DSH_INSTALL_DIR ?? '').trim()
    if (!dir) return ''
    try { return parse(dir).root } catch { return '' }
  })()
  const candidates = [installDrive, ...'DEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((letter) => `${letter}:\\`)]
  for (const root of candidates) {
    if (!root) continue
    if (root.toLowerCase() === `${systemDrive}\\`) continue
    try {
      if (existsSync(root)) return join(root, 'dsh', dirName)
    } catch { /* unreadable drive, try the next one */ }
  }
  return join(home, 'dsh', dirName)
}

/** Directory a channel-created session uses as cwd. */
export function workspacePathFor(config) {
  return String(config?.workspacePath ?? '').trim() || defaultWorkspacePath(config)
}

/** Directory used when `sessionMode` has to create a session. */
export function createCwdFor(config) {
  return String(config?.cwd ?? '').trim() || workspacePathFor(config)
}

/**
 * Find or create the Feishu workspace and attach one freshly created session.
 *
 * DSH validates the link: `attachSession()` reads the session header's `cwd`
 * and refuses unless it resolves to the workspace directory, so this must run
 * for sessions whose cwd is exactly `workspacePathFor()`. Every step is
 * best-effort — a host without `workspaceRegistry` (or an older/newer DSH whose
 * service shape moved) must not break message delivery.
 */
export async function attachToFeishuWorkspace(ctx, config, sessionId) {
  try {
    const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
    if (!registry || typeof registry.resolveByPath !== 'function') {
      warnTo(ctx, 'workspaceRegistry unavailable: session stays ungrouped')
      return false
    }
    const path = workspacePathFor(config)
    // The registry records the path, but on a fresh machine the directory may not
    // exist yet — DSH refuses a session whose cwd cannot resolve.
    try {
      mkdirSync(path, { recursive: true })
    } catch { /* best effort; the attach below reports the real problem */ }
    let workspace = await registry.resolveByPath(path)
    // `create()` reuses a workspace for the same canonical path, but a different
    // spelling (trailing separator, letter case) can still resolve to a second
    // entry on hosts that compare strings. Scan once before creating.
    if (!workspace && typeof registry.list === 'function') {
      const wanted = normalizePath(path)
      workspace = (registry.list() ?? []).find((entry) => normalizePath(entry?.path) === wanted)
    }
    if (!workspace) {
      workspace = await registry.create(path, channelProfile(config).label)
      logInbound(config, { event: 'workspace', result: 'created', path })
    }
    if (typeof workspace?.attachSession !== 'function') {
      warnTo(ctx, 'workspace attaches skipped: attachSession missing')
      return false
    }
    await workspace.attachSession(sessionId)
    logInbound(config, { event: 'workspace', result: 'attached', path, sessionId })
    return true
  } catch (error) {
    warnTo(ctx, `workspace attach failed: ${errorText(error)}`)
    logInbound(config, { event: 'workspace', result: 'error', reason: errorText(error), sessionId })
    return false
  }
}
/**
 * Apply the channel's permission preset to a session the channel will drive.
 *
 * The default is "not configured": the session keeps whatever policy it already has.
 * A schema default here would be a policy change nobody signed up for — 0.9.35 made
 * it `workspace-write` and silently downgraded every existing profile. When it IS
 * configured, `workspace-write` is the right value for an unattended IM turn: writes
 * stay inside the workspace, and the preset also carries `approval: ask`, so an
 * out-of-workspace action waits for an approval the chat cannot answer — that turn
 * ends stalled rather than silently elevated. `danger-full-access` removes the prompt
 * and the confinement together; a deployment that needs unattended out-of-workspace
 * writes opts into
 * it explicitly instead of getting it by default.
 *
 * `set()` records the switch durably and is a no-op when the knobs already match,
 * which makes it safe to run on every activation. Configure with
 * `permissionPreset` or disable with `applyPermissionPreset: false`.
 *
 * `target` may be an Agent (its `session`) or a Session.
 */
function applyPermissionPreset(ctx, config, target) {
  if (config.applyPermissionPreset === false) return false
  // Empty means "not configured": leave the session's own policy alone. A schema
  // default here is dangerous — 0.9.35 changed it from danger-full-access to
  // workspace-write, and every existing profile that never set it was downgraded
  // silently, with no log and no way to see the effective value.
  const name = String(config.permissionPreset ?? '').trim()
  if (!name) return false
  const session = target?.session ?? target
  if (!session?.id) return false
  try {
    const presets = typeof ctx.get === 'function' ? ctx.get('permissionPresets') : undefined
    if (!presets || typeof presets.set !== 'function') {
      warnTo(ctx, 'permissionPresets unavailable: the session keeps its own policy')
      return false
    }
    const current = typeof presets.current === 'function' ? presets.current(session) : ''
    if (current === name) return true
    presets.set(session, name)
    logInbound(config, { event: 'permission', result: 'applied', preset: name, from: current, sessionId: session.id })
    return true
  } catch (error) {
    warnTo(ctx, `permission preset "${name}" failed: ${errorText(error)}`)
    logInbound(config, {
      event: 'permission', result: 'error', preset: name, reason: errorText(error), sessionId: session.id,
    })
    return false
  }
}

/** Latest published version known for this package, refreshed at most once a day. */
const versionState = { version: '', latest: '' }

/** The running version, read from the package manifest this module ships with. */
function runningVersion() {
  try {
    const raw = readFileSync(new URL('./package.json', import.meta.url), 'utf8')
    return String(JSON.parse(raw).version ?? '')
  } catch {
    return ''
  }
}

/** Channel profile including the npm name, for the daily update check. */
function profileFor(config) {
  return channelProfile(config)
}

const normalizePath = (value) => String(value ?? '').trim().replace(/[\\/]+$/, '').toLowerCase()

/**
 * Every session living in the Feishu workspace belongs to this channel, including
 * one the user opened from the GUI: give it the same unattended policy.
 */
export function applyWorkspacePermissionPreset(ctx, config, session) {
  const workspace = normalizePath(workspacePathFor(config))
  if (!workspace) return false
  if (normalizePath(session?.header?.cwd) !== workspace) return false
  return applyPermissionPreset(ctx, config, session)
}

/** Titles a model falls back to when it has nothing to say; the prompt's own words are better. */
const TITLE_PLACEHOLDERS = new Set([
  'greeting', 'new session', 'new chat', 'untitled', 'session', '新会话', '未命名', '会话',
])

/** A short, human title derived from the first message. */
export function deriveTitle(text, max = 24) {
  const line = String(text ?? '').split('\n').map((value) => value.trim()).find(Boolean) ?? ''
  const cleaned = line
    .replace(/^[#>*\-\s]+/u, '')
    .replace(/[`*_>[\]()#]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned
}

/**
 * Make sure a live session carries a title *before* it shows up in the workspace
 * list. The title model runs first (a real summary of the prompt); if it is slow
 * or fails, the first line of the message is pinned instead, because the list row
 * is read from the projection cache at attach time and a late title does not
 * always refresh it.
 */
export async function ensureSessionTitle(ctx, config, session, text) {
  const titles = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
  if (!titles || typeof titles.rename !== 'function') return ''
  const existing = typeof titles.get === 'function' ? titles.get(session) : undefined
  const existingTitle = String(existing?.title ?? '').trim()
  if (existingTitle && !TITLE_PLACEHOLDERS.has(existingTitle.toLowerCase())) return existingTitle
  if (typeof titles.refresh === 'function') {
    try {
      const timeout = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(6_000) : undefined
      const snapshot = await titles.refresh(session, timeout)
      const generated = String(snapshot?.title ?? '').trim()
      if (generated && !TITLE_PLACEHOLDERS.has(generated.toLowerCase())) {
        logInbound(config, { event: 'title', result: 'generated', title: generated, sessionId: session.id })
        return generated
      }
    } catch (error) {
      logInbound(config, { event: 'title', result: 'provider-failed', reason: errorText(error), sessionId: session.id })
    }
  }
  const fallback = deriveTitle(text)
  if (!fallback) return ''
  try {
    const snapshot = titles.rename(session, fallback)
    const title = snapshot?.title ?? fallback
    logInbound(config, { event: 'title', result: 'fallback', title, sessionId: session.id })
    return title
  } catch (error) {
    logInbound(config, { event: 'title', result: 'error', reason: errorText(error), sessionId: session.id })
    return ''
  }
}

const IDLE_RELEASE_CHECK_MS = 60_000
// How far back the catch-up pull looks after a reconnect (plus the last inbound).
// A reconnect that silently loses events can stay broken for hours, so this is
// deliberately wider than the 30 s a normal reconnect takes.
const RECONCILE_WINDOW_MS = 30 * 60_000
// While connected, poll the history on this cadence: a deaf socket produces no
// ready edge, and only a pull can tell that messages are piling up unseen.
const RECONCILE_INTERVAL_MS = 2 * 60_000
/** Quiet-period probe: still catches a deaf socket, at a fraction of the quota. */
const RECONCILE_WARM_MS = 10 * 60_000
const RECONCILE_COLD_MS = 30 * 60_000
/** Idle time after which the chat stops counting as active. */
const RECONCILE_ACTIVE_IDLE_MS = 10 * 60_000
const RECONCILE_WARM_IDLE_MS = 60 * 60_000
/**
 * A chat marked stale by a failed send is re-probed while the inbound runtime is
 * alive: first after a minute, then with a doubling backoff capped at 30 minutes.
 * There is no API cost while the marker is absent; while it is present this is
 * what notices that Feishu has restored the chat without a socket reconnect.
 */
const STALE_HEAL_INTERVAL_MS = 60_000
const STALE_HEAL_MAX_MS = 30 * 60_000

/**
 * Whether the catch-up poll runs at all.
 *
 * The poll is the only timed spender of base-API calls, so turning it off is how a
 * free/standard tenant can run at zero history-pull cost — at the price of not noticing
 * a socket that answers pings but delivers nothing (issue #6).
 *
 * @param {object} config
 * @returns {boolean}
 */
export function reconcileEnabled(config = {}) {
  return config?.reconcile !== false
}

/**
 * How long to wait before the next catch-up poll.
 *
 * The poll exists to notice a socket that answers pings but delivers nothing, and it
 * costs one base-API call each time. A fixed 2-minute cadence spends 21,600 calls a
 * month against a 10,000-call free/standard tenant (issue #6), so the interval follows
 * how likely the chat is to produce a message: active → 2 min, warm → 10, cold → 30.
 *
 * @param {number} lastInboundAt timestamp of the last accepted inbound message
 * @param {number} now
 * @returns {number} milliseconds
 */
export function nextReconcileDelay(lastInboundAt, now = Date.now()) {
  const last = Number(lastInboundAt ?? 0)
  if (!last) return RECONCILE_COLD_MS
  const idle = Math.max(0, now - last)
  if (idle < RECONCILE_ACTIVE_IDLE_MS) return RECONCILE_INTERVAL_MS
  if (idle < RECONCILE_WARM_IDLE_MS) return RECONCILE_WARM_MS
  return RECONCILE_COLD_MS
}
const IDLE_PROBE_MS = 2_000

/**
 * How long a dropped long connection may stay down before the chat is told.
 *
 * A normal reconnect lands in seconds; every drop this channel has seen healed in
 * 8–24 s, so a shorter threshold only produced cards about something the user
 * never noticed. Ninety seconds is past any self-healing blip.
 */
const CONNECTION_DOWN_NOTICE_MS = 90_000

/** Short drops inside this window count as one "unstable connection" message. */
const CONNECTION_FLAP_WINDOW_MS = 10 * 60_000
const CONNECTION_FLAP_LIMIT = 3

/** Connection news is not urgent: at most one message per this window. */
const CONNECTION_NOTICE_MIN_MS = 10 * 60_000

/** How often the loaded plugin refreshes its runtime marker for the watchdog. */
const RUNTIME_HEARTBEAT_MS = 5 * 60_000

/** The one plugin-owned live agent, activated on demand for the inbound session. */
// One plugin-owned agent handle per account: releasing one account's agent must
// not touch another account's session.
const ownedHandles = new Map()
const ownedKeyOf = (config) => channelStatePath(config ?? {})
function ownedHandleOf(config) { return ownedHandles.get(ownedKeyOf(config)) }
function setOwnedHandle(config, handle) {
  if (handle) ownedHandles.set(ownedKeyOf(config), handle)
  else ownedHandles.delete(ownedKeyOf(config))
}
let lastInboundAt = 0

/**
 * Catch-up poll accounting, shown in `/status`.
 *
 * The poll spends base-API calls, and a free/standard Feishu tenant allows 10,000 a
 * month; without a visible counter the first symptom of overspend is every call
 * failing at once. `count` resets at local midnight.
 */
const reconcileState = { count: 0, dayStart: 0, delay: 0 }

/** Inbound transport state, reported by `feishu_channel_status` and the log. */
let inboundState = { ready: false, error: '', at: 0, transport: '' }

export function inboundSnapshot() {
  return { ...inboundState, lastInboundAt }
}

function setInboundState(config, next) {
  inboundState = { ...inboundState, ...next, at: Date.now() }
  logInbound(config, { event: 'channel', ...next })
}

/** The running package's manifest: version, and the dsh releases it was verified on. */
export const PLUGIN_MANIFEST = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  } catch {
    return {}
  }
})()

/** Version of the running package, shown in the status tool and the ready notice. */
const PLUGIN_VERSION = String(PLUGIN_MANIFEST.version ?? '')

/** `engines.dsh` of this build: the range Plugin Manager enforces before loading it. */
const PLUGIN_DSH_RANGE = String(PLUGIN_MANIFEST.engines?.dsh ?? '')

/** Parse `1.2.3` / `1.2.3-rc.4` into comparable parts; undefined for anything else. */
export function parseSemver(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text ?? '').trim())
  if (!match) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/**
 * Semver precedence, the one rule the runtime check needs: numbers first, then a
 * release outranks its prereleases, then identifiers by semver 11's rules.
 */
export function compareSemver(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (!a || !b) return undefined
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let at = 0; at < length; at += 1) {
    const x = a.prerelease[at]
    const y = b.prerelease[at]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const numericX = /^\d+$/.test(x)
    const numericY = /^\d+$/.test(y)
    if (numericX && numericY) return Number(x) < Number(y) ? -1 : 1
    if (numericX) return -1
    if (numericY) return 1
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * Test one version against a space-separated comparator range (`>=1.2.3 <2.0.0`).
 * DSH evaluates `engines.dsh` with prereleases included; this follows the same
 * order, so the self-check agrees with the gate that let the plugin load.
 */
export function versionSatisfies(version, range) {
  if (!parseSemver(version)) return false
  const comparators = String(range ?? '').trim().split(/\s+/).filter(Boolean)
  if (comparators.length === 0) return false
  for (const comparator of comparators) {
    const match = /^(>=|<=|>|<|=)?(.+)$/.exec(comparator)
    if (!match) return false
    const order = compareSemver(version, match[2])
    if (order === undefined) return false
    const operator = match[1] ?? '='
    if (operator === '>=' && order < 0) return false
    if (operator === '>' && order <= 0) return false
    if (operator === '<=' && order > 0) return false
    if (operator === '<' && order >= 0) return false
    if (operator === '=' && order !== 0) return false
  }
  return true
}

/**
 * Version of the dsh runtime the plugin is loaded into.
 *
 * The host advertises its CLI package through `DSH_INSTALL_DIR`; a Desktop main
 * process also exposes the asar path through `process.resourcesPath`. Neither is
 * guaranteed, so both are tried and an unreadable runtime reports ''.
 */
export function dshRuntimeVersion() {
  const candidates = []
  const installDir = String(process.env.DSH_INSTALL_DIR ?? '').trim()
  if (installDir) candidates.push(join(installDir, 'package.json'))
  const resources = String(process.resourcesPath ?? '').trim()
  if (resources) {
    candidates.push(join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }
  for (const path of candidates) {
    try {
      const manifest = JSON.parse(readFileSync(path, 'utf8'))
      const version = String(manifest?.version ?? '').trim()
      if (parseSemver(version)) return version
    } catch { /* try the next candidate */ }
  }
  return ''
}

let readyAnnounced = false

/** Ids of the user messages this channel injected, so they are not mirrored back. */
const channelPromptIds = new Set()

/**
 * Mirror a message typed outside Feishu (desktop GUI) into the owning chat, so
 * one conversation can be followed from either surface. The label names the
 * surface only: the body follows as-is.
 */
async function mirrorUserMessage(config, sessionId, text, surface = '桌面端') {
  const chatId = replyTargetOf(config, sessionId)
  if (!chatId) return
  const body = String(text ?? '').trim()
  if (!body) return
  const clipped = body.length > 2000 ? `${body.slice(0, 2000)}…` : body
  try {
    await provider().sendText({ chatId, text: `来自${surface}：${clipped}`, accountId: config.accountId })
    logInbound(config, { event: 'mirror', result: 'sent', sessionId, chatId })
  } catch (error) {
    logInbound(config, { event: 'mirror', result: 'failed', sessionId, reason: errorText(error) })
  }
}

/** How often the same kind of problem may be pushed into the chat. */
const PROBLEM_NOTICE_MIN_MS = 60_000
const problemNoticedAt = new Map()

/**
 * Push one problem notice to the chat, at most once a minute per key.
 *
 * A silent failure is the failure the user cannot act on: a turn that dies, a
 * message that never lands, a long connection that stays down. The notice names
 * the cause and where to look; the caller still gets a boolean so it can decide
 * what to do with the card.
 */
/**
 * Can this transport start a conversation on its own?
 *
 * Feishu can: the bot writes to a chat at any time. iLink cannot: it signs a
 * `context_token` per inbound message, so a proactive notice before the user ever
 * wrote fails with `ret=-2 prepare failed`. Providers answer through this optional
 * hook; the framework then defers the notice to the log instead of reporting an
 * error on every fresh bind.
 */
function proactiveAllowed(chatId) {
  try {
    const current = provider()
    const can = current?.canSendProactive
    if (typeof can !== 'function') return true
    return Boolean(can.call(current, chatId))
  } catch {
    return true
  }
}

async function notifyProblem(config, { key, title, detail, chatId, minIntervalMs }) {
  if (config?.problemNotices === false) return false
  const now = Date.now()
  const floor = Number.isFinite(Number(minIntervalMs)) && Number(minIntervalMs) > 0
    ? Math.max(PROBLEM_NOTICE_MIN_MS, Number(minIntervalMs))
    : PROBLEM_NOTICE_MIN_MS
  if (now - (problemNoticedAt.get(key) ?? 0) < floor) return false
  let target = String(chatId ?? '').trim()
  if (!target) {
    target = defaultChatIdOf(config)
  }
  if (!target) return false
  if (!proactiveAllowed(target)) {
    logInbound(config, { event: 'problem', result: 'deferred', key, reason: 'transport cannot start the chat' })
    return false
  }
  problemNoticedAt.set(key, now)
  const lines = [`⚠️ ${channelProfile(config).label}通道：${title}`]
  if (detail) lines.push(String(detail).trim())
  lines.push(`日志：${inboundLogPath(config)}`)
  try {
    await provider().sendText({ chatId: target, text: lines.join('\n'), accountId: config.accountId })
    logInbound(config, { event: 'problem', result: 'notified', key })
    return true
  } catch (error) {
    logInbound(config, { event: 'problem', result: 'notify-failed', key, reason: errorText(error) })
    return false
  }
}

/**
 * Replace a card left behind by a dead run with a settled one.
 *
 * A killed process cannot finish its streaming card, so the chat keeps showing
 * 「思考中… 已调用 2 个工具 · 已用时 30s」 — a spinner that will never move. The card id
 * is on disk for exactly this case; rewriting it and closing streaming turns the
 * frozen card into a record that says what happened.
 */
async function settleOrphanCard(config, active) {
  const cardId = String(active?.cardId ?? '')
  if (!cardId) return false
  // Feishu takes an int32 sequence and rejects epoch milliseconds (9499 "Invalid
  // parameter type ... Sequence"). The dead run's counter is small, so any large
  // in-range value still orders after it.
  const sequence = Math.floor(Date.now() % 1_000_000_000)
  try {
    // Element-level rewrite, not a full-card replace: CardKit answers a full replace
    // on a streaming card with 200610 "body is nil" (the approval card's replace path
    // hits the same wall and falls back). The element update is the call that works.
    await provider().card.update({
      cardId,
      sequence,
      elementId: CARD_ELEMENT_ID,
      content: '**这一轮被中断了**\n\n进程在回答中途退出，这条卡片不会再有更新。把消息重发一次即可继续。',
    })
  } catch (error) {
    logInbound(config, { event: 'card', result: 'orphan-settle-failed', reason: errorText(error) })
    return false
  }
  try {
    await provider().card.close({ cardId, sequence: sequence + 1 })
  } catch (error) {
    logInbound(config, { event: 'card', result: 'orphan-close-failed', reason: errorText(error) })
  }
  logInbound(config, { event: 'card', result: 'orphan-settled', sessionId: String(active?.sessionId ?? ''), turn: Number(active?.turn ?? 0) })
  return true
}

/**
 * Explain, on the next start, that the previous run died mid-turn.
 *
 * A process killed while an answer was streaming leaves `activeTurn` in the
 * runtime marker; without this the user only sees that the reply never came.
 */
async function reportPreviousCrash(config, previous) {
  const active = previous?.activeTurn
  if (!previous || previous.clean === true || !active) return false
  const sessionId = String(active.sessionId ?? '')
  const turn = Number(active.turn)
  const at = Number(active.at ?? previous.updatedAt ?? 0)
  const stamp = at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : ''
  await settleOrphanCard(config, active)
  return await notifyProblem(config, {
    key: 'crash',
    title: '上次运行在半途退出了',
    detail: `会话 ${sessionId.slice(0, 22)}${Number.isFinite(turn) ? ` 第 ${turn} 轮` : ''} 没跑完`
      + `${stamp ? `（最后活动 ${stamp}）` : ''}，可能是崩溃或被强制结束。\n那一轮的回复不会自己补上，把消息重发一次即可继续。`,
  })
}

/**
 * Say once that this build is running outside its declared dsh range.
 *
 * Plugin Manager blocks such a load, so reaching here means the user granted an
 * exact-version exemption (or the row bypasses the gate). Saying it in the chat
 * turns "why is the channel acting up after the upgrade" into a known cause.
 */
async function reportRuntimeMismatch(config) {
  const runtime = dshRuntimeVersion()
  if (!runtime || !PLUGIN_DSH_RANGE) return false
  if (versionSatisfies(runtime, PLUGIN_DSH_RANGE)) return false
  return await notifyProblem(config, {
    key: 'runtime-mismatch',
    title: '插件和这版 DSH 不匹配',
    detail: `插件 v${PLUGIN_VERSION || '?'} 声明支持 dsh ${PLUGIN_DSH_RANGE}，当前运行的是 ${runtime}。\n`
      + '它能加载说明给了版本豁免；行为可能异常，建议更新插件到支持这版 DSH 的版本。',
  })
}

/**
 * One "channel ready" message per process.
 *
 * Installing the plugin used to end with a manual test round trip; this hands the
 * first proof of life straight to the chat that configured `defaultChatId`.
 */
async function announceReady(config) {
  if (readyAnnounced) return
  readyAnnounced = true
  if (config?.readyNotice === false) return
  try {
    const chatId = defaultChatIdOf(config)
    if (!chatId) return
    if (!proactiveAllowed(chatId)) {
      logInbound(config, { event: 'channel', result: 'ready-notice-deferred', level: 'info', reason: 'no inbound conversation yet' })
      return
    }
    // DSH restarts are frequent during setup, and every restart used to push
    // another identical "channel ready" message into the chat. Announce once per
    // plugin version per cooldown window; a version change still announces.
    const cooldownHours = Number(config?.readyNoticeCooldownHours ?? 12)
    const cooldownMs = Number.isFinite(cooldownHours) && cooldownHours > 0 ? cooldownHours * 3_600_000 : 0
    const version = String(PLUGIN_VERSION || '')
    const state = readChannelState(config)
    const lastAt = Number(state?.readyNoticeAt ?? 0)
    const lastVersion = String(state?.readyNoticeVersion ?? '')
    if (cooldownMs > 0 && lastAt > 0 && lastVersion === version && Date.now() - lastAt < cooldownMs) {
      logInbound(config, {
        event: 'channel', result: 'ready-notice-skipped', level: 'info',
        reason: 'cooldown', minutesAgo: Math.round((Date.now() - lastAt) / 60_000),
      })
      return
    }
    // Name the session inbound messages actually land in. The row config keeps
    // pinning its own id, so after `/new` (or after a config reload) printing that
    // pin reads as if the channel had switched to — or created — another session.
    const session = currentSessionId(config)
    await provider().sendText({
      chatId,
      accountId: config.accountId,
      text: `✅ ${channelProfile(config).label}通道已就绪\n插件 ${PLUGIN_MANIFEST.name ?? 'dsh-channel'} v${PLUGIN_VERSION || '(unknown)'}`
        + ` · DSH ${dshRuntimeVersion() || '(unknown)'}\n`
        + `入站长连接正常，当前会话=${session || '按消息新建'}`,
    })
    writeChannelState(config, { readyNoticeAt: Date.now(), readyNoticeVersion: version })
    logInbound(config, { event: 'channel', result: 'ready-notice', chatId })
  } catch (error) {
    logInbound(config, { event: 'channel', result: 'ready-notice-failed', level: 'warn', reason: errorText(error) })
  }
}

const errorText = (error) => (error instanceof Error ? error.message : String(error))

/** Inbound diagnostics land next to the credentials unless `logFile` says otherwise. */
function inboundLogPath(config) {
  return String(config.logFile ?? '').trim() || join(dshHomeDir(), `${channelProfile(config).fileSlug}-inbound.log`)
}

const LOG_RANK = { debug: 10, info: 20, warn: 30, error: 40 }
const LOG_ROTATE_BYTES = 4 * 1024 * 1024

/**
 * Severity of one diagnostic record.
 *
 * Callers may pass `level` explicitly; otherwise it is inferred from the event,
 * result and reason, so the existing call sites gain levels without a rewrite.
 */
export function logLevelOf(record) {
  const declared = String(record?.level ?? '')
  if (Object.prototype.hasOwnProperty.call(LOG_RANK, declared)) return declared
  const text = `${record?.event ?? ''} ${record?.result ?? ''} ${record?.reason ?? ''}`.toLowerCase()
  if (/fail|error|denied|refused|invalid/.test(text)) return 'error'
  if (record?.event === 'debug') return 'debug'
  if (/drop|skip|timeout|abort|rate-limited|closed|bad-value|empty|stale|missing/.test(text)) return 'warn'
  return 'info'
}

// One writer owns the file. Writes stay synchronous on purpose: a record must be
// readable the moment the caller returns (the smoke test and `tail` both assume
// it), and a ~100-byte append costs far less than the Feishu round trip it
// describes. Rotation keeps the file bounded.
const logBytes = new Map()

/** Append one JSONL diagnostic record. Must never throw into the delivery path. */
function logInbound(config, record) {
  try {
    const level = logLevelOf(record)
    const floor = LOG_RANK[config?.logLevel] ?? LOG_RANK.info
    if ((LOG_RANK[level] ?? LOG_RANK.info) < floor) return
    const path = inboundLogPath(config)
    const line = `${JSON.stringify({ time: Date.now(), level, ...record })}\n`
    let size = logBytes.get(path)
    if (size === undefined) {
      try { size = statSync(path).size } catch { size = 0 }
    }
    if (size > LOG_ROTATE_BYTES) {
      // Keep exactly one previous file: diagnostics are for the last failure,
      // not for an unbounded archive.
      try { renameSync(path, `${path}.1`) } catch { /* keep appending */ }
      size = 0
    }
    appendFileSync(path, line)
    logBytes.set(path, size + Buffer.byteLength(line))
  } catch {
    // a broken log path must not break message delivery
  }
}

/** Leveled facade for new call sites, so they do not pass `level` by hand. */
export const channelLog = {
  debug: (config, record) => logInbound(config, { ...record, level: 'debug' }),
  info: (config, record) => logInbound(config, { ...record, level: 'info' }),
  warn: (config, record) => logInbound(config, { ...record, level: 'warn' }),
  error: (config, record) => logInbound(config, { ...record, level: 'error' }),
}

/** Default provider/model route, when the profile exposes the default-model service. */
function agentOptionsFor(ctx) {
  try {
    const service = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
    const selection = service?.currentSelection?.()
    if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return { provider: selection.provider, model: selection.model }
    }
  } catch {
    // optional service; the agent loop falls back to its own defaults
  }
  return undefined
}

/**
 * Build the pre-publication `setup` that binds an agent preset — the same
 * composition the app's own session controller applies when it opens a
 * session. Without it a resumed agent only sees globally registered tools
 * (measured on this machine: 16 tools vs 39 with the preset mounted).
 *
 * The preset comes from the stored session (`sessionQuery` observation), which
 * is what the controller does, unless the row config pins `preset`.
 */
async function presetCompositionFor(ctx, config, sessionId) {
  const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
  if (presets?.resolve === undefined || presets?.mount === undefined) return {}
  let presetId = String(config.preset ?? '').trim() || undefined
  if (presetId === undefined && typeof sessionId === 'string' && sessionId.length > 0) {
    let observation
    try {
      observation = await ctx.get?.('sessionQuery')?.observeSession?.(sessionId)
      presetId = observation?.projections?.values?.agentPreset
        ?? observation?.header?.agentPreset
        ?? undefined
    } catch {
      presetId = undefined // nothing stored yet: resolve the configured default
    } finally {
      try { observation?.[Symbol.dispose]?.() } catch { /* best effort */ }
      try { await observation?.[Symbol.asyncDispose]?.() } catch { /* best effort */ }
    }
  }
  const resolved = await presets.resolve(presetId)
  return {
    agentPreset: resolved?.id,
    setup: async (agentCtx) => { await presets.mount(agentCtx, resolved?.id) },
  }
}

/**
 * Resolve an agent for inbound delivery without requiring the session to be
 * open in the app:
 *   1. a live agent wins — the app's own session controller reuses it the same
 *      way, so the GUI can attach to this very agent afterwards;
 *   2. otherwise `resume` the persisted session (`sessionMode: "resume"`),
 *      which is what DSH's headless ACP client does;
 *   3. with `sessionMode: "create"`, create the session when nothing is
 *      persisted yet (`cwd` from the row config, else this plugin's workspace).
 */
async function resolveInboundAgent(ctx, config) {
  const sessionId = currentSessionId(config)
  const live = ctx.agents?.get?.(sessionId)
  if (live) {
    applyPermissionPreset(ctx, config, live)
    return { agent: live, via: 'live' }
  }
  const owned = ownedHandleOf(config)
  if (owned && ctx.agents?.get?.(owned.agent.session.id) === owned.agent) {
    applyPermissionPreset(ctx, config, owned.agent)
    return { agent: owned.agent, via: 'owned' }
  }

  const mode = String(config.sessionMode ?? 'resume').toLowerCase()
  if (mode === 'off') return { reason: 'sessionMode is "off" and no live agent exists' }

  const agentOptions = agentOptionsFor(ctx)
  let resumeFailure
  const composition = await presetCompositionFor(ctx, config, sessionId)
  const presetLabel = composition.agentPreset === undefined ? '' : `(preset=${composition.agentPreset})`
  try {
    const resumed = await ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions,
      setup: composition.setup,
    })
    setOwnedHandle(config, resumed)
    applyPermissionPreset(ctx, config, resumed.agent)
    return { agent: resumed.agent, via: `resume${presetLabel}` }
  } catch (error) {
    resumeFailure = errorText(error)
    if (mode !== 'create') return { reason: `resume failed: ${resumeFailure}` }
  }

  const cwd = createCwdFor(config)
  try {
    const created = await ctx.agents.create({
      sessionId,
      agentOptions,
      meta: {
        cwd,
        ...composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset },
      },
      setup: composition.setup,
    })
    setOwnedHandle(config, created)
    applyPermissionPreset(ctx, config, created.agent)
    // The workspace attach happens after the first prompt is delivered and the
    // session is named, so the list row never appears unnamed (see
    // ensureSessionTitle); the caller publishes it.
    return { agent: created.agent, via: `create(cwd=${cwd})${presetLabel}`, created: true }
  } catch (error) {
    return { reason: `create failed: ${errorText(error)} (resume failed: ${resumeFailure})` }
  }
}

/** Whether the agent has no turn in flight; `whenIdle()` resolves at quiescence. */
async function isAgentIdle(agent) {
  try {
    const idle = agent?.whenIdle?.()
    if (!idle) return true
    const probe = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), IDLE_PROBE_MS)
      timer.unref?.()
    })
    return await Promise.race([Promise.resolve(idle).then(() => true), probe])
  } catch {
    return false
  }
}

function lastSessionEventTime(handle) {
  try {
    return Number(handle?.agent?.session?.log?.at(-1)?.time ?? 0)
  } catch {
    return 0
  }
}

/**
 * Release the plugin-owned agent once the channel has been quiet for
 * `idleReleaseMinutes` (0 keeps it until the plugin unloads). Releasing is
 * safe: the app's controller re-resumes the session on demand, and only the
 * first writer is exclusive. Never releases with a turn in flight.
 */
export async function releaseOwnedAgentIfIdle(config) {
  const owned = ownedHandleOf(config)
  if (!owned) return
  const minutes = Number(config.idleReleaseMinutes ?? 30)
  if (!Number.isFinite(minutes) || minutes <= 0) return
  const idleFor = Date.now() - Math.max(lastInboundAt, lastSessionEventTime(owned))
  if (idleFor < minutes * 60_000) return
  const handle = owned
  if (!(await isAgentIdle(handle.agent))) return
  setOwnedHandle(config, undefined)
  try {
    await handle.dispose()
  } catch (error) {
    logInbound(config, { event: 'release', result: 'error', reason: errorText(error) })
    return
  }
  logInbound(config, { event: 'release', result: 'released', idleMinutes: Math.round(idleFor / 60_000) })
}

/** Where the channel remembers which conversation `/new` switched to. */
function channelStatePath(config) {
  return String(config.stateFile ?? '').trim()
    || join(dshHomeDir(), `${channelProfile(config).fileSlug}-channel-state.json`)
}

/** Directory/file-safe key for an account id (ASCII, used in file names). */
export function accountKey(value) {
  return String(value ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'account'
}

/** Directory name for a sub-workspace: keeps Unicode labels, strips path unsafe chars. */
export function accountDirName(value) {
  const cleaned = String(value ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/^\.+$/, '')
    .trim()
  return cleaned || 'account'
}

/**
 * The channel's account list.
 *
 * Empty `accounts` means the legacy single-account setup: the provider resolves
 * its own credentials and every path/state file stays exactly as before.
 * @returns {Array<{id: string, label: string, accountId: string, botToken: string, appId: string, appSecret: string, region: string, defaultChatId: string}>}
 */
export function channelAccounts(config) {
  const raw = Array.isArray(config?.accounts) ? config.accounts : []
  const seen = new Set()
  const out = []
  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== 'object') continue
    const accountId = String(entry.accountId ?? '').trim()
    const botToken = String(entry.botToken ?? '').trim()
    const appId = String(entry.appId ?? '').trim()
    const appSecret = String(entry.appSecret ?? '').trim()
    if (!accountId && !botToken && !appId && !appSecret) continue
    const id = accountKey(String(entry.id ?? '').trim() || accountId || appId || `account-${index + 1}`)
    if (seen.has(id)) continue
    seen.add(id)
    const allowedUsers = Array.isArray(entry.allowedUsers) ? entry.allowedUsers.map((value) => String(value).trim()).filter(Boolean) : []
    out.push({
      id,
      label: String(entry.label ?? '').trim() || id,
      accountId,
      botToken,
      appId,
      appSecret,
      region: String(entry.region ?? '').trim(),
      defaultChatId: String(entry.defaultChatId ?? '').trim(),
      allowedUsers,
    })
  }
  return out
}

/**
 * Per-account view of the row config: its own state file (session, owner, seen
 * events), its own session fields and a sub-workspace under the channel's
 * workspace directory. The base config is returned untouched when there is no
 * account, so a single-account deployment keeps its current files and paths.
 */
export function configForAccount(config, account) {
  if (!account) return config
  const base = workspacePathFor(config)
  const dir = join(base, accountDirName(account.label || account.id))
  const stateFile = channelStatePath(config).replace(/\.json$/i, '') + `.${account.id}.json`
  return {
    ...config,
    accountId: account.accountId || account.id,
    botToken: account.botToken,
    ...(account.appId ? { appId: account.appId } : {}),
    ...(account.appSecret ? { appSecret: account.appSecret } : {}),
    ...(account.region ? { region: account.region } : {}),
    // Do not inherit the single-account chat either: a second app posting into
    // the first app's chat (or a stale default) is worse than no default at all.
    defaultChatId: account.defaultChatId,
    // Multi-account never inherits the single-account session: each state file
    // owns its own session, or creates one on the first message (sessionMode).
    sessionId: '',
    stateFile,
    workspacePath: dir,
    cwd: dir,
    ...(Array.isArray(account.allowedUsers) && account.allowedUsers.length > 0 ? { allowedUsers: account.allowedUsers } : {}),
  }
}

/** Normalize one provider-reported account (a QR/login credentials file entry). */
function normalizeExtraAccount(entry) {
  const id = accountKey(String(entry?.id ?? '').trim() || String(entry?.accountId ?? '').trim() || String(entry?.appId ?? '').trim())
  if (!id) return undefined
  return {
    id,
    label: String(entry?.label ?? '').trim() || id,
    accountId: String(entry?.accountId ?? '').trim(),
    botToken: '',
    appId: String(entry?.appId ?? '').trim(),
    appSecret: String(entry?.appSecret ?? '').trim(),
    region: String(entry?.region ?? '').trim(),
    defaultChatId: String(entry?.defaultChatId ?? '').trim(),
    allowedUsers: Array.isArray(entry?.allowedUsers)
      ? entry.allowedUsers.map((value) => String(value).trim()).filter(Boolean)
      : [],
  }
}

/**
 * Every account this row can serve: the configured ones plus those a provider
 * reports from a login credentials file (WeChat `wechat-accounts.json`, Feishu
 * `feishu-accounts.json`). Used where a session has to be mapped back to its bot.
 */
function allChannelAccounts(config) {
  const list = channelAccounts(config)
  const seen = new Set(list.map((account) => account.id))
  let extra = []
  try { extra = provider().extraAccounts?.() ?? [] } catch { extra = [] }
  for (const entry of extra) {
    const account = normalizeExtraAccount(entry)
    if (!account || seen.has(account.id)) continue
    seen.add(account.id)
    list.push(account)
  }
  return list
}

function readChannelState(config) {
  try {
    const parsed = JSON.parse(readFileSync(channelStatePath(config), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** Event ids already handled, persisted so a restart cannot re-deliver them. */
const SEEN_EVENTS_LIMIT = 400

function loadSeenEvents(config) {
  try {
    const stored = readChannelState(config).seenEvents
    return Array.isArray(stored) ? stored.filter((id) => typeof id === 'string' && id) : []
  } catch {
    return []
  }
}

function persistSeenEvents(config, seen) {
  return writeChannelState(config, { seenEvents: [...seen].slice(-SEEN_EVENTS_LIMIT) })
}

/**
 * Inbound messages whose session could not be resolved yet.
 *
 * A resume failure is usually transient — the session is briefly held by another
 * writer (the GUI opening it, a restart, a second DSH instance). Marking such a
 * message "seen" drops it for good, because the provider's cursor has already
 * moved past it. Keep it here and retry from a timer instead; the queue is
 * persisted so a restart does not lose it either.
 */
const PENDING_INBOUND_LIMIT = 20
const PENDING_INBOUND_TTL_MS = 30 * 60 * 1000
const PENDING_INBOUND_RETRY_MS = 15_000

/**
 * Only a busy/locked session is worth retrying. "sessionMode is off", an
 * unknown preset or a missing session id are configuration answers: retrying
 * them would just delay the same failure by thirty minutes.
 */
function isTransientInboundFailure(reason) {
  return /lock|busy|writer|conflict|in use|already open|already exists|EAGAIN|EBUSY|held by/i.test(String(reason ?? ''))
}

function loadPendingInbound(config) {
  try {
    const stored = readChannelState(config).pendingInbound
    return Array.isArray(stored) ? stored.filter((item) => item && Array.isArray(item.keys)) : []
  } catch {
    return []
  }
}

function savePendingInbound(config, list) {
  return writeChannelState(config, { pendingInbound: list.slice(-PENDING_INBOUND_LIMIT) })
}

/** Queue one undelivered message; a redelivery of the same event replaces it. */
function queuePendingInbound(config, entry) {
  const list = loadPendingInbound(config)
    .filter((item) => !item.keys.some((key) => entry.keys.includes(key)))
  list.push(entry)
  savePendingInbound(config, list)
  return list.length
}

function removePendingInbound(config, keys) {
  const list = loadPendingInbound(config).filter((item) => !item.keys.some((key) => keys.includes(key)))
  savePendingInbound(config, list)
  return list.length
}

/**
 * Bind the channel owner from the login, not from the first message.
 *
 * An empty `allowedUsers` used to mean "whoever writes first owns the channel",
 * which leaves a window where a stranger can take it. Providers that know who
 * logged in (WeChat stores the scanning user id with the bot token) hand it over
 * here, so the owner is fixed before the first message arrives.
 *
 * Feishu scopes open_id to one app, so a login-bound owner whose open_id differs
 * from the credentials is a leftover from a previous app and is rebound; an owner
 * bound by the first message is left alone, because that deployment never had a
 * login owner to correct it with.
 */
function bindOwnerFromCredentials(config) {
  try {
    const state = readChannelState(config)
    const existing = String(state.owner?.openId ?? '').trim()
    const settings = provider()?.settings?.(config.accountId)
    // Feishu writes the scanning user's open_id as `ownerOpenId`; WeChat stores the
    // logged-in account as `userId`. Either way it is the identity the credentials
    // prove, and open_id is per-app — a login-bound owner from a previous app is
    // stale even though it looks like a valid binding.
    const ownerId = String(settings?.ownerOpenId ?? settings?.userId ?? '').trim()
    if (!ownerId) return
    if (existing) {
      if (existing === ownerId || state.owner?.source !== 'login') return
      writeChannelState(config, { owner: { openId: ownerId, at: Date.now(), source: 'login' } })
      logInbound(config, {
        event: 'inbound', result: 'owner-rebound', senderId: ownerId, previousOwner: existing, source: 'login',
      })
      return
    }
    writeChannelState(config, { owner: { openId: ownerId, at: Date.now(), source: 'login' } })
    logInbound(config, { event: 'inbound', result: 'owner-bound', senderId: ownerId, source: 'login' })
  } catch { /* binding is best effort: the first-message path still covers it */ }
}

function writeChannelState(config, patch) {
  try {
    const next = { ...readChannelState(config), ...patch, updatedAt: Date.now() }
    writeFileSync(channelStatePath(config), `${JSON.stringify(next, null, 2)}\n`)
    return true
  } catch (error) {
    logInbound(config, { event: 'session', result: 'state-write-failed', reason: errorText(error) })
    return false
  }
}

/**
 * Crash marker: `<home>/feishu-channel-runtime.json`.
 *
 * A clean unload marks it; a killed process leaves its in-flight turn behind, and
 * the next start can then say why the last answer never arrived. Only a run that
 * died *during* a turn earns a notice: forcing DSH down on an idle channel is a
 * normal operation here, and warning about it would be noise.
 */
function runtimeMarkerPath(config) {
  try {
    const state = channelStatePath(config)
    const base = state.replace(/\.json$/i, '')
    // Per-account state files look like `<...>-state.<id>.json`; keep the runtime
    // marker next to its own account so one account cannot mark another clean.
    const tail = /-state(\.[^.]+)$/.exec(base)?.[1] ?? ''
    return join(dirname(state), `${channelProfile(config).fileSlug}-channel-runtime${tail}.json`)
  } catch { return '' }
}

export function readRuntimeMarker(config) {
  const path = runtimeMarkerPath(config)
  if (!path) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

export function writeRuntimeMarker(config, patch) {
  const path = runtimeMarkerPath(config)
  if (!path) return false
  try {
    const next = { ...(readRuntimeMarker(config) ?? {}), ...patch, updatedAt: Date.now() }
    writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`)
    return true
  } catch {
    return false
  }
}

/**
 * One line describing why a turn failed, for both the card note and the chat
 * notice. DSH hands `turn/end` a reason such as
 * `{ kind: 'error', error: { message, code } }`; anything else is not a failure.
 */
export function failureTextOf(reason) {
  if (!reason || reason.kind !== 'error') return ''
  const error = reason.error ?? reason
  const message = String(error?.message ?? error?.detail ?? reason?.message ?? '').trim()
  const code = String(error?.code ?? '').trim()
  const text = message || (code ? `错误码 ${code}` : '没有给出原因')
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

/** The conversation inbound messages go to: the `/new` state first, then the row config. */
function currentSessionId(config) {
  return String(readChannelState(config).sessionId ?? '').trim()
    || String(config.sessionId ?? '').trim()
}

/**
 * Which multi-account entry owns the session an agent tool call runs in.
 *
 * Agent tools are registered once per row, not per account; the session→account
 * mapping in the state files is what tells a tool which bot it should send
 * through. '' keeps the single-account path untouched.
 */
function accountIdForExec(config, exec) {
  const sessionId = String(exec?.agent?.session?.id ?? exec?.agent?.id ?? '').trim()
  if (!sessionId) return ''
  for (const account of allChannelAccounts(config)) {
    if (currentSessionId(configForAccount(config, account)) === sessionId) return account.id
  }
  return ''
}

/** Chat remembered for one session, looked up across every account's state file. */
function chatOfSession(config, sessionId) {
  if (!sessionId) return ''
  const remembered = CHAT_MEMORY.get(sessionId)
  if (remembered) return remembered
  for (const account of channelAccounts(config)) {
    try {
      const hit = String(readChannelState(configForAccount(config, account))?.chats?.[sessionId]?.chatId ?? '').trim()
      if (hit) return hit
    } catch { /* best effort */ }
  }
  return ''
}

/** Send one plain-text message through the provider (used for `/new` confirmation). */
async function sendChannelText(config, chatId, text, signal) {
  return await provider().sendText({ chatId, text, accountId: config.accountId }, signal)
}

/**
 * Create a brand-new conversation and make it the channel's current one.
 * `/new` survives restarts because the id lands in `stateFile`; the previous
 * plugin-owned agent is handed back as soon as it is idle.
 */
async function switchToNewSession(ctx, config, { chatId, senderId, firstMessage }) {
  const sessionId = `session-${randomUUID()}`
  const cwd = createCwdFor(config)
  const composition = await presetCompositionFor(ctx, config, undefined)
  let handle
  try {
    handle = await ctx.agents.create({
      sessionId,
      agentOptions: agentOptionsFor(ctx),
      meta: {
        cwd,
        ...composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset },
      },
      setup: composition.setup,
    })
  } catch (error) {
    warnTo(ctx, `failed to create a new session: ${errorText(error)}`)
    logInbound(config, { event: 'session', result: 'create-failed', reason: errorText(error), senderId, chatId })
    return
  }
  // Publish it under the Feishu workspace once it can be named (see below); an
  // unnamed row in the list is worse than a one-second delay.
  applyPermissionPreset(ctx, config, handle.agent)

  const previous = ownedHandleOf(config)
  setOwnedHandle(config, handle)
  writeChannelState(config, { sessionId })
  // The chat that issued `/new` is also the new session's origin. Remembering
  // it here (not only after a first prompt) keeps the binding across restarts
  // and lets a successful inbound clear a stale marker from an older failure.
  rememberChat(config, sessionId, { chatId, senderId })
  invalidateActiveSession()
  lastInboundAt = Date.now()
  if (previous && previous !== handle && (await isAgentIdle(previous.agent))) {
    void Promise.resolve(previous.dispose()).catch(() => {})
  }
  logInbound(config, { event: 'session', result: 'switched', sessionId, cwd, via: '/new', senderId, chatId })

  if (firstMessage) {
    try {
      // Track the id: an untracked prompt would be mirrored back into the chat
      // as if it came from another surface — the very first message included.
      const promptId = randomUUID()
      channelPromptIds.add(promptId)
      if (channelPromptIds.size > 200) channelPromptIds.delete(channelPromptIds.values().next().value)
      await handle.agent.followup({
        id: promptId,
        role: 'user',
        content: [{ type: 'text', text: inboundUserText(firstMessage) }],
        source: { kind: 'user' },
      })
    } catch (error) {
      warnTo(ctx, `delivery into the new session failed: ${errorText(error)}`)
      logInbound(config, { event: 'inbound', result: 'error', reason: errorText(error), sessionId, senderId, chatId })
    }
    try {
      await ensureSessionTitle(ctx, config, handle.agent.session, firstMessage)
    } catch (error) {
      warnTo(ctx, `session title failed: ${errorText(error)}`)
    }
    await attachToFeishuWorkspace(ctx, config, sessionId)
    return
  }

  await attachToFeishuWorkspace(ctx, config, sessionId)
  // Give the new session a name right away: an untitled row is easy to miss in
  // the app's session list, which is what "/new did nothing" looked like.
  try {
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false }).replace(/\//g, '-')
    await ensureSessionTitle(ctx, config, handle.agent.session, `${channelProfile(config).sessionPrefix} ${stamp}`)
  } catch (error) {
    warnTo(ctx, `session title failed: ${errorText(error)}`)
  }
  if (config.notifyOnNew === false) return
  try {
    await sendChannelText(config, chatId, `已开新会话 ${sessionId}，接下来发消息都会进入这段对话。`)
  } catch (error) {
    warnTo(ctx, `new-session confirmation failed: ${errorText(error)}`)
    logInbound(config, { event: 'session', result: 'confirm-failed', reason: errorText(error), sessionId, chatId })
  }
}

// ---------------------------------------------------------------------------
// Slash commands
//
// Control phrases are handled here and never reach the model: they must not
// spend a turn, pollute the conversation, or be mistaken for a task.
// ---------------------------------------------------------------------------

const HELP_TEXT = [
  '可用命令：',
  '/help — 这条说明',
  '/status — 当前会话、工作区、权限与入站状态',
  '/why — 这一轮在做什么、是否正常（一句话）',
  '/new [内容] — 开一段新会话（带内容则作为第一条消息）',
  '/rename <标题> — 给当前会话改名',
  '/stop — 中断进行中的回合',
  '/model — 看当前模型与可用模型；回复编号切换，也可 /model provider/model',
  '/think — 看思考强度档位；/think low|medium|high 或 /think default',
].join('\n')

/**
 * Model routes and thinking effort. DSH exposes `agent.model.select()` and the
 * `llm` catalog; both are optional services, so every path degrades to a message
 * instead of throwing.
 */
async function liveAgentOf(ctx, config) {
  const sessionId = currentSessionId(config)
  const agent = sessionId ? ctx.agents?.get?.(sessionId) : undefined
  return { sessionId, agent }
}

async function modelCatalog(ctx, providerFilter) {
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
  if (!llm?.listProviders) return undefined
  const providers = await llm.listProviders()
  const wanted = providerFilter ? providers.filter((entry) => entry.id === providerFilter) : providers
  const rows = []
  for (const provider of wanted) {
    let models = []
    try {
      models = await llm.listModels(provider.id)
    } catch {
      models = []
    }
    for (const model of models) rows.push({ provider: provider.id, id: model.id, name: model.name ?? model.id })
  }
  return rows
}

const effortLabel = (selection) => (selection?.reasoningEffort ? ` · 思考 ${selection.reasoningEffort}` : '')

/**
 * The catalog a `/model` listing printed, per chat. A bare number as the very next
 * message answers that listing, the way the old channel behaved; the entry is
 * consumed by that one reply and expires, so a stray digit later cannot switch a
 * model behind the user's back.
 */
const pendingModelLists = new Map()
const MODEL_LIST_TTL_MS = 10 * 60_000

/**
 * The row a bare reply selects from the listing this chat just printed.
 * Consumes the listing whether or not the text is a usable index.
 * @param {string} chatId - the chat the listing was printed in.
 * @param {string} text - the inbound message text.
 * @returns {{provider: string, id: string} | undefined} the picked row.
 */
export function takeListedModelPick(chatId, text) {
  const listing = pendingModelLists.get(chatId)
  if (!listing) return undefined
  pendingModelLists.delete(chatId)
  if (Date.now() - listing.at > MODEL_LIST_TTL_MS) return undefined
  const trimmed = String(text ?? '').trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const index = Number(trimmed) - 1
  return index >= 0 && index < listing.rows.length ? listing.rows[index] : undefined
}

/** Switch the live agent's route, keeping a compatible effort. Returns the reply text. */
async function applyModelSelection(ctx, agent, provider, model) {
  const current = agent.model.current?.()
  const llm = ctx.get?.('llm')
  if (!llm?.resolveModelInfo) return '宿主未暴露模型目录，无法校验这个路由。'
  let info
  try {
    info = await llm.resolveModelInfo(provider, model)
  } catch (error) {
    return `切换失败：${errorText(error)}`
  }
  const efforts = info?.reasoning?.efforts ?? []
  const keep = current?.reasoningEffort && efforts.some((entry) => entry.id === current.reasoningEffort)
    ? current.reasoningEffort
    : info?.reasoning?.defaultEffort
  agent.model.select({ provider, model, ...(keep ? { reasoningEffort: keep } : {}) })
  return `已切到 ${provider}/${model}${keep ? ` · 思考 ${keep}` : ''}`
}

/** `/model` — list or switch. Returns the reply text. */
export async function modelCommand(ctx, config, args, chatId) {
  const { agent } = await liveAgentOf(ctx, config)
  if (!agent?.model) return '当前会话未激活。先发一条消息，或 /new 建一段会话。'
  const current = agent.model.current?.()
  const wanted = String(args ?? '').trim()
  if (!wanted) {
    const rows = await modelCatalog(ctx)
    const head = current
      ? `当前：${current.provider}/${current.model}${effortLabel(current)}`
      : '当前：未记录'
    if (!rows) return `${head}\n宿主未暴露模型目录，可用 /model provider/model 直接指定。`
    const currentKey = current ? `${current.provider}/${current.model}` : undefined
    const lines = rows.slice(0, 30).map((row, index) => {
      const key = `${row.provider}/${row.id}`
      return `${index + 1}. ${key}${key === currentKey ? '  ← 当前' : ''}`
    })
    // The rows are the full catalog; the bare-number reply indexes into that same
    // order, so the pick cannot land on a different model than the one printed.
    if (chatId) pendingModelLists.set(chatId, { rows, at: Date.now() })
    return [
      head,
      `可用（${rows.length}），回复编号即可切换（也可 /model provider/model）：`,
      ...lines,
      rows.length > 30 ? `…共 ${rows.length} 个，这里只列前 30 个` : '',
    ].filter(Boolean).join('\n')
  }
  let provider
  let model
  if (/^\d+$/.test(wanted)) {
    const rows = (await modelCatalog(ctx)) ?? []
    const index = Number(wanted) - 1
    if (rows.length === 0) return `找不到模型 ${wanted}。先发 /model 看列表。`
    if (index < 0 || index >= rows.length) return `编号 ${wanted} 超出范围（1-${rows.length}）。先发 /model 看列表。`
    provider = rows[index].provider
    model = rows[index].id
  } else if (wanted.includes('/')) {
    [provider, model] = wanted.split('/', 2)
  } else {
    const rows = (await modelCatalog(ctx)) ?? []
    const matches = rows.filter((row) => row.id === wanted)
    if (matches.length === 0) return `找不到模型 ${wanted}。先发 /model 看列表。`
    if (matches.length > 1) {
      return `模型 ${wanted} 出现在多个 provider 下，请用 provider/model 指定：`
        + matches.map((row) => `${row.provider}/${row.id}`).join(', ')
    }
    provider = matches[0].provider
    model = matches[0].id
  }
  return await applyModelSelection(ctx, agent, provider, model)
}

/** `/think` — show or set the reasoning effort of the current model. */
export async function thinkCommand(ctx, config, args) {
  const { agent } = await liveAgentOf(ctx, config)
  if (!agent?.model) return '当前会话未激活。先发一条消息，或 /new 建一段会话。'
  const current = agent.model.current?.()
  if (!current) return '还没有模型选择，先用 /model 选一个。'
  const llm = ctx.get?.('llm')
  let info
  try {
    info = await llm?.resolveModelInfo?.(current.provider, current.model)
  } catch (error) {
    return `读取模型信息失败：${errorText(error)}`
  }
  const efforts = info?.reasoning?.efforts ?? []
  const describe = () => [
    `当前：${current.provider}/${current.model}`,
    `思考：${current.reasoningEffort ?? '(默认)'}`
      + (info?.reasoning?.defaultEffort ? ` · 模型默认 ${info.reasoning.defaultEffort}` : ''),
    efforts.length ? `可选：${efforts.map((entry) => entry.id).join(' / ')}` : '这个模型不支持思考强度。',
  ].join('\n')
  const wanted = String(args ?? '').trim().toLowerCase()
  if (!wanted) return describe()
  if (!efforts.length) return `${current.provider}/${current.model} 不支持思考强度。`
  if (wanted === 'default' || wanted === 'auto') {
    agent.model.select({ provider: current.provider, model: current.model })
    return `已恢复默认思考强度。\n${describe()}`
  }
  const match = efforts.find((entry) => String(entry.id).toLowerCase() === wanted)
  if (!match) return `没有这个档位：${wanted}\n${describe()}`
  agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: match.id })
  return `思考强度已设为 ${match.id}。\n${describe()}`
}

/** Parse `/name args`; null when the text is not a command. */
export function parseSlashCommand(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('/')) return null
  const body = trimmed.slice(1)
  if (!body.trim()) return { name: '', args: '', raw: trimmed }
  const match = /^([a-zA-Z][\w-]*)(?:\s+([\s\S]*))?$/.exec(body)
  if (!match) return { name: '', args: body.trim(), raw: trimmed }
  return { name: match[1].toLowerCase(), args: (match[2] ?? '').trim(), raw: trimmed }
}

/** Interrupt the running turn of the channel's session, if any. */
export async function stopTurn(ctx, config) {
  const sessionId = currentSessionId(config)
  if (!sessionId) return { text: '当前没有会话可停止。', reason: 'no-session' }
  const agent = ctx?.agents?.get?.(sessionId)
  if (!agent) return { text: '当前会话没有在运行。', reason: 'no-agent' }
  if (agent.status !== 'running') return { text: '当前没有进行中的回合。', reason: 'idle' }
  if (typeof agent.cancel !== 'function') return { text: '这个宿主不支持中断当前回合。', reason: 'unsupported' }
  agent.cancel({ kind: 'user' })
  return { text: '已请求中断当前回合。', reason: 'cancelled' }
}

/** Human-readable channel state for `/status`. */
export async function statusText(ctx, config, chatId) {
  const settings = await provider().settingsAsync(config.accountId)
  const sessionId = currentSessionId(config)
  const inbound = inboundSnapshot()
  const agent = sessionId ? ctx?.agents?.get?.(sessionId) : undefined
  let title = ''
  try {
    const snapshot = ctx?.get?.('sessionTitle')?.get?.(agent?.session)
    title = String(snapshot?.title ?? '')
  } catch { /* title is optional */ }
  const configuredPreset = String(config.permissionPreset ?? '').trim()
  const preset = config.applyPermissionPreset === false
    ? '(按会话自身策略)'
    : configuredPreset
      ? `${configuredPreset}（来源：配置）`
      : '(未配置——沿用会话自身策略；要固定就写 permissionPreset)'
  return [
    `会话：${sessionId || '(未配置)'}`,
    ...(title ? [`标题：${title}`] : []),
    `运行：${agent ? (agent.status === 'running' ? '回合进行中' : '空闲') : '未激活'}`,
    `工作区：${workspacePathFor(config)}`,
    `权限：${preset}`,
    `入站：${inbound.ready ? '已就绪' : `未就绪${inbound.error ? `（${inbound.error}）` : ''}`}`,
    `目标群：${chatId || defaultChatIdOf(config) || '(无)'}`,
    ...appScopeWarnings(config, settings).map((line) => `⚠️ ${line}`),
    `问答：${config.questionCards === false ? '关闭' : '开启'}${pendingQuestions.size > 0 ? `（等待回答 ${pendingQuestions.size}）` : ''}`,
    `审批：${config.approvalPrompts === false ? '关闭' : '开启'}${pendingApprovals.size > 0 ? `（等待批准 ${pendingApprovals.size}）` : ''}`,
    `提供方：${provider().id}`,
    ...(allChannelAccounts(config).length > 0
      ? [`账号：${allChannelAccounts(config).map((account) => {
        const bound = currentSessionId(configForAccount(config, account))
        return `${account.label}${bound ? `（${bound.slice(0, 8)}）` : '（未绑定）'}`
      }).join(' · ')}`]
      : []),
    ...(updateNotice(versionState) ? [updateNotice(versionState)] : []),
    `补拉：${config.reconcile === false
      ? '已关闭（只靠长连接，不消耗 API 配额）'
      : `今日 ${reconcileState.count} 次 · 当前间隔 ${Math.round(Number(reconcileState.delay ?? 0) / 60_000) || 0} 分钟`}`,
    ...(siblingBindingWarning(config, sessionId) ? [siblingBindingWarning(config, sessionId)] : []),
  ].join('\n')
}

/**
 * Two channels bound to one Session is a configuration conflict, not a feature.
 *
 * Each channel answers every turn it sees, so both would post an answer to the same
 * chat, and whichever writes last wins. Nothing in either plugin prevents it,
 * because the binding lives in the channel's own state file — so the status report
 * is where it can be surfaced honestly.
 * @returns {string} a warning line, or ''
 */
function siblingBindingWarning(config, sessionId) {
  const mine = String(channelProfile(config).id ?? '')
  if (!sessionId || !mine) return ''
  for (const [id, profile] of Object.entries(CHANNEL_PROFILES)) {
    if (id === mine) continue
    try {
      const path = join(dshHomeDir(), `${profile.fileSlug}-channel-state.json`)
      const other = JSON.parse(readFileSync(path, 'utf8'))
      if (String(other?.sessionId ?? '') === sessionId) {
        return `⚠️ 会话冲突：${profile.label}通道也绑定在同一个会话上，两条通道会各自回一遍。请让其中一个 /new 换会话。`
      }
    } catch { /* the other channel is not installed or has no state */ }
  }
  return ''
}

/**
 * Handle one control phrase. Returns true when it was consumed here, so the
 * caller must not deliver the text to the agent.
 */
export async function handleSlashCommand(ctx, config, { name, args, chatId, senderId }) {
  const log = (result, extra = {}) => logInbound(config, {
    event: 'slash', command: name || '(empty)', result, senderId, chatId, ...extra,
  })
  const reply = async (text) => {
    try {
      await sendChannelText(config, chatId, text)
      return true
    } catch (error) {
      warnTo(ctx, `slash reply failed: ${errorText(error)}`)
      log('reply-failed', { reason: errorText(error) })
      return false
    }
  }

  if (!name) {
    // A bare `/` is someone looking for the command list, not a typo.
    await reply(String(args ?? '').trim() ? `未识别的命令。\n\n${HELP_TEXT}` : HELP_TEXT)
    log('help')
    return true
  }

  switch (name) {
    case 'help':
    case '?':
      await reply(HELP_TEXT)
      log('help')
      return true

    case 'status':
      await reply(await statusText(ctx, config, chatId))
      log('status')
      return true

    case 'why':
      // Answered out of band (before the model), so it works while a turn runs.
      await reply(whyText(config, activeSessionId(config)))
      log('why')
      return true

    case 'stop': {
      const result = await stopTurn(ctx, config)
      await reply(result.text)
      log('stop', { reason: result.reason })
      return true
    }

    case 'new':
      await switchToNewSession(ctx, config, { chatId, senderId, firstMessage: args })
      log('new', { firstMessage: args ? 'yes' : 'no' })
      return true

    case 'rename': {
      const title = args.trim()
      if (!title) {
        await reply('用法：/rename 新的标题')
        log('rename', { reason: 'missing-title' })
        return true
      }
      const agent = ctx?.agents?.get?.(currentSessionId(config))
      const titles = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : undefined
      if (!agent || typeof titles?.rename !== 'function') {
        await reply('当前会话未激活，或这个宿主不支持改名。')
        log('rename', { reason: 'unsupported' })
        return true
      }
      try {
        const snapshot = titles.rename(agent.session, title)
        await reply(`已改名为「${snapshot?.title ?? title}」。`)
        log('rename', { result2: 'ok' })
      } catch (error) {
        await reply(`改名失败：${errorText(error)}`)
        log('rename', { reason: errorText(error) })
      }
      return true
    }

    case 'model': {
      await reply(await modelCommand(ctx, config, args, chatId))
      log('model', { args: args || '(list)' })
      return true
    }

    case 'think': {
      await reply(await thinkCommand(ctx, config, args))
      log('think', { args: args || '(show)' })
      return true
    }

    default:
      await reply(`未识别的命令 /${name}。\n\n${HELP_TEXT}`)
      log('unknown')
      return true
  }
}

export async function handleInboundEvent(ctx, config, data, seen) {
  const log = (record) => logInbound(config, record)
  // The provider decides what the event means (text, rich text, image, ignored).
  const inbound = provider().parseInbound(data)
  if (!inbound) {
    // Nothing to deliver, but say so: a silent return makes "the event never
    // arrived" and "we dropped it" look identical in the log.
    log({ event: 'inbound', result: 'parse-null', messageId: String(data?.message?.message_id ?? '') })
    return
  }
  // One message has two identities: the live event id and the message id. The
  // catch-up pull that runs after a reconnect rebuilds history without an event
  // id (`catchup:<message_id>`), so remembering only the live key let every
  // reconnect replay the last ten minutes of already answered messages.
  const seenKeys = [inbound.dedupeKey, inbound.messageId]
    .map((value) => String(value ?? '').trim())
    .filter(Boolean)
  const seenAlready = seenKeys.find((key) => seen.has(key))
  if (seenAlready) {
    log({ event: 'inbound', result: 'dedupe-hit', messageId: inbound.messageId, key: seenAlready })
    return false
  }
  // Mark an event only once it is settled. Marking before delivery loses the
  // message for good: a restart between the write and the followup leaves the id
  // "seen", so Feishu's redelivery is dropped silently.
  const markSeen = () => {
    if (seenKeys.length === 0) return
    for (const key of seenKeys) {
      seen.add(key)
      if (seen.size > INBOUND_DEDUPE_LIMIT) seen.delete(seen.values().next().value)
    }
    persistSeenEvents(config, seen)
  }

  if (inbound.senderType === 'app') {
    markSeen()
    return
  }

  // This channel is one conversation per bot: a group brings several speakers
  // into one session, which the current design does not model. Feishu calls a
  // direct chat `p2p`, WeChat calls it `single`; anything else is a group.
  const directChat = !inbound.chatType || inbound.chatType === 'p2p' || inbound.chatType === 'single'
  if (!directChat) {
    log({
      event: 'inbound', result: 'dropped',
      reason: `chat_type=${inbound.chatType} (group chat is not supported)`,
      senderId: inbound.senderId, chatId: inbound.chatId,
    })
    warnTo(ctx, `ignored ${inbound.chatType} message: group chat is not supported`)
    markSeen()
    return
  }

  const senderId = inbound.senderId
  const allowed = Array.isArray(config.allowedUsers)
    ? config.allowedUsers.map((value) => String(value)).filter(Boolean)
    : []
  // An empty allowlist is not "open to everyone": the first sender binds the
  // channel and later senders are refused. An unattended channel runs with
  // danger-full-access, so a stranger who finds the bot must not get a shell.
  if (allowed.length > 0) {
    const ownerId = String(readChannelState(config).owner?.openId ?? '').trim()
    // The owner is the identity the credentials prove (or the one that bound the
    // channel while the list was empty). Feishu scopes open_id to one app, so after
    // a re-scan the list still names the previous app's open_ids and would lock the
    // operator out of their own bot; the owner stays allowed and the mismatch is
    // reported instead of silently widening the list for everyone else.
    const owner = Boolean(ownerId) && ownerId === senderId
    if (!allowed.includes(senderId) && !owner) {
      warnTo(ctx, `ignored message from ${senderId}: not in allowedUsers`)
      log({
        event: 'inbound', result: 'dropped', reason: 'sender not in allowedUsers', senderId,
        ...(ownerId ? { ownerId, ownerAllowed: allowed.includes(ownerId) } : {}),
      })
      markSeen()
      return
    }
    if (owner && !allowed.includes(senderId)) {
      log({
        event: 'inbound', result: 'owner-allowed', senderId,
        reason: 'owner is not in allowedUsers (open_id is per app; update the profile)',
      })
    }
  } else {
    const owner = readChannelState(config).owner
    const ownerId = String(owner?.openId ?? '').trim()
    if (!ownerId) {
      writeChannelState(config, { owner: { openId: senderId, at: Date.now() } })
      log({ event: 'inbound', result: 'owner-bound', senderId, chatId: inbound.chatId })
    } else if (ownerId !== senderId) {
      log({ event: 'inbound', result: 'dropped', reason: 'sender is not the channel owner', senderId, ownerId })
      void sendChannelText(
        config,
        inbound.chatId,
        `这个${channelProfile(config).label}通道已绑定给其他用户使用。如需更换，请在 DSH 配置里显式设置 allowedUsers。`,
      ).catch(() => {})
      markSeen()
      return
    }
  }

  const chatId = inbound.chatId
  if (inbound.unsupported) {
    warnTo(ctx, `ignored unsupported message_type=${inbound.unsupported}`)
    log({ event: 'inbound', result: 'dropped', reason: `non-text message_type=${inbound.unsupported}`, senderId })
    markSeen()
    return
  }

  let text = inbound.text
  const imageKeys = inbound.imageKeys
  if (imageKeys.length > 0) {
    const messageId = inbound.messageId
    if (!messageId) {
      log({ event: 'inbound', result: 'image-error', reason: 'message_id missing', senderId, chatId })
    } else {
      const saved = []
      for (const key of imageKeys.slice(0, 4)) {
        try {
          saved.push(await provider().downloadImage({ messageId, imageKey: key, accountId: config.accountId }))
        } catch (error) {
          log({ event: 'inbound', result: 'image-error', reason: errorText(error), senderId, chatId })
        }
      }
      if (saved.length > 0) {
        const refs = saved.map((path, index) => (saved.length === 1 ? `[图片] ${path}` : `[图片${index + 1}] ${path}`))
        text = [text, ...refs].filter(Boolean).join('\n')
        log({ event: 'inbound', result: 'images', count: saved.length, senderId, chatId })
      }
    }
  }

  const inboundFiles = Array.isArray(inbound.files) ? inbound.files : []
  if (inboundFiles.length > 0) {
    const messageId = inbound.messageId
    if (!messageId) {
      log({ event: 'inbound', result: 'file-error', reason: 'message_id missing', senderId, chatId })
    } else {
      const savedFiles = []
      for (const file of inboundFiles.slice(0, 4)) {
        try {
          savedFiles.push(await provider().downloadFile({
            messageId, fileKey: file.fileKey, fileName: file.fileName, accountId: config.accountId,
          }))
        } catch (error) {
          log({ event: 'inbound', result: 'file-error', reason: errorText(error), senderId, chatId })
        }
      }
      if (savedFiles.length > 0) {
        text = [text, ...savedFiles.map((path) => `[文件] ${path}`)].filter(Boolean).join('\n')
        log({ event: 'inbound', result: 'files', count: savedFiles.length, senderId, chatId })
      }
    }
  }

  if (!text) {
    log({ event: 'inbound', result: 'dropped', reason: 'empty text', senderId, chatId })
    markSeen()
    return
  }
  // Control phrases are consumed here, never delivered to the model.
  // `/new` still starts a fresh conversation; `/help` lists the rest.
  // Any accepted inbound counts as channel activity, commands included, so the
  // idle-release timer and `/status` see the truth.
  lastInboundAt = Date.now()
  const command = parseSlashCommand(text)
  if (command) {
    await handleSlashCommand(ctx, config, { ...command, chatId, senderId })
    markSeen()
    return
  }

  // A pending approval owns the next reply before a pending question does: an
  // approval blocks the whole turn, so a stale question must not swallow it.
  if (consumeApprovalTextAnswer(ctx, config, { chatId, senderId, text })) {
    markSeen()
    return
  }

  // An approval and a pending question can both wait in one chat. The approval owns
  // the reply (it blocks the whole turn), so an unmatched message must not be
  // consumed by the question — it would either answer the wrong thing or be fed to
  // the model as a stray digit. Tell the user which decision is outstanding.
  if (pendingApprovals.size > 0) {
    const waitingQuestion = [...pendingQuestions.values()].find((item) => item.chatId === chatId && !item.done)
    if (waitingQuestion) {
      void sendChannelText(
        config,
        chatId,
        '还有一条审批在等你：点卡片上的「允许这一次 / 拒绝」，或回复 1 允许、2 拒绝。处理完再回答刚才的问题。',
      ).catch(() => {})
      markSeen()
      return
    }
  }

  // A pending question owns the next reply in its chat: a numbered, labelled or
  // free-text answer settles the tool call instead of starting a new turn.
  if (consumeQuestionTextAnswer(ctx, config, { chatId, senderId, text })) {
    markSeen()
    return
  }

  // A bare number answers the `/model` listing this chat just printed. This runs
  // after approvals and questions on purpose: they own numeric replies ("1 允许"),
  // so the model list only sees a digit nobody else claimed.
  const pickedModel = takeListedModelPick(chatId, text)
  if (pickedModel) {
    const { agent } = await liveAgentOf(ctx, config)
    const answer = agent?.model
      ? await applyModelSelection(ctx, agent, pickedModel.provider, pickedModel.id)
      : '当前会话未激活。先发一条消息，或 /new 建一段会话。'
    try {
      await sendChannelText(config, chatId, answer)
    } catch (error) {
      warnTo(ctx, `model pick reply failed: ${errorText(error)}`)
    }
    log({
      event: 'inbound', result: 'model-pick',
      provider: pickedModel.provider, model: pickedModel.id, senderId, chatId,
    })
    markSeen()
    return
  }

  let sessionId = currentSessionId(config)
  if (!sessionId) {
    const mode = String(config.sessionMode ?? 'resume').toLowerCase()
    if (mode !== 'create') {
      warnTo(ctx, 'inbound message dropped: no sessionId configured')
      log({
        event: 'inbound', result: 'dropped',
        reason: 'no sessionId configured (set sessionMode: create to bootstrap one)', senderId, chatId,
      })
      markSeen()
      return
    }
    // Fresh install: the bundle row carries no sessionId. Create the channel's
    // session (and, below, its Feishu workspace) from the first inbound message
    // instead of dropping it — otherwise a new install looks connected but deaf.
    log({ event: 'inbound', result: 'bootstrap', reason: 'no session yet; creating one', senderId, chatId })
    await switchToNewSession(ctx, config, { chatId, senderId, firstMessage: text })
    markSeen()
    return
  }

  const resolved = await resolveInboundAgent(ctx, config)
  if (!resolved.agent) {
    if (!isTransientInboundFailure(resolved.reason)) {
      warnTo(ctx, `inbound message dropped for session "${sessionId}": ${resolved.reason}`)
      log({ event: 'inbound', result: 'dropped', reason: resolved.reason, senderId, chatId, sessionId })
      markSeen()
      return
    }
    // Do NOT mark it seen: a busy writer (the GUI opened the session, a restart,
    // a second DSH instance) is transient, and marking it here dropped the
    // message for good because the provider cursor had already moved past it.
    const depth = queuePendingInbound(config, {
      keys: seenKeys, text, chatId, senderId,
      messageId: inbound.messageId ?? '', sessionId, at: Date.now(), reason: resolved.reason,
    })
    warnTo(ctx, `inbound message queued for session "${sessionId}" (${resolved.reason}); retrying`)
    log({ event: 'inbound', result: 'queued', reason: resolved.reason, senderId, chatId, sessionId, depth })
    return
  }

  // The inbox item must be a fully identified user message, exactly like a Web
  // submission: `id` + `role` + `source` + `content`. Both fields are load-
  // bearing:
  //   - missing `role` makes the next model request invalid (the API rejects the
  //     whole request with "messages[N]: missing field `role`", HTTP 422);
  //   - missing `id` stores a log the loader refuses on the next load
  //     ("session event at seq N lacks an identified message"), which leaves the
  //     session unopenable until the record is repaired.
  // DSH only validates identity when reading the log, not when appending, so a
  // raw `{ content, source }` followup corrupts the session silently.
  lastInboundAt = Date.now()
  const promptId = randomUUID()
  channelPromptIds.add(promptId)
  if (channelPromptIds.size > 200) channelPromptIds.delete(channelPromptIds.values().next().value)
  try {
    await resolved.agent.followup({
      id: promptId,
      role: 'user',
      content: [{ type: 'text', text: inboundUserText(text) }],
      source: { kind: 'user' },
    })
    // Delivered: only now is it safe to remember the event and drop redeliveries.
    markSeen()
    rememberChat(config, sessionId, { chatId, senderId })
    // Acknowledge on the user's own message: the cheapest "I got it" there is.
    if (config.reactions !== false && inbound.messageId) {
      void provider().addReaction({ messageId: inbound.messageId, accountId: config.accountId })
        .then((reactionId) => {
          if (reactionId) {
            ackReactions.set(sessionId, { messageId: inbound.messageId, reactionId, accountId: config.accountId })
            log({ event: 'reaction', result: 'added', messageId: inbound.messageId })
          }
        })
        .catch((error) => log({ event: 'reaction', result: 'failed', reason: errorText(error) }))
    }
  } catch (error) {
    const reason = errorText(error)
    // The followup can fail for the same transient reason: the session's writer
    // is busy (a turn already running, the GUI writing another message). Queue
    // it instead of losing it, because the provider cursor already moved on.
    if (isTransientInboundFailure(reason)) {
      const depth = queuePendingInbound(config, {
        keys: seenKeys, text, chatId, senderId,
        messageId: inbound.messageId ?? '', sessionId, at: Date.now(), reason,
      })
      warnTo(ctx, `inbound delivery blocked for session "${sessionId}" (${reason}); retrying`)
      log({ event: 'inbound', result: 'queued-on-delivery', reason, senderId, chatId, sessionId, depth })
      if (resolved.created) await attachToFeishuWorkspace(ctx, config, sessionId)
      return
    }
    warnTo(ctx, `inbound delivery failed for session "${sessionId}": ${reason}`)
    log({ event: 'inbound', result: 'error', reason, senderId, chatId, sessionId, via: resolved.via })
    // The message never reached the session: without this the chat just looks
    // ignored. Name the cause and the way out.
    void notifyProblem(config, {
      key: `deliver:${sessionId}`,
      title: '消息没有投递到会话',
      detail: `原因：${reason}\n可以重发一次；连续失败就发 /new 换一段新会话。`,
      chatId,
    })
    if (resolved.created) await attachToFeishuWorkspace(ctx, config, sessionId)
    return
  }

  // Name first, publish second: the workspace list row is read from the
  // projection cache when the session is attached, so attaching before a title
  // exists leaves a nameless entry in the list.
  try {
    await ensureSessionTitle(ctx, config, resolved.agent.session, text)
  } catch (error) {
    warnTo(ctx, `session title failed: ${errorText(error)}`)
  }
  if (resolved.created) await attachToFeishuWorkspace(ctx, config, sessionId)

  warnTo(ctx, `delivered inbound ${channelProfile(config).label} message from ${senderId} to session ${sessionId} (${resolved.via})`)
  log({ event: 'inbound', result: 'delivered', senderId, chatId, sessionId, via: resolved.via })
  return true
}

// ---------------------------------------------------------------------------
// Question cards
//
// `ask_user_question` is answered on the Agent-scoped `user-questions/request`
// waterfall. The Web GUI answers it through a Remote Event that only an
// attached browser page receives, so a Feishu-only session would otherwise fail
// the tool call with NO_PROVIDER. This answerer is composed next to the GUI's:
// it sends the question to the chat that owns the session, waits for a button
// click (or a text reply), and returns the batch to the waiting tool call.
// ---------------------------------------------------------------------------

/** Card element that carries the waiting/answered note under the buttons. */
export const QA_STATUS_ELEMENT_ID = 'qa_note'

/** Per-question element id prefix that mirrors a multi-select question's ticks. */
export const QA_SELECTION_ELEMENT_PREFIX = 'qa_sel_'

/**
 * Selection line for one multi-select question.
 * @param chosen - a Set of selected option indexes, or undefined before any click
 */
export function questionSelectionText(question, chosen) {
  const picked = chosen && typeof chosen[Symbol.iterator] === 'function' ? [...chosen] : []
  if (picked.length === 0) return '<font color="grey">已选：无</font>'
  const labels = picked
    .slice()
    .sort((left, right) => left - right)
    .map((index) => String(question?.options?.[index]?.label ?? `选项${index + 1}`))
  return `<font color="grey">已选：${labels.join('、')}</font>`
}

/** One answerable request per session; the value is the pending record below. */
const pendingQuestions = new Map()
const questionStats = { asked: 0, answered: 0, skipped: 0, failed: 0 }

export function pendingQuestionCount() {
  return pendingQuestions.size
}

export function questionCardStats() {
  return { ...questionStats, waiting: pendingQuestions.size }
}

const questionKeyOf = (sessionId, callId) => `${sessionId}|${callId}`

function allowedUsersOf(config) {
  return Array.isArray(config.allowedUsers)
    ? config.allowedUsers.map((value) => String(value)).filter(Boolean)
    : []
}

/** Drop the recommendation suffix so a reply can name the label. */
function plainLabel(label) {
  return String(label ?? '').replace(/\s*[（(](?:推荐|[Rr]ecommended)[)）]\s*$/u, '').trim()
}

function sameLabel(left, right) {
  return plainLabel(left).toLowerCase() === plainLabel(right).toLowerCase()
}

/** Defensive copy of the tool's question array (the host owns the original). */
function normalizeQuestions(questions) {
  return (Array.isArray(questions) ? questions : [])
    .filter((question) => question && typeof question === 'object')
    .map((question, index) => ({
      id: String(question.id ?? `q${index}`),
      question: String(question.question ?? ''),
      header: question.header === undefined ? '' : String(question.header),
      detail: question.detail === undefined ? '' : String(question.detail),
      options: (Array.isArray(question.options) ? question.options : [])
        .filter((option) => option && typeof option === 'object' && typeof option.label === 'string')
        .map((option) => ({
          label: String(option.label),
          description: option.description === undefined ? '' : String(option.description),
        })),
      multiSelect: question.multiSelect === true,
      intent: question.intent,
    }))
}

/**
 * One column_set row whose columns share the width, so every element fills the
 * card instead of collapsing to its natural (tiny) width on a narrow phone.
 */
function fillRow(children) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: children.map((element) => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [element],
    })),
  }
}

/** Number-tagged chips per row: enough to stay tappable on a phone. */
const CHIPS_PER_ROW = 4

/**
 * One compact numbered chip per option, queued in rows.
 *
 * Option labels never live in a button: a button's text is a single line that the
 * client cuts with an ellipsis, so a long option lost its tail. The labels sit in
 * the markdown above instead, and a chip carries only the number printed next to
 * its label — small target, full-width text, no repeated 「选择」 column.
 */
function optionChips({ callId, questionIndex, options }) {
  const chips = options.map((option, optionIndex) => ({
    tag: 'button',
    text: { tag: 'plain_text', content: String(optionIndex + 1) },
    type: 'default',
    behaviors: [{ type: 'callback', value: { c: callId, q: questionIndex, o: optionIndex } }],
  }))
  const rows = []
  for (let at = 0; at < chips.length; at += CHIPS_PER_ROW) rows.push(chips.slice(at, at + CHIPS_PER_ROW))
  return rows.map((row) => fillRow(row))
}

/**
 * Build the interactive question card (schema 2.0).
 *
 * Every option becomes a callback chip whose value carries the call id and the
 * (question, option) indexes, so a click needs no server-side lookup by button
 * text. Option labels are markdown (they wrap to the full card width) and the
 * chips queue below them as plain numbers — a button label is a single line the
 * client ellipsizes, so long options must never live in one. 提交 / 补充 / 跳过
 * share the action row; 补充 arms the free-text fallback when no option fits.
 * A multi-select question keeps a patchable tick line above its 提交 button; a
 * free-text question relies on the reply fallback.
 */
export function questionCardJson({ callId, questions, selections, skipped, note, answered, offset = 0, title }) {
  const elements = []
  questions.forEach((question, index) => {
    const options = Array.isArray(question?.options) ? question.options : []
    const multi = question?.multiSelect === true
    const lines = []
    if (question?.header) lines.push(`**${question.header}**`)
    if (question?.question) lines.push(question.question)
    if (question?.detail) {
      lines.push(`> ${String(question.detail).split('\n').join('\n> ')}`)
    }
    elements.push({ tag: 'markdown', content: lines.join('\n') })
    if (options.length === 0) {
      elements.push({
        tag: 'markdown',
        text_size: 'notation',
        content: '<font color="grey">直接回复文字作为答案；回复「跳过」表示不作答。</font>',
      })
      return
    }

    // The labels are markdown so they wrap; the chips below carry only numbers.
    const labels = options.map((option, optionIndex) =>
      `**${optionIndex + 1}**  ${String(option?.label ?? '').trim() || `选项${optionIndex + 1}`}`)
    elements.push({ tag: 'markdown', content: labels.join('\n\n') })
    elements.push(...optionChips({ callId, questionIndex: offset + index, options }))

    // Multi-select ticks are invisible on the chips themselves (a button's text
    // cannot be patched), so the card carries one status line per multi-select
    // question and the channel rewrites it on every click.
    if (multi) {
      elements.push({
        tag: 'markdown',
        element_id: `${QA_SELECTION_ELEMENT_PREFIX}${offset + index}`,
        text_size: 'notation',
        content: questionSelectionText(question, selections?.[index]),
      })
    }

    // Fine print (option descriptions plus the reply hint) sits right above the
    // action row: explanations must not split the options from their buttons.
    const finePrint = []
    options.forEach((option, optionIndex) => {
      if (!option?.description) return
      finePrint.push(`<font color="grey">${optionIndex + 1} · ${option.description}</font>`)
    })
    finePrint.push(`<font color="grey">${multi
      ? '可多选：点数字切换选中，选好后点「提交」。都不合适就点「补充」再回复文字。'
      : '点数字作答，也可直接回复序号 / 选项文字；都不合适就点「补充」再回复文字。'}</font>`)
    elements.push({ tag: 'markdown', text_size: 'notation', content: finePrint.join('\n') })

    // The action row closes the block, so 提交 / 补充 / 跳过 always sit at the very
    // bottom no matter how long the option list is.
    const actions = []
    if (multi) {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '提交' },
        type: 'primary',
        behaviors: [{ type: 'callback', value: { c: callId, q: offset + index, submit: true } }],
      })
    }
    if (answered !== true) {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '补充' },
        type: 'default',
        behaviors: [{ type: 'callback', value: { c: callId, q: offset + index, other: true } }],
      })
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '跳过' },
        type: 'default',
        behaviors: [{ type: 'callback', value: { c: callId, q: offset + index, skip: true } }],
      })
    }
    if (actions.length === 1) elements.push(actions[0])
    else if (actions.length > 1) elements.push(fillRow(actions))
  })
  const noteText = note || '等待你的回答…'
  if (note !== null && noteText !== '') {
    elements.push({
      tag: 'markdown',
      element_id: QA_STATUS_ELEMENT_ID,
      content: `<font color="grey">${noteText}</font>`,
      text_size: 'notation',
    })
  }
  const count = questions.length
  const headline = title || (count > 1 ? `有 ${count} 个问题` : '需要你的回答')
  return {
    schema: '2.0',
    // streaming_mode keeps the CardKit entity open for element updates: without
    // it every status write fails with `300309 streaming mode is closed`. The
    // card is closed once the question settles.
    config: {
      streaming_mode: true,
      update_multi: true,
      width_mode: 'fill',
      summary: { content: headline },
    },
    header: {
      title: { tag: 'plain_text', content: headline },
      template: answered === true ? 'green' : 'blue',
    },
    body: { elements },
  }
}

/**
 * The approval card: two buttons instead of "reply 1 or 2".
 *
 * A numbered reply works everywhere, but it asks the reader to type a digit on a
 * phone and leaves the outcome ambiguous in the transcript. A card answers with a
 * structured value, patches itself to the settled state, and still documents the
 * decision in the chat. The text prompt stays as the fallback for channels without
 * cards and for users who would rather type.
 *
 * @param {{ toolName: string, reason?: string, decision?: 'allow' | 'deny' }} input
 * @returns {object} a CardKit 2.0 card
 */
export function approvalCardJson({ toolName, reason, decision }) {
  const elements = []
  const lines = [`**工具**：${escapeMarkdownInline(toolName || 'tool')}`]
  if (reason) lines.push(`**原因**：${escapeMarkdownInline(reason)}`)
  elements.push({ tag: 'markdown', content: lines.join('\n') })

  // Nothing is appended once settled: the header already carries the outcome and
  // its colour, so a status line in the body would only be a second reading of it.
  if (!decision) {
    elements.push({
      tag: 'markdown',
      element_id: APPROVAL_STATUS_ELEMENT_ID,
      text_size: 'notation',
      content: '<font color="grey">等待你的批准… 也可以直接回复 1 允许 / 2 拒绝。</font>',
    })
    elements.push(fillRow([
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '允许这一次' },
        type: 'primary',
        behaviors: [{ type: 'callback', value: { a: 'allow' } }],
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '拒绝' },
        type: 'danger',
        behaviors: [{ type: 'callback', value: { a: 'deny' } }],
      },
    ]))
  }

  const headline = decision === 'allow'
    ? '已允许这一次'
    : decision === 'deny' ? '已拒绝' : '需要你批准一次工具调用'
  return {
    schema: '2.0',
    config: {
      // Same reason as the question card: without streaming_mode the element update
      // that records the decision fails with `300309 streaming mode is closed`.
      streaming_mode: true,
      update_multi: true,
      width_mode: 'fill',
      summary: { content: headline },
    },
    header: {
      title: { tag: 'plain_text', content: headline },
      template: decision === 'allow' ? 'green' : decision === 'deny' ? 'red' : 'orange',
    },
    body: { elements },
  }
}

/** Plain text has no inline markdown escape; keep card text from breaking layout. */
function escapeMarkdownInline(text) {
  return String(text ?? '').replace(/[*_`~]/g, ' ').replace(/\s+/g, ' ').trim()
}

/** Plain-text fallback used when the card cannot be sent at all. */
/**
 * The question as plain text, for a channel that has no cards.
 *
 * It has to read like something a person wrote, not like a form: numbered
 * options, then one sentence that says both ways to answer (a number, or just
 * type it). No prefixes, no commands, nothing to learn.
 */
function questionText(questions) {
  const lines = ['需要你的回答：']
  questions.forEach((question, index) => {
    if (questions.length > 1) lines.push('', `${index + 1}. ${question.header || question.question}`)
    else lines.push('', question.header ? `${question.header}` : '', question.question)
    if (question.detail) lines.push(question.detail)
    question.options.forEach((option, optionIndex) => {
      lines.push(`${optionIndex + 1}. ${option.label}${option.description ? ` — ${option.description}` : ''}`)
    })
    lines.push(question.options.length === 0
      ? '直接回复文字作为答案；回「跳过」不作答。'
      : '回数字选一个；选项都不合适，就直接打字补充；回「跳过」不作答。')
  })
  return lines.join('\n')
}

/**
 * Parse one text reply as an answer for a single-question batch.
 *
 * Returns null when the text is not an answer for this question (an unrelated
 * message must be delivered normally, not swallowed). Only a single-question
 * batch is supported through text; multi-question batches need the buttons.
 *
 * `allowCustom` is for channels without buttons (WeChat): there the prompt is
 * plain text, so the number picks an option and any other message is the
 * supplement — the user must not be taught a protocol before answering.
 */
export function parseQuestionText(text, questions, { allowCustom = false } = {}) {
  if (!Array.isArray(questions) || questions.length !== 1) return null
  const question = questions[0]
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const id = String(question.id ?? 'q0')
  if (/^(跳过|skip)$/iu.test(raw)) return [{ id, selected: [] }]
  const options = Array.isArray(question.options) ? question.options : []
  if (options.length === 0) return [{ id, selected: [], custom: raw }]
  const index = Number(raw)
  if (Number.isInteger(index) && index >= 1 && index <= options.length) {
    return [{ id, selected: [options[index - 1].label] }]
  }
  const match = options.findIndex((option) => sameLabel(option.label, raw))
  if (match >= 0) return [{ id, selected: [options[match].label] }]
  if (allowCustom) return [{ id, selected: [], custom: raw }]
  return null
}

/**
 * Apply one button value to a pending question.
 * @returns false when the value does not address this batch.
 */
export function applyQuestionSelection(pending, value) {
  if (!pending || !value || String(value.c ?? '') !== pending.callId) return false
  const index = Number(value.q)
  if (!Number.isInteger(index) || index < 0 || index >= pending.questions.length) return false
  const question = pending.questions[index]
  const options = question.options
  // 补充 arms the free-text path for this step; a second tap disarms it.
  if (value.other === true) {
    pending.otherArmed = pending.otherArmed ?? new Set()
    if (pending.otherArmed.has(index)) pending.otherArmed.delete(index)
    else pending.otherArmed.add(index)
    return true
  }
  // Any other deliberate action takes the question out of "waiting for a
  // supplement", otherwise a later unrelated message would be eaten as one.
  pending.otherArmed?.delete(index)
  if (value.skip === true) {
    pending.skipped.add(index)
    pending.submitted.add(index)
    return true
  }
  if (value.submit === true) {
    pending.submitted.add(index)
    return true
  }
  const optionIndex = Number(value.o)
  if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= options.length) return false
  if (question.multiSelect) {
    if (pending.selections[index].has(optionIndex)) pending.selections[index].delete(optionIndex)
    else pending.selections[index].add(optionIndex)
    return true
  }
  pending.selections[index] = new Set([optionIndex])
  pending.submitted.add(index)
  return true
}

/** True when one question of the batch already holds a usable answer. */
export function isStepSettled(pending, index) {
  const question = pending?.questions?.[index]
  if (!question) return false
  if (pending.skipped.has(index)) return true
  if (question.options.length === 0) return false
  const picked = pending.selections?.[index]
  if (!picked || picked.size === 0) return false
  return pending.submitted.has(index)
}

export function isQuestionComplete(pending) {
  if (!pending || pending.questions.length === 0) return false
  return pending.questions.every((question, index) => isStepSettled(pending, index))
}

/** The batch the host accepts: one item per question, in order. */
export function questionAnswersOf(pending) {
  return pending.questions.map((question, index) => {
    const chosen = pending.selections[index] instanceof Set ? [...pending.selections[index]] : []
    const selected = chosen
      .filter((optionIndex) => optionIndex >= 0 && optionIndex < question.options.length)
      .map((optionIndex) => question.options[optionIndex].label)
    const custom = pending.customs?.[index]
    return { id: question.id, selected, ...(custom ? { custom: String(custom) } : {}) }
  })
}

/** The chat that owns one session, or '' when the channel never saw it. */
function questionChatOf(config, sessionId) {
  const bound = CHAT_MEMORY.get(sessionId)
  if (bound) return bound
  const pinned = String(config.sessionId ?? '').trim()
  if (pinned && pinned === sessionId) {
    return defaultChatIdOf(config)
  }
  return ''
}

/** Rewrite every live element of one question card (ticks, then the status line). */
async function refreshQuestionCard(config, pending, status, answers) {
  if (!pending.cardId) return
  const summary = status === 'answered'
    ? `已选择：${(answers ?? []).map((item) => item.selected.join('、') || (item.custom ? `“${item.custom}”` : '跳过')).join('；')}`
    : status === 'timeout'
      ? '等待超时，已跳过。'
      : status === 'skipped'
        ? '已跳过。'
        : status === 'supplement'
          ? '等你补充：直接回复文字即可（再点「补充」可取消）。'
          : status === 'aborted'
            ? '已取消。'
            : '等待你的回答…'
  if (!summary) return
  // One card carries exactly one step, so only that step's elements exist to
  // rewrite: its multi-select tick line (when it has options) and the status line.
  const writes = []
  const index = pending.step ?? 0
  const question = pending.questions[index]
  if (question?.multiSelect === true) {
    writes.push({
      elementId: `${QA_SELECTION_ELEMENT_PREFIX}${index}`,
      content: questionSelectionText(question, pending.selections?.[index]),
    })
  }
  writes.push({ elementId: QA_STATUS_ELEMENT_ID, content: `<font color="grey">${summary}</font>` })
  for (const write of writes) {
    try {
      pending.sequence += 1
      await provider().card.update({
        cardId: pending.cardId,
        content: write.content,
        sequence: pending.sequence,
        elementId: write.elementId,
      })
    } catch (error) {
      logInbound(config, {
        event: 'question', result: 'card-update-failed',
        sessionId: pending.sessionId, callId: pending.callId, elementId: write.elementId,
        reason: errorText(error),
      })
    }
  }
}

/** Settle the card: close its streaming mode so it stops accepting updates. */
async function closeQuestionCard(config, pending, status, answers) {
  if (!pending.cardId) return
  try {
    pending.sequence += 1
    await provider().card.close({
      cardId: pending.cardId,
      sequence: pending.sequence,
      summary: status === 'answered'
        ? `已选择：${(answers ?? []).map((item) => item.selected.join('、') || (item.custom ? `“${item.custom}”` : '跳过')).join('；')}`
        : status === 'timeout' ? '等待超时，已跳过。' : status === 'skipped' ? '已跳过。' : '已取消。',
    })
  } catch (error) {
    logInbound(config, {
      event: 'question', result: 'card-close-failed',
      sessionId: pending.sessionId, callId: pending.callId, reason: errorText(error),
    })
  }
}

/** Fold one parsed text reply into the pending state for its step. */
function recordTextAnswer(pending, index, answer) {
  const question = pending.questions[index]
  const picked = new Set()
  for (const label of answer?.selected ?? []) {
    const at = question.options.findIndex((option) => sameLabel(option.label, label))
    if (at >= 0) picked.add(at)
  }
  pending.selections[index] = picked
  pending.submitted.add(index)
  if (picked.size === 0) pending.skipped.add(index)
  if (answer?.custom !== undefined) {
    pending.customs = pending.customs ?? {}
    pending.customs[index] = String(answer.custom)
  }
}

/**
 * Close the answered step's card and post the next question as its own card.
 *
 * A batch of questions is asked one at a time, so each card stays short and the
 * user only sees the question that is actually waiting for an answer.
 */
async function advanceQuestionCard(ctx, config, pending) {
  if (pending.advancing === true) return false
  pending.advancing = true
  try {
    const index = pending.step
    const question = pending.questions[index]
    const chosen = pending.selections[index] instanceof Set ? [...pending.selections[index]] : []
    const selected = chosen
      .sort((left, right) => left - right)
      .map((at) => question.options[at]?.label ?? '')
      .filter(Boolean)
    const settled = [pending.customs?.[index]
      ? { id: question.id, selected: [], custom: pending.customs[index] }
      : { id: question.id, selected }]
    await refreshQuestionCard(config, pending, 'answered', settled)
    await closeQuestionCard(config, pending, 'answered', settled)
    pending.step = index + 1
    pending.cardId = ''
    pending.messageId = ''
    pending.sequence = 1
    const sent = await sendQuestionCard(ctx, config, pending)
    if (!sent) {
      finishQuestion(config, pending, 'answered')
    } else if (pending.timeoutMs > 0) {
      // Every step gets the full answer window instead of sharing one deadline.
      if (pending.timer) clearTimeout(pending.timer)
      pending.timer = setTimeout(() => finishQuestion(config, pending, 'timeout'), pending.timeoutMs)
      pending.timer.unref?.()
    }
    return sent
  } finally {
    pending.advancing = false
  }
}

/**
 * Settle one pending question exactly once.
 * @param status - answered | skipped | timeout | aborted
 * @param explicitAnswers - batch computed outside the selection state (text reply)
 */
function finishQuestion(config, pending, status, explicitAnswers) {
  if (!pending || pending.done) return false
  pending.done = true
  if (pending.timer) {
    clearTimeout(pending.timer)
    pending.timer = undefined
  }
  try {
    if (pending.abortHandler) pending.signal?.removeEventListener?.('abort', pending.abortHandler)
  } catch { /* ignore */ }
  pendingQuestions.delete(questionKeyOf(pending.sessionId, pending.callId))
  const answers = explicitAnswers ?? questionAnswersOf(pending)
  if (status === 'answered') questionStats.answered += 1
  else if (status === 'skipped' || status === 'timeout') questionStats.skipped += 1
  logInbound(config, {
    event: 'question', result: status,
    sessionId: pending.sessionId, callId: pending.callId, chatId: pending.chatId,
    messageId: pending.messageId, count: pending.questions.length,
    ...(status === 'answered' ? { answers: answers.map((item) => ({ id: item.id, selected: item.selected, ...(item.custom ? { custom: item.custom } : {}) })) } : {}),
  })
  if (status === 'aborted') {
    try { pending.reject(new Error('ask_user_question was aborted before the user answered')) } catch { /* ignore */ }
  } else {
    try { pending.resolve(answers) } catch { /* ignore */ }
  }
  void refreshQuestionCard(config, pending, status, answers)
    .then(() => closeQuestionCard(config, pending, status, answers))
  return true
}

/**
 * Flag the newest live turn of a session, so that turn's answer is posted below
 * the question cards instead of into the card opened at turn start.
 */
function markQuestionAsked(sessionId) {
  let latest
  for (const record of turns.values()) {
    if (record.sessionId !== sessionId) continue
    if (!latest || record.turn > latest.turn) latest = record
  }
  if (latest) latest.askedQuestion = true
}

/** Send the question as a card; fall back to plain text if card creation fails. */
async function sendQuestionCard(ctx, config, pending) {
  const step = pending.step ?? 0
  const question = pending.questions[step]
  const total = pending.questions.length
  try {
    const card = questionCardJson({
      callId: pending.callId,
      questions: [question],
      selections: [pending.selections[step]],
      offset: step,
      title: total > 1 ? `第 ${step + 1}/${total} 题` : undefined,
      note: total > 1 ? `第 ${step + 1}/${total} 题 · 等待你的回答…` : '等待你的回答…',
    })
    const cardId = await provider().card.createRaw({ card, accountId: config.accountId })
    const messageId = await provider().card.attach({ chatId: pending.chatId, cardId, accountId: config.accountId })
    pending.cardId = cardId
    pending.messageId = messageId
    markQuestionAsked(pending.sessionId)
    logInbound(config, {
      event: 'question', result: 'card-sent', sessionId: pending.sessionId,
      callId: pending.callId, chatId: pending.chatId, cardId, messageId,
      step, count: total,
    })
    return true
  } catch (error) {
    questionStats.failed += 1
    warnTo(ctx, `question card failed, falling back to text: ${errorText(error)}`)
    logInbound(config, {
      event: 'question', result: 'card-failed', sessionId: pending.sessionId,
      callId: pending.callId, reason: errorText(error),
    })
  }
  try {
    await provider().sendText({ chatId: pending.chatId, text: questionText([question]), accountId: config.accountId })
    logInbound(config, {
      event: 'question', result: 'text-sent', sessionId: pending.sessionId,
      callId: pending.callId, chatId: pending.chatId,
    })
    return true
  } catch (error) {
    logInbound(config, {
      event: 'question', result: 'send-failed', sessionId: pending.sessionId,
      callId: pending.callId, reason: errorText(error),
    })
    return false
  }
}

/**
 * Compose the channel as a `user-questions/request` answerer.
 *
 * Claims only questions owned by a session the channel has seen come from a
 * Feishu chat; anything else returns `next()` so the Web GUI keeps working.
 */
// ---------------------------------------------------------------------------
// Permission approvals
//
// A channel turn is unattended, so an `ask` approval policy is a dead end: the
// session waits for a click nobody can make, and the turn ends stalled instead of
// telling the user anything. The `approval/request` waterfall (agent-scoped, the
// same shape as `user-questions/request`) turns that into one chat reply.
//
// Defaults are deliberately closed: no answer means rejected. Silence must never
// be read as permission.
// ---------------------------------------------------------------------------

/** One in-flight approval per session: two are indistinguishable in one chat. */
const pendingApprovals = new Map()

/** Element id the approval card patches when the decision is made. */
const APPROVAL_STATUS_ELEMENT_ID = 'approval_status'

function finishApproval(config, pending, outcome) {
  if (pending.done) return
  pending.done = true
  pendingApprovals.delete(pending.key)
  if (pending.timer) {
    clearTimeout(pending.timer)
    pending.timer = undefined
  }
  try {
    if (pending.abortHandler) pending.signal?.removeEventListener?.('abort', pending.abortHandler)
  } catch { /* ignore */ }
  logInbound(config, {
    event: 'approval', result: outcome, tool: pending.toolName, sessionId: pending.sessionId,
  })
  // Record the decision on the card itself: the transcript should not show a
  // request whose answer lives only in the model's log. The whole card is replaced,
  // not one line of it — a settled approval must look settled (coloured header, no
  // buttons), otherwise the reader cannot tell whether their click landed.
  if (pending.cardId) {
    const decision = outcome === 'allowed-once' ? 'allow' : outcome === 'rejected' ? 'deny' : undefined
    const card = approvalCardJson({ toolName: pending.toolName, reason: pending.reason, decision })
    const headline = decision === 'allow' ? '已允许这一次' : decision === 'deny' ? '已拒绝' : '已取消'
    pending.sequence = Number(pending.sequence ?? 1) + 1
    void (async () => {
      try {
        await provider().card.updateRaw({ cardId: pending.cardId, card, sequence: pending.sequence })
        await provider().card.close({
          cardId: pending.cardId, sequence: pending.sequence + 1, summary: headline,
        }).catch(() => {})
      } catch (error) {
        // Older deployments may not expose the whole-card update; the status line
        // still changes, which is what the first version did.
        logInbound(config, { event: 'approval', result: 'card-replace-failed', reason: errorText(error) })
        const status = decision === 'allow'
          ? '<font color="green">已允许这一次。</font>'
          : decision === 'deny'
            ? '<font color="red">已拒绝。</font>'
            : '<font color="grey">已取消。</font>'
        await provider().card.update({
          cardId: pending.cardId,
          content: status,
          sequence: pending.sequence,
          elementId: APPROVAL_STATUS_ELEMENT_ID,
        }).catch(() => {})
      }
    })()
  }
  pending.resolve(outcome)
}

/**
 * Compose the channel as an `approval/request` answerer.
 * @param {object} ctx
 * @param {object} config
 * @param {object} request `{ agent, toolName, reason, displayReason, signal }`
 * @param {() => Promise<string>} next
 * @returns {Promise<'allowed-once' | 'rejected' | 'cancelled' | string>}
 */
export async function answerApproval(ctx, config, request, next) {
  if (config.approvalPrompts === false) return await next()
  const sessionId = String(request?.agent?.id ?? '')
  const chatId = sessionId ? questionChatOf(config, sessionId) : ''
  if (!sessionId || !chatId) return await next()
  if (pendingApprovals.has(sessionId)) return await next()

  const toolName = String(request?.toolName ?? 'tool')
  const reason = String(
    request?.displayReason?.['zh-Hans']
    ?? request?.displayReason?.['zh']
    ?? request?.displayReason?.en
    ?? request?.reason
    ?? '',
  ).trim()
  const seconds = Number(config.approvalTimeoutSeconds ?? 300)
  const timeoutMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0

  const pending = {
    key: sessionId, sessionId, chatId, toolName, reason,
    done: false, resolve: undefined, timer: undefined,
    signal: request?.signal, abortHandler: undefined, askedAt: Date.now(),
  }
  const outcome = new Promise((resolve) => { pending.resolve = resolve })
  pendingApprovals.set(sessionId, pending)

  const lines = [
    `${channelProfile(config).label}通道需要你批准一次工具调用`,
    `工具：${toolName}`,
  ]
  if (reason) lines.push(`原因：${reason}`)
  lines.push('', '回复 1 允许这一次，回复 2 拒绝。')
  if (timeoutMs > 0) lines.push(`超过 ${Math.round(timeoutMs / 60_000)} 分钟没回复，按拒绝处理。`)

  try {
    const card = approvalCardJson({ toolName, reason })
    const cardId = await provider().card.createRaw({ card, accountId: config.accountId })
    const messageId = await provider().card.attach({ chatId, cardId, accountId: config.accountId })
    pending.cardId = cardId
    pending.messageId = messageId
    pending.sequence = 1
    logInbound(config, {
      event: 'approval', result: 'card-sent', tool: toolName, sessionId, chatId, cardId, messageId,
    })
  } catch (error) {
    // No cards on this channel (WeChat), or the card failed: the numbered prompt
    // is the delivery path, not a degraded one.
    logInbound(config, { event: 'approval', result: 'card-failed', reason: errorText(error), tool: toolName })
    try {
      await sendChannelText(config, chatId, lines.join('\n'))
    } catch (sendError) {
      pending.done = true
      pendingApprovals.delete(sessionId)
      logInbound(config, { event: 'approval', result: 'ask-failed', reason: errorText(sendError), tool: toolName })
      return await next()
    }
  }

  if (timeoutMs > 0) {
    pending.timer = setTimeout(() => finishApproval(config, pending, 'rejected'), timeoutMs)
    pending.timer.unref?.()
  }
  if (pending.signal) {
    pending.abortHandler = () => finishApproval(config, pending, 'cancelled')
    try { pending.signal.addEventListener('abort', pending.abortHandler, { once: true }) } catch { /* ignore */ }
  }
  return await outcome
}

/**
 * Read a chat reply as an approval answer.
 *
 * Deliberately narrow: only a clear yes or no settles the request. Anything else
 * is treated as a new message to the agent, so a user can keep explaining why they
 * want it instead of being forced into a two-word answer.
 * @param {string} text
 * @returns {'allow' | 'deny' | undefined}
 */
export function parseApprovalAnswer(text) {
  const answer = String(text ?? '').trim()
  if (!answer) return undefined
  // `好` / `行` / `ok` are deliberately absent: while an approval is pending they are
  // the most likely thing a person types while thinking out loud ("好，那你说说看"),
  // and reading that as permission would grant a tool call nobody approved.
  if (/^(1|y|yes|允许|同意|可以|批准)$/i.test(answer)) return 'allow'
  if (/^(2|n|no|拒绝|不行|不允许|否|取消|别)$/i.test(answer)) return 'deny'
  return undefined
}

/**
 * Consume a chat reply as the answer to a pending approval.
 * @returns true when the message settled the approval and must not start a turn
 */
export function consumeApprovalTextAnswer(ctx, config, { chatId, senderId, text }) {
  if (config.approvalPrompts === false) return false
  const pending = [...pendingApprovals.values()].find((item) => item.chatId === chatId && !item.done)
  if (!pending) return false
  const verdict = parseApprovalAnswer(text)
  if (!verdict) return false
  lastInboundAt = Date.now()
  finishApproval(config, pending, verdict === 'allow' ? 'allowed-once' : 'rejected')
  void sendChannelText(config, chatId, verdict === 'allow' ? '已允许这一次。' : '已拒绝。').catch(() => {})
  return true
}

export async function answerUserQuestion(ctx, config, request, next) {
  const sessionId = String(request?.agent?.id ?? '')
  const chatId = sessionId ? questionChatOf(config, sessionId) : ''
  if (!sessionId || !chatId) return await next()
  const questions = normalizeQuestions(request?.questions)
  if (questions.length === 0) return await next()
  const callId = String(request?.wait?.callId ?? `qa-${randomUUID()}`)
  const key = questionKeyOf(sessionId, callId)
  if (pendingQuestions.has(key)) return await next()

  const timeoutSeconds = Number(config.questionTimeoutSeconds ?? 600)
  const timeoutMs = Number.isFinite(timeoutSeconds) && timeoutSeconds >= 0 ? timeoutSeconds * 1000 : 600_000
  const pending = {
    sessionId, callId, chatId, questions,
    selections: questions.map(() => new Set()),
    skipped: new Set(),
    submitted: new Set(),
    otherArmed: new Set(),
    customs: {},
    step: 0,
    timeoutMs,
    messageId: '', cardId: '', sequence: 1,
    done: false, status: '', signal: request?.signal,
    resolve: undefined, reject: undefined, timer: undefined, abortHandler: undefined,
    askedAt: Date.now(),
  }
  const answersPromise = new Promise((resolve, reject) => {
    pending.resolve = resolve
    pending.reject = reject
  })
  pendingQuestions.set(key, pending)
  const sent = await sendQuestionCard(ctx, config, pending)
  if (!sent) {
    pending.done = true
    pendingQuestions.delete(key)
    return await next()
  }
  questionStats.asked += 1
  if (timeoutMs > 0) {
    pending.timer = setTimeout(() => finishQuestion(config, pending, 'timeout'), timeoutMs)
    pending.timer.unref?.()
  }
  if (pending.signal) {
    pending.abortHandler = () => finishQuestion(config, pending, 'aborted')
    try { pending.signal.addEventListener('abort', pending.abortHandler, { once: true }) } catch { /* ignore */ }
  }
  try {
    return { answers: await answersPromise }
  } finally {
    if (pending.timer) {
      clearTimeout(pending.timer)
      pending.timer = undefined
    }
    try {
      if (pending.abortHandler) pending.signal?.removeEventListener?.('abort', pending.abortHandler)
    } catch { /* ignore */ }
  }
}

/**
 * Handle one card button click.
 * @returns a toast for the Feishu client, or undefined to ignore the event.
 */
/**
 * Settle one approval from a card button click.
 * @param {object} ctx
 * @param {object} config
 * @param {object} action normalised card action
 * @param {'allow' | 'deny'} verdict
 */
function settleApprovalCard(ctx, config, action, verdict) {
  const pending = [...pendingApprovals.values()].find((item) => item.messageId && item.messageId === action.messageId)
    ?? [...pendingApprovals.values()].find((item) => item.chatId === action.chatId && !item.done)
  if (!pending || pending.done) {
    return { toast: { type: 'info', content: '这次审批已经结束。' } }
  }
  if (pending.chatId && action.chatId && action.chatId !== pending.chatId) return undefined
  lastInboundAt = Date.now()
  finishApproval(config, pending, verdict === 'allow' ? 'allowed-once' : 'rejected')
  return {
    toast: {
      type: 'success',
      content: verdict === 'allow' ? '已允许这一次' : '已拒绝',
    },
  }
}

export async function handleQuestionCardAction(ctx, config, raw) {
  const action = provider().normalizeCardAction(raw)
  if (!action) return undefined
  const allowed = allowedUsersOf(config)
  if (allowed.length > 0 && action.operatorId && !allowed.includes(action.operatorId)) {
    logInbound(config, {
      event: 'question', result: 'card-dropped', reason: 'operator not in allowedUsers',
      operatorId: action.operatorId, chatId: action.chatId,
    })
    return { toast: { type: 'error', content: '你没有回答这个问题的权限。' } }
  }
  const pending = [...pendingQuestions.values()].find((item) => item.messageId && item.messageId === action.messageId)
    ?? [...pendingQuestions.values()].find((item) => item.chatId === action.chatId && String(action.value?.c ?? '') === item.callId)
  if (!pending) {
    // An approval card is a different family: `a: 'allow' | 'deny'`, matched by the
    // card message id. Falling through to the question lookup first keeps the exit
    // path "already finished" honest for both kinds.
    const approvalValue = action.value?.a
    if (approvalValue === 'allow' || approvalValue === 'deny') {
      return settleApprovalCard(ctx, config, action, approvalValue)
    }
    return { toast: { type: 'info', content: '这个问题已经结束。' } }
  }
  if (pending.chatId && action.chatId && action.chatId !== pending.chatId) return undefined
  // Each step owns its own card; a click on an earlier (or already answered)
  // card must not touch the question that is live now.
  const clickedStep = Number(action.value?.q)
  if (Number.isInteger(clickedStep) && clickedStep !== pending.step) {
    return { toast: { type: 'info', content: '这题已经答过了。' } }
  }
  if (pending.advancing === true) {
    return { toast: { type: 'info', content: '正在发送下一题…' } }
  }
  // 提交 with nothing ticked would only re-render the card; say so instead.
  if (action.value?.submit === true) {
    const question = pending.questions[pending.step]
    const picked = pending.selections?.[pending.step]
    if (question?.multiSelect === true && (!picked || picked.size === 0)) {
      return { toast: { type: 'warning', content: '先勾选至少一项，再点「提交」。' } }
    }
  }
  if (!applyQuestionSelection(pending, action.value)) {
    logInbound(config, {
      event: 'question', result: 'card-bad-value', sessionId: pending.sessionId,
      callId: pending.callId, value: action.value,
    })
    return { toast: { type: 'error', content: '无法识别的选择。' } }
  }
  if (action.value.other === true) {
    const armed = pending.otherArmed?.has(pending.step) === true
    void refreshQuestionCard(config, pending, armed ? 'supplement' : 'waiting')
    return {
      toast: {
        type: 'info',
        content: armed ? '已开启补充：直接回复文字即可。' : '已取消补充，点数字继续选择。',
      },
    }
  }
  if (isStepSettled(pending, pending.step)) {
    if (pending.step + 1 < pending.questions.length) {
      // Queue the next question as its own card once this one is answered.
      void advanceQuestionCard(ctx, config, pending)
      return { toast: { type: 'success', content: `第 ${pending.step + 2} 题已发出。` } }
    }
    finishQuestion(config, pending, 'answered')
    return { toast: { type: 'success', content: '已提交。' } }
  }
  void refreshQuestionCard(config, pending, 'waiting')
  return { toast: { type: 'success', content: '已记录选择。' } }
}

/**
 * Consume a text reply as the answer to one pending question in that chat.
 * @returns true when the message was the answer and must not start a turn
 */
export function consumeQuestionTextAnswer(ctx, config, { chatId, senderId, text }) {
  if (config.questionCards === false) return false
  const pending = [...pendingQuestions.values()].find((item) => item.chatId === chatId && !item.done)
  if (!pending) return false
  if (pending.advancing === true) return false
  const index = pending.step ?? 0
  const question = pending.questions[index]
  // Channels without buttons (WeChat) take any unmatched message as the
  // supplement; a card channel keeps the explicit 「补充」 button instead.
  const allowCustom = provider().freeTextAnswers === true
  const parsed = parseQuestionText(text, [question], { allowCustom })
  // 补充: after 「补充」 the next message is the answer verbatim, even though the
  // question has options that the text does not match.
  const supplement = parsed === null && pending.otherArmed?.has(index) === true
  if (!parsed && !supplement) return false
  lastInboundAt = Date.now()
  if (parsed) {
    recordTextAnswer(pending, index, parsed[0])
  } else {
    pending.selections[index] = new Set()
    pending.submitted.add(index)
    pending.customs = pending.customs ?? {}
    pending.customs[index] = String(text).trim()
    pending.otherArmed?.delete(index)
  }
  logInbound(config, {
    event: 'question', result: 'answered', via: supplement ? 'supplement' : 'text',
    sessionId: pending.sessionId, callId: pending.callId, senderId, chatId, step: index,
  })
  if (index + 1 < pending.questions.length) {
    void advanceQuestionCard(ctx, config, pending)
  } else {
    finishQuestion(config, pending, 'answered')
  }
  return true
}

/**
 * Retry inbound messages whose session could not be resolved.
 *
 * They were queued instead of being marked seen, so this is the only path that
 * can still deliver them. A message older than the TTL is dropped from the queue
 * with a notice: retrying a permanent failure forever would be worse.
 */
async function flushPendingInbound(ctx, config, seen) {
  const list = loadPendingInbound(config)
  if (list.length === 0) return
  const remaining = []
  for (const item of list) {
    if (Date.now() - Number(item.at ?? 0) > PENDING_INBOUND_TTL_MS) {
      for (const key of item.keys) seen.add(key)
      persistSeenEvents(config, seen)
      logInbound(config, { event: 'inbound', result: 'abandoned', level: 'warn', reason: item.reason, messageId: item.messageId })
      void notifyProblem(config, {
        key: `pending:${item.messageId || item.at}`,
        title: '有消息最终没能投递',
        detail: `原因：${item.reason}\n已放弃重试，需要的话请重发一次。`,
      })
      continue
    }
    const resolved = await resolveInboundAgent(ctx, config)
    if (!resolved.agent) {
      remaining.push({ ...item, reason: resolved.reason })
      continue
    }
    try {
      const promptId = randomUUID()
      channelPromptIds.add(promptId)
      if (channelPromptIds.size > 200) channelPromptIds.delete(channelPromptIds.values().next().value)
      await resolved.agent.followup({
        id: promptId,
        role: 'user',
        content: [{ type: 'text', text: inboundUserText(item.text) }],
        source: { kind: 'user' },
      })
      lastInboundAt = Date.now()
      for (const key of item.keys) seen.add(key)
      persistSeenEvents(config, seen)
      rememberChat(config, item.sessionId, { chatId: item.chatId, senderId: item.senderId })
      logInbound(config, {
        event: 'inbound', result: 'delivered-late', level: 'info',
        messageId: item.messageId, via: resolved.via, waitedMs: Date.now() - Number(item.at ?? 0),
      })
    } catch (error) {
      remaining.push({ ...item, reason: errorText(error) })
    }
  }
  savePendingInbound(config, remaining)
}

function startInbound(ctx, config) {
  const accounts = channelAccounts(config)
  const started = new Set()
  const startOne = (account) => {
    if (!account || !account.id || started.has(account.id)) return false
    started.add(account.id)
    startInboundForAccount(ctx, configForAccount(config, account), account)
    return true
  }
  const extraAccounts = () => {
    let extra = []
    try { extra = provider().extraAccounts?.() ?? [] } catch { extra = [] }
    return extra.map(normalizeExtraAccount).filter(Boolean)
  }
  const extras = extraAccounts()

  if (accounts.length === 0) {
    // The legacy single-account path keeps running; QR-added accounts run beside it.
    // When only QR-added accounts exist and no single-account credentials are
    // configured, skip the empty legacy loop instead of reporting it as down.
    let startLegacy = extras.length === 0
    if (!startLegacy) {
      try {
        const base = provider().settings?.() ?? {}
        startLegacy = Boolean((base.appId && base.appSecret) || base.configured)
      } catch { startLegacy = false }
    }
    if (startLegacy) startInboundForAccount(ctx, config, undefined)
  } else {
    for (const account of accounts) startOne(account)
  }
  for (const account of extras) startOne(account)

  // 扫码免重启：登录凭据文件里新出现的账号自动接入（最多 15 秒）。
  ctx.inject(['agents'], (scoped) => {
    scoped.effect(() => {
      const timer = setInterval(() => {
        for (const account of extraAccounts()) {
          if (startOne(account)) {
            logInbound(config, { event: 'account', result: 'hot-added', account: account.id })
          }
        }
      }, 15_000)
      timer.unref?.()
      return () => clearInterval(timer)
    })
  })
}

function startInboundForAccount(ctx, config, account) {
  ctx.inject(['agents'], (scoped) => {
    scoped.effect(() => {
      let disposed = false
      const seen = new Set()

      // Outbound half: the answer to every inbound message travels back through
      // the durable-log feed, so no prompt instruction is needed.
      // A new app (re-scan with a different appId) cannot use the chats, owner or
      // queued messages of the old one; drop them before restoring the memory.
      reconcileAppScope(config)
      loadChatMemory(config)
      // Dedupe survives restarts: a reconnecting long connection can redeliver
      // an event the previous process already handled.
      for (const eventId of loadSeenEvents(config)) seen.add(eventId)
      bindOwnerFromCredentials(config)
      setChannelRuntime(config, { ctx: scoped, config })
      // The active session may already be live from an earlier message; its
      // policy must match the channel's preset even before the next inbound one,
      // and live tokens arrive only on the agent's own context.
      try {
        for (const liveAgent of scoped.agents?.list?.() ?? []) {
          applyWorkspacePermissionPreset(scoped, config, liveAgent.session ?? liveAgent)
          watchAgentStreams(liveAgent, channelRuntimeFor(config))
        }
      } catch { /* best effort */ }
      const offSessionEvent = scoped.on?.('session/event', (session, event) => {
        if (event?.type === 'turn/start') watchAgentStreams(scoped.agents?.get?.(session?.id), channelRuntimeFor(config))
        observeSessionEvent(scoped, config, session, event)
      })

      // Messages typed elsewhere (desktop GUI) are not visible in Feishu unless
      // the channel mirrors them: user messages enter the live inbox, and the
      // ones this channel injected itself are recognised by id and skipped.
      const offInbox = scoped.on?.('agent/inbox/inserted', (payload) => {
        if (config.mirrorUserMessages !== true) return
        const agent = payload?.agent
        const sessionId = agent?.session?.id ?? agent?.id
        if (!sessionId || sessionId !== activeSessionId(config)) return
        const message = payload?.message
        if (!message?.id || channelPromptIds.has(message.id)) return
        // Only messages a person typed on another surface are mirrored:
        // schedule reminders and injected context snapshots are not conversation.
        if (String(message.source?.kind ?? 'user') !== 'user') return
        const text = textOfMessage(message)
        if (!text.trim()) return
        if (/^\[SCHEDULE REMINDER/i.test(text.trim())) return
        void mirrorUserMessage(config, sessionId, text)
      })

      // Answer ask_user_question in Feishu: without this, a Feishu-only session
      // fails the tool call with NO_PROVIDER (no browser page to answer it).
      // Prepend so the chat wins over the GUI relay when the session is open in
      // both places; a session the channel does not own still falls through.
      const offQuestion = typeof scoped.on === 'function'
        ? scoped.on('user-questions/request', (request, next) => answerUserQuestion(scoped, config, request, next), { prepend: true })
        : undefined

      // Answer permission approvals the same way. A channel turn is unattended,
      // so an `ask` policy has nobody to answer it and the turn stalls; asking in
      // the chat turns that dead end into one reply. Prepended for the same reason
      // as the question answerer: the chat wins over a relay that nobody watches.
      const offApproval = typeof scoped.on === 'function'
        ? scoped.on('approval/request', (request, next) => answerApproval(scoped, config, request, next), { prepend: true })
        : undefined

      // Periodically hand back an idle plugin-owned agent; the app re-resumes
      // the session on demand, so a quiet channel costs nothing.
      const releaseTimer = setInterval(() => {
        void releaseOwnedAgentIfIdle(config).catch(() => {})
      }, IDLE_RELEASE_CHECK_MS)
      releaseTimer.unref?.()

      // Drain the queue of messages whose session was busy when they arrived.
      const pendingTimer = setInterval(() => {
        if (disposed) return
        void flushPendingInbound(ctx, config, seen).catch(() => {})
      }, PENDING_INBOUND_RETRY_MS)
      pendingTimer.unref?.()

      // Self-heal a default chat marked stale by a failed send. Only a positive
      // Feishu probe clears it; failed checks keep the marker and back off so a
      // permanently dead chat cannot burn the tenant's API quota. Runs even when
      // `reconcile` is false because this protects replies, not history catch-up.
      let staleCheckAt = 0
      let staleCheckDelay = STALE_HEAL_INTERVAL_MS
      let staleProbeInFlight = false
      const staleProbe = () => {
        if (disposed || staleProbeInFlight) return
        const stale = String(readChannelState(config).staleDefaultChatId ?? '').trim()
        if (!stale) {
          staleCheckAt = 0
          staleCheckDelay = STALE_HEAL_INTERVAL_MS
          return
        }
        if (Date.now() < staleCheckAt) return
        staleProbeInFlight = true
        void recoverStaleDefaultChat(config)
          .then((healed) => {
            if (healed || !String(readChannelState(config).staleDefaultChatId ?? '').trim()) {
              staleCheckAt = 0
              staleCheckDelay = STALE_HEAL_INTERVAL_MS
              return
            }
            staleCheckAt = Date.now() + staleCheckDelay
            staleCheckDelay = Math.min(STALE_HEAL_MAX_MS, staleCheckDelay * 2)
          })
          .catch(() => {})
          .finally(() => { staleProbeInFlight = false })
      }
      const staleTimer = setInterval(staleProbe, STALE_HEAL_INTERVAL_MS)
      staleTimer.unref?.()
      staleProbe()

      let connectionCleanup = () => {}
      // The long connection is best-effort: Feishu spreads events across an
      // app's sockets and silently drops the ones sent to a dying one. After a
      // reconnect, ask the API what was said while we were away and deliver
      // anything we never saw — the only way to actually not lose a message.
      let reconcileTimer
      const reconcile = async () => {
        if (disposed) return
        if (typeof provider().listRecentMessages !== 'function') return
        // Count what this poll actually spends: one base-API call per run.
        const dayStart = new Date().setHours(0, 0, 0, 0)
        if (reconcileState.dayStart !== dayStart) {
          reconcileState.dayStart = dayStart
          reconcileState.count = 0
        }
        reconcileState.count += 1
        // The row rarely carries a chat id: the credential file does. Falling
        // back to it is what makes the catch-up run at all.
        let chatId = usableChatTarget(config, config.accountId, config.defaultChatId)
        if (!chatId) {
          try {
            const resolved = await provider().settingsAsync(config.accountId)
            chatId = usableChatTarget(config, config.accountId, resolved?.defaultChatId)
          } catch { /* best effort */ }
        }
        if (!chatId) {
          logInbound(config, { event: 'reconcile', result: 'skipped', reason: 'no chat id' })
          return
        }
        const since = Math.max(Number(inboundSnapshot().lastInboundAt ?? 0), Date.now() - RECONCILE_WINDOW_MS) - 5_000
        let items = []
        try {
          items = await provider().listRecentMessages({ chatId, sinceMs: since, limit: 50, accountId: config.accountId })
        } catch (error) {
          logInbound(config, { event: 'reconcile', result: 'failed', reason: errorText(error) })
          return
        }
        let recovered = 0
        for (const item of items) {
          if (disposed) return
          const senderType = String(item?.sender?.sender_type ?? '')
          if (senderType && senderType !== 'user') continue
          const parsed = provider().parseInbound(item)
          if (!parsed || !parsed.dedupeKey) continue
          if (seen.has(parsed.dedupeKey)) continue
          // Count only what actually reached the session: a catch-up item that
          // dedupe or an allowlist drops used to be reported as "recovered",
          // which made the log claim a replay that never happened.
          if (await handleInboundEvent(scoped, config, item, seen)) recovered += 1
        }
        logInbound(config, {
          event: 'reconcile',
          result: recovered > 0 ? 'recovered' : 'clean',
          count: recovered,
          since,
        })
      }
      // A reconnect can "recover" onto a socket that answers pings but never
      // delivers another event: no further ready edge fires, so the catch-up that
      // hangs off that edge would never run again. A slow poll closes that hole; the
      // message-id dedupe keeps already answered messages from coming back.
      //
      // The cadence follows activity instead of a fixed interval. At 2 minutes flat
      // this poll alone spends 21,600 calls a month, and a free/standard Feishu tenant
      // allows 10,000 — fourteen days before every API call starts failing (issue #6).
      // While the user is actually chatting the interval stays short; while the chat is
      // cold a 30-minute probe is enough to notice a deaf socket.
      const scheduleReconcile = (delay = 5_000) => {
        if (reconcileTimer || disposed) return
        // `reconcile: false` removes the timer entirely: the socket is trusted and no
        // history pull is spent. The reconnect path calls this too, so the check lives
        // here rather than at one call site.
        if (!reconcileEnabled(config)) return
        reconcileState.delay = delay
        reconcileTimer = setTimeout(() => {
          reconcileTimer = undefined
          void reconcile()
          // Re-arm with the cadence that fits the chat right now. Only Feishu backs off:
          // its base-API quota is documented and shared per tenant, while WeChat's
          // cold-read is already rate-limited inside the provider and its catch-up
          // should not get slower than it is today.
          if (disposed) return
          const adaptive = channelProfile(config).id === 'feishu'
          scheduleReconcile(adaptive
            ? nextReconcileDelay(inboundSnapshot().lastInboundAt, Date.now())
            : RECONCILE_INTERVAL_MS)
        }, delay)
        reconcileTimer.unref?.()
      }
      scheduleReconcile()
      // A connection that stays down is a silent channel, but a blip that heals in
      // seconds is not news: the notice waits `CONNECTION_DOWN_NOTICE_MS` and only
      // then explains what happened. A recovered connection reports only when that
      // notice actually went out, so a self-healing drop stays completely silent.
      let connectionDownAt = 0
      let connectionDownReason = ''
      let connectionDownTimer
      let connectionDownNoticeSent = false
      /** Down timestamps inside the flap window; several of them are one message. */
      const connectionFlaps = []
      const clearConnectionWatch = () => {
        if (connectionDownTimer) clearTimeout(connectionDownTimer)
        connectionDownTimer = undefined
      }
      void (async () => {
        const cleanup = await provider().connect({
          accountId: account?.accountId || account?.id,
          onEvent: async (data) => {
            try {
              await handleInboundEvent(scoped, config, data, seen)
            } catch (error) {
              const text = errorText(error)
              warnTo(scoped, `inbound handler failed: ${text}`)
              void notifyProblem(config, { key: 'inbound-handler', title: '处理入站消息时出错', detail: text })
            }
          },
          onCardAction: async (data) => {
            try {
              return await handleQuestionCardAction(scoped, config, data)
            } catch (error) {
              void notifyProblem(config, { key: 'card-action', title: '处理卡片点击时出错', detail: errorText(error) })
              return { toast: { type: 'error', content: '处理失败，直接回复文字作答即可。' } }
            }
          },
          onState: ({ ready, error }) => {
            setInboundState(config, { ready: Boolean(ready), transport: 'websocket', error: String(error ?? '') })
            if (ready) {
              const downAt = connectionDownAt
              const downReason = connectionDownReason || 'unknown'
              connectionDownAt = 0
              connectionDownReason = ''
              clearConnectionWatch()
              warnTo(scoped, 'inbound long connection ready')
              if (downAt && !disposed) {
                const seconds = Math.max(1, Math.round((Date.now() - downAt) / 1000))
                // Why it dropped is the first question asked, and the recovery
                // notice used to be the one place that did not answer it.
                logInbound(config, { event: 'connection', result: 'recovered', seconds, reason: downReason })
                const now = Date.now()
                connectionFlaps.push(now)
                while (connectionFlaps.length > 0 && now - connectionFlaps[0] > CONNECTION_FLAP_WINDOW_MS) {
                  connectionFlaps.shift()
                }
                if (connectionDownNoticeSent) {
                  void notifyProblem(config, {
                    key: 'connection-up',
                    minIntervalMs: CONNECTION_NOTICE_MIN_MS,
                    title: `${channelProfile(config).label}长连接已恢复`,
                    detail: `断开约 ${seconds} 秒后自动重连成功（原因：${downReason}）；这期间发来的消息可能没收到。`,
                  })
                } else if (connectionFlaps.length >= CONNECTION_FLAP_LIMIT) {
                  // Repeated short drops already self-healed, so a per-drop card would
                  // be pure noise. Say it once, then stay quiet for the cooldown.
                  void notifyProblem(config, {
                    key: 'connection-flapping',
                    minIntervalMs: CONNECTION_NOTICE_MIN_MS,
                    title: `${channelProfile(config).label}连接不稳定`,
                    detail: `最近 ${Math.round(CONNECTION_FLAP_WINDOW_MS / 60_000)} 分钟内断开 ${connectionFlaps.length} 次，`
                      + `每次都在 ${seconds} 秒左右自动恢复。可能是网络或代理在回收长连接；`
                      + `如果消息有缺失，可以查看日志：${inboundLogPath(config)}`,
                  })
                }
                connectionDownNoticeSent = false
              }
              void announceReady(config)
              scheduleReconcile()
              return
            }
            if (disposed) return
            if (!connectionDownAt) {
              connectionDownAt = Date.now()
              connectionDownReason = String(error || 'reconnecting')
            }
            if (error && error !== 'closed') warnTo(scoped, `inbound connection problem: ${error}`)
            if (connectionDownTimer) return
            connectionDownTimer = setTimeout(() => {
              connectionDownTimer = undefined
              // Remember whether the user was actually told: the recovery card is
              // only worth sending when the drop was announced in the first place.
              void notifyProblem(config, {
                key: 'connection-down',
                minIntervalMs: CONNECTION_NOTICE_MIN_MS,
                title: `${channelProfile(config).label}长连接断开`,
                detail: `原因：${String(error || 'unknown')}\n正在自动重连；恢复后会再报一次。`,
              }).then((sent) => { connectionDownNoticeSent = Boolean(sent) })
            }, CONNECTION_DOWN_NOTICE_MS)
            connectionDownTimer.unref?.()
          },
        })
        if (disposed) {
          try { cleanup() } catch { /* already closing */ }
        } else {
          connectionCleanup = cleanup
        }
      })()

      return () => {
        disposed = true
        clearInterval(releaseTimer)
        clearInterval(pendingTimer)
        clearInterval(staleTimer)
        clearTimeout(reconcileTimer)
        clearConnectionWatch()
        try { offSessionEvent?.() } catch { /* ignore */ }
        try { offInbox?.() } catch { /* ignore */ }
        try { offQuestion?.() } catch { /* ignore */ }
        try { offApproval?.() } catch { /* ignore */ }
        for (const pending of [...pendingApprovals.values()]) finishApproval(config, pending, 'cancelled')
        try { connectionCleanup() } catch { /* ignore */ }
        disposeAgentStreams()
        channelRuntimes.delete(runtimeKeyOf(config))
        setInboundState(config, { ready: false, transport: 'websocket', error: 'closed' })
        const handle = ownedHandleOf(config)
        setOwnedHandle(config, undefined)
        if (handle) void Promise.resolve(handle.dispose()).catch(() => {})
      }
    })
  })
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  // Hand the provider the effective workspace so inbound attachments land in
  // <workspace>/attachments even when the row leaves workspacePath empty.
  activeProvider = resolveProvider({ ...config, workspacePath: workspacePathFor(config) }, {
    log: (record) => logInbound(config, record),
    credentials: typeof ctx.get === 'function' ? ctx.get('credentials') : undefined,
    // A turn blocked on an approval is not generating anything, so the transport
    // must stop renewing its "typing" indicator while the chat is deciding.
    isBlocked: () => pendingApprovals.size > 0,
  })
  // A send into a chat the bot has left answers 230002; observe those so the dead
  // binding is forgotten instead of failing every reply from then on (issue #10).
  guardDeadChatTargets(config, activeProvider)
  const previousRun = readRuntimeMarker(config)
  const runtimeVersion = dshRuntimeVersion()
  // Ask the registry once a day whether a newer version exists; `/status` is where it
  // is reported. Fire and forget: a slow or offline registry must not delay startup.
  versionState.version = runningVersion()
  void refreshVersionCache({
    name: profileFor(config).publishName,
    version: versionState.version,
    stateFile: versionCachePath(channelProfile(config).fileSlug),
  }).then((info) => {
    versionState.latest = String(info.latest ?? '')
  }).catch(() => {})
  // Heartbeat: a run that stops updating this marker is a run that died — the
  // watchdog outside DSH reads exactly this to tell "plugin not loaded" from
  // "plugin idle", including after a DSH upgrade silently dropped it.
  const heartbeat = () => writeRuntimeMarker(config, {
    clean: false,
    pid: process.pid,
    pluginVersion: PLUGIN_VERSION,
    dshVersion: runtimeVersion,
    heartbeatAt: Date.now(),
  })
  heartbeat()
  const heartbeatTimer = setInterval(heartbeat, RUNTIME_HEARTBEAT_MS)
  heartbeatTimer.unref?.()
  writeRuntimeMarker(config, { startedAt: Date.now(), activeTurn: undefined })
  // A run that died mid-turn left the in-flight turn in the runtime marker; say
  // so in the chat before this run starts accepting new messages.
  void reportPreviousCrash(config, previousRun)
  // Reaching apply() outside the declared range means an exemption let it load.
  void reportRuntimeMismatch(config)
  ctx.effect?.(() => () => {
    activeProvider = undefined
    clearInterval(heartbeatTimer)
    disposeTurnTimers()
    writeRuntimeMarker(config, { clean: true, stoppedAt: Date.now(), activeTurn: undefined })
  })
  ctx.tools.register(sendMessageTool(config))
  ctx.tools.register(sendFileTool(config))
  ctx.tools.register(statusTool(config))
  if (config.inboundEnabled === true) startInbound(ctx, config)
  else void warnInboundDisabled(config)
}

/**
 * The channel is installed, credentials work, but nothing listens.
 *
 * From the IM side this reads as "cannot connect", and a silent failure is the
 * worst outcome: the plugin can still SEND, so spend one message per cooldown
 * telling the user why nothing arrives (and how to turn it on). It is skipped
 * when the channel is not configured at all — then there is nothing to say it to.
 */
async function warnInboundDisabled(config) {
  try {
    if (config?.enabled === false) return
    const settings = provider()?.settings?.() ?? {}
    const configured = Boolean(settings.botToken || settings.appId)
    if (!configured) return
    const chatId = defaultChatIdOf(config) || currentSessionId(config)
    if (!chatId) return
    if (!proactiveAllowed(chatId)) {
      logInbound(config, { event: 'channel', result: 'inbound-disabled-notice-deferred', level: 'info', reason: 'no inbound conversation yet' })
      return
    }
    if (String(settings.botToken ?? '').trim() === '' && String(settings.appId ?? '').trim() === '') return
    const cooldownHours = Number(config?.readyNoticeCooldownHours ?? 12)
    const cooldownMs = Number.isFinite(cooldownHours) && cooldownHours > 0 ? cooldownHours * 3_600_000 : 0
    const state = readChannelState(config)
    const lastAt = Number(state?.inboundDisabledNoticeAt ?? 0)
    if (cooldownMs > 0 && lastAt > 0 && Date.now() - lastAt < cooldownMs) {
      logInbound(config, { event: 'channel', result: 'inbound-disabled-notice-skipped', level: 'info' })
      return
    }
    await provider().sendText({
      chatId,
      text: `⚠️ ${channelProfile(config).label}通道已配置，但入站未开启\n`
        + '消息不会被接收。在 profile 的 cordis.patch.yml 对应行设置 inboundEnabled: true，然后重启 DSH。',
    })
    writeChannelState(config, { inboundDisabledNoticeAt: Date.now() })
    logInbound(config, { event: 'channel', result: 'inbound-disabled-notice', level: 'info', chatId })
  } catch (error) {
    logInbound(config, { event: 'channel', result: 'inbound-disabled-notice-failed', level: 'warn', reason: errorText(error) })
  }
}
