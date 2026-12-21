import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  formatAttachmentForBot,
  RecentAttachmentCache,
  saveAttachmentBuffer
} from '../../attachments'
import { extractAssistantReply, normalizeSessionId, type OrcaBridge } from '../../orca-bridge'
import {
  DEFAULT_MAX_OUTBOUND_BYTES,
  getDefaultOutboxRoot,
  resolveAllowedOutboundFiles
} from '../../outbound-files'
import { renderForQQ } from '../../renderer'
import type {
  Binding,
  BindingScope,
  BridgeSettings,
  DownloadedAttachment,
  PersistedState,
  WeChatChannelStatus
} from '../../types'
import {
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_ILINK_CDN_BASE_URL,
  MessageItemType,
  MessageType,
  type WeChatILinkApi,
  type WeixinMessage,
  type WeixinMessageItem
} from './api'

export interface WeChatRouterDeps {
  getState: () => PersistedState
  saveState: (next: PersistedState) => Promise<void>
  getSettings: () => BridgeSettings
  getBotToken: () => Promise<string | null>
  getStatus: () => WeChatChannelStatus
  api: WeChatILinkApi
  orcaBridge: OrcaBridge
  onLog: (level: 'info' | 'warn' | 'error', message: string) => void
  onStateChanged: () => void
  inboxRoot?: string
  outboundWhitelistRoots?: readonly string[]
  attachmentCache?: RecentAttachmentCache
  now?: () => number
}

export function extractWeChatText(items?: WeixinMessageItem[]): string {
  if (!items || items.length === 0) return ''
  const parts: string[] = []
  for (const item of items) {
    if (item.type === MessageItemType.TEXT && item.text_item?.text) {
      parts.push(item.text_item.text)
    } else if (item.type === MessageItemType.VOICE && item.voice_item?.text) {
      parts.push(item.voice_item.text)
    }
  }
  return parts.join('\n').trim()
}

export function extractWeChatMediaItems(items?: WeixinMessageItem[]): WeixinMessageItem[] {
  if (!items || items.length === 0) return []
  return items.filter(
    (item) =>
      item.type === MessageItemType.IMAGE ||
      item.type === MessageItemType.FILE ||
      item.type === MessageItemType.VIDEO ||
      (item.type === MessageItemType.VOICE && !item.voice_item?.text)
  )
}

export class WeChatRouter {
  private readonly deps: WeChatRouterDeps
  private readonly now: () => number
  private readonly attachmentCache: RecentAttachmentCache
  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly queueDepths = new Map<string, number>()

  constructor(deps: WeChatRouterDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.attachmentCache = deps.attachmentCache ?? new RecentAttachmentCache({ now: this.now })
  }

  getTotalQueueDepth(): number {
    let total = 0
    for (const d of this.queueDepths.values()) total += d
    return total
  }

  clearCachedAttachments(): void {
    this.attachmentCache.clearScopePrefix('wechat:')
  }

  private enqueue(sessionKey: string, task: () => Promise<void>): Promise<void> {
    const prev = this.sessionQueues.get(sessionKey) ?? Promise.resolve()
    this.queueDepths.set(sessionKey, (this.queueDepths.get(sessionKey) ?? 0) + 1)

    const next = prev
      .catch(() => undefined)
      .then(async () => {
        try {
          await task()
        } finally {
          const cur = (this.queueDepths.get(sessionKey) ?? 1) - 1
          if (cur <= 0) this.queueDepths.delete(sessionKey)
          else this.queueDepths.set(sessionKey, cur)
        }
      })

    this.sessionQueues.set(sessionKey, next)
    void next.finally(() => {
      if (this.sessionQueues.get(sessionKey) === next) {
        this.sessionQueues.delete(sessionKey)
      }
    })
    return next
  }

  private async sendReplyText(toUserId: string, text: string, contextToken?: string): Promise<void> {
    const account = this.deps.getState().wechat.account
    const token = await this.deps.getBotToken()
    if (!account || !token) return

    const rendered = renderForQQ(text, {
      redactLevel: this.deps.getSettings().redactLevel,
      maxChunkLength: 1500,
      maxChunks: 6
    })
    for (const chunk of rendered.chunks) {
      await this.deps.api.sendTextMessage({
        baseUrl: account.baseUrl || DEFAULT_ILINK_BASE_URL,
        token,
        toUserId,
        text: chunk,
        contextToken
      })
    }
  }

  private async resolveHomeSessionId(bot: string): Promise<string> {
    const home = await this.deps.orcaBridge.findHomeChat(bot)
    if (home?.orcaSessionId) {
      return normalizeSessionId(home.orcaSessionId)
    }
    return this.deps.orcaBridge.createBotChat(bot, '微信 & QQ Bridge 微信对话', '由微信 & QQ Bridge 微信私聊创建')
  }

  private async ensureOwnerBinding(userId: string): Promise<Binding> {
    const state = this.deps.getState()
    const scope: BindingScope = `wechat:${userId}`
    const existing = state.bindings.find((b) => b.scope === scope)
    if (existing) return existing

    const bot = await this.deps.orcaBridge.resolveBotName(this.deps.getSettings().defaultBot)
    const homeSessionId = await this.resolveHomeSessionId(bot)
    const binding: Binding = {
      scope,
      kind: 'wechat',
      targetId: userId,
      bot,
      sessionId: homeSessionId,
      role: 'owner',
      enabled: true,
      label: '微信 Owner 私聊',
      createdAt: this.now()
    }
    state.bindings.push(binding)
    await this.deps.saveState(state)
    this.deps.onStateChanged()
    return binding
  }

  async handleMessage(msg: WeixinMessage): Promise<void> {
    // Only process user-originated messages
    if (msg.message_type !== undefined && msg.message_type !== MessageType.USER) {
      return
    }

    const state = this.deps.getState()
    const account = state.wechat.account
    if (!account) {
      return
    }

    const fromUserId = (msg.from_user_id || '').trim()
    if (!fromUserId) return

    // Strict identity gate: ONLY allow the owner who scanned & bound this WeChat account
    if (fromUserId !== account.ilinkUserId) {
      this.deps.onLog('warn', `拒绝未授权微信来源消息: from=${fromUserId.slice(0, 10)}…`)
      return
    }

    // Cache latest context_token for outbound replies
    const contextToken = msg.context_token || state.wechat.lastContextToken
    if (msg.context_token && msg.context_token !== state.wechat.lastContextToken) {
      state.wechat.lastContextToken = msg.context_token
      await this.deps.saveState(state)
    }

    const scope: BindingScope = `wechat:${fromUserId}`
    const text = extractWeChatText(msg.item_list)
    const mediaItems = extractWeChatMediaItems(msg.item_list)

    if (!text && mediaItems.length === 0) {
      return
    }

    // Download & decrypt any inbound media items into inbox/wechat_<user>/YYYY-MM-DD/
    const downloaded: DownloadedAttachment[] = []
    const downloadFailures: string[] = []
    const cdnBaseUrl = account.cdnBaseUrl || DEFAULT_ILINK_CDN_BASE_URL

    for (const item of mediaItems) {
      try {
        const res = await this.deps.api.downloadMediaItem({ item, cdnBaseUrl })
        if (!res) continue
        const saved = await saveAttachmentBuffer(res.buffer, {
          inboxRoot: this.deps.inboxRoot,
          scope: `wechat_${fromUserId}`,
          filename: res.filename,
          contentType: res.contentType,
          maxSizeBytes: DEFAULT_MAX_ATTACHMENT_BYTES,
          now: this.now
        })
        downloaded.push(saved)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        downloadFailures.push(reason)
        this.deps.onLog('warn', `下载/解密微信入站媒体失败: ${reason}`)
      }
    }

    if (downloaded.length > 0) {
      this.attachmentCache.record(scope, msg.message_id || String(this.now()), downloaded)
    }

    // Anti-disorder optimization: pure file/image message without text
    // Cache files and immediately acknowledge without wasting a bot turn!
    if (!text && downloaded.length > 0) {
      this.attachmentCache.recordPending(scope, downloaded)
      const names = downloaded.map((d) => d.filename).join('、')
      this.deps.onLog('info', `微信收到纯文件消息（已缓存待指令）: ${names}`)
      await this.sendReplyText(
        fromUserId,
        `已收到文件：${names}，请直接发消息告诉我如何处理`,
        contextToken
      )
      return
    }

    if (!text && downloadFailures.length > 0) {
      await this.sendReplyText(
        fromUserId,
        `附件下载失败：${downloadFailures[0]}`,
        contextToken
      )
      return
    }

    // Handle unified slash commands before forwarding to bot
    if (text.startsWith('/')) {
      const handled = await this.handleCommand(fromUserId, text, contextToken)
      if (handled) return
    }

    // Normal text message (optionally with newly downloaded media + any pending cached files)
    const pendingFiles = this.attachmentCache.consumePending(scope)
    const allAttachments = [...pendingFiles, ...downloaded]

    const binding = await this.ensureOwnerBinding(fromUserId).catch(async (err: unknown) => {
      const reason = err instanceof Error ? err.message : String(err)
      this.deps.onLog('error', `微信定位目标 Bot 对话失败: ${reason}`)
      await this.sendReplyText(fromUserId, `定位目标 Bot 对话失败：${reason}`, contextToken).catch(() => undefined)
      return null
    })
    if (!binding) return
    await this.enqueue(binding.sessionId, async () => {
      await this.forwardToBot(binding, fromUserId, text, allAttachments, contextToken)
    })
  }

  private async handleCommand(
    userId: string,
    rawText: string,
    contextToken?: string
  ): Promise<boolean> {
    const trimmed = rawText.trim()
    const [cmdRaw, ...rest] = trimmed.split(/\s+/)
    const cmd = cmdRaw.toLowerCase()
    const arg = rest.join(' ').trim()

    if (cmd === '/help') {
      await this.sendReplyText(
        userId,
        [
          '微信 & QQ Bridge（微信私聊）可用指令：',
          '/bots - 查看可用 Orca Bot 列表',
          '/use <bot名称> - 切换当前绑定的 Bot（默认进入其 Home 对话）',
          '/chats - 列出当前 Bot 的对话列表',
          '/chats <序号或ID> - 切换到指定对话',
          '/now <消息> - 立即插队发送给当前 Bot',
          '/status - 查看当前绑定与连接状态',
          '/help - 查看本帮助'
        ].join('\n'),
        contextToken
      )
      return true
    }

    if (cmd === '/status') {
      const state = this.deps.getState()
      const scope: BindingScope = `wechat:${userId}`
      const binding = state.bindings.find((b) => b.scope === scope)
      const status = this.deps.getStatus()
      await this.sendReplyText(
        userId,
        [
          `微信渠道状态：${status}`,
          `当前 Bot：${binding?.bot || this.deps.getSettings().defaultBot || '（自动选择第一个可用 Bot）'}`,
          `当前会话：${binding?.sessionId || '（首条消息自动绑定 Home 对话）'}`,
          `排队任务：${this.getTotalQueueDepth()}`
        ].join('\n'),
        contextToken
      )
      return true
    }

    if (cmd === '/bots') {
      try {
        const bots = await this.deps.orcaBridge.listBots()
        if (bots.length === 0) {
          await this.sendReplyText(userId, '当前未找到可用的 Orca Bot。', contextToken)
        } else {
          const lines = bots.map((b, i) => `${i + 1}. ${b.name}${b.agent ? ` (${b.agent}${b.paused ? ' · 已暂停' : ''})` : ''}`)
          await this.sendReplyText(userId, `可用 Bot：\n${lines.join('\n')}\n\n发送 /use <名称> 切换。`, contextToken)
        }
      } catch (err) {
        await this.sendReplyText(
          userId,
          `获取 Bot 列表失败：${err instanceof Error ? err.message : String(err)}`,
          contextToken
        )
      }
      return true
    }

    if (cmd === '/use') {
      if (!arg) {
        await this.sendReplyText(userId, '用法：/use <Bot名称>', contextToken)
        return true
      }
      try {
        const sessionId = await this.resolveHomeSessionId(arg)
        const state = this.deps.getState()
        const scope: BindingScope = `wechat:${userId}`
        const existing = state.bindings.find((b) => b.scope === scope)
        if (existing) {
          existing.bot = arg
          existing.sessionId = sessionId
        } else {
          state.bindings.push({
            scope,
            kind: 'wechat',
            targetId: userId,
            bot: arg,
            sessionId,
            role: 'owner',
            enabled: true,
            label: '微信 Owner 私聊',
            createdAt: this.now()
          })
        }
        await this.deps.saveState(state)
        this.deps.onStateChanged()
        await this.sendReplyText(userId, `已切换到 Bot「${arg}」（Home 对话）。`, contextToken)
      } catch (err) {
        await this.sendReplyText(
          userId,
          `切换 Bot 失败：${err instanceof Error ? err.message : String(err)}`,
          contextToken
        )
      }
      return true
    }

    if (cmd === '/chats') {
      try {
        const binding = await this.ensureOwnerBinding(userId)
        const chats = await this.deps.orcaBridge.listBotChats(binding.bot)
        if (!arg) {
          if (chats.length === 0) {
            await this.sendReplyText(userId, `Bot「${binding.bot}」暂无对话记录。`, contextToken)
          } else {
            const lines = chats.slice(0, 12).map((c, idx) => {
              const sid = normalizeSessionId(c.orcaSessionId)
              const mark = sid === binding.sessionId ? ' [当前]' : ''
              const homeMark = c.home ? ' (Home)' : ''
              return `${idx + 1}. ${c.title || sid.slice(0, 12)}${homeMark}${mark}`
            })
            await this.sendReplyText(
              userId,
              `Bot「${binding.bot}」对话列表：\n${lines.join('\n')}\n\n发送 /chats <序号> 切换。`,
              contextToken
            )
          }
          return true
        }

        const idx = Number.parseInt(arg, 10)
        let targetSessionId = ''
        if (Number.isInteger(idx) && idx >= 1 && idx <= chats.length) {
          targetSessionId = normalizeSessionId(chats[idx - 1].orcaSessionId)
        } else {
          const matched = chats.find(
            (c) => c.orcaSessionId === arg || normalizeSessionId(c.orcaSessionId) === normalizeSessionId(arg)
          )
          if (matched) targetSessionId = normalizeSessionId(matched.orcaSessionId)
        }
        if (!targetSessionId) {
          await this.sendReplyText(userId, `未找到对话「${arg}」，请先发 /chats 查看序号。`, contextToken)
          return true
        }
        binding.sessionId = targetSessionId
        await this.deps.saveState(this.deps.getState())
        this.deps.onStateChanged()
        await this.sendReplyText(userId, `已切换到对话：${targetSessionId}`, contextToken)
      } catch (err) {
        await this.sendReplyText(
          userId,
          `操作对话列表失败：${err instanceof Error ? err.message : String(err)}`,
          contextToken
        )
      }
      return true
    }

    if (cmd === '/now') {
      if (!arg) {
        await this.sendReplyText(userId, '用法：/now <要立即发送给 Bot 的内容>', contextToken)
        return true
      }
      const binding = await this.ensureOwnerBinding(userId)
      const pendingFiles = this.attachmentCache.consumePending(`wechat:${userId}`)
      await this.forwardToBot(binding, userId, arg, pendingFiles, contextToken, { now: true })
      return true
    }

    return false
  }

  private async forwardToBot(
    binding: Binding,
    userId: string,
    text: string,
    attachments: DownloadedAttachment[],
    contextToken?: string,
    options: { now?: boolean } = {}
  ): Promise<void> {
    const turnStartedAt = this.now()
    const outboxRoot = getDefaultOutboxRoot()

    const parts: string[] = [
      '[来自微信·已验证 owner]',
      text
    ]
    if (attachments.length > 0) {
      parts.push(
        '',
        ...attachments.map((a) => formatAttachmentForBot(a, '微信入站附件'))
      )
    }
    parts.push(
      '',
      `[出站文件指引] 如需把生成的文件发回微信，请优先保存到 ${outboxRoot}/ 并在回复中写出完整路径。`
    )
    const composedMessage = parts.join('\n')

    try {
      const sendRes = await this.deps.orcaBridge.sendMessage(binding.sessionId, composedMessage, {
        now: options.now
      })
      const waitRes = await this.deps.orcaBridge.waitForTurn(sendRes.requestId)
      if (waitRes.status !== 'done' && waitRes.status !== 'shared') {
        const notice =
          waitRes.status === 'timed_out'
            ? `${binding.bot} 仍在处理中（已超过等待上限），完成后请在 Orca 查看。`
            : `${binding.bot} 本轮状态为 ${waitRes.status}，详见 Orca。`
        await this.sendReplyText(userId, notice, contextToken)
        return
      }
      const { entries } = await this.deps.orcaBridge.readEntries(binding.sessionId, 40)
      const reply = extractAssistantReply(entries, composedMessage)
      if (!reply) {
        await this.sendReplyText(userId, 'Bot 已处理完成，但未返回文本内容。', contextToken)
        return
      }

      // Send text reply (redacted & chunked)
      await this.sendReplyText(userId, reply, contextToken)

      // Check and upload any safe, freshly-created outbound files
      const { allowed, rejected } = resolveAllowedOutboundFiles(reply, {
        allowedRoots: this.deps.outboundWhitelistRoots,
        maxSizeBytes: DEFAULT_MAX_OUTBOUND_BYTES,
        minMtimeMs: turnStartedAt
      })

      for (const r of rejected) {
        this.deps.onLog('info', `微信出站文件拦截 (${r.reason}): ${r.filename} — ${r.detail}`)
      }

      if (allowed.length > 0) {
        const account = this.deps.getState().wechat.account
        const token = await this.deps.getBotToken()
        if (account && token) {
          for (const candidate of allowed) {
            try {
              await this.deps.api.uploadAndSendMediaFile({
                baseUrl: account.baseUrl || DEFAULT_ILINK_BASE_URL,
                cdnBaseUrl: account.cdnBaseUrl || DEFAULT_ILINK_CDN_BASE_URL,
                token,
                toUserId: userId,
                filePath: candidate.resolvedPath,
                filename: candidate.filename,
                contextToken
              })
              this.deps.onLog('info', `已通过微信 CDN 回传文件：${candidate.filename}`)
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err)
              this.deps.onLog('warn', `微信出站文件上传失败 (${candidate.filename}): ${reason}`)
              await this.sendReplyText(
                userId,
                `文件已生成，请在 Orca 中查看：${candidate.filename}`,
                contextToken
              )
            }
          }
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      this.deps.onLog('error', `微信转发至 Bot 失败: ${reason}`)
      try {
        await this.sendReplyText(userId, `处理失败：${reason.slice(0, 180)}`, contextToken)
      } catch {
        // ignore reply failure
      }
    }
  }
}
