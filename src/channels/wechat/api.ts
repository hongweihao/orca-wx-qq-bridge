import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  aesEcbPaddedSize,
  buildCdnDownloadUrl,
  buildCdnUploadUrl,
  decryptAesEcb,
  encryptAesEcb,
  parseAesKey,
  parseWeixinApiJson
} from './crypto'

export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_ILINK_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const DEFAULT_ILINK_BOT_TYPE = '3'
export const DEFAULT_ILINK_APP_ID = 'bot'
export const DEFAULT_CHANNEL_VERSION = '0.2.0'
export const DEFAULT_BOT_AGENT = 'OrcaIMBridge/0.2.0'

export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
export const DEFAULT_API_TIMEOUT_MS = 15_000
export const STALE_TOKEN_ERRCODE = -14

export const UploadMediaType = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4
} as const

export const MessageType = {
  NONE: 0,
  USER: 1,
  BOT: 2
} as const

export const MessageItemType = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5
} as const

export const MessageState = {
  NEW: 0,
  GENERATING: 1,
  FINISH: 2
} as const

export interface CDNMedia {
  encrypt_query_param?: string
  aes_key?: string
  encrypt_type?: number
  full_url?: string
}

export interface WeixinMessageItem {
  type?: number
  create_time_ms?: number
  msg_id?: string
  text_item?: { text?: string }
  image_item?: {
    media?: CDNMedia
    thumb_media?: CDNMedia
    aeskey?: string
    url?: string
    mid_size?: number
    hd_size?: number
  }
  voice_item?: {
    media?: CDNMedia
    encode_type?: number
    playtime?: number
    text?: string
  }
  file_item?: {
    media?: CDNMedia
    file_name?: string
    md5?: string
    len?: string
  }
  video_item?: {
    media?: CDNMedia
    video_size?: number
    play_length?: number
    video_md5?: string
  }
}

export interface WeixinMessage {
  seq?: number
  message_id?: string
  from_user_id?: string
  to_user_id?: string
  client_id?: string
  create_time_ms?: number
  session_id?: string
  group_id?: string
  message_type?: number
  message_state?: number
  item_list?: WeixinMessageItem[]
  context_token?: string
}

export interface QRCodeResponse {
  qrcode: string
  qrcode_img_content: string
  ret?: number
  errmsg?: string
}

export interface QRStatusResponse {
  status:
    | 'wait'
    | 'scaned'
    | 'confirmed'
    | 'expired'
    | 'scaned_but_redirect'
    | 'need_verifycode'
    | 'verify_code_blocked'
    | 'binded_redirect'
  bot_token?: string
  ilink_bot_id?: string
  ilink_user_id?: string
  baseurl?: string
  redirect_host?: string
}

export interface GetUpdatesResp {
  ret?: number
  errcode?: number
  errmsg?: string
  msgs?: WeixinMessage[]
  get_updates_buf?: string
  longpolling_timeout_ms?: number
}

export interface SendMessageResp {
  message_id?: string
  ret?: number
  errcode?: number
  errmsg?: string
}

export interface GetUploadUrlResp {
  upload_param?: string
  thumb_upload_param?: string
  upload_full_url?: string
  ret?: number
  errcode?: number
  errmsg?: string
}

export class WeChatHttpError extends Error {
  readonly status: number
  readonly body: string

  constructor(label: string, status: number, body: string) {
    super(`${label} HTTP ${status}: ${body.slice(0, 200)}`)
    this.name = 'WeChatHttpError'
    this.status = status
    this.body = body
  }
}

export function buildClientVersion(version: string): number {
  const parts = version.split('.').map((p) => Number.parseInt(p, 10) || 0)
  return ((parts[0] & 0xff) << 16) | ((parts[1] & 0xff) << 8) | (parts[2] & 0xff)
}

export function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf8').toString('base64')
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`
}

function combineAbortSignals(internal?: AbortController, external?: AbortSignal): {
  signal?: AbortSignal
  cleanup: () => void
} {
  if (!external) return { signal: internal?.signal, cleanup: () => {} }
  if (!internal) return { signal: external, cleanup: () => {} }
  if (external.aborted) {
    internal.abort()
    return { signal: internal.signal, cleanup: () => {} }
  }
  const onAbort = () => internal.abort()
  external.addEventListener('abort', onAbort, { once: true })
  return {
    signal: internal.signal,
    cleanup: () => external.removeEventListener('abort', onAbort)
  }
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm'])

export function inferWeChatMediaType(filename: string): (typeof UploadMediaType)[keyof typeof UploadMediaType] {
  const ext = path.extname(filename).toLowerCase()
  if (IMAGE_EXTS.has(ext)) return UploadMediaType.IMAGE
  if (VIDEO_EXTS.has(ext)) return UploadMediaType.VIDEO
  return UploadMediaType.FILE
}

export interface WeChatILinkApiOptions {
  fetchFn?: typeof globalThis.fetch
  channelVersion?: string
  botAgent?: string
  ilinkAppId?: string
}

export class WeChatILinkApi {
  private readonly fetchFn: typeof globalThis.fetch
  private readonly channelVersion: string
  private readonly botAgent: string
  private readonly ilinkAppId: string
  private readonly clientVersionNum: number

  constructor(options: WeChatILinkApiOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch
    this.channelVersion = options.channelVersion ?? DEFAULT_CHANNEL_VERSION
    this.botAgent = options.botAgent ?? DEFAULT_BOT_AGENT
    this.ilinkAppId = options.ilinkAppId ?? DEFAULT_ILINK_APP_ID
    // Use 2.4.10-compatible client version code if channelVersion is 0.x
    this.clientVersionNum = buildClientVersion(
      this.channelVersion.startsWith('0.') ? '2.4.10' : this.channelVersion
    )
  }

  private buildBaseInfo() {
    return {
      channel_version: this.channelVersion,
      bot_agent: this.botAgent
    }
  }

  private buildCommonHeaders(): Record<string, string> {
    return {
      'iLink-App-Id': this.ilinkAppId,
      'iLink-App-ClientVersion': String(this.clientVersionNum)
    }
  }

  private buildPostHeaders(token?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': randomWechatUin(),
      ...this.buildCommonHeaders()
    }
    if (token && token.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`
    }
    return headers
  }

  private async getText(params: {
    baseUrl: string
    endpoint: string
    timeoutMs?: number
    abortSignal?: AbortSignal
    label: string
  }): Promise<string> {
    const url = new URL(params.endpoint, ensureTrailingSlash(params.baseUrl)).toString()
    const controller = params.timeoutMs && params.timeoutMs > 0 ? new AbortController() : undefined
    const timer =
      controller && params.timeoutMs
        ? setTimeout(() => controller.abort(), params.timeoutMs)
        : undefined
    const { signal, cleanup } = combineAbortSignals(controller, params.abortSignal)

    try {
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: this.buildCommonHeaders(),
        ...(signal ? { signal } : {})
      })
      if (timer) clearTimeout(timer)
      const text = await res.text()
      if (!res.ok) {
        throw new WeChatHttpError(params.label, res.status, text)
      }
      return text
    } finally {
      if (timer) clearTimeout(timer)
      cleanup()
    }
  }

  private async postText(params: {
    baseUrl: string
    endpoint: string
    body: unknown
    token?: string
    timeoutMs?: number
    abortSignal?: AbortSignal
    label: string
  }): Promise<string> {
    const url = new URL(params.endpoint, ensureTrailingSlash(params.baseUrl)).toString()
    const controller = params.timeoutMs && params.timeoutMs > 0 ? new AbortController() : undefined
    const timer =
      controller && params.timeoutMs
        ? setTimeout(() => controller.abort(), params.timeoutMs)
        : undefined
    const { signal, cleanup } = combineAbortSignals(controller, params.abortSignal)

    try {
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: this.buildPostHeaders(params.token),
        body: JSON.stringify(params.body),
        ...(signal ? { signal } : {})
      })
      if (timer) clearTimeout(timer)
      const text = await res.text()
      if (!res.ok) {
        throw new WeChatHttpError(params.label, res.status, text)
      }
      return text
    } finally {
      if (timer) clearTimeout(timer)
      cleanup()
    }
  }

  async getBotQrCode(options: {
    baseUrl?: string
    botType?: string
    timeoutMs?: number
    abortSignal?: AbortSignal
  } = {}): Promise<QRCodeResponse> {
    const baseUrl = options.baseUrl || DEFAULT_ILINK_BASE_URL
    const botType = options.botType || DEFAULT_ILINK_BOT_TYPE
    const raw = await this.getText({
      baseUrl,
      endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
      timeoutMs: options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
      abortSignal: options.abortSignal,
      label: 'getBotQrCode'
    })
    const parsed = JSON.parse(raw) as QRCodeResponse
    if (!parsed.qrcode || !parsed.qrcode_img_content) {
      throw new Error(`get_bot_qrcode returned invalid payload: ${raw.slice(0, 200)}`)
    }
    return parsed
  }

  async getQrCodeStatus(
    qrcode: string,
    options: { baseUrl?: string; timeoutMs?: number; abortSignal?: AbortSignal } = {}
  ): Promise<QRStatusResponse> {
    const baseUrl = options.baseUrl || DEFAULT_ILINK_BASE_URL
    const timeoutMs = options.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS
    try {
      const raw = await this.getText({
        baseUrl,
        endpoint: `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
        timeoutMs,
        abortSignal: options.abortSignal,
        label: 'getQrCodeStatus'
      })
      return JSON.parse(raw) as QRStatusResponse
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError' && !options.abortSignal?.aborted) {
        // Normal 35s long-poll timeout
        return { status: 'wait' }
      }
      throw err
    }
  }

  async getUpdates(params: {
    baseUrl: string
    token: string
    getUpdatesBuf: string
    timeoutMs?: number
    abortSignal?: AbortSignal
  }): Promise<GetUpdatesResp> {
    const timeoutMs = params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS
    try {
      const raw = await this.postText({
        baseUrl: params.baseUrl,
        endpoint: 'ilink/bot/getupdates',
        body: {
          get_updates_buf: params.getUpdatesBuf,
          base_info: this.buildBaseInfo()
        },
        token: params.token,
        timeoutMs,
        abortSignal: params.abortSignal,
        label: 'getUpdates'
      })
      return parseWeixinApiJson<GetUpdatesResp>(raw)
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError' && !params.abortSignal?.aborted) {
        return { ret: 0, msgs: [], get_updates_buf: params.getUpdatesBuf }
      }
      throw err
    }
  }

  async sendMessage(params: {
    baseUrl: string
    token: string
    msg: WeixinMessage
    timeoutMs?: number
  }): Promise<SendMessageResp> {
    const raw = await this.postText({
      baseUrl: params.baseUrl,
      endpoint: 'ilink/bot/sendmessage',
      body: {
        msg: params.msg,
        base_info: this.buildBaseInfo()
      },
      token: params.token,
      timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
      label: 'sendMessage'
    })
    const parsed = parseWeixinApiJson<SendMessageResp>(raw)
    if ((parsed.ret && parsed.ret !== 0) || (parsed.errcode && parsed.errcode !== 0)) {
      throw new Error(
        `sendMessage failed: ret=${parsed.ret ?? 0} errcode=${parsed.errcode ?? 0} errmsg=${parsed.errmsg ?? ''}`
      )
    }
    return parsed
  }

  async sendTextMessage(params: {
    baseUrl: string
    token: string
    toUserId: string
    text: string
    contextToken?: string
    timeoutMs?: number
  }): Promise<SendMessageResp> {
    return this.sendMessage({
      baseUrl: params.baseUrl,
      token: params.token,
      timeoutMs: params.timeoutMs,
      msg: {
        from_user_id: '',
        to_user_id: params.toUserId,
        client_id: `orca-wx-qq-bridge-${crypto.randomUUID()}`,
        message_type: MessageType.BOT,
        message_state: MessageState.FINISH,
        item_list: [{ type: MessageItemType.TEXT, text_item: { text: params.text } }],
        ...(params.contextToken ? { context_token: params.contextToken } : {})
      }
    })
  }

  async getUploadUrl(params: {
    baseUrl: string
    token: string
    filekey: string
    mediaType: number
    toUserId: string
    rawsize: number
    rawfilemd5: string
    filesize: number
    aeskeyHex: string
    timeoutMs?: number
  }): Promise<GetUploadUrlResp> {
    const raw = await this.postText({
      baseUrl: params.baseUrl,
      endpoint: 'ilink/bot/getuploadurl',
      body: {
        filekey: params.filekey,
        media_type: params.mediaType,
        to_user_id: params.toUserId,
        rawsize: params.rawsize,
        rawfilemd5: params.rawfilemd5,
        filesize: params.filesize,
        no_need_thumb: true,
        aeskey: params.aeskeyHex,
        base_info: this.buildBaseInfo()
      },
      token: params.token,
      timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
      label: 'getUploadUrl'
    })
    return JSON.parse(raw) as GetUploadUrlResp
  }

  async uploadBufferToCdn(params: {
    plaintext: Buffer
    aeskey: Buffer
    filekey: string
    cdnBaseUrl: string
    uploadFullUrl?: string
    uploadParam?: string
    maxRetries?: number
  }): Promise<{ downloadParam: string; ciphertextSize: number }> {
    const ciphertext = encryptAesEcb(params.plaintext, params.aeskey)
    const cdnUrl = params.uploadFullUrl?.trim()
      ? params.uploadFullUrl.trim()
      : params.uploadParam
        ? buildCdnUploadUrl({
            cdnBaseUrl: params.cdnBaseUrl,
            uploadParam: params.uploadParam,
            filekey: params.filekey
          })
        : ''
    if (!cdnUrl) {
      throw new Error('CDN upload URL missing (need upload_full_url or upload_param)')
    }

    const maxRetries = params.maxRetries ?? 3
    let lastErr: unknown
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const res = await this.fetchFn(cdnUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(ciphertext)
        })
        if (res.status >= 400 && res.status < 500) {
          const msg = res.headers.get('x-error-message') ?? (await res.text())
          throw new WeChatHttpError('cdnUpload', res.status, msg)
        }
        if (res.status !== 200) {
          const msg = res.headers.get('x-error-message') ?? `HTTP ${res.status}`
          throw new Error(`CDN upload server error: ${msg}`)
        }
        const downloadParam = res.headers.get('x-encrypted-param') ?? ''
        if (!downloadParam) {
          throw new Error('CDN upload response missing x-encrypted-param header')
        }
        return { downloadParam, ciphertextSize: ciphertext.length }
      } catch (err) {
        lastErr = err
        if (err instanceof WeChatHttpError && err.status >= 400 && err.status < 500) {
          throw err
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('CDN upload failed')
  }

  async uploadAndSendMediaFile(params: {
    baseUrl: string
    cdnBaseUrl: string
    token: string
    toUserId: string
    filePath: string
    filename?: string
    contextToken?: string
  }): Promise<SendMessageResp> {
    const plaintext = await fs.readFile(params.filePath)
    const filename = params.filename || path.basename(params.filePath)
    const mediaType = inferWeChatMediaType(filename)
    const rawsize = plaintext.length
    const rawfilemd5 = crypto.createHash('md5').update(plaintext).digest('hex')
    const filesize = aesEcbPaddedSize(rawsize)
    const filekey = crypto.randomBytes(16).toString('hex')
    const aeskey = crypto.randomBytes(16)
    const aeskeyHex = aeskey.toString('hex')

    const uploadUrlResp = await this.getUploadUrl({
      baseUrl: params.baseUrl,
      token: params.token,
      filekey,
      mediaType,
      toUserId: params.toUserId,
      rawsize,
      rawfilemd5,
      filesize,
      aeskeyHex
    })

    const { downloadParam, ciphertextSize } = await this.uploadBufferToCdn({
      plaintext,
      aeskey,
      filekey,
      cdnBaseUrl: params.cdnBaseUrl,
      uploadFullUrl: uploadUrlResp.upload_full_url,
      uploadParam: uploadUrlResp.upload_param
    })

    const aesKeyBase64 = Buffer.from(aeskeyHex, 'utf8').toString('base64')
    const media: CDNMedia = {
      encrypt_query_param: downloadParam,
      aes_key: aesKeyBase64,
      encrypt_type: 1
    }

    let item: WeixinMessageItem
    if (mediaType === UploadMediaType.IMAGE) {
      item = {
        type: MessageItemType.IMAGE,
        image_item: { media, mid_size: ciphertextSize }
      }
    } else if (mediaType === UploadMediaType.VIDEO) {
      item = {
        type: MessageItemType.VIDEO,
        video_item: { media, video_size: ciphertextSize }
      }
    } else {
      item = {
        type: MessageItemType.FILE,
        file_item: { media, file_name: filename, len: String(rawsize) }
      }
    }

    return this.sendMessage({
      baseUrl: params.baseUrl,
      token: params.token,
      msg: {
        from_user_id: '',
        to_user_id: params.toUserId,
        client_id: `orca-wx-qq-bridge-${crypto.randomUUID()}`,
        message_type: MessageType.BOT,
        message_state: MessageState.FINISH,
        item_list: [item],
        ...(params.contextToken ? { context_token: params.contextToken } : {})
      }
    })
  }

  async downloadMediaItem(params: {
    item: WeixinMessageItem
    cdnBaseUrl: string
  }): Promise<{ buffer: Buffer; filename: string; contentType: string } | null> {
    const { item, cdnBaseUrl } = params

    const fetchAndMaybeDecrypt = async (media: CDNMedia | undefined, aesKeyBase64?: string): Promise<Buffer | null> => {
      if (!media?.full_url && !media?.encrypt_query_param) return null
      const url = media.full_url || buildCdnDownloadUrl(media.encrypt_query_param || '', cdnBaseUrl)
      const res = await this.fetchFn(url, { method: 'GET' })
      if (!res.ok) {
        throw new WeChatHttpError('cdnDownload', res.status, await res.text().catch(() => ''))
      }
      const raw = Buffer.from(await res.arrayBuffer())
      if (!aesKeyBase64) return raw
      const key = parseAesKey(aesKeyBase64)
      return decryptAesEcb(raw, key)
    }

    if (item.type === MessageItemType.IMAGE && item.image_item) {
      const img = item.image_item
      const aesKeyBase64 = img.aeskey
        ? Buffer.from(img.aeskey, 'hex').toString('base64')
        : img.media?.aes_key
      const buf = await fetchAndMaybeDecrypt(img.media, aesKeyBase64)
      if (!buf) return null
      return { buffer: buf, filename: 'wechat-image.jpg', contentType: 'image/jpeg' }
    }

    if (item.type === MessageItemType.FILE && item.file_item) {
      const f = item.file_item
      const buf = await fetchAndMaybeDecrypt(f.media, f.media?.aes_key)
      if (!buf) return null
      return {
        buffer: buf,
        filename: f.file_name || 'wechat-file.bin',
        contentType: 'application/octet-stream'
      }
    }

    if (item.type === MessageItemType.VIDEO && item.video_item) {
      const v = item.video_item
      const buf = await fetchAndMaybeDecrypt(v.media, v.media?.aes_key)
      if (!buf) return null
      return { buffer: buf, filename: 'wechat-video.mp4', contentType: 'video/mp4' }
    }

    if (item.type === MessageItemType.VOICE && item.voice_item) {
      const v = item.voice_item
      const buf = await fetchAndMaybeDecrypt(v.media, v.media?.aes_key)
      if (!buf) return null
      return { buffer: buf, filename: 'wechat-voice.silk', contentType: 'audio/silk' }
    }

    return null
  }
}
