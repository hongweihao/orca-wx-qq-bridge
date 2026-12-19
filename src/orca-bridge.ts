import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_ORCA_BIN = '/Applications/Orca.app/Contents/Resources/bin/orca'

/** 未配置默认 Bot 且本机也没有任何可用 Bot 时的统一引导提示。 */
export const NO_BOT_HINT =
  '未找到可用的 Orca Bot：请先在 Orca 中创建一个 Bot（可用 `orca bot list` 确认），或在「微信 & QQ Bridge」面板的全局设置中选择默认 Bot。'

export interface CliExecResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type CliExecutor = (args: string[], timeoutMs?: number) => Promise<CliExecResult>

export interface OrcaBotInfo {
  id: string
  name: string
  agent: string
  paused: boolean
  specialty?: string
  chats?: { count: number; home: boolean }
}

export interface OrcaAgentChatInfo {
  orcaSessionId: string
  kind: string
  agent: string
  state: string
  workspace: string
  worktreeId?: string
  title: string
  lastAssistantMessage: string | null
  updatedAt: number
  home?: boolean
  closed?: boolean
}

export interface OrcaAgentEntry {
  kind: string
  role?: 'user' | 'assistant' | 'system' | string
  text?: string
  name?: string
  state?: string
}

export interface OrcaSendResult {
  requestId: string
  orcaSessionId: string
  replayed: boolean
}

export interface OrcaWaitResult {
  requestId: string
  orcaSessionId?: string
  status: 'done' | 'timed_out' | 'shared' | 'unproven' | 'fenced' | 'refused' | string
  turn?: string
  outcome?: string
}

export function createNodeCliExecutor(binPath?: string): CliExecutor {
  const bin = binPath || process.env.ORCA_CLI_COMMAND || DEFAULT_ORCA_BIN
  return async (args: string[], timeoutMs = 620_000): Promise<CliExecResult> => {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024
      })
      return { stdout, stderr, exitCode: 0 }
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string }
      return {
        stdout: typeof e.stdout === 'string' ? e.stdout : '',
        stderr: typeof e.stderr === 'string' ? e.stderr : e.message || String(err),
        exitCode: typeof e.code === 'number' ? e.code : 1
      }
    }
  }
}

function parseJsonSafe<T>(raw: string): T | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as T
  } catch {
    // Sometimes CLI prints trailing non-JSON error lines; try first JSON object line
    const firstLine = trimmed.split('\n')[0]
    try {
      return JSON.parse(firstLine) as T
    } catch {
      return null
    }
  }
}

export function normalizeSessionId(sessionId: string): string {
  return sessionId.startsWith('orca_session_id:') ? sessionId : `orca_session_id:${sessionId}`
}

/**
 * Extracts only the assistant text produced AFTER the user message sent in this turn.
 */
export function extractAssistantReply(
  entries: readonly OrcaAgentEntry[],
  sentUserText: string,
  baselineEntryCount = 0
): string {
  const target = sentUserText.trim()
  let startIdx = -1

  // Search backwards for the exact user message we sent
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.kind === 'message' && e.role === 'user' && typeof e.text === 'string') {
      const text = e.text.trim()
      if (text === target || (target.length > 0 && text.includes(target))) {
        startIdx = i + 1
        break
      }
    }
  }

  // Fallback to baseline count if user message was truncated/reformatted
  if (startIdx < 0) {
    startIdx = Math.max(0, Math.min(baselineEntryCount, entries.length))
  }

  const assistantParts: string[] = []
  for (let i = startIdx; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string') {
      const cleaned = e.text.trim()
      if (cleaned && cleaned !== 'NO_REPLY') {
        assistantParts.push(cleaned)
      }
    }
  }

  return assistantParts.join('\n\n')
}

export class OrcaBridge {
  private readonly execCli: CliExecutor
  private readonly now: () => number

  constructor(execCli: CliExecutor = createNodeCliExecutor(), now: () => number = () => Date.now()) {
    this.execCli = execCli
    this.now = now
  }

  async listBots(): Promise<OrcaBotInfo[]> {
    const res = await this.execCli(['bot', 'list', '--json'], 15_000)
    const parsed = parseJsonSafe<{ ok: boolean; result?: { bots?: OrcaBotInfo[] }; error?: { message?: string } }>(
      res.stdout
    )
    if (!parsed?.ok) {
      throw new Error(parsed?.error?.message || res.stderr || 'orca bot list 失败')
    }
    return parsed.result?.bots ?? []
  }

  /**
   * 解析实际要使用的 Bot 名称：
   * - 显式指定（如面板设置的默认 Bot）时直接返回；
   * - 否则取 `orca bot list` 中第一个未暂停的 Bot（全部暂停时退回第一个）；
   * - 本机没有任何 Bot 时抛出带引导信息的错误。
   */
  async resolveBotName(preferred?: string | null): Promise<string> {
    const explicit = preferred?.trim()
    if (explicit) return explicit
    const bots = await this.listBots()
    const pick = bots.find((b) => !b.paused && b.name) ?? bots.find((b) => b.name)
    if (!pick) {
      throw new Error(NO_BOT_HINT)
    }
    return pick.name
  }

  async listBotChats(botName: string): Promise<OrcaAgentChatInfo[]> {
    // Prefer `orca bot chats --bot <name> --json` because it includes the authoritative `home` flag
    const botChatsRes = await this.execCli(['bot', 'chats', '--bot', botName, '--json'], 15_000)
    const botChatsParsed = parseJsonSafe<{
      ok: boolean
      result?: {
        chats?: Array<{
          id: string
          title?: string
          lastActivityAt?: number
          lastSaid?: string | null
          home?: boolean
          closed?: boolean
        }>
      }
    }>(botChatsRes.stdout)

    if (botChatsParsed?.ok && Array.isArray(botChatsParsed.result?.chats)) {
      return botChatsParsed.result.chats
        .filter((c) => !c.closed)
        .map((c) => ({
          orcaSessionId: c.id,
          kind: 'chat',
          agent: 'bot',
          state: 'ready',
          workspace: botName,
          title: c.title || c.id.slice(0, 8),
          lastAssistantMessage: c.lastSaid ?? null,
          updatedAt: c.lastActivityAt ?? 0,
          home: Boolean(c.home),
          closed: Boolean(c.closed)
        }))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    }

    // Fallback to `orca agent list --json`
    const res = await this.execCli(['agent', 'list', '--json'], 15_000)
    const parsed = parseJsonSafe<{
      ok: boolean
      result?: { agents?: OrcaAgentChatInfo[] }
      error?: { message?: string }
    }>(res.stdout)
    if (!parsed?.ok) {
      throw new Error(parsed?.error?.message || res.stderr || 'orca agent list 失败')
    }
    return (parsed.result?.agents ?? [])
      .filter((a) => a.kind === 'chat' && a.workspace === botName)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  }

  async findHomeChat(botName: string): Promise<OrcaAgentChatInfo | null> {
    const chats = await this.listBotChats(botName)
    if (chats.length === 0) return null
    const home = chats.find((c) => c.home && !c.closed)
    if (home) return home
    const titledHome = chats.find((c) => c.title?.toLowerCase() === 'home' && !c.closed)
    return titledHome ?? chats[0]
  }

  private async resolveBotWorkspace(botName: string): Promise<{ worktreeId?: string; agent?: string }> {
    const res = await this.execCli(['agent', 'list', '--json'], 15_000)
    const parsed = parseJsonSafe<{
      ok: boolean
      result?: { agents?: OrcaAgentChatInfo[] }
    }>(res.stdout)
    const match = (parsed?.result?.agents ?? []).find(
      (a) => a.kind === 'chat' && a.workspace === botName && a.worktreeId
    )
    if (match) {
      return { worktreeId: match.worktreeId, agent: match.agent }
    }
    return {}
  }

  async createBotChat(botName: string, subject: string, introBody: string): Promise<string> {
    const beforeChats = await this.listBotChats(botName)
    const beforeIds = new Set(beforeChats.map((c) => c.orcaSessionId))

    // Strategy 1: `orca agent launch --surface chat` in the bot's folder workspace.
    // Works directly inside a plugin trusted-worker without needing ORCA_TERMINAL_HANDLE.
    const ws = await this.resolveBotWorkspace(botName).catch(() => ({} as { worktreeId?: string; agent?: string }))
    if (ws.worktreeId && ws.agent) {
      const launchRes = await this.execCli(
        [
          'agent',
          'launch',
          '--agent',
          ws.agent,
          '--worktree',
          ws.worktreeId,
          '--surface',
          'chat',
          '--prompt',
          `${subject}\n${introBody}`,
          '--json'
        ],
        30_000
      )
      const launchParsed = parseJsonSafe<{
        ok: boolean
        result?: {
          orcaSessionId?: string
          sessionId?: string
          outcome?: { orcaSessionId?: string; sessionId?: string }
          receipt?: { orcaSessionId?: string; sessionId?: string }
        }
      }>(launchRes.stdout)
      if (launchParsed?.ok) {
        const directId =
          launchParsed.result?.orcaSessionId ||
          launchParsed.result?.sessionId ||
          launchParsed.result?.outcome?.orcaSessionId ||
          launchParsed.result?.outcome?.sessionId ||
          launchParsed.result?.receipt?.orcaSessionId ||
          launchParsed.result?.receipt?.sessionId
        if (directId) {
          return normalizeSessionId(directId)
        }
        // Otherwise fall through to poll listBotChats below
        for (let attempt = 0; attempt < 5; attempt++) {
          const afterChats = await this.listBotChats(botName)
          const created = afterChats.find((c) => !beforeIds.has(c.orcaSessionId))
          if (created) {
            return normalizeSessionId(created.orcaSessionId)
          }
          if (attempt < 4) {
            await new Promise((r) => setTimeout(r, 300))
          }
        }
      }
    }

    // Strategy 2: fallback to `orca orchestration send --to bot:<name> --chat new`
    const baseArgs = [
      'orchestration',
      'send',
      '--to',
      `bot:${botName}`,
      '--chat',
      'new',
      '--subject',
      subject,
      '--body',
      introBody,
      '--json'
    ]

    let sendRes = await this.execCli([...baseArgs, '--type', 'handoff'], 20_000)
    let parsed = parseJsonSafe<{ ok: boolean; error?: { message?: string } }>(sendRes.stdout)
    if (!parsed?.ok) {
      sendRes = await this.execCli([...baseArgs, '--type', 'question'], 20_000)
      parsed = parseJsonSafe<{ ok: boolean; error?: { message?: string } }>(sendRes.stdout)
      if (!parsed?.ok) {
        throw new Error(parsed?.error?.message || sendRes.stderr || `创建 bot:${botName} 新对话失败`)
      }
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      const afterChats = await this.listBotChats(botName)
      const created = afterChats.find((c) => !beforeIds.has(c.orcaSessionId))
      if (created) {
        return normalizeSessionId(created.orcaSessionId)
      }
      if (attempt < 4) {
        await new Promise((r) => setTimeout(r, 300))
      }
    }

    throw new Error(`已触发新建对话「${subject}」，但未在对话列表中找到新会话 ID`)
  }

  async sendMessage(
    sessionId: string,
    text: string,
    options: { now?: boolean; retryRequestId?: string } = {}
  ): Promise<OrcaSendResult> {
    const id = normalizeSessionId(sessionId)
    const args = ['agent', 'send', id, text]
    if (options.now) {
      args.push('--now')
    }
    if (options.retryRequestId) {
      args.push('--retry-request', options.retryRequestId)
    }
    args.push('--json')

    const res = await this.execCli(args, 30_000)
    const parsed = parseJsonSafe<{
      ok: boolean
      result?: {
        receipt?: { requestId?: string; orcaSessionId?: string }
        mutation?: { requestId?: string; replayed?: boolean }
      }
      error?: { message?: string }
    }>(res.stdout)

    if (!parsed?.ok) {
      throw new Error(parsed?.error?.message || res.stderr || 'orca agent send 失败')
    }

    const requestId = parsed.result?.receipt?.requestId || parsed.result?.mutation?.requestId
    if (!requestId) {
      throw new Error('orca agent send 未返回 requestId')
    }

    return {
      requestId,
      orcaSessionId: parsed.result?.receipt?.orcaSessionId || id,
      replayed: Boolean(parsed.result?.mutation?.replayed)
    }
  }

  async waitForTurn(
    requestId: string,
    options: { perCallTimeoutSec?: number; maxTotalWaitMs?: number } = {}
  ): Promise<OrcaWaitResult> {
    const perCallSec = Math.max(5, Math.min(600, options.perCallTimeoutSec ?? 600))
    const maxTotalWaitMs = options.maxTotalWaitMs ?? 90 * 60 * 1000
    const deadline = this.now() + maxTotalWaitMs

    while (true) {
      const remainingSec = Math.max(1, Math.ceil((deadline - this.now()) / 1000))
      const callSec = Math.min(perCallSec, remainingSec)

      const res = await this.execCli(
        ['agent', 'wait', requestId, '--timeout', String(callSec), '--json'],
        (callSec + 30) * 1000
      )

      const parsed = parseJsonSafe<{
        ok: boolean
        result?: OrcaWaitResult
        error?: { code?: string; message?: string }
      }>(res.stdout)

      const status = parsed?.result?.status ?? (res.exitCode === 2 ? 'timed_out' : 'error')

      if (status === 'timed_out') {
        if (this.now() >= deadline) {
          return { requestId, status: 'timed_out' }
        }
        continue
      }

      if (parsed?.result) {
        return parsed.result
      }

      throw new Error(parsed?.error?.message || res.stderr || `orca agent wait 失败 (exit=${res.exitCode})`)
    }
  }

  async readEntries(sessionId: string, limit = 40): Promise<{ entries: OrcaAgentEntry[]; state?: string }> {
    const id = normalizeSessionId(sessionId)
    const res = await this.execCli(['agent', 'read', id, '--limit', String(limit), '--json'], 20_000)
    const parsed = parseJsonSafe<{
      ok: boolean
      result?: { entries?: OrcaAgentEntry[]; state?: string }
      error?: { message?: string }
    }>(res.stdout)

    if (!parsed?.ok) {
      throw new Error(parsed?.error?.message || res.stderr || 'orca agent read 失败')
    }

    return {
      entries: parsed.result?.entries ?? [],
      state: parsed.result?.state
    }
  }
}
