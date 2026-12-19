import { assert, describe, test } from 'orca/testing'
import { extractAssistantReply, NO_BOT_HINT, OrcaBridge, type CliExecutor } from './orca-bridge'

describe('OrcaBridge', () => {
  test('extractAssistantReply returns only assistant text after the sent user message', () => {
    const entries = [
      { kind: 'message', role: 'user', text: '旧问题' },
      { kind: 'message', role: 'assistant', text: '旧回答' },
      { kind: 'message', role: 'user', text: '[来自 QQ·已验证 owner] 查一下今天数据' },
      { kind: 'tool', name: 'run_command', state: 'completed' },
      { kind: 'message', role: 'assistant', text: 'NO_REPLY' },
      { kind: 'message', role: 'assistant', text: '今天共发信 128 封。' },
      { kind: 'message', role: 'assistant', text: '打开率 42%。' }
    ]

    const reply = extractAssistantReply(entries, '[来自 QQ·已验证 owner] 查一下今天数据', 2)
    assert.equal(reply, '今天共发信 128 封。\n\n打开率 42%。')
  })

  test('resolveBotName prefers explicit bot, then first active bot, and guides the user when no bot exists', async () => {
    let bots: Array<{ id: string; name: string; agent: string; paused: boolean }> = []
    const calls: string[][] = []
    const mockExec: CliExecutor = async (args) => {
      calls.push(args)
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { bots } }) }
    }
    const bridge = new OrcaBridge(mockExec)

    // Explicit name never touches the CLI
    assert.equal(await bridge.resolveBotName('  demo-bot  '), 'demo-bot')
    assert.equal(calls.length, 0)

    // Empty -> first non-paused bot
    bots = [
      { id: 'b1', name: 'paused-bot', agent: 'claude', paused: true },
      { id: 'b2', name: 'my-bot', agent: 'claude', paused: false }
    ]
    assert.equal(await bridge.resolveBotName(''), 'my-bot')

    // All paused -> falls back to the first bot
    bots = [{ id: 'b1', name: 'paused-bot', agent: 'claude', paused: true }]
    assert.equal(await bridge.resolveBotName(undefined), 'paused-bot')

    // No bots -> friendly guidance
    bots = []
    await assert.rejects(() => bridge.resolveBotName(''), (err: unknown) => err instanceof Error && err.message === NO_BOT_HINT)
  })

  test('sendMessage omits --retry-request on initial send and passes --now / --retry-request only when explicitly given', async () => {
    const calls: string[][] = []
    const mockExec: CliExecutor = async (args) => {
      calls.push(args)
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            receipt: { requestId: 'req-123', orcaSessionId: 'sess-1' },
            mutation: { requestId: 'req-123', replayed: args.includes('--retry-request') }
          }
        })
      }
    }

    const bridge = new OrcaBridge(mockExec)
    const first = await bridge.sendMessage('sess-1', '你好')
    assert.equal(first.requestId, 'req-123')
    assert.equal(first.replayed, false)
    assert.ok(!calls[0].includes('--retry-request'))
    assert.deepEqual(calls[0], ['agent', 'send', 'orca_session_id:sess-1', '你好', '--json'])

    const retry = await bridge.sendMessage('sess-1', '你好', { now: true, retryRequestId: 'req-123' })
    assert.equal(retry.requestId, 'req-123')
    assert.equal(retry.replayed, true)
    assert.deepEqual(calls[1], [
      'agent',
      'send',
      'orca_session_id:sess-1',
      '你好',
      '--now',
      '--retry-request',
      'req-123',
      '--json'
    ])
  })

  test('waitForTurn loops on timed_out until done', async () => {
    let attempt = 0
    const mockExec: CliExecutor = async () => {
      attempt += 1
      if (attempt < 3) {
        return {
          exitCode: 2,
          stderr: '',
          stdout: JSON.stringify({ ok: true, result: { requestId: 'req-1', status: 'timed_out' } })
        }
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: { requestId: 'req-1', status: 'done', outcome: 'success' }
        })
      }
    }

    const bridge = new OrcaBridge(mockExec)
    const res = await bridge.waitForTurn('req-1', { perCallTimeoutSec: 10, maxTotalWaitMs: 60_000 })
    assert.equal(attempt, 3)
    assert.equal(res.status, 'done')
    assert.equal(res.outcome, 'success')
  })

  test('createBotChat falls back to question when handoff is rejected and returns new session ID', async () => {
    let created = false
    const mockExec: CliExecutor = async (args) => {
      if (args[0] === 'agent' && args[1] === 'list') {
        const agents = [
          {
            orcaSessionId: 'old-1',
            kind: 'chat',
            agent: 'antigravity',
            state: 'done',
            workspace: 'my-bot',
            title: 'Home',
            lastAssistantMessage: null,
            updatedAt: 100
          }
        ]
        if (created) {
          agents.push({
            orcaSessionId: 'new-2',
            kind: 'chat',
            agent: 'antigravity',
            state: 'working',
            workspace: 'my-bot',
            title: 'QQ群 测试群',
            lastAssistantMessage: null,
            updatedAt: 200
          })
        }
        return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { agents } }) }
      }
      if (args[0] === 'orchestration' && args.includes('handoff')) {
        return { exitCode: 1, stderr: '', stdout: JSON.stringify({ ok: false, error: { message: 'handoff refused' } }) }
      }
      if (args[0] === 'orchestration' && args.includes('question')) {
        created = true
        return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { messageId: 'm1' } }) }
      }
      return { exitCode: 1, stderr: 'unexpected', stdout: '' }
    }

    const bridge = new OrcaBridge(mockExec)
    const id = await bridge.createBotChat('my-bot', 'QQ群 测试群', 'intro')
    assert.equal(id, 'orca_session_id:new-2')
  })
})
