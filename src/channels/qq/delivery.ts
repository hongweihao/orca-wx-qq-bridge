import fs from 'node:fs/promises'
import type { QQMediaFileType } from '../../outbound-files'

export interface DeliveryTarget {
  kind: 'c2c' | 'group'
  /** user_openid for c2c, group_openid for group */
  targetId: string
}

export interface SendMessagePayload {
  content?: string
  msg_type: 0 | 7
  msg_id?: string
  msg_seq?: number
  media?: { file_info: string }
}

export interface UploadMediaPayload {
  file_type: QQMediaFileType
  file_data: string
  srv_send_msg: false
  file_name?: string
}

export interface UploadMediaResult {
  ok: boolean
  status: number
  fileInfo?: string
  body?: unknown
  error?: string
}

export type MediaUploader = (
  target: DeliveryTarget,
  payload: UploadMediaPayload
) => Promise<UploadMediaResult>

export interface SendTransportResult {
  ok: boolean
  status: number
  body?: unknown
  error?: string
}

export type MessageTransport = (
  target: DeliveryTarget,
  payload: SendMessagePayload
) => Promise<SendTransportResult>

export interface DeliveryOptions {
  /** Passive reply window in ms (QQ official default: 60 minutes) */
  passiveWindowMs?: number
  /** Max passive replies per C2C msg_id (default: 4 = 1 ack + up to 3 chunks) */
  c2cPassiveBudget?: number
  /** Max passive replies per Group msg_id (default: 5 = 1 ack + up to 4 chunks) */
  groupPassiveBudget?: number
  now?: () => number
  mediaUploader?: MediaUploader
}

export interface MediaDeliveryResult {
  ok: boolean
  filename: string
  mode?: 'passive' | 'proactive'
  degradedNotice?: string
  error?: string
}

export interface DeliveryOutcome {
  sentCount: number
  passiveUsed: number
  proactiveUsed: number
  proactiveFailed: boolean
  fallbackNotice?: string
  errors: string[]
}

interface MsgBudgetState {
  usedPassive: number
  nextSeq: number
  receivedAt: number
}

export const PASSIVE_WINDOW_MS = 60 * 60 * 1000
export const C2C_PASSIVE_BUDGET = 4
export const GROUP_PASSIVE_BUDGET = 5

export class QQDelivery {
  private readonly transport: MessageTransport
  private readonly mediaUploader?: MediaUploader
  private readonly passiveWindowMs: number
  private readonly c2cBudget: number
  private readonly groupBudget: number
  private readonly now: () => number
  private readonly budgets = new Map<string, MsgBudgetState>()

  constructor(transport: MessageTransport, options: DeliveryOptions = {}) {
    this.transport = transport
    this.mediaUploader = options.mediaUploader
    this.passiveWindowMs = options.passiveWindowMs ?? PASSIVE_WINDOW_MS
    this.c2cBudget = options.c2cPassiveBudget ?? C2C_PASSIVE_BUDGET
    this.groupBudget = options.groupPassiveBudget ?? GROUP_PASSIVE_BUDGET
    this.now = options.now ?? (() => Date.now())
  }

  private getBudgetLimit(kind: 'c2c' | 'group'): number {
    return kind === 'c2c' ? this.c2cBudget : this.groupBudget
  }

  private getOrCreateBudget(msgId: string, receivedAt: number): MsgBudgetState {
    let state = this.budgets.get(msgId)
    if (!state) {
      state = { usedPassive: 0, nextSeq: 1, receivedAt }
      this.budgets.set(msgId, state)
      this.pruneOldBudgets()
    }
    return state
  }

  private pruneOldBudgets(): void {
    if (this.budgets.size <= 500) return
    const cutoff = this.now() - this.passiveWindowMs * 2
    for (const [id, st] of this.budgets) {
      if (st.receivedAt < cutoff) {
        this.budgets.delete(id)
      }
    }
  }

  getBudgetInfo(msgId: string): { usedPassive: number; nextSeq: number } | undefined {
    const st = this.budgets.get(msgId)
    if (!st) return undefined
    return { usedPassive: st.usedPassive, nextSeq: st.nextSeq }
  }

  async sendAck(
    target: DeliveryTarget,
    msgId: string,
    receivedAt: number,
    text: string
  ): Promise<SendTransportResult> {
    const state = this.getOrCreateBudget(msgId, receivedAt)
    const limit = this.getBudgetLimit(target.kind)
    const withinWindow = this.now() - state.receivedAt < this.passiveWindowMs

    if (withinWindow && state.usedPassive < limit) {
      const seq = state.nextSeq++
      state.usedPassive += 1
      return this.transport(target, {
        content: text,
        msg_type: 0,
        msg_id: msgId,
        msg_seq: seq
      })
    }

    return this.transport(target, { content: text, msg_type: 0 })
  }

  async deliverChunks(
    target: DeliveryTarget,
    msgId: string,
    receivedAt: number,
    chunks: string[]
  ): Promise<DeliveryOutcome> {
    const state = this.getOrCreateBudget(msgId, receivedAt)
    const limit = this.getBudgetLimit(target.kind)

    let sentCount = 0
    let passiveUsed = 0
    let proactiveUsed = 0
    let proactiveFailed = false
    const errors: string[] = []

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]
      const withinWindow = this.now() - state.receivedAt < this.passiveWindowMs
      const canPassive = withinWindow && state.usedPassive < limit

      if (canPassive) {
        const seq = state.nextSeq++
        state.usedPassive += 1
        const res = await this.transport(target, {
          content: chunk,
          msg_type: 0,
          msg_id: msgId,
          msg_seq: seq
        })
        if (res.ok) {
          sentCount += 1
          passiveUsed += 1
          continue
        }
        errors.push(res.error || `passive HTTP ${res.status}`)
        // If passive send rejected (e.g. expired on server side), attempt proactive fallback
      }

      const proactiveRes = await this.transport(target, {
        content: chunk,
        msg_type: 0
      })
      if (proactiveRes.ok) {
        sentCount += 1
        proactiveUsed += 1
      } else {
        proactiveFailed = true
        errors.push(proactiveRes.error || `proactive HTTP ${proactiveRes.status}`)
        break
      }
    }

    const outcome: DeliveryOutcome = {
      sentCount,
      passiveUsed,
      proactiveUsed,
      proactiveFailed,
      errors
    }

    if (proactiveFailed) {
      outcome.fallbackNotice = '主动消息发送失败，完整结果已留在 Orca，请打开 Orca 查看（详见 Orca）。'
    }

    return outcome
  }

  async sendProactive(target: DeliveryTarget, content: string): Promise<SendTransportResult> {
    return this.transport(target, { content, msg_type: 0 })
  }

  async deliverMediaFile(
    target: DeliveryTarget,
    file: { resolvedPath: string; filename: string; fileType: QQMediaFileType },
    replyContext?: { msgId: string; receivedAt: number }
  ): Promise<MediaDeliveryResult> {
    if (!this.mediaUploader) {
      return {
        ok: false,
        filename: file.filename,
        degradedNotice: `文件已生成，请在 Orca 中查看：${file.filename}`,
        error: 'mediaUploader 未配置'
      }
    }

    let fileData: string
    try {
      const buf = await fs.readFile(file.resolvedPath)
      fileData = buf.toString('base64')
    } catch (err) {
      return {
        ok: false,
        filename: file.filename,
        degradedNotice: `文件已生成，请在 Orca 中查看：${file.filename}`,
        error: err instanceof Error ? err.message : String(err)
      }
    }

    const uploadRes = await this.mediaUploader(target, {
      file_type: file.fileType,
      file_data: fileData,
      srv_send_msg: false,
      file_name: file.filename
    })

    if (!uploadRes.ok || !uploadRes.fileInfo) {
      return {
        ok: false,
        filename: file.filename,
        degradedNotice: `文件已生成，请在 Orca 中查看：${file.filename}`,
        error: uploadRes.error || `上传富媒体失败 (HTTP ${uploadRes.status})`
      }
    }

    // Try passive msg_type=7 within budget & window if replyContext provided
    if (replyContext) {
      const state = this.getOrCreateBudget(replyContext.msgId, replyContext.receivedAt)
      const limit = this.getBudgetLimit(target.kind)
      const withinWindow = this.now() - state.receivedAt < this.passiveWindowMs
      if (withinWindow && state.usedPassive < limit) {
        const seq = state.nextSeq++
        state.usedPassive += 1
        const sendRes = await this.transport(target, {
          msg_type: 7,
          media: { file_info: uploadRes.fileInfo },
          msg_id: replyContext.msgId,
          msg_seq: seq
        })
        if (sendRes.ok) {
          return { ok: true, filename: file.filename, mode: 'passive' }
        }
      }
    }

    // Fallback to proactive msg_type=7
    const proactiveRes = await this.transport(target, {
      msg_type: 7,
      media: { file_info: uploadRes.fileInfo }
    })
    if (proactiveRes.ok) {
      return { ok: true, filename: file.filename, mode: 'proactive' }
    }

    return {
      ok: false,
      filename: file.filename,
      degradedNotice: `文件已生成，请在 Orca 中查看：${file.filename}`,
      error: proactiveRes.error || `发送富媒体消息失败 (HTTP ${proactiveRes.status})`
    }
  }
}

export function createQQMediaUploader(options: {
  getAccessToken: () => Promise<string>
  getApiBase: () => string
  fetchFn?: typeof globalThis.fetch
}): MediaUploader {
  const fetchFn = options.fetchFn ?? globalThis.fetch

  return async (target, payload) => {
    try {
      const token = await options.getAccessToken()
      const base = options.getApiBase().replace(/\/$/, '')
      const path =
        target.kind === 'c2c'
          ? `/v2/users/${encodeURIComponent(target.targetId)}/files`
          : `/v2/groups/${encodeURIComponent(target.targetId)}/files`

      const resp = await fetchFn(`${base}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `QQBot ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      })

      let body: unknown
      try {
        body = await resp.json()
      } catch {
        body = await resp.text().catch(() => undefined)
      }

      if (!resp.ok) {
        return {
          ok: false,
          status: resp.status,
          body,
          error: `QQ /files HTTP ${resp.status}: ${typeof body === 'string' ? body : JSON.stringify(body)}`
        }
      }

      const fileInfo =
        body && typeof body === 'object' && 'file_info' in body && typeof (body as { file_info?: unknown }).file_info === 'string'
          ? (body as { file_info: string }).file_info
          : undefined

      return { ok: Boolean(fileInfo), status: resp.status, fileInfo, body }
    } catch (err) {
      return {
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }
}

export function createQQHttpTransport(options: {
  getAccessToken: () => Promise<string>
  getApiBase: () => string
  fetchFn?: typeof globalThis.fetch
}): MessageTransport {
  const fetchFn = options.fetchFn ?? globalThis.fetch

  return async (target, payload) => {
    try {
      const token = await options.getAccessToken()
      const base = options.getApiBase().replace(/\/$/, '')
      const path =
        target.kind === 'c2c'
          ? `/v2/users/${encodeURIComponent(target.targetId)}/messages`
          : `/v2/groups/${encodeURIComponent(target.targetId)}/messages`

      const resp = await fetchFn(`${base}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `QQBot ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      })

      let body: unknown
      try {
        body = await resp.json()
      } catch {
        body = await resp.text().catch(() => undefined)
      }

      if (!resp.ok) {
        return {
          ok: false,
          status: resp.status,
          body,
          error: `QQ API HTTP ${resp.status}: ${typeof body === 'string' ? body : JSON.stringify(body)}`
        }
      }

      return { ok: true, status: resp.status, body }
    } catch (err) {
      return {
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }
}
