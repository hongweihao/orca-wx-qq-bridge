import fs from 'node:fs/promises'
import path from 'node:path'
import type { WeChatAccountInfo, WeChatChannelStatus, WeChatQrState } from '../../types'
import {
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_ILINK_CDN_BASE_URL,
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  STALE_TOKEN_ERRCODE,
  WeChatHttpError,
  WeChatILinkApi,
  type WeixinMessage
} from './api'
import { renderQrSvg, renderQrUnicodeHalfBlocks } from './qrcode'
import { getPluginDataPath } from '../../paths'

export const QR_EXPIRE_TTL_MS = 5 * 60 * 1000
export const MAX_QR_AUTO_REFRESHES = 3
export const MAX_BACKOFF_MS = 60_000
export const BASE_BACKOFF_MS = 1_500
const MAX_SEEN_MSG_IDS = 1_000

export function computeWeChatBackoffMs(attempt: number, randomFn: () => number = Math.random): number {
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.max(0, attempt - 1)))
  const jitter = Math.floor(exp * 0.25 * randomFn())
  return Math.min(MAX_BACKOFF_MS, exp + jitter)
}

export function getDefaultQrSvgPath(): string {
  return getPluginDataPath('wechat-login-qr.svg')
}

export interface WeChatAdapterDeps {
  api?: WeChatILinkApi
  getBotToken: () => Promise<string | null>
  saveBotToken: (token: string) => Promise<void>
  clearBotToken: () => Promise<void>
  getAccount: () => WeChatAccountInfo | null
  saveAccount: (account: WeChatAccountInfo | null) => Promise<void>
  getUpdatesBuf: () => string
  saveUpdatesBuf: (buf: string) => Promise<void>
  clearContextToken?: () => Promise<void>
  onMessage: (msg: WeixinMessage) => Promise<void>
  onStatusChange: (status: WeChatChannelStatus, detail: string) => void
  onQrChange: (qr: WeChatQrState) => void
  onSessionExpired?: (reason: string) => void
  onLog: (level: 'info' | 'warn' | 'error', message: string) => void
  longPollTimeoutMs?: number
  qrPollTimeoutMs?: number
  qrSvgPath?: string | null
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>
  randomFn?: () => number
  now?: () => number
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class WeChatILinkAdapter {
  private readonly api: WeChatILinkApi
  private readonly deps: WeChatAdapterDeps
  private readonly longPollTimeoutMs: number
  private readonly qrPollTimeoutMs: number
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly randomFn: () => number
  private readonly now: () => number

  private pollGeneration = 0
  private pollAbort: AbortController | null = null
  private qrGeneration = 0
  private qrAbort: AbortController | null = null
  private wasPollingBeforeQr = false
  private prevStatusBeforeQr: WeChatChannelStatus = 'unconfigured'

  private status: WeChatChannelStatus = 'unconfigured'
  private statusDetail = '尚未扫码登录微信'
  private qrState: WeChatQrState = { status: 'idle' }
  private seenMsgIds = new Set<string>()
  private disposed = false

  constructor(deps: WeChatAdapterDeps) {
    this.deps = deps
    this.api = deps.api ?? new WeChatILinkApi()
    this.longPollTimeoutMs = deps.longPollTimeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS
    this.qrPollTimeoutMs = deps.qrPollTimeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS
    this.sleepFn = deps.sleepFn ?? defaultSleep
    this.randomFn = deps.randomFn ?? Math.random
    this.now = deps.now ?? (() => Date.now())
  }

  getApi(): WeChatILinkApi {
    return this.api
  }

  getStatus(): { status: WeChatChannelStatus; detail: string } {
    return { status: this.status, detail: this.statusDetail }
  }

  getQrState(): WeChatQrState {
    return { ...this.qrState }
  }

  private setStatus(status: WeChatChannelStatus, detail: string): void {
    if (this.status === status && this.statusDetail === detail) return
    this.status = status
    this.statusDetail = detail
    this.deps.onStatusChange(status, detail)
  }

  private setQrState(next: WeChatQrState): void {
    this.qrState = { ...next }
    this.deps.onQrChange(this.getQrState())
  }

  private isDuplicateMessage(msgId?: string): boolean {
    if (!msgId) return false
    if (this.seenMsgIds.has(msgId)) return true
    this.seenMsgIds.add(msgId)
    if (this.seenMsgIds.size > MAX_SEEN_MSG_IDS) {
      const oldest = this.seenMsgIds.values().next().value
      if (oldest !== undefined) this.seenMsgIds.delete(oldest)
    }
    return false
  }

  /**
   * Starts a fresh QR code login flow. Cancels any in-flight QR poll and stops existing long-poll.
   */
  async startQrLogin(): Promise<WeChatQrState> {
    if (this.disposed) {
      return this.getQrState()
    }
    // Preserve whether an active long-poll was running before entering QR flow (for clean cancel)
    if (this.status !== 'qr_pending' && !this.qrAbort) {
      this.wasPollingBeforeQr = this.pollAbort !== null
      this.prevStatusBeforeQr = this.status
    }
    // Cancel previous QR session and stop any active long-poll before re-authenticating
    this.stopLongPollInternal()
    const gen = ++this.qrGeneration
    if (this.qrAbort) {
      this.qrAbort.abort()
    }
    const abort = new AbortController()
    this.qrAbort = abort

    this.setStatus('qr_pending', '正在生成微信登录二维码…')
    this.setQrState({ status: 'loading', message: '正在向微信 iLink 获取登录二维码…' })

    try {
      const qr = await this.fetchAndRenderQr(abort.signal)
      if (this.disposed || gen !== this.qrGeneration || abort.signal.aborted) {
        return this.getQrState()
      }
      this.setQrState(qr)
      this.setStatus('qr_pending', '请使用手机微信扫码并确认登录')
      this.deps.onLog('info', '已生成微信登录二维码，等待手机扫码确认')

      // Background poll loop
      void this.runQrPollLoop(gen, qr.qrcode!, abort.signal)
      return this.getQrState()
    } catch (err) {
      if (this.disposed || gen !== this.qrGeneration || abort.signal.aborted) {
        return this.getQrState()
      }
      const msg = err instanceof Error ? err.message : String(err)
      this.setQrState({ status: 'error', message: `获取二维码失败：${msg}` })
      this.setStatus('error', `获取二维码失败：${msg}`)
      this.deps.onLog('error', `获取微信登录二维码失败: ${msg}`)
      return this.getQrState()
    }
  }

  private async fetchAndRenderQr(signal: AbortSignal): Promise<WeChatQrState> {
    const resp = await this.api.getBotQrCode({ abortSignal: signal })
    // quietZone 0 for standard (Code block padding provides quiet zone); quietZone 1 for dark mode invert
    const qrText = renderQrUnicodeHalfBlocks(resp.qrcode_img_content, { quietZone: 0, invert: false })
    const qrTextInverted = renderQrUnicodeHalfBlocks(resp.qrcode_img_content, { quietZone: 1, invert: true })
    const qrSvg = renderQrSvg(resp.qrcode_img_content, { quietZone: 4, moduleSize: 6 })

    let qrSvgPath: string | undefined
    if (this.deps.qrSvgPath !== null) {
      const targetSvg = this.deps.qrSvgPath ?? getDefaultQrSvgPath()
      try {
        await fs.mkdir(path.dirname(targetSvg), { recursive: true })
        await fs.writeFile(targetSvg, qrSvg, 'utf8')
        qrSvgPath = targetSvg
      } catch {
        // Non-fatal: panel still shows inline SVG QR
      }
    }

    return {
      status: 'wait',
      qrcode: resp.qrcode,
      qrcodeUrl: resp.qrcode_img_content,
      qrSvg,
      qrText,
      qrTextInverted,
      qrSvgPath,
      expiresAt: this.now() + QR_EXPIRE_TTL_MS,
      message: '请打开手机微信扫一扫并确认授权'
    }
  }

  private async runQrPollLoop(gen: number, initialQrCode: string, signal: AbortSignal): Promise<void> {
    let qrcode = initialQrCode
    let pollBaseUrl = DEFAULT_ILINK_BASE_URL
    let refreshCount = 0
    let errorAttempt = 0

    while (!this.disposed && gen === this.qrGeneration && !signal.aborted) {
      try {
        const res = await this.api.getQrCodeStatus(qrcode, {
          baseUrl: pollBaseUrl,
          timeoutMs: this.qrPollTimeoutMs,
          abortSignal: signal
        })
        if (this.disposed || gen !== this.qrGeneration || signal.aborted) return
        errorAttempt = 0

        if (res.status === 'wait') {
          continue
        }

        if (res.status === 'scaned') {
          this.setQrState({
            ...this.qrState,
            status: 'scaned',
            message: '已扫码，请在手机微信上点击「确认登录」'
          })
          this.setStatus('qr_pending', '已扫码，等待手机确认…')
          continue
        }

        if (res.status === 'scaned_but_redirect' || (res.status === 'binded_redirect' && res.redirect_host)) {
          if (res.redirect_host) {
            pollBaseUrl = res.redirect_host.startsWith('http')
              ? res.redirect_host
              : `https://${res.redirect_host}`
          }
          this.setQrState({
            ...this.qrState,
            status: 'scaned',
            message: '已扫码，正在切换接入节点等待确认…'
          })
          continue
        }

        if (res.status === 'expired') {
          if (refreshCount < MAX_QR_AUTO_REFRESHES) {
            refreshCount += 1
            this.deps.onLog('info', `微信登录二维码已过期，自动刷新（第 ${refreshCount}/${MAX_QR_AUTO_REFRESHES} 次）`)
            const refreshed = await this.fetchAndRenderQr(signal)
            if (this.disposed || gen !== this.qrGeneration || signal.aborted) return
            qrcode = refreshed.qrcode!
            pollBaseUrl = DEFAULT_ILINK_BASE_URL
            this.setQrState(refreshed)
            continue
          }
          this.setQrState({
            status: 'expired',
            message: '二维码已多次过期，请点击「生成微信登录二维码」重新开始'
          })
          const account = this.deps.getAccount()
          this.setStatus(account ? 'disconnected' : 'unconfigured', '登录二维码已过期')
          return
        }

        if (res.status === 'confirmed') {
          if (!res.bot_token || !res.ilink_user_id || !res.ilink_bot_id) {
            throw new Error('微信登录确认响应缺少 bot_token / ilink_user_id / ilink_bot_id')
          }
          const prevAccount = this.deps.getAccount()
          const account: WeChatAccountInfo = {
            ilinkBotId: res.ilink_bot_id,
            ilinkUserId: res.ilink_user_id,
            baseUrl: res.baseurl || DEFAULT_ILINK_BASE_URL,
            cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
            boundAt: this.now()
          }
          // Ensure any prior long-poll is fully stopped and stale session caches are cleared before switching credentials
          this.wasPollingBeforeQr = false
          this.prevStatusBeforeQr = 'unconfigured'
          this.stopLongPollInternal()
          this.seenMsgIds.clear()

          // Store bot_token exclusively in secrets:own (never in storage or logs)
          await this.deps.saveBotToken(res.bot_token)
          await this.deps.saveUpdatesBuf('')
          if (this.deps.clearContextToken) {
            await this.deps.clearContextToken()
          }
          await this.deps.saveAccount(account)

          this.setQrState({
            status: 'confirmed',
            message: `已绑定微信账号 (${account.ilinkUserId.slice(0, 8)}…)`
          })
          this.deps.onLog(
            'info',
            `${prevAccount ? '微信换绑扫码成功' : '微信扫码登录成功'}（botId=${account.ilinkBotId.slice(0, 8)}…，token 已加密存入系统钥匙串，已重置旧会话缓存）`
          )
          void this.startLongPoll()
          return
        }

        // Other unexpected status (e.g. need_verifycode / verify_code_blocked)
        this.setQrState({
          ...this.qrState,
          status: 'error',
          message: `扫码状态异常：${res.status}`
        })
        this.setStatus('error', `扫码状态异常：${res.status}`)
        return
      } catch (err) {
        if (this.disposed || gen !== this.qrGeneration || signal.aborted) return
        errorAttempt += 1
        const waitMs = computeWeChatBackoffMs(errorAttempt, this.randomFn)
        const reason = err instanceof Error ? err.message : String(err)
        this.deps.onLog('warn', `微信扫码状态轮询异常（${Math.round(waitMs / 1000)}s 后重试）: ${reason}`)
        await this.sleepFn(waitMs, signal)
      }
    }
  }

  async cancelQrLogin(options: { resumePrevious?: boolean } = {}): Promise<void> {
    this.qrGeneration += 1
    if (this.qrAbort) {
      this.qrAbort.abort()
      this.qrAbort = null
    }
    const account = this.deps.getAccount()
    const shouldResume =
      options.resumePrevious !== false && this.wasPollingBeforeQr && Boolean(account) && !this.disposed
    const prevStatus = this.prevStatusBeforeQr
    this.wasPollingBeforeQr = false
    this.prevStatusBeforeQr = 'unconfigured'

    this.setQrState({ status: 'idle' })

    if (shouldResume) {
      await this.startLongPoll()
      return
    }
    if (this.status === 'qr_pending' || this.status === 'error') {
      if (account && prevStatus === 'reauth_required') {
        this.setStatus('reauth_required', '微信登录会话已过期，请重新扫码')
      } else {
        this.setStatus(account ? 'disconnected' : 'unconfigured', account ? '已取消扫码' : '尚未扫码登录微信')
      }
    }
  }

  /**
   * Starts the singleton generation-guarded getupdates long-poll loop.
   */
  async startLongPoll(): Promise<void> {
    if (this.disposed) return

    const account = this.deps.getAccount()
    const token = await this.deps.getBotToken()
    if (!account || !token || !token.trim()) {
      this.setStatus('unconfigured', '尚未扫码登录微信')
      return
    }

    // Cancel any active QR login and abort any prior long-poll generation
    this.wasPollingBeforeQr = false
    this.prevStatusBeforeQr = 'unconfigured'
    if (this.qrAbort) {
      this.qrGeneration += 1
      this.qrAbort.abort()
      this.qrAbort = null
    }
    this.stopLongPollInternal()

    const gen = ++this.pollGeneration
    const abort = new AbortController()
    this.pollAbort = abort

    this.setStatus('connecting', '正在建立微信 iLink 长轮询…')
    this.deps.onLog('info', `启动微信 iLink 长轮询（节点：${account.baseUrl}）`)

    void this.runLongPollLoop(gen, account, token.trim(), abort.signal)
  }

  private async runLongPollLoop(
    gen: number,
    account: WeChatAccountInfo,
    token: string,
    signal: AbortSignal
  ): Promise<void> {
    let cursor = this.deps.getUpdatesBuf() || ''
    let nextTimeoutMs = this.longPollTimeoutMs
    let errorAttempt = 0
    let connectedOnce = false

    while (!this.disposed && gen === this.pollGeneration && !signal.aborted) {
      try {
        const resp = await this.api.getUpdates({
          baseUrl: account.baseUrl || DEFAULT_ILINK_BASE_URL,
          token,
          getUpdatesBuf: cursor,
          timeoutMs: nextTimeoutMs,
          abortSignal: signal
        })
        if (this.disposed || gen !== this.pollGeneration || signal.aborted) return

        if (typeof resp.longpolling_timeout_ms === 'number' && resp.longpolling_timeout_ms > 0) {
          nextTimeoutMs = resp.longpolling_timeout_ms
        }

        const isSessionExpired =
          resp.errcode === STALE_TOKEN_ERRCODE || resp.ret === STALE_TOKEN_ERRCODE
        if (isSessionExpired) {
          this.handleSessionExpired(`微信登录会话已过期 (errcode=${resp.errcode ?? resp.ret})，请重新扫码`)
          return
        }

        const isApiError =
          (resp.ret !== undefined && resp.ret !== 0) ||
          (resp.errcode !== undefined && resp.errcode !== 0)
        if (isApiError) {
          errorAttempt += 1
          const waitMs = computeWeChatBackoffMs(errorAttempt, this.randomFn)
          const errDetail = `getupdates 错误 ret=${resp.ret ?? 0} errcode=${resp.errcode ?? 0} ${resp.errmsg ?? ''}`.trim()
          this.setStatus('reconnecting', `微信长轮询异常，${Math.round(waitMs / 1000)}s 后重试`)
          this.deps.onLog('warn', `${errDetail}（${Math.round(waitMs / 1000)}s 后重试）`)
          await this.sleepFn(waitMs, signal)
          continue
        }

        // Healthy response
        errorAttempt = 0
        if (!connectedOnce || this.status !== 'connected') {
          connectedOnce = true
          this.setStatus('connected', `已连接（${account.ilinkUserId.slice(0, 8)}…）`)
        }

        if (typeof resp.get_updates_buf === 'string' && resp.get_updates_buf.length > 0 && resp.get_updates_buf !== cursor) {
          cursor = resp.get_updates_buf
          await this.deps.saveUpdatesBuf(cursor)
        }

        const msgs = resp.msgs ?? []
        for (const msg of msgs) {
          if (this.disposed || gen !== this.pollGeneration || signal.aborted) return
          if (this.isDuplicateMessage(msg.message_id)) {
            continue
          }
          try {
            await this.deps.onMessage(msg)
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            this.deps.onLog('error', `处理微信消息失败: ${reason}`)
          }
        }
      } catch (err) {
        if (this.disposed || gen !== this.pollGeneration || signal.aborted) return

        if (err instanceof WeChatHttpError && err.status === 401) {
          this.handleSessionExpired('微信授权已失效 (HTTP 401)，请重新扫码登录')
          return
        }

        errorAttempt += 1
        const waitMs = computeWeChatBackoffMs(errorAttempt, this.randomFn)
        const reason = err instanceof Error ? err.message : String(err)
        this.setStatus('reconnecting', `网络中断，${Math.round(waitMs / 1000)}s 后自动重连`)
        this.deps.onLog('warn', `微信长轮询网络错误（${Math.round(waitMs / 1000)}s 后重试）: ${reason}`)
        await this.sleepFn(waitMs, signal)
      }
    }
  }

  private handleSessionExpired(reason: string): void {
    this.stopLongPollInternal()
    this.setStatus('reauth_required', reason)
    this.deps.onLog('error', reason)
    this.deps.onSessionExpired?.(reason)
  }

  private stopLongPollInternal(): void {
    this.pollGeneration += 1
    if (this.pollAbort) {
      this.pollAbort.abort()
      this.pollAbort = null
    }
  }

  stop(): void {
    this.stopLongPollInternal()
    if (this.qrAbort) {
      this.qrGeneration += 1
      this.qrAbort.abort()
      this.qrAbort = null
    }
    const account = this.deps.getAccount()
    this.setStatus(account ? 'disconnected' : 'unconfigured', account ? '已手动断开微信长轮询' : '尚未扫码登录微信')
  }

  async logout(): Promise<void> {
    this.wasPollingBeforeQr = false
    this.prevStatusBeforeQr = 'unconfigured'
    this.stopLongPollInternal()
    this.qrGeneration += 1
    if (this.qrAbort) {
      this.qrAbort.abort()
      this.qrAbort = null
    }
    await this.deps.clearBotToken()
    await this.deps.saveUpdatesBuf('')
    if (this.deps.clearContextToken) {
      await this.deps.clearContextToken()
    }
    await this.deps.saveAccount(null)
    this.seenMsgIds.clear()
    this.setQrState({ status: 'idle' })
    this.setStatus('unconfigured', '已退出微信登录并清除钥匙串 Token')
    this.deps.onLog('info', '已退出微信登录并清除钥匙串中的 bot_token')
  }

  dispose(): void {
    this.disposed = true
    this.stopLongPollInternal()
    this.qrGeneration += 1
    if (this.qrAbort) {
      this.qrAbort.abort()
      this.qrAbort = null
    }
  }
}
