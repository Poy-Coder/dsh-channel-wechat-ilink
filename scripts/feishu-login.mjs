/**
 * Feishu (Lark) app setup by scanning a QR code — no trip to the developer console.
 *
 * Three modes over one protocol (RFC 8628 device authorization against
 * `https://accounts.feishu.cn/oauth/v1/app/registration`):
 *
 *   node scripts/feishu-login.mjs          create a new app and wait for the scan
 *   node scripts/feishu-login.mjs --fix    add missing scopes/events to the configured app
 *   node scripts/feishu-login.mjs --begin  start a run, print the link and the QR image path,
 *                                          then exit — how an agent hands the code to a person
 *   node scripts/feishu-login.mjs --poll   check that run once; `--wait` keeps polling
 *   node scripts/feishu-login.mjs --status show what is configured
 *
 * The split matters: an agent cannot block a turn for the ten minutes a person needs to
 * find their phone. It runs `--begin`, sends the image into the chat with its own file
 * tool, and calls `--poll` after the person says they scanned.
 *
 * The `addons` parameter is what makes this "configure once": scopes and events are part
 * of the registration request, so the created app arrives with the permissions this
 * plugin actually uses instead of the user clicking them one by one in the console.
 */
import { gzipSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { renderQr } from './wechat-qr.mjs'

/**
 * Windows consoles still default to the OEM code page (936 in zh-CN), so UTF-8 output
 * — including the QR block characters — arrives as mojibake. Switching the console to
 * UTF-8 for this process is the difference between a scannable QR and a wall of garbage.
 */
const ensureUtf8Console = () => {
  if (process.platform !== 'win32' || !process.stdout.isTTY) return
  try {
    spawnSync('chcp.com', ['65001'], { stdio: 'ignore', windowsHide: true })
  } catch { /* best effort: the link below still works without the QR */ }
}
ensureUtf8Console()

const STATE_PATH = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'feishu-channel.json')
/** Per-account credentials for multi-account rows (`--account <id>`). */
const ACCOUNTS_PATH = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'feishu-accounts.json')
/** Where an in-flight scan run is remembered, so `--begin` and `--poll` can be two calls. */
const PENDING_PATH = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'feishu-login-pending.json')
const ENDPOINT = '/oauth/v1/app/registration'
const ORIGINS = {
  feishu: 'https://accounts.feishu.cn',
  lark: 'https://accounts.larksuite.com',
}

/**
 * What this channel calls, and the scope each call needs.
 *
 * Deliberately the *minimal* set for a single-chat bot: group scopes are omitted
 * because the plugin does not support group chat, and every scope a user cannot use is
 * a permission they have to justify to their admin.
 */
export const REQUIRED_SCOPES = Object.freeze([
  'im:message.p2p_msg:readonly', // read the chat's messages (inbound + catch-up)
  'im:message:send_as_bot', // send replies, cards' text, and the thinking process
  'im:resource', // upload/download images and files
  'cardkit:card:write', // streaming card, question card, approval card
  'im:message.react', // acknowledgement reaction (reactions: true)
])

/**
 * Events the long connection subscribes to.
 *
 * `card.action.trigger` is not optional: without it the question and approval cards
 * render but their buttons do nothing.
 */
export const REQUIRED_EVENTS = Object.freeze([
  'im.message.receive_v1',
  'card.action.trigger',
])

const log = (message) => process.stdout.write(`${message}\n`)
const fail = (message) => {
  process.stderr.write(`${message}\n`)
  process.exitCode = 1
}

/** Package the scopes/events the way the registration endpoint expects them. */
export function encodeAddons({ scopes = REQUIRED_SCOPES, events = REQUIRED_EVENTS } = {}) {
  const payload = {
    scopes: { tenant: [...scopes] },
    events: { items: { tenant: [...events] } },
  }
  return gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')).toString('base64url')
}

const readState = () => {
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf8'))
  } catch {
    return undefined
  }
}

const accountKeyOf = (value) => String(value ?? '').trim()
  .replace(/[^A-Za-z0-9._-]+/g, '-')
  .replace(/^-+|-+$/g, '')
const argValue = (flag) => {
  const at = process.argv.indexOf(flag)
  return at >= 0 ? String(process.argv[at + 1] ?? '').trim() : ''
}
const accountIdFromArgv = () => accountKeyOf(argValue('--account'))
const labelFromArgv = () => argValue('--label')
const readAccountsFile = () => {
  try {
    const parsed = JSON.parse(readFileSync(ACCOUNTS_PATH, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
const readStateFor = (account = accountIdFromArgv()) => {
  if (!account) return readState()
  const entry = readAccountsFile()[account]
  return entry && typeof entry === 'object' ? entry : undefined
}
const pendingPathFor = (account = accountIdFromArgv()) => (
  account
    ? join(process.env.DSH_HOME || join(homedir(), '.dsh'), `feishu-login-pending.${account}.json`)
    : PENDING_PATH
)
const qrPathFor = (account = accountIdFromArgv()) => (
  join(process.env.DSH_HOME || join(homedir(), '.dsh'), `feishu-login-qr${account ? `.${account}` : ''}.png`)
)
const saveState = (state, account = accountIdFromArgv()) => {
  if (!account) {
    mkdirSync(dirname(STATE_PATH), { recursive: true })
    writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    return STATE_PATH
  }
  const all = readAccountsFile()
  all[account] = state
  mkdirSync(dirname(ACCOUNTS_PATH), { recursive: true })
  writeFileSync(ACCOUNTS_PATH, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 })
  return ACCOUNTS_PATH
}

/**
 * What a fresh scan may inherit from the credentials it replaces.
 *
 * Feishu scopes `open_id` and `chat_id` to one app. A scan that comes back with a
 * different `appId` is a *different* app, so everything remembered about the old one
 * is dead: the default chat is a conversation the new bot was never added to (every
 * send answers 230002 "Bot/User can NOT be out of the chat"), and `ownerOpenId` plus
 * every `allowedUsers` entry name the previous app's open_ids, which no inbound
 * message can ever carry. Carrying `defaultChatId` over made the channel look
 * configured while nothing arrived and nothing sent (issue #10).
 *
 * `--fix` (same app) is the opposite case: the chat and the allowlist stay valid, so
 * the remembered chat is kept.
 *
 * @returns {{ appChanged: boolean, defaultChatId?: string, previousAppId?: string }}
 */
export const appScopeOf = (previous, appId) => {
  const previousAppId = String(previous?.appId ?? '').trim()
  const appChanged = Boolean(previousAppId) && previousAppId !== String(appId ?? '').trim()
  if (appChanged) return { appChanged, previousAppId }
  const defaultChatId = String(previous?.defaultChatId ?? '').trim()
  return { appChanged, ...(defaultChatId ? { defaultChatId } : {}) }
}

/**
 * Ask the platform to start a registration run.
 *
 * @param {{ origin?: string, createOnly?: boolean, appId?: string }} options
 */
async function begin({ origin = ORIGINS.feishu, createOnly = true, appId } = {}) {
  const url = new URL(`${origin}${ENDPOINT}`)
  url.searchParams.set('addons', encodeAddons())
  if (createOnly) url.searchParams.set('createOnly', 'true')
  else if (appId) url.searchParams.set('appId', appId)

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    // `auth_method` is mandatory: without it the endpoint answers
    // `invalid_request: The app registration request auth method is unsupported`.
    // `archetype` picks the app template (a personal agent, not an enterprise app),
    // and `request_user_info` asks the response to carry the scanner's open_id.
    body: new URLSearchParams({
      action: 'begin',
      archetype: 'PersonalAgent',
      auth_method: 'client_secret',
      request_user_info: 'open_id',
    }).toString(),
    signal: AbortSignal.timeout(20_000),
  })
  const payload = await response.json().catch(() => undefined)
  if (!response.ok || !payload?.device_code) {
    throw new Error(`发起扫码失败：HTTP ${response.status} ${payload?.error ?? payload?.msg ?? ''}`.trim())
  }
  return {
    deviceCode: String(payload.device_code),
    userCode: String(payload.user_code ?? ''),
    // The complete URI opens straight on the confirmation screen, so it can be printed
    // as a link *and* rendered as a QR — no second step for the user.
    verifyUri: String(payload.verification_uri_complete ?? payload.verification_uri ?? ''),
    intervalMs: Math.max(2_000, Number(payload.interval ?? 5) * 1_000),
    expiresInMs: Math.max(60_000, Number(payload.expires_in ?? 600) * 1_000),
  }
}

/**
 * One poll. Returns the terminal state, or `pending` to keep waiting.
 * @param {{ origin?: string, deviceCode: string }} input
 */
async function poll({ origin = ORIGINS.feishu, deviceCode }) {
  const response = await fetch(`${origin}${ENDPOINT}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ action: 'poll', device_code: deviceCode }).toString(),
    signal: AbortSignal.timeout(20_000),
  })
  const payload = await response.json().catch(() => undefined)
  // A pending poll answers HTTP 400 with `error=authorization_pending` — that is the
  // normal waiting state, not a failure. Only a response we cannot parse is an error.
  if (!payload) throw new Error(`轮询失败：HTTP ${response.status}（无法解析响应）`)

  // A Lark tenant must continue against the international accounts host.
  const brand = payload?.user_info?.tenant_brand
  const nextOrigin = brand === 'lark' ? ORIGINS.lark : undefined

  if (payload?.client_id && payload?.client_secret) {
    return {
      state: 'success',
      appId: String(payload.client_id),
      appSecret: String(payload.client_secret),
      tenantBrand: brand,
      openId: String(payload?.user_info?.open_id ?? payload?.open_id ?? ''),
      origin: nextOrigin,
    }
  }
  const error = String(payload?.error ?? '')
  if (error === 'authorization_pending' || !error) return { state: 'pending', origin: nextOrigin }
  if (error === 'slow_down') return { state: 'slow_down', origin: nextOrigin }
  if (error === 'access_denied') return { state: 'denied', origin: nextOrigin }
  if (error === 'expired_token') return { state: 'expired', origin: nextOrigin }
  return { state: 'error', detail: String(payload?.error_description ?? error), origin: nextOrigin }
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * `--begin`: start a run, hand back everything the caller needs to show a person, exit.
 *
 * Nothing here waits. The run is remembered on disk so `--poll` can pick it up in a
 * later tool call — an agent must not hold a turn open while someone finds their phone.
 */
async function startRun({ mode }) {
  const account = accountIdFromArgv()
  const existing = readStateFor(account)
  const createOnly = mode === 'create'
  const start = await begin({ createOnly, appId: createOnly ? undefined : existing?.appId })

  const qrImage = qrPathFor(account)
  let image = ''
  try {
    // renderQr returns `{ png, width }`; callers only need the path they can send.
    const rendered = await renderQr(start.verifyUri, { out: qrImage })
    image = typeof rendered === 'string' ? rendered : String(rendered?.png ?? '')
  } catch { /* the link alone is enough */ }

  const pending = {
    mode,
    ...(account ? { account } : {}),
    ...(labelFromArgv() ? { label: labelFromArgv() } : {}),
    deviceCode: start.deviceCode,
    origin: ORIGINS.feishu,
    verifyUri: start.verifyUri,
    userCode: start.userCode,
    expiresAt: Date.now() + start.expiresInMs,
    intervalMs: start.intervalMs,
    qrImage: image || '',
    startedAt: Date.now(),
  }
  mkdirSync(dirname(PENDING_PATH), { recursive: true })
  writeFileSync(pendingPathFor(account), `${JSON.stringify(pending, null, 2)}\n`, { mode: 0o600 })

  return {
    state: 'started',
    mode,
    ...(account ? { account } : {}),
    // The agent sends these two to the chat: the link works by tapping, the image works by
    // scanning from another screen. Both expire together.
    url: start.verifyUri,
    qrImage: image,
    userCode: start.userCode,
    expiresInMinutes: Math.round(start.expiresInMs / 60_000),
    next: '给用户发 url（或 qrImage 图片），确认后运行 --poll',
  }
}

/**
 * `--poll`: check the remembered run once, or keep checking with `wait`.
 * @param {{ wait?: boolean }} options
 */
async function pollRun({ wait = false } = {}) {
  const account = accountIdFromArgv()
  const pendingPath = pendingPathFor(account)
  let pending
  try {
    pending = JSON.parse(readFileSync(pendingPath, 'utf8'))
  } catch {
    return { state: 'none', hint: '没有进行中的扫码，先运行 --begin' }
  }
  if (!pending?.deviceCode) return { state: 'none', hint: '记录不完整，重新运行 --begin' }
  if (Date.now() > Number(pending.expiresAt ?? 0)) {
    removePending(pendingPath)
    return { state: 'expired', hint: '二维码已过期，重新运行 --begin' }
  }

  let interval = Math.max(2_000, Number(pending.intervalMs ?? 5_000))
  for (;;) {
    const result = await poll({ origin: pending.origin ?? ORIGINS.feishu, deviceCode: pending.deviceCode })
    if (result.origin) {
      pending.origin = result.origin
      try { writeFileSync(pendingPath, `${JSON.stringify(pending, null, 2)}\n`, { mode: 0o600 }) } catch { /* best effort */ }
    }

    if (result.state === 'success') {
      const previous = readStateFor(account) ?? {}
      const scope = appScopeOf(previous, result.appId)
      const state = {
        ...previous,
        ...(account ? {
          label: labelFromArgv() || String(pending.label ?? '').trim()
            || String(previous.label ?? '').trim() || account,
        } : {}),
        appId: result.appId,
        appSecret: result.appSecret,
        region: result.tenantBrand === 'lark' ? 'lark' : 'feishu',
        ...(result.openId ? { ownerOpenId: result.openId } : {}),
        ...(scope.defaultChatId ? { defaultChatId: scope.defaultChatId } : {}),
      }
      // A new app cannot use the previous app's chat or its open_id owner.
      if (scope.appChanged) {
        delete state.defaultChatId
        if (!result.openId) delete state.ownerOpenId
      }
      const savedTo = saveState(state, account)
      removePending(pendingPath)
      return {
        state: 'success',
        ...(account ? { account } : {}),
        appId: state.appId,
        region: state.region,
        ...(state.ownerOpenId ? { ownerOpenId: state.ownerOpenId } : {}),
        ...(scope.appChanged
          ? { appChanged: true, previousAppId: scope.previousAppId, defaultChatIdCleared: true }
          : {}),
        savedTo,
        next: account
          ? '账号已保存；重启 DSH 或等最多 15 秒自动接入，然后给这个机器人发一条飞书消息'
          : '在 profile 里打开 inboundEnabled，然后发一条飞书消息',
        ...(scope.appChanged
          ? {
            warning: '换成了新应用：open_id 按应用分配，profile 里旧的 allowedUsers 已经不匹配，'
              + '请把它改成新应用下你自己的 open_id'
              + (state.ownerOpenId ? `（本次登录的 ownerOpenId：${state.ownerOpenId}）` : ''),
          }
          : {}),
      }
    }
    if (result.state === 'denied') { removePending(pendingPath); return { state: 'denied', hint: '用户在手机端取消了授权' } }
    if (result.state === 'expired') { removePending(pendingPath); return { state: 'expired', hint: '二维码已过期，重新运行 --begin' } }
    if (result.state === 'error') { return { state: 'error', detail: result.detail } }
    if (result.state === 'slow_down') { interval += 5_000 }
    if (!wait) return { state: 'pending', hint: '还没确认；用户扫码后再运行一次 --poll' }
    if (Date.now() > Number(pending.expiresAt ?? 0)) { removePending(pendingPath); return { state: 'expired', hint: '二维码已过期' } }
    await sleep(interval)
  }
}

/** Drop the in-flight marker; a finished or abandoned run must not look active. */
function removePending(path = pendingPathFor()) {
  try { unlinkSync(path) } catch { /* already gone */ }
}
async function scan({ mode }) {
  const account = accountIdFromArgv()
  const existing = readStateFor(account)
  const createOnly = mode === 'create'
  const start = await begin({
    createOnly,
    appId: createOnly ? undefined : existing?.appId,
  })

  log('')
  log('用飞书扫描下面的二维码，或在手机飞书里打开链接确认：')
  log(`  ${start.verifyUri}`)
  if (start.userCode) log(`  配对码：${start.userCode}`)
  log('')
  try {
    const png = await renderQr(start.verifyUri, { out: qrPathFor(account) })
    if (png) log(`  （终端二维码已渲染；图片：${png}）`)
  } catch { /* the link alone is enough */ }

  const deadline = Date.now() + start.expiresInMs
  let origin = ORIGINS.feishu
  let interval = start.intervalMs

  while (Date.now() < deadline) {
    await sleep(interval)
    const result = await poll({ origin, deviceCode: start.deviceCode })
    if (result.origin) origin = result.origin
    if (result.state === 'pending') { log('  等待手机确认…'); continue }
    if (result.state === 'slow_down') { interval += 5_000; log('  平台要求放慢轮询…'); continue }
    if (result.state === 'denied') { fail('已取消：手机端拒绝了授权。'); return }
    if (result.state === 'expired') { fail('二维码已过期，请重新运行本脚本。'); return }
    if (result.state === 'error') { fail(`授权失败：${result.detail}`); return }

    // success
    const scope = appScopeOf(existing, result.appId)
    const state = {
      ...existing,
      ...(account ? { label: labelFromArgv() || String(existing?.label ?? '').trim() || account } : {}),
      appId: result.appId,
      appSecret: result.appSecret,
      region: result.tenantBrand === 'lark' ? 'lark' : 'feishu',
      ...(result.openId ? { ownerOpenId: result.openId } : {}),
      ...(scope.defaultChatId ? { defaultChatId: scope.defaultChatId } : {}),
    }
    if (scope.appChanged) {
      delete state.defaultChatId
      if (!result.openId) delete state.ownerOpenId
    }
    const savedTo = saveState(state, account)
    log('')
    log(mode === 'create' ? '✅ 应用已创建，权限和事件已一并配置' : '✅ 缺失的权限已补齐')
    if (account) log(`   账号:   ${account}${state.label ? `（${state.label}）` : ''}`)
    log(`   appId:  ${state.appId}`)
    log(`   region: ${state.region}`)
    if (state.ownerOpenId) log(`   owner:  ${state.ownerOpenId}`)
    log(`   凭据：  ${savedTo}（0600）`)
    log('')
    if (scope.appChanged) {
      log(`⚠️  换成了新应用（旧 appId ${scope.previousAppId}）：`)
      log('   · defaultChatId 已清空——新机器人不在旧会话里，留着只会让每次发送都报 230002；')
      log('   · open_id 按应用分配，profile 里旧的 allowedUsers 已失效，请改成新应用下你的 open_id'
        + (state.ownerOpenId ? `（本次登录的 ownerOpenId：${state.ownerOpenId}）` : '') + '；')
      log('   · 旧会话映射、owner、待处理入站消息会在插件下次启动时按 appId 变化自动丢弃。')
      log('')
    }
    log('下一步：在 profile 里打开 inboundEnabled，然后发一条飞书消息。')
    return
  }
  fail('等待超时，请重新运行本脚本。')
}

const status = () => {
  const account = accountIdFromArgv()
  const state = readStateFor(account)
  if (account) {
    if (!state?.appId) { log(`未配置账号 ${account}：${ACCOUNTS_PATH}`); return }
    log(`账号:   ${account}`)
    log(`标签:   ${state.label || account}`)
    log(`appId:  ${state.appId}`)
    log(`region: ${state.region ?? 'feishu'}`)
    log(`owner:  ${state.ownerOpenId || '(未记录)'}`)
    log(`secret: ${state.appSecret ? '已保存（0600）' : '缺失'}`)
    log(`默认群: ${state.defaultChatId || '(未记录)'}`)
    return
  }
  if (!state?.appId) log('未配置：' + STATE_PATH)
  else {
  log(`appId:  ${state.appId}`)
  log(`region: ${state.region ?? 'feishu'}`)
  log(`owner:  ${state.ownerOpenId || '(未记录)'}`)
  log(`secret: ${state.appSecret ? '已保存（0600）' : '缺失'}`)
  log(`默认群: ${state.defaultChatId || '(未记录)'}`)
  }
  const accountIds = Object.keys(readAccountsFile())
  if (accountIds.length > 0) log(`多账号凭据：${accountIds.join(', ')}（${ACCOUNTS_PATH}）`)
}

const main = async () => {
  const args = process.argv.slice(2)

  // --- agent-facing split: start a run, then check it later -----------------
  if (args.includes('--begin')) {
    const started = await startRun({ mode: args.includes('--fix') ? 'fix' : 'create' })
    log(JSON.stringify(started, null, 2))
    return
  }
  if (args.includes('--poll')) {
    const outcome = await pollRun({ wait: args.includes('--wait') })
    log(JSON.stringify(outcome, null, 2))
    // 0 = done, 2 = still waiting (not an error), 1 = failed
    if (outcome.state === 'success') return
    if (outcome.state === 'pending') { process.exitCode = 2; return }
    process.exitCode = 1
    return
  }

  if (args.includes('--status')) { status(); return }
  if (args.includes('--help') || args.includes('-h')) {
    log('用法：')
    log('  node scripts/feishu-login.mjs           扫码创建应用（等待确认，人在终端前用）')
    log('  node scripts/feishu-login.mjs --account <id> [--label <名字>]  扫码添加一个多账号机器人')
    log('  node scripts/feishu-login.mjs --fix     给已配置的应用补齐缺失权限')
    log('  node scripts/feishu-login.mjs --begin   只发起：打印链接、配对码、二维码图片路径后退出')
    log('  node scripts/feishu-login.mjs --poll    检查 --begin 发起的那次（--wait 持续等待）')
    log('  node scripts/feishu-login.mjs --status  查看已保存的凭据')
    log('')
    log('Agent 用法：--begin → 把 url 和 qrImage 发到聊天里 → 用户扫码后 --poll')
    log('多账号：--account fs2 --begin → 发送二维码 → --account fs2 --poll；凭据写入 feishu-accounts.json，最多 15 秒自动接入')
    return
  }
  if (args.includes('--fix')) {
    if (!readStateFor()?.appId) { fail('还没有配置应用，先运行不带参数的版本创建。'); return }
    await scan({ mode: 'fix' })
    return
  }
  await scan({ mode: 'create' })
}

// Only run when this file is the entry point. Matching on the bare filename is wrong:
// `test/feishu-login.mjs` also ends with that name, and importing it would start a real
// registration run that waits an hour. Every exported function must stay importable.
const invokedDirectly = (() => {
  const entry = process.argv[1] ?? ''
  return /[\\/]scripts[\\/]feishu-login\.mjs$/i.test(entry)
})()

if (invokedDirectly) {
  main().catch((error) => fail(`失败：${error.message}`))
}
