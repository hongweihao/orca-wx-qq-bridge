import { randomInt } from 'node:crypto'
import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  downloadAttachment,
  formatAttachmentForBot,
  RecentAttachmentCache,
  type DownloadAttachmentOptions
} from '../../attachments'
import type { QQDelivery, DeliveryTarget } from './delivery'
import {
  formatArchiveDigest,
  GroupArchiveStore,
  parseHistoryQuery
} from '../../group-archive'
import { extractAssistantReply, normalizeSessionId, type OrcaBridge } from '../../orca-bridge'
import { DEFAULT_MAX_OUTBOUND_BYTES, getDefaultOutboxRoot, resolveAllowedOutboundFiles } from '../../outbound-files'
import { renderForQQ } from '../../renderer'
import type {
  Binding,
  BindingScope,
  BridgeSettings,
  ConnectionStatus,
  DownloadedAttachment,
  GroupConfig,
  InboundAttachment,
  InboundQQMessage,
  MemberAuth,
  PairingCode,
  PersistedState
} from '../../types'

export const PAIRING_TTL_MS = 10 * 60 * 1000
export const UNAUTHORIZED_COOLDOWN_MS = 24 * 60 * 60 * 1000

export interface RouterDeps {
  getState: () => PersistedState
  saveState: (next: PersistedState) => Promise<void>
  getSettings: () => BridgeSettings
  getConnectionStatus: () => ConnectionStatus
  orcaBridge: OrcaBridge
  delivery: QQDelivery
  attachmentCache?: RecentAttachmentCache
  groupArchive?: GroupArchiveStore
  inboxRoot?: string
  maxAttachmentBytes?: number
  maxOutboundBytes?: number
  allowedOutboundRoots?: readonly string[]
  allowedOutboundExtensions?: ReadonlySet<string> | readonly string[]
  downloadAttachmentFn?: (att: InboundAttachment, opts: DownloadAttachmentOptions) => Promise<DownloadedAttachment>
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void
  onStateChanged?: () => void
  now?: () => number
  randomCode?: () => string
}

/** 日志中只保留标识前缀，避免完整 openid / 会话 ID 进入可复制的诊断信息。 */
function shortId(id: string, keep = 8): string {
  const sep = id.indexOf(':')
  if (sep > 0 && sep < 16) {
    return `${id.slice(0, sep + 1)}${shortId(id.slice(sep + 1), keep)}`
  }
  return id.length > keep ? `${id.slice(0, keep)}…` : id
}

export function formatSourcePrefix(params: {
  role: 'owner' | 'member'
  kind: 'c2c' | 'group'
  groupName?: string
  memberName?: string
}): string {
  if (params.role === 'owner') {
    if (params.kind === 'group') {
      const groupLabel = params.groupName?.trim() || '未命名群'
      return `[来自 QQ·已验证 owner][QQ群 ${groupLabel}]`
    }
    return '[来自 QQ·已验证 owner]'
  }
  const memberLabel = params.memberName?.trim() || '成员'
  if (params.kind === 'group') {
    const groupLabel = params.groupName?.trim() || '未命名群'
    return `[QQ群 ${groupLabel}·成员 ${memberLabel}·非 owner]`
  }
  return `[QQ私聊·成员 ${memberLabel}·非 owner]`
}

export class QQRouter {
  private readonly deps: RouterDeps
  private readonly now: () => number
  private readonly randomCode: () => string
  private readonly attachmentCache: RecentAttachmentCache
  private readonly groupArchive: GroupArchiveStore
  private readonly downloadFn: (att: InboundAttachment, opts: DownloadAttachmentOptions) => Promise<DownloadedAttachment>
  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly sessionQueueCounts = new Map<string, number>()

  constructor(deps: RouterDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.randomCode = deps.randomCode ?? (() => String(randomInt(100000, 1000000)))
    this.attachmentCache = deps.attachmentCache ?? new RecentAttachmentCache({ now: this.now })
    this.groupArchive = deps.groupArchive ?? new GroupArchiveStore({ now: this.now })
    this.downloadFn = deps.downloadAttachmentFn ?? downloadAttachment
  }

  getGroupArchive(): GroupArchiveStore {
    return this.groupArchive
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    this.deps.onLog?.(level, message)
  }

  getTotalQueueDepth(): number {
    let sum = 0
    for (const n of this.sessionQueueCounts.values()) {
      sum += n
    }
    return sum
  }

  getSessionQueueDepth(sessionId: string): number {
    return this.sessionQueueCounts.get(normalizeSessionId(sessionId)) ?? 0
  }

  async generatePairingCode(): Promise<PairingCode> {
    const state = this.deps.getState()
    const ts = this.now()
    const code: PairingCode = {
      code: this.randomCode(),
      createdAt: ts,
      expiresAt: ts + PAIRING_TTL_MS,
      used: false
    }
    state.pairingCode = code
    await this.deps.saveState(state)
    this.deps.onStateChanged?.()
    this.log('info', '已生成新的 6 位一次性配对码（10 分钟有效）')
    return code
  }

  async addMember(openid: string, nickname?: string, addedBy = 'panel'): Promise<MemberAuth> {
    const trimmed = openid.trim()
    if (!trimmed) {
      throw new Error('openid 不能为空')
    }
    const state = this.deps.getState()
    const existing = state.members.find((m) => m.openid === trimmed)
    if (existing) {
      if (nickname?.trim()) {
        existing.nickname = nickname.trim()
      }
      await this.deps.saveState(state)
      this.deps.onStateChanged?.()
      return existing
    }
    const member: MemberAuth = {
      openid: trimmed,
      nickname: nickname?.trim() || undefined,
      addedAt: this.now(),
      addedBy
    }
    state.members.push(member)
    await this.deps.saveState(state)
    this.deps.onStateChanged?.()
    this.log('info', `已授权成员 ${member.nickname ?? shortId(trimmed)}`)
    return member
  }

  async removeMember(openid: string): Promise<void> {
    const state = this.deps.getState()
    state.members = state.members.filter((m) => m.openid !== openid)
    await this.deps.saveState(state)
    this.deps.onStateChanged?.()
    this.log('info', `已移除成员授权 ${shortId(openid)}`)
  }

  async upsertGroup(
    groupOpenid: string,
    patch: { enabled?: boolean; name?: string; bot?: string; sessionId?: string }
  ): Promise<GroupConfig> {
    const trimmed = groupOpenid.trim()
    if (!trimmed) {
      throw new Error('groupOpenid 不能为空')
    }
    const state = this.deps.getState()
    const settings = this.deps.getSettings()
    const prev = state.groups[trimmed]
    const resolvedName = patch.name !== undefined ? patch.name.trim() : prev?.name?.trim()
    const resolvedSessionId =
      patch.sessionId !== undefined
        ? patch.sessionId.trim()
          ? normalizeSessionId(patch.sessionId.trim())
          : undefined
        : prev?.sessionId
    const next: GroupConfig = {
      groupOpenid: trimmed,
      enabled: patch.enabled !== undefined ? patch.enabled : (prev?.enabled ?? false),
      bot: patch.bot !== undefined ? patch.bot.trim() || settings.defaultBot : (prev?.bot || settings.defaultBot),
      updatedAt: this.now(),
      ...(resolvedName ? { name: resolvedName } : {}),
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {})
    }
    state.groups[trimmed] = next

    // Sync binding if a group binding already exists
    const scope: BindingScope = `group:${trimmed}`
    const binding = state.bindings.find((b) => b.scope === scope)
    if (binding) {
      binding.enabled = next.enabled
      binding.bot = next.bot
      if (next.name) {
        binding.label = next.name
      }
      if (next.sessionId) {
        binding.sessionId = next.sessionId
      }
    }

    await this.deps.saveState(state)
    this.deps.onStateChanged?.()
    this.log('info', `群 ${next.name ?? shortId(trimmed)} 状态已更新: enabled=${next.enabled}${next.sessionId ? `, session=${shortId(next.sessionId)}` : ''}`)
    return next
  }

  async removeBinding(scope: string): Promise<void> {
    const state = this.deps.getState()
    state.bindings = state.bindings.filter((b) => b.scope !== scope)
    await this.deps.saveState(state)
    this.deps.onStateChanged?.()
    this.log('info', `已解除绑定 ${shortId(scope)}`)
  }

  async rebindOwnersToHome(): Promise<number> {
    const state = this.deps.getState()
    let updated = 0
    for (const b of state.bindings) {
      if (b.role !== 'owner' || b.kind !== 'c2c') continue
      const home = await this.deps.orcaBridge.findHomeChat(b.bot)
      if (!home) continue
      const homeId = normalizeSessionId(home.orcaSessionId)
      if (normalizeSessionId(b.sessionId) !== homeId) {
        b.sessionId = homeId
        b.label = `Owner 私聊 (${home.home ? 'Home Chat' : home.title})`
        updated += 1
        this.log('info', `已将 Owner 绑定 ${shortId(b.scope)} 切换至 ${b.bot} Home Chat (${shortId(homeId)})`)
      }
    }
    if (updated > 0) {
      await this.deps.saveState(state)
      this.deps.onStateChanged?.()
    }
    return updated
  }

  isOwnerOpenid(openid: string): boolean {
    const state = this.deps.getState()
    return state.bindings.some((b) => b.scope === `c2c:${openid}` && b.role === 'owner' && b.enabled)
  }

  findMember(openid: string): MemberAuth | undefined {
    const state = this.deps.getState()
    return state.members.find((m) => m.openid === openid)
  }

  private async replyText(msg: InboundQQMessage, text: string): Promise<void> {
    const target: DeliveryTarget =
      msg.kind === 'c2c'
        ? { kind: 'c2c', targetId: msg.authorOpenid }
        : { kind: 'group', targetId: msg.groupOpenid || '' }
    await this.deps.delivery.deliverChunks(target, msg.msgId, msg.timestamp, [text])
  }

  async handleMessage(msg: InboundQQMessage): Promise<void> {
    const content = msg.content.trim()
    const hasAttachments = Boolean(msg.attachments && msg.attachments.length > 0)
    if (!content && !hasAttachments) {
      return
    }

    if (msg.kind === 'c2c') {
      await this.handleC2CMessage(msg, content)
    } else {
      await this.handleGroupMessage(msg, content)
    }
  }

  private async downloadInboundAttachments(
    msg: InboundQQMessage,
    scope: BindingScope,
    maxBytes?: number
  ): Promise<{ downloaded: DownloadedAttachment[]; errors: string[] }> {
    const raw = msg.attachments ?? []
    if (raw.length === 0) return { downloaded: [], errors: [] }

    const downloaded: DownloadedAttachment[] = []
    const errors: string[] = []
    for (const att of raw) {
      try {
        const saved = await this.downloadFn(att, {
          inboxRoot: this.deps.inboxRoot,
          scope,
          maxSizeBytes: maxBytes ?? this.deps.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
          now: this.now
        })
        downloaded.push(saved)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        errors.push(`${att.filename || '附件'}: ${reason}`)
        this.log('warn', `下载入站附件失败 (${shortId(scope)}): ${reason}`)
      }
    }

    if (downloaded.length > 0) {
      this.attachmentCache.record(scope, msg.msgId, downloaded, msg.msgIdx)
    }
    return { downloaded, errors }
  }

  private async handleC2CMessage(msg: InboundQQMessage, content: string): Promise<void> {
    // 1. Handle /bind before auth check
    if (content.startsWith('/bind')) {
      const parts = content.split(/\s+/)
      const code = parts[1]?.trim() || ''
      await this.handleBindCommand(msg, code)
      return
    }

    const state = this.deps.getState()
    const scope: BindingScope = `c2c:${msg.authorOpenid}`
    const ownerBinding = state.bindings.find((b) => b.scope === scope && b.role === 'owner' && b.enabled)

    if (ownerBinding) {
      if (content.startsWith('/')) {
        await this.handleOwnerCommand(msg, ownerBinding, content)
        return
      }
      await this.enqueueAndForward(msg, ownerBinding, 'owner', content)
      return
    }

    // 2. Authorized member C2C -> isolated bot chat
    const member = this.findMember(msg.authorOpenid)
    if (member) {
      if (content === '/help') {
        await this.replyText(msg, '你已获授权使用微信 & QQ Bridge，直接发消息即可与 Bot 对话；发送 /status 查看状态。')
        return
      }
      if (content === '/status') {
        await this.replyText(
          msg,
          `连接状态：${this.deps.getConnectionStatus()}\n角色：已授权成员（非 owner）\n排队数：${this.getTotalQueueDepth()}`
        )
        return
      }
      let memberBinding: Binding
      try {
        memberBinding = await this.ensureMemberC2CBinding(member)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        this.log('error', `定位成员对话失败: ${reason}`)
        await this.replyText(msg, `定位对话失败：${reason}`)
        return
      }
      await this.enqueueAndForward(msg, memberBinding, 'member', content, {
        memberName: member.nickname || msg.authorName || msg.authorOpenid.slice(0, 8)
      })
      return
    }

    // 3. Unauthorized C2C: rate-limited rejection (at most once per 24h)
    const lastNotified = state.unauthorizedNotified[msg.authorOpenid] ?? 0
    const ts = this.now()
    if (ts - lastNotified >= UNAUTHORIZED_COOLDOWN_MS) {
      state.unauthorizedNotified[msg.authorOpenid] = ts
      await this.deps.saveState(state)
      await this.replyText(
        msg,
        '未授权：请先在 Orca 的「微信 & QQ Bridge」面板生成配对码，再私聊发送 /bind <6位配对码> 完成绑定。'
      )
    }
    this.log('warn', `忽略未授权私聊消息 openid=${msg.authorOpenid.slice(0, 8)}…`)
  }

  private async handleGroupMessage(msg: InboundQQMessage, content: string): Promise<void> {
    const groupOpenid = msg.groupOpenid
    if (!groupOpenid) return

    const state = this.deps.getState()
    const settings = this.deps.getSettings()

    // Record group discovery so owner can enable it from the panel
    if (!state.groups[groupOpenid]) {
      state.groups[groupOpenid] = {
        groupOpenid,
        name: msg.groupName,
        enabled: false,
        bot: settings.defaultBot,
        updatedAt: this.now()
      }
      await this.deps.saveState(state)
      this.deps.onStateChanged?.()
    }

    const groupCfg = state.groups[groupOpenid]
    if (!settings.groupEnabled || !groupCfg.enabled) {
      if (msg.isAt !== false) {
        this.log('info', `群 ${groupCfg.name ?? groupOpenid.slice(0, 8)} 未开启，忽略消息`)
      }
      return
    }

    const scope: BindingScope = `group:${groupOpenid}`
    const authorMember = this.findMember(msg.authorOpenid)
    const authorLabel = authorMember?.nickname || msg.authorName || (this.isOwnerOpenid(msg.authorOpenid) ? 'Owner' : msg.authorOpenid.slice(0, 8))

    // Non-@ GROUP_MESSAGE_CREATE: archive + cache attachments ONLY, never forward or reply to QQ
    if (msg.isAt === false) {
      const { downloaded } = await this.downloadInboundAttachments(msg, scope, 20 * 1024 * 1024)
      try {
        await this.groupArchive.append(groupOpenid, {
          ts: msg.timestamp,
          isoTime: new Date(msg.timestamp).toISOString(),
          msgId: msg.msgId,
          msgIdx: msg.msgIdx,
          isAt: false,
          authorOpenid: msg.authorOpenid,
          authorName: authorLabel,
          content,
          attachments: downloaded.length > 0
            ? downloaded.map((d) => ({
                filename: d.filename,
                contentType: d.contentType,
                size: d.size,
                localPath: d.localPath
              }))
            : msg.attachments?.map((a) => ({
                filename: a.filename || 'attachment',
                contentType: a.contentType || 'application/octet-stream',
                size: a.size
              }))
        })
      } catch (err) {
        this.log('warn', `写入群历史归档失败: ${err instanceof Error ? err.message : String(err)}`)
      }
      return
    }

    const isOwner = this.isOwnerOpenid(msg.authorOpenid)
    const member = isOwner ? undefined : authorMember

    if (!isOwner && !member) {
      this.log('warn', `群内未授权成员 openid=${msg.authorOpenid.slice(0, 8)}…，已忽略`)
      return
    }

    if (isOwner && content.startsWith('/allow')) {
      await this.handleAllowCommand(msg, content)
      return
    }

    if (content.startsWith('/history')) {
      const arg = content.slice('/history'.length).trim()
      const q = parseHistoryQuery(arg)
      const entries = await this.groupArchive.readRecent(groupOpenid, {
        limit: q.limit,
        windowMs: q.windowMs
      })
      if (entries.length === 0) {
        await this.replyText(msg, `暂无群历史归档记录（查询范围：${q.label}）。`)
        return
      }
      const digest = formatArchiveDigest(entries, 1000)
      await this.replyText(msg, `群历史归档（${q.label}，共 ${entries.length} 条）：\n${digest}`)
      return
    }

    if (content === '/status') {
      await this.replyText(
        msg,
        `群聊桥接已开启\n目标 Bot：${groupCfg.bot || '（自动选择第一个可用 Bot）'}\n连接状态：${this.deps.getConnectionStatus()}\n当前排队：${this.getTotalQueueDepth()}`
      )
      return
    }

    if (content === '/help') {
      await this.replyText(
        msg,
        '在群里 @ 机器人并输入问题即可转发处理。QQ 群发文件不能同时 @机器人：请私聊先发文件再发要求；如需在群里直接处理文件，需在 QQ 开放平台开通「接收群聊中所有消息」并在群内授权。发送 /history [条数|时长] 查看群归档摘录。'
      )
      return
    }

    let groupBinding: Binding
    try {
      groupBinding = await this.ensureGroupBinding(groupCfg)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      this.log('error', `定位群对话失败: ${reason}`)
      await this.replyText(msg, `定位群对话失败：${reason}`)
      return
    }
    await this.enqueueAndForward(msg, groupBinding, isOwner ? 'owner' : 'member', content, {
      groupName: groupCfg.name || msg.groupName || groupOpenid.slice(0, 8),
      memberName: authorLabel
    })
  }

  private async handleBindCommand(msg: InboundQQMessage, code: string): Promise<void> {
    const state = this.deps.getState()
    const pairing = state.pairingCode
    const ts = this.now()

    if (!code) {
      await this.replyText(msg, '用法：/bind <6位配对码>（请先在 Orca 的「微信 & QQ Bridge」面板生成）')
      return
    }

    if (!pairing || pairing.used || ts > pairing.expiresAt || pairing.code !== code) {
      await this.replyText(msg, '配对码无效或已过期，请在 Orca 面板重新生成。')
      return
    }

    pairing.used = true
    const settings = this.deps.getSettings()
    let botName = settings.defaultBot.trim()

    let sessionId: string
    let chatTitle = 'Home'
    try {
      botName = await this.deps.orcaBridge.resolveBotName(botName)
      const homeChat = await this.deps.orcaBridge.findHomeChat(botName)
      if (!homeChat) {
        throw new Error(`未找到 Bot「${botName}」的可用对话，请先在 Orca 中打开该 Bot`)
      }
      sessionId = normalizeSessionId(homeChat.orcaSessionId)
      chatTitle = homeChat.home ? 'Home Chat' : homeChat.title || homeChat.orcaSessionId.slice(0, 8)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      await this.replyText(msg, `配对验证通过，但定位 Bot${botName ? `「${botName}」` : ''}对话失败：${reason}`)
      await this.deps.saveState(state)
      this.deps.onStateChanged?.()
      return
    }

    const scope: BindingScope = `c2c:${msg.authorOpenid}`
    state.bindings = state.bindings.filter((b) => b.scope !== scope)
    state.bindings.push({
      scope,
      kind: 'c2c',
      targetId: msg.authorOpenid,
      bot: botName,
      sessionId,
      role: 'owner',
      enabled: true,
      label: `Owner 私聊 (${chatTitle})`,
      createdAt: ts
    })

    await this.deps.saveState(state)
    this.deps.onStateChanged?.()
    this.log('info', `Owner 配对成功: ${shortId(scope)} -> ${botName} (${shortId(sessionId)})`)
    await this.replyText(
      msg,
      `绑定成功！你已被识别为 owner，当前目标 Bot：${botName}（${chatTitle}）。\n发送 /help 查看可用指令，或直接发消息开始对话。`
    )
  }

  private async handleAllowCommand(msg: InboundQQMessage, content: string): Promise<void> {
    const parts = content.trim().split(/\s+/)
    const rawTarget = parts[1]?.trim() || ''
    const nickname = parts.slice(2).join(' ').trim() || undefined

    // Extract openid from <@!openid> or raw openid
    const mentionMatch = rawTarget.match(/^<@!?([A-Za-z0-9_-]+)>$/)
    const openid = mentionMatch ? mentionMatch[1] : rawTarget.replace(/^@/, '')

    if (!openid) {
      await this.replyText(msg, '用法：/allow <成员openid或@成员> [昵称]')
      return
    }

    const added = await this.addMember(openid, nickname, `owner:${msg.authorOpenid}`)
    await this.replyText(msg, `已授权成员 ${added.nickname ? `${added.nickname} (${added.openid})` : added.openid}（角色：member，非 owner）。`)
  }

  private async handleOwnerCommand(msg: InboundQQMessage, binding: Binding, content: string): Promise<void> {
    const [cmd, ...rest] = content.trim().split(/\s+/)
    const argText = rest.join(' ').trim()

    switch (cmd) {
      case '/help': {
        await this.replyText(
          msg,
          [
            '微信 & QQ Bridge（QQ）可用指令：',
            '• 直接发文本：转发给当前绑定的 bot 对话',
            '• /bots：列出可用 Orca bot',
            '• /chats：列出当前 bot 的对话',
            '• /use <bot> [会话序号/ID前缀]：切换目标 bot 或对话',
            '• /now <文本>：插话（打断当前进行中的轮次）',
            '• /allow <openid> [昵称]：授权同事为 member',
            '• /status：查看连接状态、当前绑定与排队数',
            '• /unbind：解除当前 owner 绑定'
          ].join('\n')
        )
        return
      }

      case '/status': {
        await this.replyText(
          msg,
          [
            `连接状态：${this.deps.getConnectionStatus()}`,
            `当前 Bot：${binding.bot}`,
            `会话 ID：${binding.sessionId}`,
            `本会话排队：${this.getSessionQueueDepth(binding.sessionId)}（总排队：${this.getTotalQueueDepth()}）`
          ].join('\n')
        )
        return
      }

      case '/bots': {
        try {
          const bots = await this.deps.orcaBridge.listBots()
          if (bots.length === 0) {
            await this.replyText(msg, '当前没有可用 bot。')
            return
          }
          const lines = bots.map(
            (b, i) => `${i + 1}. ${b.name} (${b.agent}${b.paused ? ' · 已暂停' : ''}) - ${b.chats?.count ?? 0} 个对话`
          )
          await this.replyText(msg, `可用 Bot：\n${lines.join('\n')}`)
        } catch (err) {
          await this.replyText(msg, `获取 bot 列表失败：${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }

      case '/chats': {
        try {
          const chats = await this.deps.orcaBridge.listBotChats(binding.bot)
          if (chats.length === 0) {
            await this.replyText(msg, `Bot「${binding.bot}」暂无对话。`)
            return
          }
          const lines = chats.slice(0, 10).map((c, i) => {
            const snippet = c.lastAssistantMessage
              ? c.lastAssistantMessage.replace(/\s+/g, ' ').slice(0, 36)
              : '（暂无回复）'
            const homeMark = c.home ? ' [Home]' : ''
            const mark = normalizeSessionId(c.orcaSessionId) === normalizeSessionId(binding.sessionId) ? ' [当前]' : ''
            return `${i + 1}. ${c.title || c.orcaSessionId.slice(0, 8)}${homeMark}${mark}\n   ID: ${c.orcaSessionId.slice(0, 8)} | ${snippet}`
          })
          await this.replyText(msg, `「${binding.bot}」最近对话：\n${lines.join('\n')}`)
        } catch (err) {
          await this.replyText(msg, `获取对话列表失败：${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }

      case '/use': {
        const botName = rest[0]?.trim()
        const chatSelector = rest[1]?.trim()
        if (!botName) {
          await this.replyText(msg, '用法：/use <bot名称> [会话序号或ID前缀]')
          return
        }
        try {
          const chats = await this.deps.orcaBridge.listBotChats(botName)
          if (chats.length === 0) {
            await this.replyText(msg, `未找到 bot「${botName}」的对话，请先用 /bots 确认名称。`)
            return
          }
          let chosen = chats.find((c) => c.home && !c.closed) ?? chats[0]
          if (chatSelector) {
            const idx = Number(chatSelector)
            if (Number.isInteger(idx) && idx >= 1 && idx <= chats.length) {
              chosen = chats[idx - 1]
            } else {
              const found = chats.find(
                (c) =>
                  c.orcaSessionId.startsWith(chatSelector) ||
                  normalizeSessionId(c.orcaSessionId).startsWith(chatSelector)
              )
              if (!found) {
                await this.replyText(msg, `在「${botName}」中未匹配到对话：${chatSelector}`)
                return
              }
              chosen = found
            }
          }
          const state = this.deps.getState()
          const targetBinding = state.bindings.find((b) => b.scope === binding.scope)
          if (targetBinding) {
            targetBinding.bot = botName
            targetBinding.sessionId = normalizeSessionId(chosen.orcaSessionId)
            await this.deps.saveState(state)
            this.deps.onStateChanged?.()
          }
          await this.replyText(
            msg,
            `已切换至 Bot「${botName}」，会话：${chosen.title || chosen.orcaSessionId.slice(0, 8)} (${chosen.orcaSessionId.slice(0, 8)})`
          )
        } catch (err) {
          await this.replyText(msg, `切换失败：${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }

      case '/now': {
        if (!argText) {
          await this.replyText(msg, '用法：/now <要插话的内容>')
          return
        }
        // /now steers immediately, bypassing the serial queue
        await this.forwardToOrca(msg, binding, 'owner', argText, { now: true })
        return
      }

      case '/allow': {
        await this.handleAllowCommand(msg, content)
        return
      }

      case '/unbind': {
        await this.removeBinding(binding.scope)
        await this.replyText(msg, '已解除绑定。如需重新使用，请在 Orca 面板生成新的配对码。')
        return
      }

      default: {
        await this.replyText(msg, `未知指令 ${cmd}，发送 /help 查看可用指令。`)
      }
    }
  }

  private async ensureGroupBinding(groupCfg: GroupConfig): Promise<Binding> {
    const state = this.deps.getState()
    const scope: BindingScope = `group:${groupCfg.groupOpenid}`
    const existing = state.bindings.find((b) => b.scope === scope)
    const groupLabel = groupCfg.name || groupCfg.groupOpenid.slice(0, 8)

    // If owner explicitly chose a chat in the panel, use it; otherwise reuse existing or default to bot's Home Chat.
    // Note: Orca plugin workers have no terminal handle, so they cannot create a new bot-identity chat via `orchestration send --chat new`.
    const bot = await this.deps.orcaBridge.resolveBotName(groupCfg.bot || this.deps.getSettings().defaultBot)
    if (groupCfg.bot !== bot) {
      groupCfg.bot = bot
    }
    let sessionId = groupCfg.sessionId || existing?.sessionId
    if (!sessionId) {
      const homeChat = await this.deps.orcaBridge.findHomeChat(bot)
      if (!homeChat) {
        throw new Error(`未找到 Bot「${bot}」的可用对话，请先在 Orca 中打开该 Bot 的对话`)
      }
      sessionId = normalizeSessionId(homeChat.orcaSessionId)
      groupCfg.sessionId = sessionId
    }

    const binding: Binding = {
      scope,
      kind: 'group',
      targetId: groupCfg.groupOpenid,
      bot,
      sessionId,
      role: 'member',
      enabled: groupCfg.enabled,
      label: groupLabel,
      createdAt: existing?.createdAt ?? this.now()
    }
    state.bindings = state.bindings.filter((b) => b.scope !== scope)
    state.bindings.push(binding)
    await this.deps.saveState(state)
    this.deps.onStateChanged?.()
    return binding
  }

  private async ensureMemberC2CBinding(member: MemberAuth): Promise<Binding> {
    const state = this.deps.getState()
    const scope: BindingScope = `c2c:${member.openid}`
    const existing = state.bindings.find((b) => b.scope === scope)
    if (existing && existing.sessionId) {
      return existing
    }

    const settings = this.deps.getSettings()
    const botName = await this.deps.orcaBridge.resolveBotName(settings.defaultBot)
    const label = member.nickname || member.openid.slice(0, 8)
    const homeChat = await this.deps.orcaBridge.findHomeChat(botName)
    if (!homeChat) {
      throw new Error(`未找到 Bot「${botName}」的可用对话`)
    }
    const sessionId = normalizeSessionId(homeChat.orcaSessionId)

    const binding: Binding = {
      scope,
      kind: 'c2c',
      targetId: member.openid,
      bot: botName,
      sessionId,
      role: 'member',
      enabled: true,
      label,
      createdAt: this.now()
    }
    state.bindings.push(binding)
    await this.deps.saveState(state)
    this.deps.onStateChanged?.()
    return binding
  }

  private enqueueAndForward(
    msg: InboundQQMessage,
    binding: Binding,
    role: 'owner' | 'member',
    text: string,
    meta: { groupName?: string; memberName?: string } = {}
  ): Promise<void> {
    const key = normalizeSessionId(binding.sessionId)
    const prev = this.sessionQueues.get(key) ?? Promise.resolve()
    this.sessionQueueCounts.set(key, (this.sessionQueueCounts.get(key) ?? 0) + 1)
    this.deps.onStateChanged?.()

    const next = prev
      .catch(() => undefined)
      .then(async () => {
        try {
          await this.forwardToOrca(msg, binding, role, text, meta)
        } finally {
          const left = Math.max(0, (this.sessionQueueCounts.get(key) ?? 1) - 1)
          if (left === 0) {
            this.sessionQueueCounts.delete(key)
          } else {
            this.sessionQueueCounts.set(key, left)
          }
          this.deps.onStateChanged?.()
        }
      })

    this.sessionQueues.set(key, next)
    return next
  }

  private async forwardToOrca(
    msg: InboundQQMessage,
    binding: Binding,
    role: 'owner' | 'member',
    text: string,
    options: { now?: boolean; groupName?: string; memberName?: string } = {}
  ): Promise<void> {
    const target: DeliveryTarget =
      msg.kind === 'c2c'
        ? { kind: 'c2c', targetId: msg.authorOpenid }
        : { kind: 'group', targetId: msg.groupOpenid || '' }

    const prefix = formatSourcePrefix({
      role,
      kind: msg.kind,
      groupName: options.groupName,
      memberName: options.memberName
    })

    // 0. Download inbound attachments & resolve quoted/recent attachments
    const { downloaded, errors: downloadErrors } = await this.downloadInboundAttachments(msg, binding.scope)
    let resolvedRefAttachments: DownloadedAttachment[] = []
    let missingFileHint = ''

    if (downloaded.length === 0) {
      const refRes = this.attachmentCache.resolveReferenced({
        scope: binding.scope,
        refMsgId: msg.refMsgId,
        refMsgIdx: msg.refMsgIdx,
        content: text
      })
      if (refRes.attachments.length > 0) {
        resolvedRefAttachments = refRes.attachments
      } else if (
        msg.kind === 'group' &&
        this.attachmentCache.looksLikeMissingFileIntent(text, Boolean(msg.refMsgId || msg.refMsgIdx))
      ) {
        missingFileHint =
          '\n（提示：QQ 群发文件不能同时 @机器人：请私聊先发文件再发要求；如需在群里直接处理文件，需在 QQ 开放平台开通「接收群聊中所有消息」并在群内授权。）'
      }
    }

    // Archive @ group message too & attach recent group history context for the bot
    let groupHistoryBlock = ''
    if (msg.kind === 'group' && msg.groupOpenid) {
      try {
        await this.groupArchive.append(msg.groupOpenid, {
          ts: msg.timestamp,
          isoTime: new Date(msg.timestamp).toISOString(),
          msgId: msg.msgId,
          msgIdx: msg.msgIdx,
          isAt: true,
          authorOpenid: msg.authorOpenid,
          authorName: options.memberName || (role === 'owner' ? 'Owner' : msg.authorOpenid.slice(0, 8)),
          content: text,
          attachments: downloaded.map((d) => ({
            filename: d.filename,
            contentType: d.contentType,
            size: d.size,
            localPath: d.localPath
          }))
        })
        const recent = await this.groupArchive.readRecent(msg.groupOpenid, { excludeMsgId: msg.msgId })
        const archiveDir = this.groupArchive.getGroupDir(msg.groupOpenid)
        if (recent.length > 0) {
          const digest = formatArchiveDigest(recent, 2200)
          groupHistoryBlock = `\n\n[群历史归档目录] ${archiveDir}\n[最近群聊摘录（共 ${recent.length} 条，如需更早记录请读取上述目录中的 YYYY-MM-DD.jsonl）]\n${digest}`
        } else {
          groupHistoryBlock = `\n\n[群历史归档目录] ${archiveDir}`
        }
      } catch (err) {
        this.log('warn', `读写群历史归档失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const attachmentLines: string[] = [
      ...downloaded.map((a) => formatAttachmentForBot(a, '附件')),
      ...resolvedRefAttachments.map((a) => formatAttachmentForBot(a, '引用/最近附件'))
    ]
    const bodyParts = [text || '（发送了附件）']
    if (attachmentLines.length > 0) {
      bodyParts.push(attachmentLines.join('\n'))
    }
    const outboxHint = `\n[出站文件指引] 如需回传生成的文件到 QQ，请保存到 ${getDefaultOutboxRoot()}/ 并附上绝对路径。`
    const prefixedText = `${prefix} ${bodyParts.join('\n')}${outboxHint}${groupHistoryBlock}`

    // 1. Passive ack receipt (1/4 in C2C, 1/5 in Group)
    const ackBase = options.now
      ? `收到插话，正在通知 ${binding.bot}…`
      : `收到，${binding.bot}处理中…`
    const downloadFailSuffix =
      downloadErrors.length > 0 ? `\n（部分附件下载失败：${downloadErrors.join('；')}）` : ''
    await this.deps.delivery.sendAck(
      target,
      msg.msgId,
      msg.timestamp,
      `${ackBase}${downloadFailSuffix}${missingFileHint}`
    )

    // 2. Capture baseline entry count before send
    let baselineCount = 0
    try {
      const before = await this.deps.orcaBridge.readEntries(binding.sessionId, 40)
      baselineCount = before.entries.length
    } catch {
      // non-fatal
    }

    // 3. Send to Orca (capture turnStartedAt so outbound files only include files created/modified in this turn)
    const turnStartedAt = this.now()
    const state = this.deps.getState()
    const existingPending = state.pending.find((p) => p.msgId === msg.msgId)
    let sendRes
    try {
      sendRes = await this.deps.orcaBridge.sendMessage(binding.sessionId, prefixedText, {
        now: options.now,
        retryRequestId: existingPending?.requestId
      })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      this.log('error', `转发至 Orca 失败: ${reason}`)
      await this.deps.delivery.deliverChunks(target, msg.msgId, msg.timestamp, [
        `发送给 ${binding.bot} 失败：${reason}`
      ])
      return
    }

    // Persist pending request for crash recovery / idempotency
    if (!existingPending) {
      state.pending.push({
        msgId: msg.msgId,
        scope: binding.scope,
        requestId: sendRes.requestId,
        deadline: msg.timestamp + 60 * 60 * 1000,
        createdAt: this.now()
      })
      await this.deps.saveState(state)
    }

    try {
      // 4. Wait for turn completion (loops if >600s)
      const waitRes = await this.deps.orcaBridge.waitForTurn(sendRes.requestId)
      if (waitRes.status !== 'done' && waitRes.status !== 'shared') {
        const notice =
          waitRes.status === 'timed_out'
            ? `${binding.bot} 仍在处理中（已超过等待上限），完成后请在 Orca 查看。`
            : `${binding.bot} 本轮状态为 ${waitRes.status}，详见 Orca。`
        await this.deps.delivery.deliverChunks(target, msg.msgId, msg.timestamp, [notice])
        return
      }

      // 5. Read new assistant reply only
      const after = await this.deps.orcaBridge.readEntries(binding.sessionId, 60)
      const rawReply = extractAssistantReply(after.entries, prefixedText, baselineCount)

      // 6. Resolve outbound local files (strict whitelist + mtime >= turnStartedAt + hard-deny)
      const outbound = resolveAllowedOutboundFiles(rawReply, {
        allowedRoots: this.deps.allowedOutboundRoots,
        allowedExtensions: this.deps.allowedOutboundExtensions,
        maxSizeBytes: this.deps.maxOutboundBytes ?? DEFAULT_MAX_OUTBOUND_BYTES,
        minMtimeMs: turnStartedAt
      })
      const blockedOutbound = outbound.rejected.filter(
        (rej) => rej.reason !== 'not_found' && rej.reason !== 'not_file'
      )
      for (const rej of blockedOutbound) {
        this.log('warn', `拒绝出站上传文件 (${rej.reason}): ${rej.detail}`)
      }

      // 7. Render, redact, and chunk text
      const settings = this.deps.getSettings()
      const rendered = renderForQQ(rawReply, {
        redactLevel: settings.redactLevel,
        maxChunkLength: 1200
      })

      // 8. Deliver text via passive reply budget -> proactive fallback
      const outcome = await this.deps.delivery.deliverChunks(
        target,
        msg.msgId,
        msg.timestamp,
        rendered.chunks
      )

      if (outcome.proactiveFailed) {
        this.log('warn', `QQ 主动推送失败 (${shortId(binding.scope)}): ${outcome.errors.join('; ')}`)
      }

      // 9. Upload & deliver allowed outbound files (with graceful degradation)
      const notices: string[] = []
      if (blockedOutbound.length > 0) {
        notices.push('有文件未回传，请在 Orca 中查看')
      }
      for (const file of outbound.allowed) {
        const mediaRes = await this.deps.delivery.deliverMediaFile(target, file, {
          msgId: msg.msgId,
          receivedAt: msg.timestamp
        })
        if (!mediaRes.ok) {
          this.log('warn', `出站文件 ${file.filename} 发送失败，已降级提示: ${mediaRes.error || 'unknown'}`)
          if (mediaRes.degradedNotice) {
            notices.push(mediaRes.degradedNotice)
          }
        }
      }
      if (notices.length > 0) {
        await this.deps.delivery.deliverChunks(target, msg.msgId, msg.timestamp, [
          notices.join('\n')
        ])
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      this.log('error', `等待或回传回复失败: ${reason}`)
      await this.deps.delivery.deliverChunks(target, msg.msgId, msg.timestamp, [
        `处理异常：${reason}（详见 Orca）`
      ])
    } finally {
      const latest = this.deps.getState()
      latest.pending = latest.pending.filter((p) => p.msgId !== msg.msgId)
      await this.deps.saveState(latest)
    }
  }
}
