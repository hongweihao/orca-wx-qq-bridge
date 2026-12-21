import fs from 'node:fs/promises'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { getDefaultInboxRoot, sanitizeScopeDir } from './attachments'
import { createQQHttpTransport, createQQMediaUploader, QQDelivery } from './channels/qq/delivery'
import { QQGatewayClient } from './channels/qq/gateway'
import { QQRouter } from './channels/qq/router'
import { WeChatILinkAdapter } from './channels/wechat/adapter'
import { DEFAULT_ILINK_BASE_URL } from './channels/wechat/api'
import { WeChatRouter } from './channels/wechat/router'
import { getDefaultArchiveRoot } from './group-archive'
import { normalizeSessionId, OrcaBridge } from './orca-bridge'
import { getDefaultOutboxRoot } from './outbound-files'
import type { BotChatOption, BotOption, BridgeSnapshot } from './protocol'
import {
  createEmptyState,
  createEmptyWeChatState,
  type BridgeLogEntry,
  type BridgeSettings,
  type ConnectionStatus,
  type PersistedState,
  type RedactLevel,
  type WeChatChannelStatus,
  type WeChatQrState
} from './types'

const STATE_KEY = 'bridge.state'
const SECRET_APP_SECRET = 'qq.appSecret'
const SECRET_WECHAT_TOKEN = 'wechat.botToken'
const MAX_LOGS = 80
const PLUGIN_TITLE = '微信 & QQ Bridge'
/** 仅供自动化测试使用：设置后启动时不自动连接任何渠道。 */
const NO_AUTOCONNECT_ENV = 'WX_QQ_BRIDGE_NO_AUTOCONNECT'

let activeGateway: QQGatewayClient | null = null
let activeWeChat: WeChatILinkAdapter | null = null

function isAutoConnectDisabled(): boolean {
  return Boolean(process.env[NO_AUTOCONNECT_ENV])
}

export function toStrictJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** 日志中仅展示标识的首尾片段，避免完整 ID 进入可复制的诊断信息。 */
function maskValue(value: string): string {
  const v = value.trim()
  if (v.length <= 6) return '****'
  return `${v.slice(0, 3)}****${v.slice(-2)}`
}

function coerceRedactLevel(value: unknown): RedactLevel {
  if (value === 'strict' || value === 'basic' || value === 'off') return value
  return 'strict'
}

function coerceState(raw: unknown): PersistedState {
  const empty = createEmptyState()
  if (!raw || typeof raw !== 'object') return empty
  const obj = raw as Partial<PersistedState>
  const wxRaw = obj.wechat && typeof obj.wechat === 'object' ? obj.wechat : createEmptyWeChatState()
  return {
    bindings: Array.isArray(obj.bindings) ? obj.bindings : [],
    members: Array.isArray(obj.members) ? obj.members : [],
    groups: obj.groups && typeof obj.groups === 'object' ? obj.groups : {},
    pairingCode: obj.pairingCode && typeof obj.pairingCode === 'object' ? obj.pairingCode : null,
    gateway: obj.gateway && typeof obj.gateway === 'object' ? obj.gateway : {},
    pending: Array.isArray(obj.pending) ? obj.pending : [],
    unauthorizedNotified:
      obj.unauthorizedNotified && typeof obj.unauthorizedNotified === 'object'
        ? obj.unauthorizedNotified
        : {},
    wechat: {
      account: wxRaw.account && typeof wxRaw.account === 'object' ? wxRaw.account : null,
      getUpdatesBuf: typeof wxRaw.getUpdatesBuf === 'string' ? wxRaw.getUpdatesBuf : '',
      ...(typeof wxRaw.lastContextToken === 'string' ? { lastContextToken: wxRaw.lastContextToken } : {})
    }
  }
}

function channelDot(status: ConnectionStatus | WeChatChannelStatus): string {
  if (status === 'connected') return '●'
  if (status === 'connecting' || status === 'reconnecting' || status === 'qr_pending') return '◐'
  if (status === 'error' || status === 'reauth_required') return '!'
  return '○'
}

export function statusBarProps(
  wxStatus: WeChatChannelStatus,
  wxDetail: string,
  qqStatus: ConnectionStatus,
  qqDetail: string
) {
  const text = `IM: 微信${channelDot(wxStatus)} QQ${channelDot(qqStatus)}`
  let tone: 'neutral' | 'success' | 'warning' | 'danger' = 'neutral'
  if (wxStatus === 'error' || wxStatus === 'reauth_required' || qqStatus === 'error') {
    tone = 'danger'
  } else if (
    wxStatus === 'connecting' ||
    wxStatus === 'reconnecting' ||
    wxStatus === 'qr_pending' ||
    qqStatus === 'connecting' ||
    qqStatus === 'reconnecting'
  ) {
    tone = 'warning'
  } else if (wxStatus === 'connected' || qqStatus === 'connected') {
    tone = 'success'
  }

  return {
    id: 'im-status',
    text,
    tone,
    tooltip: `${PLUGIN_TITLE} · 微信: ${wxStatus}${wxDetail ? ` (${wxDetail})` : ''} | QQ: ${qqStatus}${qqDetail ? ` (${qqDetail})` : ''}`
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  // Ensure singleton gateways: dispose any stale instances left from a prior activation
  if (activeGateway) {
    activeGateway.dispose()
    activeGateway = null
  }
  if (activeWeChat) {
    activeWeChat.dispose()
    activeWeChat = null
  }

  let state: PersistedState = createEmptyState()
  let settings: BridgeSettings = {
    appId: '',
    defaultBot: '',
    groupEnabled: false,
    redactLevel: 'strict',
    autoConnect: true,
    sandbox: false,
    wechatAutoConnect: true
  }
  let hasSecret = false
  let hasWeChatToken = false
  let status: ConnectionStatus = 'unconfigured'
  let statusDetail = '请先填写 AppID 与 AppSecret'
  let wechatStatus: WeChatChannelStatus = 'unconfigured'
  let wechatStatusDetail = '尚未扫码登录微信'
  let wechatQr: WeChatQrState = { status: 'idle' }
  const logs: BridgeLogEntry[] = []

  const appendLog = (level: 'info' | 'warn' | 'error', message: string) => {
    const entry: BridgeLogEntry = { ts: Date.now(), level, message }
    logs.push(entry)
    if (logs.length > MAX_LOGS) {
      logs.splice(0, logs.length - MAX_LOGS)
    }
    orca.log(`[wx-qq-bridge:${level}] ${message}`)
  }

  const updateStatusBar = () => {
    void orca.host
      .call('statusBar.update', statusBarProps(wechatStatus, wechatStatusDetail, status, statusDetail))
      .catch(() => {
        // ignore if host doesn't support statusBar in unit test
      })
  }

  const buildSnapshot = (): BridgeSnapshot =>
    toStrictJson<BridgeSnapshot>({
      status,
      statusDetail,
      hasSecret,
      wechat: {
        status: wechatStatus,
        statusDetail: wechatStatusDetail,
        hasToken: hasWeChatToken,
        account: state.wechat.account ? { ...state.wechat.account } : null,
        qr: { ...wechatQr },
        queueDepth: wechatRouter.getTotalQueueDepth()
      },
      settings: { ...settings },
      pairingCode: state.pairingCode ? { ...state.pairingCode } : null,
      bindings: state.bindings.map((b) => ({ ...b })),
      members: state.members.map((m) => ({ ...m })),
      groups: Object.values(state.groups).sort((a, b) => b.updatedAt - a.updatedAt),
      queueDepth: router.getTotalQueueDepth() + wechatRouter.getTotalQueueDepth(),
      logs: logs.slice(-50)
    })

  const broadcastState = () => {
    orca.panels.post('bridge.state', buildSnapshot())
  }

  const saveState = async (next: PersistedState) => {
    const clean = toStrictJson(next)
    state = clean
    await orca.storage.set(STATE_KEY, clean as unknown as Record<string, never>)
  }

  const loadSettingsAndSecrets = async () => {
    const all = await orca.settings.get()
    settings = {
      appId: typeof all.appId === 'string' ? all.appId.trim() : '',
      defaultBot: typeof all.defaultBot === 'string' ? all.defaultBot.trim() : '',
      groupEnabled: Boolean(all.groupEnabled),
      redactLevel: coerceRedactLevel(all.redactLevel),
      autoConnect: all.autoConnect !== false,
      sandbox: Boolean(all.sandbox),
      wechatAutoConnect: all.wechatAutoConnect !== false
    }
    const secret = await orca.secrets.get(SECRET_APP_SECRET)
    hasSecret = Boolean(secret && secret.trim())
    const wxToken = await orca.secrets.get(SECRET_WECHAT_TOKEN)
    hasWeChatToken = Boolean(wxToken && wxToken.trim())
  }

  // --- Shared Orca Bridge ---
  const orcaBridge = new OrcaBridge()

  // --- QQ Channel ---
  const gateway = new QQGatewayClient({
    getCredentials: async () => {
      await loadSettingsAndSecrets()
      const secret = await orca.secrets.get(SECRET_APP_SECRET)
      if (!settings.appId || !secret || !secret.trim()) {
        return null
      }
      return {
        appId: settings.appId,
        appSecret: secret.trim(),
        sandbox: settings.sandbox
      }
    },
    getResumeState: async () => ({ ...state.gateway }),
    saveResumeState: async (gw) => {
      state.gateway = gw
      await saveState(state)
    },
    onMessage: async (msg) => {
      try {
        await router.handleMessage(msg)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        appendLog('error', `处理 QQ 消息异常 (${msg.kind}): ${reason}`)
        broadcastState()
      }
    },
    onStatusChange: (nextStatus, detail) => {
      const nextDetail = nextStatus === 'reconnecting' ? '连接中断，正在自动重连…' : detail || ''
      const unchanged = status === nextStatus && statusDetail === nextDetail
      status = nextStatus
      statusDetail = nextDetail
      if (!unchanged) {
        updateStatusBar()
        broadcastState()
      }
    },
    onLog: (level, message) => {
      appendLog(level, message)
      broadcastState()
    }
  })
  activeGateway = gateway

  const transport = createQQHttpTransport({
    getAccessToken: () => gateway.getAccessToken(),
    getApiBase: () => gateway.getApiBase()
  })
  const mediaUploader = createQQMediaUploader({
    getAccessToken: () => gateway.getAccessToken(),
    getApiBase: () => gateway.getApiBase()
  })
  const delivery = new QQDelivery(transport, { mediaUploader })
  const router = new QQRouter({
    getState: () => state,
    saveState,
    getSettings: () => settings,
    getConnectionStatus: () => status,
    orcaBridge,
    delivery,
    onLog: (level, message) => {
      appendLog(level, message)
      broadcastState()
    },
    onStateChanged: () => {
      broadcastState()
    }
  })

  // --- WeChat iLink Channel ---
  const wechatAdapter = new WeChatILinkAdapter({
    getBotToken: async () => {
      const t = await orca.secrets.get(SECRET_WECHAT_TOKEN)
      return t && t.trim() ? t.trim() : null
    },
    saveBotToken: async (token) => {
      await orca.secrets.set(SECRET_WECHAT_TOKEN, token.trim())
      hasWeChatToken = true
    },
    clearBotToken: async () => {
      await orca.secrets.delete(SECRET_WECHAT_TOKEN)
      hasWeChatToken = false
    },
    getAccount: () => state.wechat.account,
    saveAccount: async (account) => {
      const prevUserId = state.wechat.account?.ilinkUserId
      const prevBotId = state.wechat.account?.ilinkBotId
      if (!account) {
        state.wechat = createEmptyWeChatState()
        state.bindings = state.bindings.filter((b) => b.kind !== 'wechat')
        wechatRouter.clearCachedAttachments()
      } else {
        state.wechat.account = account
        state.wechat.getUpdatesBuf = ''
        delete state.wechat.lastContextToken
        if (prevUserId && (prevUserId !== account.ilinkUserId || prevBotId !== account.ilinkBotId)) {
          state.bindings = state.bindings.filter(
            (b) => b.kind !== 'wechat' || b.scope === `wechat:${account.ilinkUserId}`
          )
          wechatRouter.clearCachedAttachments()
        }
      }
      await saveState(state)
      broadcastState()
    },
    getUpdatesBuf: () => state.wechat.getUpdatesBuf || '',
    saveUpdatesBuf: async (buf) => {
      state.wechat.getUpdatesBuf = buf
      await saveState(state)
    },
    clearContextToken: async () => {
      if (state.wechat.lastContextToken !== undefined) {
        delete state.wechat.lastContextToken
        await saveState(state)
      }
    },
    onMessage: async (msg) => {
      await wechatRouter.handleMessage(msg)
    },
    onStatusChange: (nextStatus, detail) => {
      wechatStatus = nextStatus
      wechatStatusDetail = detail
      updateStatusBar()
      broadcastState()
    },
    onQrChange: (qr) => {
      wechatQr = qr
      broadcastState()
    },
    onSessionExpired: (reason) => {
      void orca.host
        .call('notifications.show', {
          title: `${PLUGIN_TITLE}：微信登录已失效`,
          body: reason
        })
        .catch(() => undefined)
    },
    onLog: (level, message) => {
      appendLog(level, message)
      broadcastState()
    }
  })
  activeWeChat = wechatAdapter

  const wechatRouter = new WeChatRouter({
    getState: () => state,
    saveState,
    getSettings: () => settings,
    getBotToken: async () => {
      const t = await orca.secrets.get(SECRET_WECHAT_TOKEN)
      return t && t.trim() ? t.trim() : null
    },
    getStatus: () => wechatStatus,
    api: wechatAdapter.getApi(),
    orcaBridge,
    onLog: (level, message) => {
      appendLog(level, message)
      broadcastState()
    },
    onStateChanged: () => {
      broadcastState()
    }
  })

  const readyPromise = (async () => {
    // Auto-create plugin data directories: inbox, outbox, archive
    await Promise.all([
      fs.mkdir(getDefaultInboxRoot(), { recursive: true }).catch(() => undefined),
      fs.mkdir(getDefaultOutboxRoot(), { recursive: true }).catch(() => undefined),
      fs.mkdir(getDefaultArchiveRoot(), { recursive: true }).catch(() => undefined)
    ])

    const raw = await orca.storage.get(STATE_KEY)
    state = coerceState(raw)
    await loadSettingsAndSecrets()

    if (!settings.appId || !hasSecret) {
      status = 'unconfigured'
      statusDetail = '请先在面板填写 AppID 与 AppSecret'
    } else {
      status = 'disconnected'
      statusDetail = '已配置凭据'
    }

    if (!state.wechat.account || !hasWeChatToken) {
      wechatStatus = 'unconfigured'
      wechatStatusDetail = '尚未扫码登录微信'
    } else {
      wechatStatus = 'disconnected'
      wechatStatusDetail = `已绑定 (${state.wechat.account.ilinkUserId.slice(0, 8)}…)`
    }

    updateStatusBar()

    if (!isAutoConnectDisabled()) {
      if (settings.autoConnect && settings.appId && hasSecret) {
        void gateway.start()
      }
      if (settings.wechatAutoConnect !== false && state.wechat.account && hasWeChatToken) {
        void wechatAdapter.startLongPoll()
      }
    }
  })()

  // --- Panel RPC handlers (all strictly JSON-sanitized) ---
  orca.panels.handle('bridge.getState', async () => {
    await readyPromise
    await loadSettingsAndSecrets()
    return buildSnapshot()
  })

  orca.panels.handle('bridge.saveCredentials', async (input) => {
    await readyPromise
    const appId = typeof input.appId === 'string' ? input.appId.trim() : ''
    await orca.settings.set('appId', appId)
    if (typeof input.sandbox === 'boolean') {
      await orca.settings.set('sandbox', input.sandbox)
    }
    if (typeof input.appSecret === 'string' && input.appSecret.trim().length > 0) {
      await orca.secrets.set(SECRET_APP_SECRET, input.appSecret.trim())
      appendLog('info', '已更新 QQ AppSecret（加密保存至系统钥匙串）')
    }
    await loadSettingsAndSecrets()
    gateway.invalidateToken()
    appendLog('info', `已保存 QQ 凭据配置（AppID=${appId ? maskValue(appId) : '空'}，sandbox=${settings.sandbox}）`)

    if (settings.appId && hasSecret && settings.autoConnect && !isAutoConnectDisabled()) {
      void gateway.start({ freshSession: true })
    } else if (!settings.appId || !hasSecret) {
      gateway.stop()
      status = 'unconfigured'
      statusDetail = '请填写完整的 AppID 与 AppSecret'
      updateStatusBar()
    }

    const snap = buildSnapshot()
    broadcastState()
    return snap
  })

  orca.panels.handle('bridge.clearSecret', async () => {
    await readyPromise
    await orca.secrets.delete(SECRET_APP_SECRET)
    hasSecret = false
    gateway.invalidateToken()
    gateway.stop()
    status = 'unconfigured'
    statusDetail = '已清除 AppSecret'
    updateStatusBar()
    appendLog('info', '已清除钥匙串中的 QQ AppSecret')
    const snap = buildSnapshot()
    broadcastState()
    return snap
  })

  orca.panels.handle('bridge.updateSettings', async (input) => {
    await readyPromise
    if (typeof input.defaultBot === 'string') {
      await orca.settings.set('defaultBot', input.defaultBot.trim())
    }
    if (typeof input.groupEnabled === 'boolean') {
      await orca.settings.set('groupEnabled', input.groupEnabled)
    }
    if (input.redactLevel) {
      await orca.settings.set('redactLevel', coerceRedactLevel(input.redactLevel))
    }
    if (typeof input.autoConnect === 'boolean') {
      await orca.settings.set('autoConnect', input.autoConnect)
    }
    if (typeof input.sandbox === 'boolean') {
      await orca.settings.set('sandbox', input.sandbox)
    }
    if (typeof input.wechatAutoConnect === 'boolean') {
      await orca.settings.set('wechatAutoConnect', input.wechatAutoConnect)
    }
    await loadSettingsAndSecrets()
    appendLog('info', '已更新插件设置')
    const snap = buildSnapshot()
    broadcastState()
    return snap
  })

  orca.panels.handle('bridge.generatePairingCode', async () => {
    await readyPromise
    const pairingCode = await router.generatePairingCode()
    return toStrictJson({ pairingCode, snapshot: buildSnapshot() })
  })

  orca.panels.handle('bridge.connect', async () => {
    await readyPromise
    await loadSettingsAndSecrets()
    if (!settings.appId || !hasSecret) {
      status = 'unconfigured'
      statusDetail = '请先填写 AppID 与 AppSecret'
      updateStatusBar()
      broadcastState()
      return buildSnapshot()
    }
    void gateway.start()
    return buildSnapshot()
  })

  orca.panels.handle('bridge.disconnect', async () => {
    await readyPromise
    gateway.stop()
    return buildSnapshot()
  })

  orca.panels.handle('bridge.addMember', async (input) => {
    await readyPromise
    await router.addMember(input.openid, input.nickname, 'panel')
    return buildSnapshot()
  })

  orca.panels.handle('bridge.removeMember', async (input) => {
    await readyPromise
    await router.removeMember(input.openid)
    return buildSnapshot()
  })

  orca.panels.handle('bridge.toggleGroup', async (input) => {
    await readyPromise
    await router.upsertGroup(input.groupOpenid, {
      enabled: input.enabled,
      name: input.name,
      bot: input.bot,
      sessionId: input.sessionId
    })
    return buildSnapshot()
  })

  orca.panels.handle('bridge.listBots', async () => {
    await readyPromise
    try {
      const bots = await orcaBridge.listBots()
      const options: BotOption[] = bots.map((b) => ({
        name: b.name,
        ...(b.agent ? { agent: b.agent } : {}),
        ...(typeof b.paused === 'boolean' ? { paused: b.paused } : {})
      }))
      return toStrictJson({ bots: options })
    } catch (err) {
      appendLog('warn', `加载 Bot 列表失败: ${err instanceof Error ? err.message : String(err)}`)
      return toStrictJson({ bots: [] })
    }
  })

  orca.panels.handle('bridge.listBotChats', async (input) => {
    await readyPromise
    let bot = (typeof input?.bot === 'string' && input.bot.trim()) || ''
    try {
      bot = await orcaBridge.resolveBotName(bot || settings.defaultBot)
      const chats = await orcaBridge.listBotChats(bot)
      const options: BotChatOption[] = chats.map((c) => ({
        sessionId: normalizeSessionId(c.orcaSessionId),
        title: c.title || c.orcaSessionId.slice(0, 8),
        home: Boolean(c.home)
      }))
      return toStrictJson({ bot, chats: options })
    } catch (err) {
      appendLog('warn', `加载 Bot${bot ? `「${bot}」` : ''}对话列表失败: ${err instanceof Error ? err.message : String(err)}`)
      return toStrictJson({ bot, chats: [] })
    }
  })

  orca.panels.handle('bridge.setWeChatTarget', async (input) => {
    await readyPromise
    const bot = (input.bot || '').trim()
    if (!bot) {
      throw new Error('请选择目标 Bot')
    }
    const account = state.wechat.account
    if (!account) {
      throw new Error('请先扫码绑定微信账号')
    }
    let sessionId = input.sessionId ? normalizeSessionId(input.sessionId) : ''
    if (!sessionId) {
      const home = await orcaBridge.findHomeChat(bot)
      sessionId = home?.orcaSessionId ? normalizeSessionId(home.orcaSessionId) : ''
    }
    const scope = `wechat:${account.ilinkUserId}` as const
    const existing = state.bindings.find((b) => b.scope === scope)
    if (existing) {
      existing.bot = bot
      if (sessionId) existing.sessionId = sessionId
    } else {
      state.bindings.push({
        scope,
        kind: 'wechat',
        targetId: account.ilinkUserId,
        bot,
        sessionId: sessionId || `pending:${bot}`,
        role: 'owner',
        enabled: true,
        label: '微信 Owner 私聊',
        createdAt: Date.now()
      })
    }
    await saveState(state)
    appendLog('info', `已更新微信默认对话路由 → Bot「${bot}」${sessionId ? ` (${sessionId.slice(0, 24)}…)` : ''}`)
    const snap = buildSnapshot()
    broadcastState()
    return snap
  })

  orca.panels.handle('bridge.setQQOwnerTarget', async (input) => {
    await readyPromise
    const bot = (input.bot || '').trim()
    if (!bot) {
      throw new Error('请选择目标 Bot')
    }
    const ownerBinding = state.bindings.find((b) => b.kind === 'c2c' && b.role === 'owner')
    if (!ownerBinding) {
      throw new Error('尚未绑定 QQ Owner，请先完成 /bind 配对')
    }
    let sessionId = input.sessionId ? normalizeSessionId(input.sessionId) : ''
    if (!sessionId) {
      const home = await orcaBridge.findHomeChat(bot)
      sessionId = home?.orcaSessionId ? normalizeSessionId(home.orcaSessionId) : ''
    }
    ownerBinding.bot = bot
    if (sessionId) {
      ownerBinding.sessionId = sessionId
    }
    await saveState(state)
    appendLog('info', `已更新 QQ 私聊路由 → Bot「${bot}」${sessionId ? ` (${sessionId.slice(0, 24)}…)` : ''}`)
    const snap = buildSnapshot()
    broadcastState()
    return snap
  })

  orca.panels.handle('bridge.renameGroup', async (input) => {
    await readyPromise
    const groupOpenid = (input.groupOpenid || '').trim()
    const name = (input.name || '').trim()
    if (!groupOpenid) {
      throw new Error('缺少群 OpenID')
    }
    const existing = state.groups[groupOpenid]
    if (existing) {
      existing.name = name || undefined
      existing.updatedAt = Date.now()
    } else {
      state.groups[groupOpenid] = {
        groupOpenid,
        ...(name ? { name } : {}),
        enabled: false,
        bot: settings.defaultBot,
        updatedAt: Date.now()
      }
    }
    await saveState(state)
    appendLog('info', `已更新群备注名：${name || groupOpenid.slice(0, 8)}`)
    const snap = buildSnapshot()
    broadcastState()
    return snap
  })

  orca.panels.handle('bridge.removeBinding', async (input) => {
    await readyPromise
    await router.removeBinding(input.scope)
    return buildSnapshot()
  })

  orca.panels.handle('bridge.rebindOwnerHome', async () => {
    await readyPromise
    const updated = await router.rebindOwnersToHome()
    return toStrictJson({ updated, snapshot: buildSnapshot() })
  })

  orca.panels.handle('bridge.clearGroupArchive', async (input) => {
    await readyPromise
    const removedFiles = await router.getGroupArchive().clearGroup(input.groupOpenid)
    appendLog('info', `已清空群 ${input.groupOpenid.slice(0, 8)} 的历史归档（删除 ${removedFiles} 个文件）`)
    const snap = buildSnapshot()
    broadcastState()
    return toStrictJson({ removedFiles, snapshot: snap })
  })

  orca.panels.handle('bridge.clearLogs', async () => {
    await readyPromise
    logs.length = 0
    const snap = buildSnapshot()
    broadcastState()
    return snap
  })

  // --- WeChat Panel RPC handlers ---
  orca.panels.handle('wechat.startQrLogin', async () => {
    await readyPromise
    await wechatAdapter.startQrLogin()
    return buildSnapshot()
  })

  orca.panels.handle('wechat.cancelQrLogin', async () => {
    await readyPromise
    await wechatAdapter.cancelQrLogin()
    return buildSnapshot()
  })

  orca.panels.handle('wechat.connect', async () => {
    await readyPromise
    await loadSettingsAndSecrets()
    await wechatAdapter.startLongPoll()
    return buildSnapshot()
  })

  orca.panels.handle('wechat.disconnect', async () => {
    await readyPromise
    wechatAdapter.stop()
    return buildSnapshot()
  })

  orca.panels.handle('wechat.logout', async () => {
    await readyPromise
    await wechatAdapter.logout()
    return buildSnapshot()
  })

  orca.panels.handle('wechat.sendTestMessage', async () => {
    await readyPromise
    const account = state.wechat.account
    const token = await orca.secrets.get(SECRET_WECHAT_TOKEN)
    if (!account || !token || !token.trim()) {
      return toStrictJson({ ok: false, message: '微信尚未登录，请先扫码绑定。' })
    }
    if (wechatStatus === 'qr_pending') {
      return toStrictJson({
        ok: false,
        message: '当前正在等待微信扫码换绑，请先完成扫码或取消换绑后再发测试。'
      })
    }
    if (wechatStatus === 'reauth_required') {
      return toStrictJson({
        ok: false,
        message: '微信登录会话已失效，请重新扫码绑定后再发测试。'
      })
    }
    const ctxToken = state.wechat.lastContextToken
    if (!ctxToken) {
      return toStrictJson({
        ok: false,
        message: '微信 iLink 协议要求至少收到一条你发来的消息后才能回传（缺少 context_token）。请先在微信里给机器人发一句「你好」。'
      })
    }
    try {
      await wechatAdapter.getApi().sendTextMessage({
        baseUrl: account.baseUrl || DEFAULT_ILINK_BASE_URL,
        token: token.trim(),
        toUserId: account.ilinkUserId,
        text: `✅ ${PLUGIN_TITLE} 测试消息：微信与 Orca 连接正常！`,
        contextToken: ctxToken
      })
      appendLog('info', '已向微信 Owner 发送测试消息')
      broadcastState()
      return toStrictJson({ ok: true, message: '测试消息已发送，请查看手机微信。' })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      const isPrepareFailed = /\bret=-2\b/i.test(reason) || /prepare failed/i.test(reason)
      const isAuthExpired = /\berrcode=-14\b|\bret=-14\b|\bHTTP 401\b/i.test(reason)
      if (isPrepareFailed) {
        if (state.wechat.lastContextToken !== undefined) {
          delete state.wechat.lastContextToken
          await saveState(state)
        }
        appendLog('warn', `发送微信测试消息失败（会话 context_token 已过期或与当前绑定不匹配，已清除缓存）: ${reason}`)
        broadcastState()
        return toStrictJson({
          ok: false,
          message:
            '发送失败：微信回复会话已过期或与当前绑定不匹配（prepare failed）。请先在手机微信里给机器人发一句「你好」以刷新会话，再重新测试；若仍失败请点击「重新扫码换绑」。'
        })
      }
      if (isAuthExpired) {
        appendLog('warn', `发送微信测试消息失败（登录授权已失效）: ${reason}`)
        broadcastState()
        return toStrictJson({
          ok: false,
          message: '发送失败：微信登录授权已失效，请点击「重新扫码换绑」重新授权。'
        })
      }
      appendLog('warn', `发送微信测试消息失败: ${reason}`)
      broadcastState()
      return toStrictJson({ ok: false, message: `发送失败：${reason.slice(0, 120)}` })
    }
  })

  orca.panels.handle('wechat.clearInboxCache', async () => {
    await readyPromise
    const account = state.wechat.account
    let removedFiles = 0
    if (account) {
      const scopeDir = path.resolve(getDefaultInboxRoot(), sanitizeScopeDir(`wechat_${account.ilinkUserId}`))
      try {
        const entries = await fs.readdir(scopeDir, { recursive: true, withFileTypes: true })
        for (const e of entries) {
          if (e.isFile()) removedFiles += 1
        }
        await fs.rm(scopeDir, { recursive: true, force: true })
      } catch {
        // Directory may not exist yet
      }
    }
    appendLog('info', `已清理微信收件缓存（删除 ${removedFiles} 个文件）`)
    const snap = buildSnapshot()
    broadcastState()
    return toStrictJson({ removedFiles, snapshot: snap })
  })

  // --- Commands ---
  orca.commands.register('wx-qq-bridge.status', async () => {
    await readyPromise
    return `${PLUGIN_TITLE} | 微信: ${wechatStatus} | QQ: ${status} | 绑定数: ${state.bindings.length} | 排队: ${router.getTotalQueueDepth() + wechatRouter.getTotalQueueDepth()}`
  })

  orca.commands.register('wx-qq-bridge.reconnect', async () => {
    await readyPromise
    await loadSettingsAndSecrets()
    const started: string[] = []
    if (state.wechat.account && hasWeChatToken) {
      wechatAdapter.stop()
      void wechatAdapter.startLongPoll()
      started.push('微信')
    }
    if (settings.appId && hasSecret) {
      gateway.stop()
      void gateway.start()
      started.push('QQ')
    }
    if (started.length === 0) {
      return `${PLUGIN_TITLE} 尚未配置微信或 QQ 渠道，请先在面板中完成扫码或凭据配置。`
    }
    return `正在重新连接：${started.join('、')}…`
  })

  // --- Events ---
  orca.events.on('agent.status.changed', (payload) => {
    if (payload.state === 'blocked') {
      appendLog('info', `检测到 agent 进入 blocked 状态 (${payload.paneKey})`)
    }
  })

  orca.settings.onDidChange(() => {
    void loadSettingsAndSecrets().then(() => broadcastState())
  })
}

export function deactivate(): void {
  if (activeGateway) {
    activeGateway.dispose()
    activeGateway = null
  }
  if (activeWeChat) {
    activeWeChat.dispose()
    activeWeChat = null
  }
}
