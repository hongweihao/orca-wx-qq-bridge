import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { QQDelivery, type DeliveryTarget, type SendMessagePayload } from './delivery'
import { GroupArchiveStore } from '../../group-archive'
import { OrcaBridge, type CliExecutor } from '../../orca-bridge'
import { formatSourcePrefix, PAIRING_TTL_MS, QQRouter } from './router'
import { createEmptyState, type BridgeSettings, type PersistedState } from '../../types'

function createHarness(options: {
  cliDelayMs?: number
  groupEnabled?: boolean
  replyText?: string
  onSend?: (args: string[]) => void
} = {}) {
  let state: PersistedState = createEmptyState()
  const settings: BridgeSettings = {
    appId: '10001',
    defaultBot: 'my-bot',
    groupEnabled: options.groupEnabled ?? false,
    redactLevel: 'strict',
    autoConnect: true,
    sandbox: false
  }
  let now = 1_700_000_000_000
  const delivered: Array<{ target: DeliveryTarget; payload: SendMessagePayload }> = []
  const cliCalls: string[][] = []
  const sessionEntries = new Map<string, Array<{ kind: string; role: string; text: string }>>()
  const executionOrder: string[] = []
  let createdChatSeq = 0

  const delivery = new QQDelivery(
    async (target, payload) => {
      delivered.push({ target, payload })
      return { ok: true, status: 200 }
    },
    { now: () => now }
  )

  const mockExec: CliExecutor = async (args) => {
    cliCalls.push(args)
    options.onSend?.(args)

    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            bots: [{ id: 'b1', name: 'my-bot', agent: 'antigravity', paused: false, chats: { count: 2, home: true } }]
          }
        })
      }
    }

    if (args[0] === 'bot' && args[1] === 'chats') {
      const chats = [
        {
          id: 'non-home-newest',
          title: '其他专题对话',
          lastActivityAt: 999,
          lastSaid: 'latest',
          home: false,
          closed: false
        },
        {
          id: 'home-session-1',
          title: 'Home',
          lastActivityAt: 100,
          lastSaid: 'hi',
          home: true,
          closed: false
        }
      ]
      for (let i = 1; i <= createdChatSeq; i++) {
        chats.push({
          id: `isolated-chat-${i}`,
          title: `Isolated ${i}`,
          lastActivityAt: 1000 + i,
          lastSaid: '',
          home: false,
          closed: false
        })
      }
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { bot: 'my-bot', chats } }) }
    }

    if (args[0] === 'agent' && args[1] === 'list') {
      const agents = [
        {
          orcaSessionId: 'home-session-1',
          kind: 'chat',
          agent: 'antigravity',
          state: 'done',
          workspace: 'my-bot',
          title: 'my-bot',
          lastAssistantMessage: 'hi' as string | null,
          updatedAt: 100
        }
      ]
      for (let i = 1; i <= createdChatSeq; i++) {
        agents.push({
          orcaSessionId: `isolated-chat-${i}`,
          kind: 'chat',
          agent: 'antigravity',
          state: 'done',
          workspace: 'my-bot',
          title: `Isolated ${i}`,
          lastAssistantMessage: null,
          updatedAt: 100 + i
        })
      }
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { agents } }) }
    }

    if (args[0] === 'orchestration' && args[1] === 'send') {
      createdChatSeq += 1
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { messageId: `m_${createdChatSeq}` } }) }
    }

    if (args[0] === 'agent' && args[1] === 'send') {
      const sessId = args[2]
      const text = args[3]
      executionOrder.push(`start:${text}`)
      const list = sessionEntries.get(sessId) ?? []
      list.push({ kind: 'message', role: 'user', text })
      sessionEntries.set(sessId, list)
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            receipt: { requestId: `req_${cliCalls.length}`, orcaSessionId: sessId },
            mutation: { requestId: `req_${cliCalls.length}`, replayed: false }
          }
        })
      }
    }

    if (args[0] === 'agent' && args[1] === 'wait') {
      if (options.cliDelayMs) {
        await new Promise((r) => setTimeout(r, options.cliDelayMs))
      }
      // Append assistant reply to the last touched session
      for (const [sessId, list] of sessionEntries.entries()) {
        const last = list[list.length - 1]
        if (last?.role === 'user') {
          executionOrder.push(`end:${last.text}`)
          list.push({ kind: 'message', role: 'assistant', text: options.replyText ?? `回复:${last.text}` })
          sessionEntries.set(sessId, list)
        }
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ ok: true, result: { requestId: args[2], status: 'done', outcome: 'success' } })
      }
    }

    if (args[0] === 'agent' && args[1] === 'read') {
      const sessId = args[2]
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ ok: true, result: { entries: sessionEntries.get(sessId) ?? [], state: 'done' } })
      }
    }

    return { exitCode: 1, stderr: 'unknown command', stdout: '' }
  }

  const orcaBridge = new OrcaBridge(mockExec, () => now)
  const tmpArchiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-router-test-'))
  const router = new QQRouter({
    getState: () => state,
    saveState: async (next) => {
      state = next
    },
    getSettings: () => settings,
    getConnectionStatus: () => 'connected',
    orcaBridge,
    delivery,
    groupArchive: new GroupArchiveStore({ root: tmpArchiveDir, now: () => now }),
    now: () => now,
    randomCode: () => '246810'
  })

  return {
    router,
    delivered,
    cliCalls,
    executionOrder,
    settings,
    getState: () => state,
    advanceTime: (ms: number) => {
      now += ms
    }
  }
}

describe('QQRouter', () => {
  test('handles /bind pairing once, rejects reuse/expired, and rate-limits unauthorized C2C', async () => {
    const h = createHarness()

    // Unauthorized C2C gets rejected once per 24h
    await h.router.handleMessage({
      kind: 'c2c',
      msgId: 'm_unauth_1',
      authorOpenid: 'stranger',
      content: 'hello',
      timestamp: 1_700_000_000_000
    })
    await h.router.handleMessage({
      kind: 'c2c',
      msgId: 'm_unauth_2',
      authorOpenid: 'stranger',
      content: 'hello again',
      timestamp: 1_700_000_001_000
    })
    assert.equal(h.delivered.length, 1)
    assert.ok((h.delivered[0].payload.content ?? '').includes('未授权'))

    // Generate pairing code and bind owner
    const code = await h.router.generatePairingCode()
    assert.equal(code.code, '246810')
    await h.router.handleMessage({
      kind: 'c2c',
      msgId: 'm_bind_1',
      authorOpenid: 'owner_1',
      content: '/bind 246810',
      timestamp: 1_700_000_002_000
    })
    assert.equal(h.router.isOwnerOpenid('owner_1'), true)
    // Owner binding must select Home Chat (home: true), NOT the newest non-home chat
    const ownerBinding = h.getState().bindings.find((b) => b.scope === 'c2c:owner_1')
    assert.equal(ownerBinding?.sessionId, 'orca_session_id:home-session-1')

    // Reusing the same pairing code fails
    await h.router.handleMessage({
      kind: 'c2c',
      msgId: 'm_bind_2',
      authorOpenid: 'other_user',
      content: '/bind 246810',
      timestamp: 1_700_000_003_000
    })
    assert.equal(h.router.isOwnerOpenid('other_user'), false)
    assert.ok((h.delivered[h.delivered.length - 1].payload.content ?? '').includes('无效或已过期'))

    // Expired pairing code fails
    await h.router.generatePairingCode()
    h.advanceTime(PAIRING_TTL_MS + 1000)
    await h.router.handleMessage({
      kind: 'c2c',
      msgId: 'm_bind_3',
      authorOpenid: 'other_user',
      content: '/bind 246810',
      timestamp: 1_700_000_700_000
    })
    assert.equal(h.router.isOwnerOpenid('other_user'), false)
  })

  test('auto-selects the first available bot for /bind when defaultBot is empty', async () => {
    const h = createHarness()
    h.settings.defaultBot = ''
    await h.router.generatePairingCode()
    await h.router.handleMessage({
      kind: 'c2c',
      msgId: 'm_bind_auto',
      authorOpenid: 'test-openid-001',
      content: '/bind 246810',
      timestamp: 1_700_000_002_000
    })
    const binding = h.getState().bindings.find((b) => b.scope === 'c2c:test-openid-001')
    assert.equal(binding?.bot, 'my-bot')
    assert.equal(binding?.sessionId, 'orca_session_id:home-session-1')
    assert.ok(h.cliCalls.some((args) => args[0] === 'bot' && args[1] === 'list'))
  })

  test('enforces group opt-in, member non-owner prefix, Home Chat fallback, and explicit chat selection', async () => {
    const h = createHarness({ groupEnabled: false })
    await h.router.generatePairingCode()
    await h.router.handleMessage({
      kind: 'c2c',
      msgId: 'm_b',
      authorOpenid: 'owner_1',
      content: '/bind 246810',
      timestamp: 1_700_000_000_000
    })

    // Owner authorizes member via /allow
    await h.router.handleMessage({
      kind: 'c2c',
      msgId: 'm_allow',
      authorOpenid: 'owner_1',
      content: '/allow col_1 小王',
      timestamp: 1_700_000_001_000
    })
    assert.equal(h.getState().members.length, 1)

    // Group message ignored when global groupEnabled is false (but group is discovered)
    const countBefore = h.delivered.length
    await h.router.handleMessage({
      kind: 'group',
      msgId: 'm_g1',
      groupOpenid: 'grp_1',
      groupName: '研发群',
      authorOpenid: 'col_1',
      content: '查下进度',
      timestamp: 1_700_000_002_000
    })
    assert.equal(h.delivered.length, countBefore)
    assert.ok(h.getState().groups['grp_1'])
    assert.equal(h.getState().groups['grp_1'].enabled, false)

    // Enable global + this specific group (without explicit sessionId -> defaults to bot Home Chat, never calls orchestration send)
    h.settings.groupEnabled = true
    await h.router.upsertGroup('grp_1', { enabled: true, name: '研发群' })

    await h.router.handleMessage({
      kind: 'group',
      msgId: 'm_g2',
      groupOpenid: 'grp_1',
      groupName: '研发群',
      authorOpenid: 'col_1',
      content: '查下进度',
      timestamp: 1_700_000_003_000
    })

    assert.equal(
      h.cliCalls.some((c) => c[0] === 'orchestration'),
      false
    )
    const sendCall = h.cliCalls.find((c) => c[0] === 'agent' && c[1] === 'send')
    assert.ok(sendCall)
    assert.equal(sendCall[2], 'orca_session_id:home-session-1')
    assert.ok(sendCall[3].startsWith('[QQ群 研发群·成员 小王·非 owner] 查下进度'))
    assert.ok(sendCall[3].includes('[群历史归档目录]'))

    // Explicitly bind group to another existing chat of the bot
    await h.router.upsertGroup('grp_1', { enabled: true, sessionId: 'non-home-newest' })
    await h.router.handleMessage({
      kind: 'group',
      msgId: 'm_g3',
      groupOpenid: 'grp_1',
      groupName: '研发群',
      authorOpenid: 'owner_1',
      content: '群里测一下',
      timestamp: 1_700_000_004_000
    })
    const sendCalls = h.cliCalls.filter((c) => c[0] === 'agent' && c[1] === 'send')
    const latestSend = sendCalls[sendCalls.length - 1]
    assert.equal(latestSend[2], 'orca_session_id:non-home-newest')
    assert.ok(latestSend[3].startsWith('[来自 QQ·已验证 owner][QQ群 研发群] 群里测一下'))
  })

  test('catches CLI errors during group message without crashing and replies brief error to QQ', async () => {
    const delivered: SendMessagePayload[] = []
    let state = createEmptyState()
    const settings: BridgeSettings = {
      appId: '10001',
      defaultBot: 'demo-bot',
      groupEnabled: true,
      redactLevel: 'strict',
      autoConnect: true,
      sandbox: false
    }
    state.bindings.push({
      scope: 'c2c:owner_1',
      kind: 'c2c',
      targetId: 'owner_1',
      bot: 'demo-bot',
      sessionId: 'orca_session_id:home-1',
      role: 'owner',
      enabled: true,
      createdAt: 1
    })
    state.groups['grp_err'] = {
      groupOpenid: 'grp_err',
      enabled: true,
      bot: 'demo-bot',
      updatedAt: 1
    }

    const failingBridge = new OrcaBridge(async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'simulated CLI failure'
    }))
    const delivery = new QQDelivery(async (_t, payload) => {
      delivered.push(payload)
      return { ok: true, status: 200 }
    })

    const router = new QQRouter({
      getState: () => state,
      saveState: async (next) => {
        state = next
      },
      getSettings: () => settings,
      getConnectionStatus: () => 'connected',
      orcaBridge: failingBridge,
      delivery
    })

    // Must NOT throw!
    await router.handleMessage({
      kind: 'group',
      msgId: 'm_err_1',
      groupOpenid: 'grp_err',
      authorOpenid: 'owner_1',
      content: 'hi',
      timestamp: Date.now()
    })
    assert.equal(delivered.length, 1)
    assert.ok((delivered[0].content ?? '').includes('失败'))
  })

  test('serializes concurrent messages to the same session', async () => {
    const h = createHarness({ cliDelayMs: 25 })
    await h.router.generatePairingCode()
    await h.router.handleMessage({
      kind: 'c2c',
      msgId: 'm_bind',
      authorOpenid: 'owner_1',
      content: '/bind 246810',
      timestamp: 1_700_000_000_000
    })

    // Fire two messages concurrently to the same bound session
    await Promise.all([
      h.router.handleMessage({
        kind: 'c2c',
        msgId: 'm_s1',
        authorOpenid: 'owner_1',
        content: '第一条',
        timestamp: 1_700_000_001_000
      }),
      h.router.handleMessage({
        kind: 'c2c',
        msgId: 'm_s2',
        authorOpenid: 'owner_1',
        content: '第二条',
        timestamp: 1_700_000_002_000
      })
    ])

    assert.equal(h.executionOrder.length, 4)
    assert.ok(h.executionOrder[0].startsWith('start:[来自 QQ·已验证 owner] 第一条'))
    assert.ok(h.executionOrder[1].startsWith('end:[来自 QQ·已验证 owner] 第一条'))
    assert.ok(h.executionOrder[2].startsWith('start:[来自 QQ·已验证 owner] 第二条'))
    assert.ok(h.executionOrder[3].startsWith('end:[来自 QQ·已验证 owner] 第二条'))
  })

  test('formatSourcePrefix produces exact owner and member prefixes', () => {
    assert.equal(
      formatSourcePrefix({ role: 'owner', kind: 'c2c' }),
      '[来自 QQ·已验证 owner]'
    )
    assert.equal(
      formatSourcePrefix({ role: 'member', kind: 'group', groupName: '产品群', memberName: '李四' }),
      '[QQ群 产品群·成员 李四·非 owner]'
    )
  })
})
