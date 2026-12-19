import type { ConnectionStatus, GatewayResumeState, InboundAttachment, InboundQQMessage } from '../../types'

export const QQ_AUTH_URL = 'https://bots.qq.com/app/getAppAccessToken'
export const QQ_API_BASE_PROD = 'https://api.sgroup.qq.com'
export const QQ_API_BASE_SANDBOX = 'https://sandbox.api.sgroup.qq.com'

/** Official QQ Bot Intent: GROUP_AND_C2C_EVENT (1 << 25 = 33554432). Only C2C + GROUP_AT. */
export const INTENT_GROUP_AND_C2C = 1 << 25

export const OP_DISPATCH = 0
export const OP_HEARTBEAT = 1
export const OP_IDENTIFY = 2
export const OP_RESUME = 6
export const OP_RECONNECT = 7
export const OP_INVALID_SESSION = 9
export const OP_HELLO = 10
export const OP_HEARTBEAT_ACK = 11

/**
 * QQ Bot WebSocket close codes that cannot be resumed and require clearing session_id
 * and performing a fresh Identify handshake.
 * - 4004: Authentication failed
 * - 4006 / 4007: Invalid seq / session
 * - 4009: Session timed out
 * - 4010-4014: Invalid shard / intents / API version
 * - 4900-4913: QQ gateway internal / session kicked / invalid resume state (e.g. 4902)
 */
export const NON_RESUMABLE_CLOSE_CODES = new Set<number>([
  4004, 4006, 4007, 4009, 4010, 4011, 4012, 4013, 4014
])

export function isNonResumableCloseCode(code?: number): boolean {
  if (typeof code !== 'number') return false
  if (NON_RESUMABLE_CLOSE_CODES.has(code)) return true
  return code >= 4900 && code <= 4913
}

export function formatOpenApiError(endpoint: string, status: number, rawBody: string): string {
  const sanitized = rawBody
    .replace(/\b(QQBot|Bearer)\s+[A-Za-z0-9._-]+/gi, '$1 [REDACTED]')
    .replace(/"(access_token|clientSecret|appSecret|token)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
    .trim()

  if (sanitized) {
    try {
      const parsed = JSON.parse(sanitized) as {
        code?: number | string
        err_code?: number | string
        message?: string
        err_msg?: string
        trace_id?: string
      }
      const code = parsed.code ?? parsed.err_code
      const message = parsed.message ?? parsed.err_msg
      const parts: string[] = []
      if (code !== undefined) parts.push(`code=${code}`)
      if (message) parts.push(`message=${message}`)
      if (parsed.trace_id) parts.push(`trace_id=${parsed.trace_id}`)
      if (parts.length > 0) {
        return `${endpoint} 失败: HTTP ${status} (${parts.join(', ')})`
      }
    } catch {
      // Fall through to truncated plain text
    }
    const snippet = sanitized.length > 200 ? `${sanitized.slice(0, 200)}…` : sanitized
    return `${endpoint} 失败: HTTP ${status} (${snippet})`
  }
  return `${endpoint} 失败: HTTP ${status}`
}

export interface WebSocketLike {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (ev: { code?: number; reason?: string }) => void): void
  addEventListener(type: 'error', listener: (ev: unknown) => void): void
}

export type WebSocketFactory = (url: string) => WebSocketLike

export interface QQGatewayCredentials {
  appId: string
  appSecret: string
  sandbox?: boolean
}

export interface QQGatewayOptions {
  getCredentials: () => Promise<QQGatewayCredentials | null>
  getResumeState: () => Promise<GatewayResumeState>
  saveResumeState: (state: GatewayResumeState) => Promise<void>
  onMessage: (msg: InboundQQMessage) => void | Promise<void>
  onStatusChange?: (status: ConnectionStatus, detail?: string) => void
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void
  fetchFn?: typeof globalThis.fetch
  wsFactory?: WebSocketFactory
  authUrl?: string
  now?: () => number
  random?: () => number
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  maxResumeFailures?: number
  stabilityResetMs?: number
}

interface TokenCache {
  token: string
  expiresAt: number
}

interface GatewayPayload {
  op: number
  d?: Record<string, unknown>
  s?: number | null
  t?: string | null
}

const MAX_DEDUP_IDS = 1000

export function stripGroupMention(content: string): string {
  return content.replace(/^\s*(?:<@!?\w+>\s*)+/, '').trim()
}

function extractAttachmentsFromObject(
  node: unknown,
  seenUrls: Set<string>,
  out: InboundAttachment[],
  depth = 0
): void {
  if (depth > 5 || !node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) {
      extractAttachmentsFromObject(item, seenUrls, out, depth + 1)
    }
    return
  }

  const obj = node as Record<string, unknown>
  const rawUrl =
    (typeof obj.url === 'string' && obj.url.trim()) ||
    (typeof obj.file_url === 'string' && obj.file_url.trim()) ||
    (typeof obj.download_url === 'string' && obj.download_url.trim()) ||
    (typeof obj.image_url === 'string' && obj.image_url.trim()) ||
    ''

  if (rawUrl && !seenUrls.has(rawUrl)) {
    seenUrls.add(rawUrl)
    const filename =
      (typeof obj.filename === 'string' && obj.filename) ||
      (typeof obj.file_name === 'string' && obj.file_name) ||
      (typeof obj.name === 'string' && obj.name) ||
      undefined
    const contentType =
      (typeof obj.content_type === 'string' && obj.content_type) ||
      (typeof obj.mime_type === 'string' && obj.mime_type) ||
      undefined
    const size =
      typeof obj.size === 'number'
        ? obj.size
        : typeof obj.file_size === 'number'
          ? obj.file_size
          : undefined
    out.push({
      url: rawUrl,
      filename,
      contentType,
      size,
      width: typeof obj.width === 'number' ? obj.width : undefined,
      height: typeof obj.height === 'number' ? obj.height : undefined
    })
  }

  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      extractAttachmentsFromObject(val, seenUrls, out, depth + 1)
    }
  }
}

export function summarizeMsgElements(msgElements: unknown): string | null {
  if (!Array.isArray(msgElements) || msgElements.length === 0) return null

  const summarizeNode = (node: unknown, depth = 0): unknown => {
    if (depth > 3 || node === null || node === undefined) return undefined
    if (Array.isArray(node)) {
      return node.slice(0, 6).map((item) => summarizeNode(item, depth + 1))
    }
    if (typeof node !== 'object') {
      return typeof node
    }
    const obj = node as Record<string, unknown>
    const keys = Object.keys(obj)
    const summary: Record<string, unknown> = { keys }
    if (typeof obj.type === 'string' || typeof obj.type === 'number') {
      summary.type = obj.type
    } else if (typeof obj.element_type === 'string' || typeof obj.element_type === 'number') {
      summary.element_type = obj.element_type
    }
    summary.hasUrl = Boolean(
      typeof obj.url === 'string' ||
        typeof obj.file_url === 'string' ||
        typeof obj.download_url === 'string' ||
        typeof obj.image_url === 'string'
    )
    summary.hasFilename = Boolean(
      typeof obj.filename === 'string' || typeof obj.file_name === 'string' || typeof obj.name === 'string'
    )
    if (depth < 2) {
      const nested: Record<string, unknown> = {}
      for (const k of keys) {
        const v = obj[k]
        if (v && typeof v === 'object') {
          nested[k] = summarizeNode(v, depth + 1)
        }
      }
      if (Object.keys(nested).length > 0) {
        summary.nested = nested
      }
    }
    return summary
  }

  return JSON.stringify(msgElements.slice(0, 8).map((el) => summarizeNode(el, 0)))
}

export function parseInboundAttachments(data: Record<string, unknown>): InboundAttachment[] {
  const result: InboundAttachment[] = []
  const seenUrls = new Set<string>()

  if (Array.isArray(data.attachments)) {
    extractAttachmentsFromObject(data.attachments, seenUrls, result, 0)
  }
  if (Array.isArray(data.msg_elements)) {
    extractAttachmentsFromObject(data.msg_elements, seenUrls, result, 0)
  }

  return result
}

export function parseMessageReferences(data: Record<string, unknown>): {
  msgIdx?: string
  refMsgId?: string
  refMsgIdx?: string
} {
  let msgIdx: string | undefined
  let refMsgId: string | undefined
  let refMsgIdx: string | undefined

  const refObj = data.message_reference
  if (refObj && typeof refObj === 'object') {
    const mid = (refObj as Record<string, unknown>).message_id
    if (typeof mid === 'string' && mid.trim()) {
      refMsgId = mid.trim()
    }
  }

  const scene = data.message_scene
  if (scene && typeof scene === 'object') {
    const ext = (scene as Record<string, unknown>).ext
    if (Array.isArray(ext)) {
      for (const entry of ext) {
        if (typeof entry !== 'string') continue
        if (entry.startsWith('ref_msg_idx=')) {
          refMsgIdx = entry.slice('ref_msg_idx='.length).trim() || undefined
        } else if (entry.startsWith('msg_idx=')) {
          msgIdx = entry.slice('msg_idx='.length).trim() || undefined
        }
      }
    }
  }

  return { msgIdx, refMsgId, refMsgIdx }
}

export class QQGatewayClient {
  private readonly opts: QQGatewayOptions
  private readonly fetchFn: typeof globalThis.fetch
  private readonly wsFactory: WebSocketFactory
  private readonly authUrl: string
  private readonly now: () => number
  private readonly random: () => number
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly maxResumeFailures: number
  private readonly stabilityResetMs: number

  private tokenCache: TokenCache | null = null
  private tokenInFlight: Promise<string> | null = null
  private ws: WebSocketLike | null = null
  private status: ConnectionStatus = 'disconnected'
  private stopped = true
  private generation = 0
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private stabilityTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatAcked = true
  private reconnectAttempt = 0
  private consecutiveResumeFailures = 0
  private lastHandshakeMode: 'identify' | 'resume' | null = null
  private lastReadyAt = 0
  private sessionId: string | undefined
  private seq: number | undefined
  private seenMsgIds: string[] = []
  private seenMsgSet = new Set<string>()
  private currentSandbox = false

  constructor(opts: QQGatewayOptions) {
    this.opts = opts
    this.fetchFn = opts.fetchFn ?? globalThis.fetch
    this.wsFactory = opts.wsFactory ?? ((url) => new globalThis.WebSocket(url) as unknown as WebSocketLike)
    this.authUrl = opts.authUrl ?? QQ_AUTH_URL
    this.now = opts.now ?? (() => Date.now())
    this.random = opts.random ?? (() => Math.random())
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 2000
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 60_000
    this.maxResumeFailures = opts.maxResumeFailures ?? 2
    this.stabilityResetMs = opts.stabilityResetMs ?? 15_000
  }

  getStatus(): ConnectionStatus {
    return this.status
  }

  getApiBase(): string {
    return this.currentSandbox ? QQ_API_BASE_SANDBOX : QQ_API_BASE_PROD
  }

  computeReconnectDelayMs(attempt: number): number {
    const exp = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, Math.min(attempt, 6)))
    // ±25% jitter, clamped to [min(500, base), reconnectMaxMs]
    const jitterFactor = 0.75 + this.random() * 0.5
    return Math.min(this.reconnectMaxMs, Math.max(10, Math.round(exp * jitterFactor)))
  }

  private setStatus(status: ConnectionStatus, detail?: string): void {
    this.status = status
    this.opts.onStatusChange?.(status, detail)
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    this.opts.onLog?.(level, message)
  }

  invalidateToken(): void {
    this.tokenCache = null
    this.tokenInFlight = null
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.tokenCache && this.now() < this.tokenCache.expiresAt - 120_000) {
      return this.tokenCache.token
    }

    if (!forceRefresh && this.tokenInFlight) {
      return this.tokenInFlight
    }

    const req = (async () => {
      const creds = await this.opts.getCredentials()
      if (!creds || !creds.appId.trim() || !creds.appSecret.trim()) {
        throw new Error('QQ AppID 或 AppSecret 未配置')
      }
      this.currentSandbox = Boolean(creds.sandbox)

      const resp = await this.fetchFn(this.authUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: creds.appId.trim(),
          clientSecret: creds.appSecret.trim()
        })
      })

      const rawText = await resp.text().catch(() => '')
      if (!resp.ok) {
        throw new Error(formatOpenApiError('POST /app/getAppAccessToken', resp.status, rawText))
      }

      let data: { access_token?: string; expires_in?: number | string } = {}
      try {
        data = JSON.parse(rawText) as { access_token?: string; expires_in?: number | string }
      } catch {
        throw new Error('getAppAccessToken 返回了非 JSON 响应')
      }

      if (!data.access_token) {
        throw new Error(formatOpenApiError('POST /app/getAppAccessToken', resp.status, rawText))
      }

      const expiresInSec = Number(data.expires_in) || 7200
      this.tokenCache = {
        token: data.access_token,
        expiresAt: this.now() + expiresInSec * 1000
      }
      return this.tokenCache.token
    })()

    this.tokenInFlight = req
    try {
      return await req
    } finally {
      if (this.tokenInFlight === req) {
        this.tokenInFlight = null
      }
    }
  }

  async fetchGatewayUrl(): Promise<string> {
    const token = await this.getAccessToken()
    const base = this.getApiBase()
    const resp = await this.fetchFn(`${base}/gateway`, {
      method: 'GET',
      headers: { Authorization: `QQBot ${token}` }
    })

    const rawText = await resp.text().catch(() => '')
    if (!resp.ok) {
      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        this.invalidateToken()
      }
      throw new Error(formatOpenApiError('GET /gateway', resp.status, rawText))
    }

    let data: { url?: string } = {}
    try {
      data = JSON.parse(rawText) as { url?: string }
    } catch {
      throw new Error('GET /gateway 返回了非 JSON 响应')
    }

    if (!data.url) {
      throw new Error(formatOpenApiError('GET /gateway', resp.status, rawText))
    }
    return data.url
  }

  async start(options: { freshSession?: boolean } = {}): Promise<void> {
    // Thoroughly tear down any previous socket, timers, and in-flight connects first
    this.disposeSocketAndTimers()
    const gen = ++this.generation
    this.stopped = false
    this.reconnectAttempt = 0
    this.consecutiveResumeFailures = 0

    const creds = await this.opts.getCredentials()
    if (gen !== this.generation || this.stopped) return

    if (!creds || !creds.appId.trim() || !creds.appSecret.trim()) {
      this.stopped = true
      this.setStatus('unconfigured', '请先在面板填写 AppID 与 AppSecret')
      return
    }
    this.currentSandbox = Boolean(creds.sandbox)

    if (options.freshSession) {
      this.sessionId = undefined
      this.seq = undefined
      await this.opts.saveResumeState({})
      if (gen !== this.generation || this.stopped) return
    } else {
      const saved = await this.opts.getResumeState()
      if (gen !== this.generation || this.stopped) return
      this.sessionId = saved.sessionId
      this.seq = saved.seq
    }

    await this.connectOnce(gen)
  }

  stop(): void {
    this.stopped = true
    this.generation += 1
    this.disposeSocketAndTimers()
    this.setStatus('disconnected', '已手动断开')
  }

  dispose(): void {
    this.stopped = true
    this.generation += 1
    this.disposeSocketAndTimers()
    this.invalidateToken()
  }

  private disposeSocketAndTimers(): void {
    this.clearTimers()
    const oldWs = this.ws
    this.ws = null
    if (oldWs) {
      try {
        oldWs.close(1000, 'client-dispose')
      } catch {
        // ignore
      }
    }
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer)
      this.stabilityTimer = null
    }
  }

  private async connectOnce(gen: number): Promise<void> {
    if (gen !== this.generation || this.stopped) return
    this.disposeSocketAndTimers()
    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting')

    try {
      const url = await this.fetchGatewayUrl()
      if (gen !== this.generation || this.stopped) return

      const ws = this.wsFactory(url)
      this.ws = ws
      this.heartbeatAcked = true
      this.lastHandshakeMode = null
      this.lastReadyAt = 0

      ws.addEventListener('open', () => {
        if (gen !== this.generation || this.ws !== ws || this.stopped) {
          try {
            ws.close(1000, 'stale-socket')
          } catch {
            // ignore
          }
          return
        }
        this.log('info', 'QQ WebSocket 已打开，等待 Hello')
      })

      ws.addEventListener('message', (ev) => {
        if (gen !== this.generation || this.ws !== ws || this.stopped) return
        const raw = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '')
        void this.handleRawFrame(gen, ws, raw)
      })

      ws.addEventListener('close', (ev) => {
        // Ignore close events from disposed/superseded sockets!
        if (gen !== this.generation || this.ws !== ws) return
        this.clearTimers()
        this.ws = null

        const code = ev.code
        const reason = ev.reason ? `, reason=${ev.reason}` : ''
        this.log('warn', `QQ WebSocket 关闭 (code=${code ?? 'unknown'}${reason})`)

        if (this.stopped) return

        void this.handleSocketClosed(gen, code)
      })

      ws.addEventListener('error', () => {
        if (gen !== this.generation || this.ws !== ws || this.stopped) return
        this.log('error', 'QQ WebSocket 发生错误事件')
      })
    } catch (err) {
      if (gen !== this.generation || this.stopped) return
      const msg = err instanceof Error ? err.message : String(err)
      this.log('error', `QQ 网关连接失败: ${msg}`)
      this.setStatus('error', msg)
      this.scheduleReconnect(gen)
    }
  }

  private async handleSocketClosed(gen: number, code?: number): Promise<void> {
    if (gen !== this.generation || this.stopped) return

    if (isNonResumableCloseCode(code)) {
      this.sessionId = undefined
      this.seq = undefined
      this.consecutiveResumeFailures = 0
      if (code === 4004) {
        this.invalidateToken()
      }
      await this.opts.saveResumeState({})
      if (gen !== this.generation || this.stopped) return
      this.log('warn', `关闭码 ${code} 不可 Resume，已清空会话，重连将重新 Identify`)
    } else if (this.lastHandshakeMode === 'resume') {
      const stayedHealthy = this.lastReadyAt > 0 && this.now() - this.lastReadyAt >= this.stabilityResetMs
      if (!stayedHealthy) {
        this.consecutiveResumeFailures += 1
        if (this.consecutiveResumeFailures >= this.maxResumeFailures) {
          this.sessionId = undefined
          this.seq = undefined
          this.consecutiveResumeFailures = 0
          await this.opts.saveResumeState({})
          if (gen !== this.generation || this.stopped) return
          this.log('warn', `Resume 连续失败 ${this.maxResumeFailures} 次，已清空会话回退至 Identify`)
        }
      }
    }

    this.scheduleReconnect(gen)
  }

  private scheduleReconnect(gen: number): void {
    if (gen !== this.generation || this.stopped) return
    if (this.reconnectTimer) return
    const delay = this.computeReconnectDelayMs(this.reconnectAttempt)
    this.reconnectAttempt += 1
    this.setStatus('reconnecting', `${(delay / 1000).toFixed(1)}s 后重连`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (gen !== this.generation || this.stopped) return
      void this.connectOnce(gen)
    }, delay)
  }

  private sendFrame(gen: number, ws: WebSocketLike, payload: Record<string, unknown>): void {
    if (gen !== this.generation || this.ws !== ws || this.stopped) return
    ws.send(JSON.stringify(payload))
  }

  private startHeartbeat(gen: number, ws: WebSocketLike, intervalMs: number): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
    }
    this.heartbeatAcked = true
    this.heartbeatTimer = setInterval(() => {
      if (gen !== this.generation || this.ws !== ws || this.stopped) {
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer)
          this.heartbeatTimer = null
        }
        return
      }
      if (!this.heartbeatAcked) {
        this.log('warn', 'QQ 心跳超时未收到 ACK，主动重连')
        try {
          ws.close(4000, 'heartbeat-timeout')
        } catch {
          // ignore
        }
        return
      }
      this.heartbeatAcked = false
      this.sendFrame(gen, ws, { op: OP_HEARTBEAT, d: this.seq ?? null })
    }, intervalMs)
  }

  private scheduleStabilityReset(gen: number, ws: WebSocketLike): void {
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer)
    }
    this.stabilityTimer = setTimeout(() => {
      this.stabilityTimer = null
      if (gen !== this.generation || this.ws !== ws || this.stopped) return
      this.reconnectAttempt = 0
      this.consecutiveResumeFailures = 0
    }, this.stabilityResetMs)
  }

  private async handleRawFrame(gen: number, ws: WebSocketLike, raw: string): Promise<void> {
    if (gen !== this.generation || this.ws !== ws || this.stopped) return

    let frame: GatewayPayload
    try {
      frame = JSON.parse(raw) as GatewayPayload
    } catch {
      this.log('warn', '收到无法解析的 QQ 网关消息')
      return
    }

    if (typeof frame.s === 'number') {
      this.seq = frame.s
      void this.opts.saveResumeState({ sessionId: this.sessionId, seq: this.seq })
    }

    switch (frame.op) {
      case OP_HELLO: {
        const interval =
          typeof frame.d?.heartbeat_interval === 'number' && frame.d.heartbeat_interval > 0
            ? frame.d.heartbeat_interval
            : 30_000
        this.startHeartbeat(gen, ws, interval)
        await this.sendAuthHandshake(gen, ws)
        break
      }
      case OP_HEARTBEAT_ACK: {
        this.heartbeatAcked = true
        break
      }
      case OP_RECONNECT: {
        this.log('info', '收到 QQ 服务端 Reconnect 指令，准备 Resume 重连')
        try {
          ws.close(4001, 'server-reconnect')
        } catch {
          // ignore
        }
        break
      }
      case OP_INVALID_SESSION: {
        this.log('warn', '收到 QQ Invalid Session，清空 session_id 并重新 Identify')
        this.sessionId = undefined
        this.seq = undefined
        this.consecutiveResumeFailures = 0
        await this.opts.saveResumeState({})
        if (gen !== this.generation || this.ws !== ws) return
        try {
          ws.close(4009, 'invalid-session')
        } catch {
          // ignore
        }
        break
      }
      case OP_DISPATCH: {
        await this.handleDispatch(gen, ws, frame.t ?? '', frame.d ?? {})
        break
      }
      default:
        break
    }
  }

  private async sendAuthHandshake(gen: number, ws: WebSocketLike): Promise<void> {
    try {
      const token = await this.getAccessToken()
      if (gen !== this.generation || this.ws !== ws || this.stopped) return

      if (this.sessionId && typeof this.seq === 'number') {
        this.lastHandshakeMode = 'resume'
        this.log('info', `发送 Resume (seq=${this.seq})`)
        this.sendFrame(gen, ws, {
          op: OP_RESUME,
          d: {
            token: `QQBot ${token}`,
            session_id: this.sessionId,
            seq: this.seq
          }
        })
      } else {
        this.lastHandshakeMode = 'identify'
        this.log('info', `发送 Identify (intents=${INTENT_GROUP_AND_C2C})`)
        this.sendFrame(gen, ws, {
          op: OP_IDENTIFY,
          d: {
            token: `QQBot ${token}`,
            intents: INTENT_GROUP_AND_C2C,
            shard: [0, 1],
            properties: {
              $os: 'darwin',
              $browser: 'orca-wx-qq-bridge',
              $device: 'orca-wx-qq-bridge'
            }
          }
        })
      }
    } catch (err) {
      if (gen !== this.generation || this.ws !== ws || this.stopped) return
      const msg = err instanceof Error ? err.message : String(err)
      this.log('error', `发送鉴权握手失败: ${msg}`)
      this.setStatus('error', msg)
    }
  }

  private recordMsgId(msgId: string): boolean {
    if (this.seenMsgSet.has(msgId)) {
      return false
    }
    this.seenMsgSet.add(msgId)
    this.seenMsgIds.push(msgId)
    if (this.seenMsgIds.length > MAX_DEDUP_IDS) {
      const oldest = this.seenMsgIds.shift()
      if (oldest) this.seenMsgSet.delete(oldest)
    }
    return true
  }

  private async handleDispatch(
    gen: number,
    ws: WebSocketLike,
    eventType: string,
    data: Record<string, unknown>
  ): Promise<void> {
    if (gen !== this.generation || this.ws !== ws || this.stopped) return

    if (eventType === 'READY') {
      if (typeof data.session_id === 'string') {
        this.sessionId = data.session_id
        await this.opts.saveResumeState({ sessionId: this.sessionId, seq: this.seq })
      }
      if (gen !== this.generation || this.ws !== ws || this.stopped) return
      this.lastReadyAt = this.now()
      this.scheduleStabilityReset(gen, ws)
      this.setStatus('connected', '已连接 QQ 网关')
      this.log('info', 'QQ 网关 READY，连接就绪')
      return
    }

    if (eventType === 'RESUMED') {
      this.lastReadyAt = this.now()
      this.scheduleStabilityReset(gen, ws)
      this.setStatus('connected', '已恢复 QQ 网关会话')
      this.log('info', 'QQ 网关 RESUMED，会话恢复成功')
      return
    }

    if (eventType === 'C2C_MESSAGE_CREATE') {
      const msgId = typeof data.id === 'string' ? data.id : ''
      if (!msgId || !this.recordMsgId(msgId)) {
        return
      }
      const author = (data.author ?? {}) as Record<string, unknown>
      const openid =
        (typeof author.user_openid === 'string' && author.user_openid) ||
        (typeof author.id === 'string' && author.id) ||
        ''
      if (!openid) return

      const content = typeof data.content === 'string' ? data.content.trim() : ''
      const ts = typeof data.timestamp === 'string' ? Date.parse(data.timestamp) || this.now() : this.now()
      const attachments = parseInboundAttachments(data)
      const refs = parseMessageReferences(data)
      const elementsSummary = summarizeMsgElements(data.msg_elements)

      if (attachments.length > 0 || refs.refMsgId || refs.refMsgIdx || elementsSummary) {
        this.log(
          'info',
          `[QQ-EVENT] C2C keys=${Object.keys(data).join(',')} attachments=${attachments.map((a) => `${a.filename || 'unnamed'}(${a.contentType || '?'},${a.size ?? '?'})`).join(';')} ref=${refs.refMsgId || refs.refMsgIdx || 'none'}${elementsSummary ? ` msg_elements=${elementsSummary}` : ''}`
        )
      }

      await this.opts.onMessage({
        kind: 'c2c',
        isAt: true,
        msgId,
        ...refs,
        authorOpenid: openid,
        content,
        timestamp: ts,
        attachments: attachments.length > 0 ? attachments : undefined
      })
      return
    }

    if (eventType === 'GROUP_AT_MESSAGE_CREATE' || eventType === 'GROUP_MESSAGE_CREATE') {
      const msgId = typeof data.id === 'string' ? data.id : ''
      if (!msgId || !this.recordMsgId(msgId)) {
        return
      }
      const author = (data.author ?? {}) as Record<string, unknown>
      const memberOpenid =
        (typeof author.member_openid === 'string' && author.member_openid) ||
        (typeof author.id === 'string' && author.id) ||
        ''
      const groupOpenid = typeof data.group_openid === 'string' ? data.group_openid : ''
      if (!memberOpenid || !groupOpenid) return

      const isAt = eventType === 'GROUP_AT_MESSAGE_CREATE'
      const rawContent = typeof data.content === 'string' ? data.content : ''
      const content = isAt ? stripGroupMention(rawContent) : rawContent.trim()
      const ts = typeof data.timestamp === 'string' ? Date.parse(data.timestamp) || this.now() : this.now()
      const attachments = parseInboundAttachments(data)
      const refs = parseMessageReferences(data)
      const elementsSummary = summarizeMsgElements(data.msg_elements)

      if (attachments.length > 0 || refs.refMsgId || refs.refMsgIdx || elementsSummary) {
        this.log(
          'info',
          `[QQ-EVENT] ${eventType} keys=${Object.keys(data).join(',')} attachments=${attachments.map((a) => `${a.filename || 'unnamed'}(${a.contentType || '?'},${a.size ?? '?'})`).join(';')} ref=${refs.refMsgId || refs.refMsgIdx || 'none'}${elementsSummary ? ` msg_elements=${elementsSummary}` : ''}`
        )
      }

      await this.opts.onMessage({
        kind: 'group',
        isAt,
        msgId,
        ...refs,
        authorOpenid: memberOpenid,
        groupOpenid,
        content,
        timestamp: ts,
        attachments: attachments.length > 0 ? attachments : undefined
      })
    }
  }
}
