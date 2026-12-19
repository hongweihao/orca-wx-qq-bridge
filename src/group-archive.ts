import fs from 'node:fs/promises'
import path from 'node:path'
import { formatDateDir, sanitizeScopeDir } from './attachments'
import { getPluginDataPath } from './paths'

export const DEFAULT_ARCHIVE_RETENTION_DAYS = 30
export const DEFAULT_HISTORY_LIMIT = 30
export const DEFAULT_HISTORY_WINDOW_MS = 2 * 60 * 60 * 1000 // 2 hours

export interface ArchivedAttachmentMeta {
  filename: string
  contentType: string
  size?: number
  localPath?: string
}

export interface GroupArchiveEntry {
  ts: number
  isoTime: string
  msgId: string
  msgIdx?: string
  isAt: boolean
  authorOpenid: string
  authorName?: string
  content: string
  attachments?: ArchivedAttachmentMeta[]
}

export function getDefaultArchiveRoot(): string {
  // Stored outside any git repository and outside ~/.orca/bots/<bot>
  return getPluginDataPath('archive')
}

export function parseHistoryQuery(arg?: string): { limit: number; windowMs?: number; label: string } {
  const trimmed = (arg || '').trim().toLowerCase()
  if (!trimmed) {
    return { limit: DEFAULT_HISTORY_LIMIT, windowMs: DEFAULT_HISTORY_WINDOW_MS, label: '最近 2 小时（最多 30 条）' }
  }

  // Duration form: e.g. 30m, 6h, 2d
  const durMatch = trimmed.match(/^(\d+)\s*(m|min|分钟|h|hr|小时|d|day|天)$/)
  if (durMatch) {
    const num = Math.max(1, Number(durMatch[1]))
    const unit = durMatch[2]
    let ms = num * 60 * 1000
    let unitLabel = '分钟'
    if (unit === 'h' || unit === 'hr' || unit === '小时') {
      ms = num * 60 * 60 * 1000
      unitLabel = '小时'
    } else if (unit === 'd' || unit === 'day' || unit === '天') {
      ms = num * 24 * 60 * 60 * 1000
      unitLabel = '天'
    }
    return { limit: 100, windowMs: ms, label: `最近 ${num} ${unitLabel}` }
  }

  // Numeric count form: e.g. 50
  const count = Number(trimmed)
  if (Number.isInteger(count) && count > 0) {
    const capped = Math.min(200, count)
    return { limit: capped, label: `最近 ${capped} 条` }
  }

  return { limit: DEFAULT_HISTORY_LIMIT, windowMs: DEFAULT_HISTORY_WINDOW_MS, label: '最近 2 小时（最多 30 条）' }
}

export function formatArchiveDigest(entries: readonly GroupArchiveEntry[], maxChars = 2400): string {
  if (entries.length === 0) return ''
  const lines: string[] = []
  let total = 0

  for (const e of entries) {
    const d = new Date(e.ts)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    const who = e.authorName?.trim() || e.authorOpenid.slice(0, 8)
    const textPart = e.content.replace(/\s+/g, ' ').trim().slice(0, 140)
    const attPart =
      e.attachments && e.attachments.length > 0
        ? ' ' +
          e.attachments
            .map((a) => `[附件:${a.filename}${a.localPath ? ` → ${a.localPath}` : ''}]`)
            .join(' ')
        : ''
    const line = `[${hh}:${mm}] ${who}: ${textPart || '(无文本)'}${attPart}`
    if (total + line.length + 1 > maxChars && lines.length > 0) {
      break
    }
    lines.push(line)
    total += line.length + 1
  }

  return lines.join('\n')
}

export class GroupArchiveStore {
  private readonly root: string
  private readonly retentionDays: number
  private readonly now: () => number
  private readonly lastPruneDate = new Map<string, string>()

  constructor(options: { root?: string; retentionDays?: number; now?: () => number } = {}) {
    this.root = path.resolve(options.root ?? getDefaultArchiveRoot())
    this.retentionDays = options.retentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS
    this.now = options.now ?? (() => Date.now())
  }

  getGroupDir(groupOpenid: string): string {
    return path.resolve(this.root, sanitizeScopeDir(groupOpenid))
  }

  async append(groupOpenid: string, entry: GroupArchiveEntry): Promise<string> {
    const dir = this.getGroupDir(groupOpenid)
    if (!dir.startsWith(this.root + path.sep)) {
      throw new Error('归档目录路径越界')
    }
    await fs.mkdir(dir, { recursive: true })
    const dateStr = formatDateDir(entry.ts)
    const filePath = path.join(dir, `${dateStr}.jsonl`)
    await fs.appendFile(filePath, JSON.stringify(entry) + '\n', 'utf8')

    if (this.lastPruneDate.get(groupOpenid) !== dateStr) {
      this.lastPruneDate.set(groupOpenid, dateStr)
      void this.pruneExpired(groupOpenid).catch(() => undefined)
    }
    return filePath
  }

  async pruneExpired(groupOpenid: string): Promise<number> {
    const dir = this.getGroupDir(groupOpenid)
    let files: string[]
    try {
      files = await fs.readdir(dir)
    } catch {
      return 0
    }
    const cutoffTs = this.now() - this.retentionDays * 24 * 60 * 60 * 1000
    const cutoffStr = formatDateDir(cutoffTs)
    let removed = 0
    for (const f of files) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) continue
      const fileDate = f.slice(0, 10)
      if (fileDate < cutoffStr) {
        await fs.unlink(path.join(dir, f)).catch(() => undefined)
        removed += 1
      }
    }
    return removed
  }

  async readRecent(
    groupOpenid: string,
    options: { limit?: number; windowMs?: number; excludeMsgId?: string } = {}
  ): Promise<GroupArchiveEntry[]> {
    const limit = options.limit ?? DEFAULT_HISTORY_LIMIT
    const cutoff = options.windowMs ? this.now() - options.windowMs : 0
    const dir = this.getGroupDir(groupOpenid)

    let files: string[]
    try {
      files = (await fs.readdir(dir))
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .sort()
        .reverse() // newest date first
    } catch {
      return []
    }

    const collected: GroupArchiveEntry[] = []
    for (const f of files) {
      let raw: string
      try {
        raw = await fs.readFile(path.join(dir, f), 'utf8')
      } catch {
        continue
      }
      const lines = raw.split('\n').filter((l) => l.trim().length > 0)
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i]) as GroupArchiveEntry
          if (options.excludeMsgId && parsed.msgId === options.excludeMsgId) continue
          if (cutoff > 0 && parsed.ts < cutoff) {
            return collected.reverse()
          }
          collected.push(parsed)
          if (collected.length >= limit) {
            return collected.reverse()
          }
        } catch {
          // skip malformed line
        }
      }
    }

    return collected.reverse()
  }

  async clearGroup(groupOpenid: string): Promise<number> {
    const dir = this.getGroupDir(groupOpenid)
    let files: string[]
    try {
      files = await fs.readdir(dir)
    } catch {
      return 0
    }
    let removed = 0
    for (const f of files) {
      if (f.endsWith('.jsonl')) {
        await fs.unlink(path.join(dir, f)).catch(() => undefined)
        removed += 1
      }
    }
    this.lastPruneDate.delete(groupOpenid)
    return removed
  }
}
