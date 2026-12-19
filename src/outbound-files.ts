import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getDefaultInboxRoot } from './attachments'
import { getPluginDataPath } from './paths'

export const DEFAULT_MAX_OUTBOUND_BYTES = 20 * 1024 * 1024 // 20 MB (QQ rich media base64 upload cap)

export const DEFAULT_ALLOWED_OUTBOUND_EXTENSIONS = new Set<string>([
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.pptx',
  '.pdf',
  '.csv',
  '.txt',
  '.zip',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.mp3',
  '.mp4'
])

const HARD_DENY_FILENAMES = new Set<string>([
  'soul.md',
  'memory.md',
  'agents.md',
  'claude.md',
  'bot.json'
])

const HARD_DENY_DIR_SEGMENTS = new Set<string>([
  'memory',
  'skills',
  '.ssh',
  '.git'
])

const HARD_DENY_KEYWORDS = ['secret', 'credential', 'token', '.ssh']

export type QQMediaFileType = 1 | 2 | 3 | 4 // 1=image, 2=video, 3=voice, 4=file

export interface OutboundFileCandidate {
  originalPath: string
  resolvedPath: string
  filename: string
  fileType: QQMediaFileType
  size: number
  mtimeMs: number
}

export interface RejectedOutboundFile {
  originalPath: string
  filename: string
  reason:
    | 'not_found'
    | 'not_file'
    | 'outside_whitelist'
    | 'hard_denied'
    | 'disallowed_extension'
    | 'stale_mtime'
    | 'too_large'
  detail: string
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const VIDEO_EXTS = new Set(['.mp4'])
const VOICE_EXTS = new Set(['.silk', '.amr'])

export function inferQQFileType(filename: string): QQMediaFileType {
  const ext = path.extname(filename).toLowerCase()
  if (IMAGE_EXTS.has(ext)) return 1
  if (VIDEO_EXTS.has(ext)) return 2
  if (VOICE_EXTS.has(ext)) return 3
  return 4
}

export function getDefaultOutboxRoot(): string {
  return getPluginDataPath('outbox')
}

export function getDefaultOutboundWhitelistRoots(): string[] {
  const roots = [
    path.join(os.homedir(), '.orca', 'bots'),
    getDefaultInboxRoot(),
    getDefaultOutboxRoot(),
    path.join(os.homedir(), 'Downloads'),
    os.tmpdir(),
    '/tmp',
    '/private/tmp'
  ]
  const resolved: string[] = []
  for (const r of roots) {
    try {
      resolved.push(fs.realpathSync(r))
    } catch {
      resolved.push(path.resolve(r))
    }
  }
  return Array.from(new Set(resolved))
}

function findMatchingRoot(targetPath: string, allowedRoots: readonly string[]): string | null {
  let realTarget: string
  try {
    realTarget = fs.realpathSync(targetPath)
  } catch {
    realTarget = path.resolve(targetPath)
  }

  for (const root of allowedRoots) {
    let realRoot: string
    try {
      realRoot = fs.realpathSync(root)
    } catch {
      realRoot = path.resolve(root)
    }
    if (realTarget === realRoot || realTarget.startsWith(realRoot + path.sep)) {
      return realRoot
    }
  }
  return null
}

/**
 * Checks hard-deny rules against a resolved file path (and its path relative to the matched allowed root).
 * Rejects bot internal files (SOUL.md, MEMORY.md, AGENTS.md, CLAUDE.md, bot.json),
 * memory/ and skills/ directories, hidden files/directories under the allowed root,
 * and paths containing secret / credential / token / .ssh.
 */
export function getHardDenyReason(resolvedPath: string, matchedRoot: string): string | null {
  const fullLower = resolvedPath.toLowerCase()
  const baseLower = path.basename(resolvedPath).toLowerCase()

  if (HARD_DENY_FILENAMES.has(baseLower)) {
    return `命中硬性拒绝文件名 (${path.basename(resolvedPath)})`
  }

  // Check relative segments inside the matched root (avoids false positives on ~/.orca prefix)
  const rel = path.relative(matchedRoot, resolvedPath)
  const relSegments = rel.split(path.sep).filter(Boolean)

  for (const seg of relSegments) {
    const segLower = seg.toLowerCase()
    if (seg.startsWith('.')) {
      return '命中硬性拒绝规则（隐藏文件或隐藏目录）'
    }
    if (HARD_DENY_DIR_SEGMENTS.has(segLower)) {
      return `命中硬性拒绝目录 (${seg})`
    }
  }

  const relLower = rel.toLowerCase()
  for (const kw of HARD_DENY_KEYWORDS) {
    if (relLower.includes(kw) || fullLower.includes('/.ssh/')) {
      return `命中硬性拒绝关键词 (${kw})`
    }
  }

  return null
}

function decodeFileUrlToPath(url: string): string {
  const withoutHash = url.split('#')[0].split('?')[0]
  const raw = withoutHash.replace(/^file:\/\//i, '')
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * Extracts local file paths mentioned in a bot's reply via:
 * - Markdown file:// links: [name](file:///abs/path/doc.docx)
 * - Raw file:///abs/path/doc.docx
 * - Standalone absolute paths with file extensions (e.g. /Users/.../out.docx, /tmp/test.pdf)
 */
export function extractOutboundFilePaths(replyText: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const add = (p: string) => {
    const cleaned = p.trim().replace(/[),.;:!?`'"\]}>]+$/, '')
    if (!cleaned || !cleaned.startsWith('/')) return
    if (!seen.has(cleaned)) {
      seen.add(cleaned)
      found.push(cleaned)
    }
  }

  // 1. file:// URLs (both inside markdown links and standalone)
  const fileUrlRe = /file:\/\/[^\s)\]>'"`]+/gi
  for (const m of replyText.matchAll(fileUrlRe)) {
    add(decodeFileUrlToPath(m[0]))
  }

  // 2. Standalone absolute paths with an explicit file extension (avoid matching URLs or directories)
  const absPathRe = /(?<![A-Za-z0-9:/])(\/(?:Users|tmp|private\/tmp|var\/folders|home)[^\s`'"<>()[\]]+\.[A-Za-z0-9]{1,8})\b/g
  for (const m of replyText.matchAll(absPathRe)) {
    add(m[1])
  }

  return found
}

export function resolveAllowedOutboundFiles(
  replyText: string,
  options: {
    allowedRoots?: readonly string[]
    allowedExtensions?: ReadonlySet<string> | readonly string[]
    maxSizeBytes?: number
    /** If set, only files with mtimeMs >= minMtimeMs are allowed (prevents uploading pre-existing files). */
    minMtimeMs?: number
  } = {}
): {
  allowed: OutboundFileCandidate[]
  rejected: RejectedOutboundFile[]
} {
  const allowedRoots = options.allowedRoots ?? getDefaultOutboundWhitelistRoots()
  const maxSizeBytes = options.maxSizeBytes ?? DEFAULT_MAX_OUTBOUND_BYTES
  const allowedExts: ReadonlySet<string> = options.allowedExtensions
    ? new Set(
        Array.from(options.allowedExtensions).map((e) =>
          e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`
        )
      )
    : DEFAULT_ALLOWED_OUTBOUND_EXTENSIONS

  const paths = extractOutboundFilePaths(replyText)
  const allowed: OutboundFileCandidate[] = []
  const rejected: RejectedOutboundFile[] = []

  for (const originalPath of paths) {
    const filename = path.basename(originalPath)
    let stat: fs.Stats
    try {
      stat = fs.statSync(originalPath)
    } catch {
      rejected.push({
        originalPath,
        filename,
        reason: 'not_found',
        detail: '文件不存在'
      })
      continue
    }

    if (!stat.isFile()) {
      rejected.push({
        originalPath,
        filename,
        reason: 'not_file',
        detail: '路径不是普通文件'
      })
      continue
    }

    let resolvedPath: string
    try {
      resolvedPath = fs.realpathSync(originalPath)
    } catch {
      resolvedPath = path.resolve(originalPath)
    }

    const matchedRoot = findMatchingRoot(resolvedPath, allowedRoots)
    if (!matchedRoot) {
      rejected.push({
        originalPath,
        filename,
        reason: 'outside_whitelist',
        detail: '路径不在允许上传的白名单目录内'
      })
      continue
    }

    const hardDeny = getHardDenyReason(resolvedPath, matchedRoot)
    if (hardDeny) {
      rejected.push({
        originalPath,
        filename,
        reason: 'hard_denied',
        detail: hardDeny
      })
      continue
    }

    const ext = path.extname(filename).toLowerCase()
    if (!ext || !allowedExts.has(ext)) {
      rejected.push({
        originalPath,
        filename,
        reason: 'disallowed_extension',
        detail: `扩展名 ${ext || '(无)'} 不在允许回传的白名单内`
      })
      continue
    }

    if (typeof options.minMtimeMs === 'number' && stat.mtimeMs < options.minMtimeMs) {
      rejected.push({
        originalPath,
        filename,
        reason: 'stale_mtime',
        detail: '文件修改时间早于本次请求开始时间，拒绝回传旧文件'
      })
      continue
    }

    if (stat.size <= 0 || stat.size > maxSizeBytes) {
      rejected.push({
        originalPath,
        filename,
        reason: 'too_large',
        detail: stat.size <= 0 ? '文件为空' : `文件体积 ${stat.size} 字节超过上限 ${maxSizeBytes} 字节`
      })
      continue
    }

    allowed.push({
      originalPath,
      resolvedPath,
      filename,
      fileType: inferQQFileType(filename),
      size: stat.size,
      mtimeMs: stat.mtimeMs
    })
  }

  return { allowed, rejected }
}
