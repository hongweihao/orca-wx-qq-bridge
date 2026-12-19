import type {
  Binding,
  BridgeLogEntry,
  BridgeSettings,
  ConnectionStatus,
  GroupConfig,
  MemberAuth,
  PairingCode,
  WeChatAccountInfo,
  WeChatChannelStatus,
  WeChatQrState
} from './types'

export interface BotOption {
  name: string
  agent?: string
  paused?: boolean
}

export interface BotChatOption {
  sessionId: string
  title: string
  home: boolean
}

export interface WeChatSnapshot {
  status: WeChatChannelStatus
  statusDetail: string
  hasToken: boolean
  account: WeChatAccountInfo | null
  qr: WeChatQrState
  queueDepth: number
}

export interface BridgeSnapshot {
  /** QQ channel status (kept at top-level for backwards compatibility) */
  status: ConnectionStatus
  statusDetail: string
  hasSecret: boolean
  /** WeChat iLink channel snapshot */
  wechat: WeChatSnapshot
  settings: BridgeSettings
  pairingCode: PairingCode | null
  bindings: Binding[]
  members: MemberAuth[]
  groups: GroupConfig[]
  queueDepth: number
  logs: BridgeLogEntry[]
}

declare module 'orca' {
  interface PluginRequests {
    'bridge.getState': { input?: undefined; output: BridgeSnapshot }
    'bridge.saveCredentials': {
      input: { appId: string; appSecret?: string; sandbox?: boolean }
      output: BridgeSnapshot
    }
    'bridge.clearSecret': { input?: undefined; output: BridgeSnapshot }
    'bridge.updateSettings': {
      input: Partial<
        Pick<
          BridgeSettings,
          'defaultBot' | 'groupEnabled' | 'redactLevel' | 'autoConnect' | 'sandbox' | 'wechatAutoConnect'
        >
      >
      output: BridgeSnapshot
    }
    'bridge.generatePairingCode': { input?: undefined; output: { pairingCode: PairingCode; snapshot: BridgeSnapshot } }
    'bridge.connect': { input?: undefined; output: BridgeSnapshot }
    'bridge.disconnect': { input?: undefined; output: BridgeSnapshot }
    'bridge.addMember': { input: { openid: string; nickname?: string }; output: BridgeSnapshot }
    'bridge.removeMember': { input: { openid: string }; output: BridgeSnapshot }
    'bridge.toggleGroup': {
      input: { groupOpenid: string; enabled: boolean; name?: string; bot?: string; sessionId?: string }
      output: BridgeSnapshot
    }
    'bridge.listBots': {
      input?: undefined
      output: { bots: BotOption[] }
    }
    'bridge.listBotChats': {
      input: { bot?: string }
      output: { bot: string; chats: BotChatOption[] }
    }
    'bridge.setWeChatTarget': {
      input: { bot: string; sessionId?: string }
      output: BridgeSnapshot
    }
    'bridge.setQQOwnerTarget': {
      input: { bot: string; sessionId?: string }
      output: BridgeSnapshot
    }
    'bridge.renameGroup': {
      input: { groupOpenid: string; name: string }
      output: BridgeSnapshot
    }
    'bridge.removeBinding': { input: { scope: string }; output: BridgeSnapshot }
    'bridge.rebindOwnerHome': { input?: undefined; output: { updated: number; snapshot: BridgeSnapshot } }
    'bridge.clearGroupArchive': {
      input: { groupOpenid: string }
      output: { removedFiles: number; snapshot: BridgeSnapshot }
    }
    'bridge.clearLogs': { input?: undefined; output: BridgeSnapshot }
    'wechat.startQrLogin': { input?: undefined; output: BridgeSnapshot }
    'wechat.cancelQrLogin': { input?: undefined; output: BridgeSnapshot }
    'wechat.connect': { input?: undefined; output: BridgeSnapshot }
    'wechat.disconnect': { input?: undefined; output: BridgeSnapshot }
    'wechat.logout': { input?: undefined; output: BridgeSnapshot }
    'wechat.sendTestMessage': {
      input?: undefined
      output: { ok: boolean; message: string }
    }
    'wechat.clearInboxCache': {
      input?: undefined
      output: { removedFiles: number; snapshot: BridgeSnapshot }
    }
  }

  interface PluginPanelEvents {
    'bridge.state': BridgeSnapshot
  }
}
