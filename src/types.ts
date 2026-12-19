export type Role = 'owner' | 'member'

export type RedactLevel = 'strict' | 'basic' | 'off'

export type BindingScope = `c2c:${string}` | `group:${string}` | `wechat:${string}`

export type ConnectionStatus =
  | 'unconfigured'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error'

export type WeChatChannelStatus =
  | 'unconfigured'
  | 'qr_pending'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'reauth_required'
  | 'disconnected'
  | 'error'

export type WeChatQrStatus =
  | 'idle'
  | 'loading'
  | 'wait'
  | 'scaned'
  | 'confirmed'
  | 'expired'
  | 'error'

export interface WeChatAccountInfo {
  ilinkBotId: string
  ilinkUserId: string
  baseUrl: string
  cdnBaseUrl: string
  boundAt: number
}

export interface WeChatQrState {
  status: WeChatQrStatus
  qrcode?: string
  qrcodeUrl?: string
  /** Crisp inline SVG markup for ui: "html" panel (zero external requests) */
  qrSvg?: string
  /** Unicode half-block QR (standard, dark modules as ink) */
  qrText?: string
  /** Unicode half-block QR (inverted for dark mode panels) */
  qrTextInverted?: string
  /** Optional local SVG file written to plugin data dir */
  qrSvgPath?: string
  expiresAt?: number
  message?: string
}

export interface WeChatPersistedState {
  account: WeChatAccountInfo | null
  getUpdatesBuf: string
  lastContextToken?: string
}

export interface Binding {
  scope: BindingScope
  kind: 'c2c' | 'group' | 'wechat'
  targetId: string
  bot: string
  sessionId: string
  role: Role
  enabled: boolean
  label?: string
  createdAt: number
}

export interface MemberAuth {
  openid: string
  nickname?: string
  addedAt: number
  addedBy: string
}

export interface GroupConfig {
  groupOpenid: string
  name?: string
  enabled: boolean
  bot: string
  sessionId?: string
  updatedAt: number
}

export interface PairingCode {
  code: string
  createdAt: number
  expiresAt: number
  used: boolean
}

export interface GatewayResumeState {
  sessionId?: string
  seq?: number
}

export interface PendingRequest {
  msgId: string
  scope: BindingScope
  requestId: string
  deadline: number
  createdAt: number
}

export interface PersistedState {
  bindings: Binding[]
  members: MemberAuth[]
  groups: Record<string, GroupConfig>
  pairingCode: PairingCode | null
  gateway: GatewayResumeState
  pending: PendingRequest[]
  unauthorizedNotified: Record<string, number>
  wechat: WeChatPersistedState
}

export interface InboundAttachment {
  url: string
  filename?: string
  contentType?: string
  size?: number
  width?: number
  height?: number
}

export interface DownloadedAttachment {
  localPath: string
  filename: string
  contentType: string
  size: number
}

export interface InboundQQMessage {
  kind: 'c2c' | 'group'
  /** False for non-@ GROUP_MESSAGE_CREATE events (archive-only); true/undefined for C2C and GROUP_AT. */
  isAt?: boolean
  msgId: string
  msgIdx?: string
  refMsgId?: string
  refMsgIdx?: string
  authorOpenid: string
  authorName?: string
  groupOpenid?: string
  groupName?: string
  content: string
  timestamp: number
  mentions?: string[]
  attachments?: InboundAttachment[]
}

export interface BridgeLogEntry {
  ts: number
  level: 'info' | 'warn' | 'error'
  message: string
}

export interface BridgeSettings {
  appId: string
  defaultBot: string
  groupEnabled: boolean
  redactLevel: RedactLevel
  autoConnect: boolean
  sandbox: boolean
  wechatAutoConnect?: boolean
}

export function createEmptyWeChatState(): WeChatPersistedState {
  return {
    account: null,
    getUpdatesBuf: ''
  }
}

export function createEmptyState(): PersistedState {
  return {
    bindings: [],
    members: [],
    groups: {},
    pairingCode: null,
    gateway: {},
    pending: [],
    unauthorizedNotified: {},
    wechat: createEmptyWeChatState()
  }
}
