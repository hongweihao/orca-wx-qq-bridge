import fs from 'node:fs/promises'
import path from 'node:path'
import type { DownloadedAttachment, InboundAttachment } from './types'
import { getPluginDataPath } from './paths'

export const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024 // 50 MB
export const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000 // 15 minutes

const CONTENT_TYPE_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'text/markdown': '.md',
  'application/zip': '.zip',
  'audio/mpeg': '.mp3',
  'audio/amr': '.amr',
  'audio/silk': '.silk',
  'voice': '.silk',
  'video/mp4': '.mp4'
}

export function getDefaultInboxRoot(): string {
  // Stored outside any git repository and outside ~/.orca/bots/<bot>
  return getPluginDataPath('inbox')
}

export function normalizeAttachmentUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('//')) {
    return `https:${trimmed}`
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return `https://${trimmed}`
  }
  return trimmed
}

export function sanitizeScopeDir(scope: string): string {
  const cleaned = scope.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  return cleaned.slice(0, 64) || 'unknown'
}

export function sanitizeFilename(rawName?: string, contentType?: string): string {
  // Take only the last path segment to defeat any path traversal like ../../etc/passwd
  const baseOnly = (rawName || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .pop() || ''

  // Strip null bytes, control chars, and OS-unsafe filename characters
  let cleaned = baseOnly
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = 'attachment'
  }

  // Ensure an extension if missing and contentType is known
  const parsed = path.parse(cleaned)
  let ext = parsed.ext
  let stem = parsed.name || 'attachment'

  if (!ext && contentType) {
    const normalizedMime = contentType.split(';')[0].trim().toLowerCase()
    ext = CONTENT_TYPE_EXT[normalizedMime] || ''
  }

  // Cap filename length while preserving extension
  const maxStemLen = Math.max(16, 120 - ext.length)
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen)
  }

  return `${stem}${ext}`
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function formatDateDir(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export interface DownloadAttachmentOptions {
  inboxRoot?: string
  scope: string
  maxSizeBytes?: number
  fetchFn?: typeof globalThis.fetch
  now?: () => number
}

export async function downloadAttachment(
  att: InboundAttachment,
  options: DownloadAttachmentOptions
): Promise<DownloadedAttachment> {
  const maxSizeBytes = options.maxSizeBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES
  const fetchFn = options.fetchFn ?? globalThis.fetch
  const now = options.now ?? (() => Date.now())
  const inboxRoot = path.resolve(options.inboxRoot ?? getDefaultInboxRoot())

  const url = normalizeAttachmentUrl(att.url)
  if (!url) {
    throw new Error('附件缺少有效下载 URL')
  }

  if (typeof att.size === 'number' && att.size > maxSizeBytes) {
    throw new Error(`附件体积 ${formatByteSize(att.size)} 超过上限 ${formatByteSize(maxSizeBytes)}`)
  }

  const resp = await fetchFn(url, { method: 'GET' })
  if (!resp.ok) {
    throw new Error(`下载附件失败: HTTP ${resp.status}`)
  }

  const headerLen = Number(resp.headers?.get?.('content-length') || '0')
  if (headerLen > maxSizeBytes) {
    throw new Error(`附件体积 ${formatByteSize(headerLen)} 超过上限 ${formatByteSize(maxSizeBytes)}`)
  }

  const arrayBuf = await resp.arrayBuffer()
  const buf = Buffer.from(arrayBuf)
  if (buf.byteLength > maxSizeBytes) {
    throw new Error(`附件体积 ${formatByteSize(buf.byteLength)} 超过上限 ${formatByteSize(maxSizeBytes)}`)
  }

  const contentType =
    att.contentType ||
    resp.headers?.get?.('content-type')?.split(';')[0]?.trim() ||
    'application/octet-stream'
  const filename = sanitizeFilename(att.filename, contentType)

  const ts = now()
  const targetDir = path.resolve(inboxRoot, sanitizeScopeDir(options.scope), formatDateDir(ts))
  const uniqueName = `${ts}-${filename}`
  const targetPath = path.resolve(targetDir, uniqueName)

  // Defense-in-depth: guarantee resolved path stays strictly inside inboxRoot
  if (!targetPath.startsWith(inboxRoot + path.sep)) {
    throw new Error('附件保存路径越界，已拒绝写入')
  }

  await fs.mkdir(targetDir, { recursive: true })
  await fs.writeFile(targetPath, buf)

  return {
    localPath: targetPath,
    filename,
    contentType,
    size: buf.byteLength
  }
}

export async function saveAttachmentBuffer(
  buf: Buffer,
  options: {
    inboxRoot?: string
    scope: string
    filename?: string
    contentType?: string
    maxSizeBytes?: number
    now?: () => number
  }
): Promise<DownloadedAttachment> {
  const maxSizeBytes = options.maxSizeBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES
  const now = options.now ?? (() => Date.now())
  const inboxRoot = path.resolve(options.inboxRoot ?? getDefaultInboxRoot())

  if (buf.byteLength > maxSizeBytes) {
    throw new Error(`附件体积 ${formatByteSize(buf.byteLength)} 超过上限 ${formatByteSize(maxSizeBytes)}`)
  }

  const contentType = options.contentType || 'application/octet-stream'
  const filename = sanitizeFilename(options.filename, contentType)

  const ts = now()
  const targetDir = path.resolve(inboxRoot, sanitizeScopeDir(options.scope), formatDateDir(ts))
  const uniqueName = `${ts}-${filename}`
  const targetPath = path.resolve(targetDir, uniqueName)

  // Defense-in-depth: guarantee resolved path stays strictly inside inboxRoot
  if (!targetPath.startsWith(inboxRoot + path.sep)) {
    throw new Error('附件保存路径越界，已拒绝写入')
  }

  await fs.mkdir(targetDir, { recursive: true })
  await fs.writeFile(targetPath, buf)

  return {
    localPath: targetPath,
    filename,
    contentType,
    size: buf.byteLength
  }
}

export function formatAttachmentForBot(att: DownloadedAttachment, sourceLabel = '附件'): string {
  return `[${sourceLabel}] ${att.filename} (${att.contentType}, ${formatByteSize(att.size)}) → ${att.localPath}`
}

interface CachedAttachmentEntry {
  scope: string
  msgId: string
  msgIdx?: string
  attachments: DownloadedAttachment[]
  savedAt: number
}

const FILE_INTENT_PATTERN =
  /上一个文件|刚才的文件|上面.?文件|这个文件|拆成|附件|文档|表格|word|docx|pdf|xlsx|pptx|图片|文件/i

export class RecentAttachmentCache {
  private readonly ttlMs: number
  private readonly now: () => number
  private entries: CachedAttachmentEntry[] = []

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs
    this.entries = this.entries.filter((e) => e.savedAt >= cutoff)
  }

  record(scope: string, msgId: string, attachments: DownloadedAttachment[], msgIdx?: string): void {
    if (attachments.length === 0) return
    this.prune()
    this.entries.push({
      scope,
      msgId,
      msgIdx,
      attachments: attachments.map((a) => ({ ...a })),
      savedAt: this.now()
    })
    if (this.entries.length > 200) {
      this.entries.splice(0, this.entries.length - 200)
    }
  }

  resolveReferenced(params: {
    scope: string
    refMsgId?: string
    refMsgIdx?: string
    content: string
  }): { attachments: DownloadedAttachment[]; matchedBy: 'ref' | 'recent' | 'none' } {
    this.prune()

    // 1. Exact reference match by refMsgId or refMsgIdx
    if (params.refMsgId || params.refMsgIdx) {
      const exact = this.entries
        .slice()
        .reverse()
        .find(
          (e) =>
            e.scope === params.scope &&
            ((params.refMsgId && e.msgId === params.refMsgId) ||
              (params.refMsgIdx && e.msgIdx === params.refMsgIdx))
        )
      if (exact) {
        return { attachments: exact.attachments, matchedBy: 'ref' }
      }
    }

    // 2. Fallback: if text mentions a previous/attached file or quotes a message, return most recent cached files in this scope
    if (params.refMsgId || params.refMsgIdx || FILE_INTENT_PATTERN.test(params.content)) {
      const latest = this.entries
        .slice()
        .reverse()
        .find((e) => e.scope === params.scope)
      if (latest) {
        return { attachments: latest.attachments, matchedBy: 'recent' }
      }
    }

    return { attachments: [], matchedBy: 'none' }
  }

  looksLikeMissingFileIntent(content: string, hasRef: boolean): boolean {
    return hasRef || FILE_INTENT_PATTERN.test(content)
  }

  /**
   * Records unconsumed pending attachments (e.g. a pure-file message sent right before instructions)
   * and returns/clears them on the next text message for the same scope.
   */
  private pendingByScope = new Map<string, { attachments: DownloadedAttachment[]; savedAt: number }>()

  recordPending(scope: string, attachments: DownloadedAttachment[]): void {
    if (attachments.length === 0) return
    const now = this.now()
    const existing = this.pendingByScope.get(scope)
    if (existing && now - existing.savedAt <= this.ttlMs) {
      existing.attachments.push(...attachments.map((a) => ({ ...a })))
      existing.savedAt = now
    } else {
      this.pendingByScope.set(scope, {
        attachments: attachments.map((a) => ({ ...a })),
        savedAt: now
      })
    }
  }

  consumePending(scope: string): DownloadedAttachment[] {
    const entry = this.pendingByScope.get(scope)
    if (!entry) return []
    this.pendingByScope.delete(scope)
    if (this.now() - entry.savedAt > this.ttlMs) {
      return []
    }
    return entry.attachments
  }

  clearScopePrefix(prefix: string): void {
    this.entries = this.entries.filter((e) => !e.scope.startsWith(prefix))
    for (const key of Array.from(this.pendingByScope.keys())) {
      if (key.startsWith(prefix)) {
        this.pendingByScope.delete(key)
      }
    }
  }
}
