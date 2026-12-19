import type { RedactLevel } from './types'

export interface RenderOptions {
  redactLevel?: RedactLevel
  maxChunkLength?: number
  /** If set, truncates to at most this many chunks and appends a "详见 Orca" note. */
  maxChunks?: number
}

export interface RenderResult {
  text: string
  chunks: string[]
  hadCardOrHtml: boolean
  redactedCount: number
  truncated: boolean
}

function basenameFromFileUrl(url: string): string {
  const withoutHash = url.split('#')[0].split('?')[0]
  const cleaned = withoutHash.replace(/^file:\/\//i, '')
  const parts = cleaned.split(/[\\/]/).filter(Boolean)
  const last = parts[parts.length - 1] || cleaned
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

export function stripHtmlAndCards(input: string): { text: string; hadCardOrHtml: boolean } {
  let hadCardOrHtml = false
  let text = input

  // Strip Orca/HTML card blocks like <automation-card>...</automation-card> or <details>...</details>
  const cardBlockPattern = /<(automation-card|orca-card|needs-you|card|iframe|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi
  if (cardBlockPattern.test(text)) {
    hadCardOrHtml = true
    text = text.replace(cardBlockPattern, '')
  }

  // Convert <br> to newline before stripping remaining HTML tags
  text = text.replace(/<br\s*\/?>/gi, '\n')

  // Strip remaining HTML tags
  const htmlTagPattern = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?>/g
  if (htmlTagPattern.test(text)) {
    hadCardOrHtml = true
    text = text.replace(htmlTagPattern, '')
  }

  return { text, hadCardOrHtml }
}

export function transformOrcaLinks(input: string): string {
  let text = input

  // Markdown links to file:// -> basename (avoid leaking full local paths and QQ link blocks)
  text = text.replace(/\[([^\]]+)\]\((file:\/\/[^)\s]+)\)/gi, (_m, label: string, url: string) => {
    const base = basenameFromFileUrl(url)
    const trimmedLabel = label.trim()
    if (!trimmedLabel || trimmedLabel === base || trimmedLabel.includes('/')) {
      return base
    }
    return `${trimmedLabel} (${base})`
  })

  // Raw file:// URLs -> basename
  text = text.replace(/file:\/\/[^\s)\]>'"]+/gi, (url) => basenameFromFileUrl(url))

  // Markdown links to item:N -> 「title」
  text = text.replace(/\[([^\]]+)\]\(item:(\d+)\)/gi, (_m, title: string, id: string) => {
    const clean = title.trim()
    return clean ? `「${clean}」` : `事项 #${id}`
  })

  // Bare item:N tokens -> 事项 #N
  text = text.replace(/\bitem:(\d+)\b/g, (_m, id: string) => `事项 #${id}`)

  // Markdown external links [label](https://...) -> label（QQ 官方机器人容易拦截外链）
  text = text.replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/gi, (_m, label: string) => label.trim())

  return text
}

export function simplifyMarkdown(input: string): string {
  let text = input
  // Normalize CRLF
  text = text.replace(/\r\n/g, '\n')
  // Headings: "### Title" -> "【Title】"
  text = text.replace(/^#{1,6}\s+(.+)$/gm, (_m, title: string) => `【${title.trim()}】`)
  // Bold / italic markers
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1')
  text = text.replace(/__([^_\n]+)__/g, '$1')
  // Code fences: keep inner content, drop ```lang wrapper
  text = text.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_m, code: string) => code.trimEnd())
  // Inline code backticks
  text = text.replace(/`([^`\n]+)`/g, '$1')
  // Collapse 3+ blank lines
  text = text.replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

export function redactSensitive(
  input: string,
  level: RedactLevel = 'strict'
): { text: string; redactedCount: number } {
  if (level === 'off') {
    return { text: input, redactedCount: 0 }
  }

  let count = 0
  let text = input
  const replaceCounted = (pattern: RegExp, replacer: string | ((...args: string[]) => string)) => {
    text = text.replace(pattern, (...args: string[]) => {
      count += 1
      return typeof replacer === 'function' ? replacer(...args) : replacer
    })
  }

  // Basic + Strict: API keys / tokens / secrets
  // 注：前缀使用字符类写法（如 [s]k-），避免源码中出现密钥前缀字面量，便于开源仓库敏感信息扫描零误报。
  replaceCounted(/\b([s]k-[A-Za-z0-9_-]{12,})\b/g, '[已脱敏:API_KEY]')
  replaceCounted(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[已脱敏:GH_TOKEN]')
  replaceCounted(/\b(A[K]IA[0-9A-Z]{16})\b/g, '[已脱敏:AWS_KEY]')
  replaceCounted(/\b(xox[baprs]-[A-Za-z0-9-]{12,})\b/g, '[已脱敏:SLACK_TOKEN]')
  replaceCounted(/\b(Bearer|QQBot)\s+([A-Za-z0-9._-]{16,})\b/gi, (_m, scheme: string) => `${scheme} [已脱敏:TOKEN]`)
  replaceCounted(
    /\b(appSecret|clientSecret|api[_-]?key|access[_-]?token|password)\s*[:=]\s*["']?([^\s"',;]{8,})["']?/gi,
    (_m, key: string) => `${key}=[已脱敏]`
  )

  if (level === 'strict') {
    // Email addresses
    replaceCounted(
      /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
      (_m, first: string, domain: string) => `${first}***@${domain}`
    )
    // Mainland China mobile numbers (11 digits starting with 1[3-9])
    replaceCounted(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, (_m, head: string, tail: string) => `${head}****${tail}`)
    // 19-digit numeric UIDs
    replaceCounted(/(?<!\d)(\d{4})\d{11}(\d{4})(?!\d)/g, (_m, head: string, tail: string) => `${head}***********${tail}`)
  }

  return { text, redactedCount: count }
}

export function splitIntoChunks(text: string, maxChunkLength = 1200): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  if (trimmed.length <= maxChunkLength) return [trimmed]

  const chunks: string[] = []
  let remaining = trimmed

  while (remaining.length > maxChunkLength) {
    const slice = remaining.slice(0, maxChunkLength)
    // Prefer splitting at paragraph break, then newline, then sentence end, then space
    let splitAt = slice.lastIndexOf('\n\n')
    if (splitAt < Math.floor(maxChunkLength * 0.4)) {
      splitAt = slice.lastIndexOf('\n')
    }
    if (splitAt < Math.floor(maxChunkLength * 0.4)) {
      const sentenceIdx = Math.max(
        slice.lastIndexOf('。'),
        slice.lastIndexOf('！'),
        slice.lastIndexOf('？'),
        slice.lastIndexOf('. ')
      )
      if (sentenceIdx >= Math.floor(maxChunkLength * 0.4)) {
        splitAt = sentenceIdx + 1
      }
    }
    if (splitAt < Math.floor(maxChunkLength * 0.4)) {
      const spaceIdx = slice.lastIndexOf(' ')
      if (spaceIdx >= Math.floor(maxChunkLength * 0.4)) {
        splitAt = spaceIdx
      }
    }
    if (splitAt <= 0) {
      splitAt = maxChunkLength
    }

    const part = remaining.slice(0, splitAt).trim()
    if (part) chunks.push(part)
    remaining = remaining.slice(splitAt).trim()
  }

  if (remaining) {
    chunks.push(remaining)
  }

  return chunks
}

export function renderForQQ(rawText: string, options: RenderOptions = {}): RenderResult {
  const redactLevel = options.redactLevel ?? 'strict'
  const maxChunkLength = options.maxChunkLength ?? 1200

  const { text: withoutHtml, hadCardOrHtml } = stripHtmlAndCards(rawText)
  const withLinks = transformOrcaLinks(withoutHtml)
  const simplified = simplifyMarkdown(withLinks)
  const { text: redacted, redactedCount } = redactSensitive(simplified, redactLevel)

  let finalText = redacted
  if (hadCardOrHtml) {
    const cardNotice = '（含交互卡片或富内容，请在 Orca 中查看/决定）'
    finalText = finalText ? `${finalText}\n\n${cardNotice}` : cardNotice
  }
  if (!finalText) {
    finalText = '（已完成，无文本回复，详见 Orca）'
  }

  let chunks = splitIntoChunks(finalText, maxChunkLength)
  let truncated = false

  if (options.maxChunks && options.maxChunks > 0 && chunks.length > options.maxChunks) {
    truncated = true
    const kept = chunks.slice(0, options.maxChunks)
    const suffix = '\n…（内容较长，完整结果详见 Orca）'
    const lastIdx = kept.length - 1
    const maxLastBody = Math.max(20, maxChunkLength - suffix.length)
    kept[lastIdx] =
      kept[lastIdx].length > maxLastBody
        ? kept[lastIdx].slice(0, maxLastBody).trimEnd() + suffix
        : kept[lastIdx] + suffix
    chunks = kept
  }

  return {
    text: finalText,
    chunks,
    hadCardOrHtml,
    redactedCount,
    truncated
  }
}
