import type { BridgeSnapshot } from './protocol'
import type { Binding, BridgeLogEntry, ConnectionStatus, WeChatChannelStatus } from './types'

export type QQWizardStep = 1 | 2 | 3

export function maskId(id?: string | null): string {
  if (!id) return ''
  const trimmed = id.trim()
  if (trimmed.length <= 10) return trimmed
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`
}

export function findQQOwnerBinding(bindings: readonly Binding[]): Binding | undefined {
  return bindings.find((b) => b.kind === 'c2c' && b.role === 'owner')
}

export function findWeChatBinding(bindings: readonly Binding[], userId?: string): Binding | undefined {
  if (userId) {
    return bindings.find((b) => b.scope === `wechat:${userId}`)
  }
  return bindings.find((b) => b.kind === 'wechat')
}

/**
 * Computes the linear QQ onboarding wizard step:
 * - Step 1: credentials missing or gateway not yet connected
 * - Step 2: gateway connected, waiting for owner `/bind <code>` pairing
 * - Step 3: owner paired -> connected workbench
 */
export function computeQQWizardStep(snap: BridgeSnapshot, forceCredentials = false): QQWizardStep {
  if (forceCredentials) return 1
  const owner = findQQOwnerBinding(snap.bindings)
  if (owner) return 3
  if (snap.settings.appId && snap.hasSecret && snap.status === 'connected') {
    return 2
  }
  return 1
}

export function formatQQErrorFriendly(raw?: string): string {
  if (!raw) return '连接失败，请检查配置后重试。'
  const lower = raw.toLowerCase()
  if (lower.includes('ip') || lower.includes('whitelist') || lower.includes('11253') || lower.includes('403')) {
    return 'IP 白名单校验未通过：请在 QQ 开放平台「开发管理 → IP 白名单」添加本机公网 IP。'
  }
  if (
    lower.includes('secret') ||
    lower.includes('4004') ||
    lower.includes('401') ||
    lower.includes('invalid appid') ||
    lower.includes('auth')
  ) {
    return 'AppID 或 AppSecret 校验失败：请核对 QQ 开放平台开发管理中的凭据。'
  }
  if (lower.includes('timeout') || lower.includes('enotfound') || lower.includes('network')) {
    return '网络连接超时：请检查本机网络或代理设置后重试。'
  }
  return raw
}

export function formatCountdown(expiresAt: number | undefined, nowMs: number, totalMs: number): {
  remainingSec: number
  label: string
  percent: number
  expired: boolean
} {
  if (!expiresAt) {
    return { remainingSec: 0, label: '0:00', percent: 0, expired: true }
  }
  const diffMs = Math.max(0, expiresAt - nowMs)
  const remainingSec = Math.ceil(diffMs / 1000)
  const mins = Math.floor(remainingSec / 60)
  const secs = remainingSec % 60
  const percent = totalMs > 0 ? Math.max(0, Math.min(100, Math.round((diffMs / totalMs) * 100))) : 0
  return {
    remainingSec,
    label: `${mins}:${String(secs).padStart(2, '0')}`,
    percent,
    expired: diffMs <= 0
  }
}

export function filterLogs(
  logs: readonly BridgeLogEntry[],
  level: 'all' | 'error' | 'warn'
): BridgeLogEntry[] {
  if (level === 'all') return [...logs]
  return logs.filter((l) => l.level === level)
}

export function buildRedactedDiagnostics(snap: BridgeSnapshot): string {
  const safe = {
    plugin: 'wx-qq-bridge',
    wechat: {
      status: snap.wechat.status,
      hasToken: snap.wechat.hasToken,
      account: snap.wechat.account
        ? {
            ilinkUserId: maskId(snap.wechat.account.ilinkUserId),
            ilinkBotId: maskId(snap.wechat.account.ilinkBotId),
            baseUrl: snap.wechat.account.baseUrl
          }
        : null
    },
    qq: {
      status: snap.status,
      appId: snap.settings.appId ? maskId(snap.settings.appId) : '',
      hasSecret: snap.hasSecret,
      sandbox: snap.settings.sandbox,
      groupEnabled: snap.settings.groupEnabled,
      groupCount: snap.groups.length,
      memberCount: snap.members.length
    },
    defaultBot: snap.settings.defaultBot,
    redactLevel: snap.settings.redactLevel,
    bindingsCount: snap.bindings.length,
    recentLogs: snap.logs.slice(-30)
  }
  return JSON.stringify(safe, null, 2)
}

export function wechatStatusLabel(status: WeChatChannelStatus): string {
  switch (status) {
    case 'connected':
      return '已连接'
    case 'qr_pending':
      return '待扫码'
    case 'connecting':
      return '连接中'
    case 'reconnecting':
      return '重连中'
    case 'reauth_required':
      return '需重扫'
    case 'error':
      return '异常'
    case 'disconnected':
      return '已断开'
    case 'unconfigured':
    default:
      return '未登录'
  }
}

export function hasBoundWeChatAccount(snap: BridgeSnapshot | null): boolean {
  if (!snap) return false
  return Boolean(snap.wechat.account && snap.wechat.hasToken)
}

export function didWeChatAccountChange(
  prev: BridgeSnapshot['wechat']['account'],
  next: BridgeSnapshot['wechat']['account']
): boolean {
  if (!prev || !next) return false
  return (
    prev.ilinkUserId !== next.ilinkUserId ||
    prev.ilinkBotId !== next.ilinkBotId ||
    prev.boundAt !== next.boundAt
  )
}

export function shouldShowWeChatQrView(params: {
  snap: BridgeSnapshot | null
  rebindMode: boolean
  qrLoading: boolean
  qrError: string | null
}): boolean {
  const { snap, rebindMode, qrLoading, qrError } = params
  if (!snap) return false
  const wx = snap.wechat
  if (!wx.account || !wx.hasToken || wx.status === 'reauth_required') {
    return true
  }
  if (rebindMode || wx.status === 'qr_pending' || qrLoading) {
    return true
  }
  if (
    wx.qr.status === 'loading' ||
    wx.qr.status === 'wait' ||
    wx.qr.status === 'scaned' ||
    (Boolean(qrError) && wx.status === 'error')
  ) {
    return true
  }
  return false
}

export function shouldAutoStartWeChatQr(params: {
  channel: string
  snap: BridgeSnapshot | null
  qrLoading: boolean
  qrError: string | null
}): boolean {
  const { channel, snap, qrLoading, qrError } = params
  if (channel !== 'wechat' || !snap || qrLoading || qrError) return false
  const wx = snap.wechat
  const isBound = Boolean(wx.account && wx.hasToken && wx.status !== 'reauth_required')
  if (isBound) return false
  return wx.qr.status === 'idle' && !wx.qr.qrSvg
}

export function resolveWeChatQrViewState(params: {
  snap: BridgeSnapshot
  qrLoading: boolean
  qrError: string | null
  nowMs?: number
}): {
  mode: 'ready' | 'scaned' | 'expired' | 'loading' | 'error' | 'idle'
  errorMessage?: string
} {
  const { snap, qrLoading, qrError } = params
  const nowMs = params.nowMs ?? Date.now()
  const qr = snap.wechat.qr
  if (qrError || qr.status === 'error') {
    return { mode: 'error', errorMessage: qrError || qr.message || '获取二维码失败，请重试' }
  }
  if (qr.status === 'expired') {
    return { mode: 'expired' }
  }
  if (qr.qrSvg) {
    if (qr.status === 'scaned') return { mode: 'scaned' }
    if (qr.status === 'wait' && qr.expiresAt && qr.expiresAt <= nowMs) {
      return { mode: 'expired' }
    }
    return { mode: 'ready' }
  }
  if (qrLoading || qr.status === 'loading') {
    return { mode: 'loading' }
  }
  return { mode: 'idle' }
}

export function qqStatusLabel(status: ConnectionStatus): string {
  switch (status) {
    case 'connected':
      return '已连接'
    case 'connecting':
      return '连接中'
    case 'reconnecting':
      return '重连中'
    case 'error':
      return '异常'
    case 'disconnected':
      return '已断开'
    case 'unconfigured':
    default:
      return '未配置'
  }
}
