import { assert, describe, test } from 'orca/testing'
import {
  formatOpenApiError,
  INTENT_GROUP_AND_C2C,
  isNonResumableCloseCode,
  OP_DISPATCH,
  OP_HEARTBEAT_ACK,
  OP_HELLO,
  OP_IDENTIFY,
  OP_INVALID_SESSION,
  OP_RESUME,
  parseInboundAttachments,
  QQGatewayClient,
  stripGroupMention,
  summarizeMsgElements,
  type WebSocketLike
} from './gateway'
import type { GatewayResumeState, InboundQQMessage } from '../../types'

class MockWebSocket implements WebSocketLike {
  readyState = 1
  sent: Record<string, unknown>[] = []
  closed = false
  private listeners: Record<string, Array<(ev: any) => void>> = {
    open: [],
    message: [],
    close: [],
    error: []
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }

  close(code = 1000, reason = ''): void {
    this.closed = true
    this.readyState = 3
    for (const fn of this.listeners.close) {
      fn({ code, reason })
    }
  }

  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (ev: any) => void): void {
    this.listeners[type].push(listener)
  }

  emitOpen(): void {
    for (const fn of this.listeners.open) fn({})
  }

  emitFrame(frame: Record<string, unknown>): void {
    const raw = JSON.stringify(frame)
    for (const fn of this.listeners.message) fn({ data: raw })
  }
}

function createMockFetch() {
  let tokenCalls = 0
  const fetchFn = (async (url: string | URL) => {
    const u = String(url)
    if (u.includes('getAppAccessToken')) {
      tokenCalls += 1
      return new Response(JSON.stringify({ access_token: `tok_${tokenCalls}`, expires_in: '7200' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }
    if (u.endsWith('/gateway')) {
      return new Response(JSON.stringify({ url: 'wss://mock.qq.gateway/ws' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }
    return new Response('not found', { status: 404 })
  }) as unknown as typeof globalThis.fetch

  return { fetchFn, getTokenCalls: () => tokenCalls }
}

describe('QQGatewayClient', () => {
  test('caches access token and refreshes proactively near expiry', async () => {
    let now = 1_000_000
    const { fetchFn, getTokenCalls } = createMockFetch()
    const client = new QQGatewayClient({
      getCredentials: async () => ({ appId: '10001', appSecret: 'sec' }),
      getResumeState: async () => ({}),
      saveResumeState: async () => {},
      onMessage: () => {},
      fetchFn,
      now: () => now
    })

    const t1 = await client.getAccessToken()
    const t2 = await client.getAccessToken()
    assert.equal(t1, 'tok_1')
    assert.equal(t2, 'tok_1')
    assert.equal(getTokenCalls(), 1)

    // Advance within 120s of 7200s expiry
    now += 7100 * 1000
    const t3 = await client.getAccessToken()
    assert.equal(t3, 'tok_2')
    assert.equal(getTokenCalls(), 2)
  })

  test('runs Hello -> Identify (C2C+GROUP_AT only) -> READY -> dedup C2C & GROUP_AT -> Resume', async () => {
    const sockets: MockWebSocket[] = []
    let resumeState: GatewayResumeState = {}
    const received: InboundQQMessage[] = []
    const { fetchFn } = createMockFetch()

    const client = new QQGatewayClient({
      getCredentials: async () => ({ appId: '10001', appSecret: 'sec' }),
      getResumeState: async () => resumeState,
      saveResumeState: async (next) => {
        resumeState = next
      },
      onMessage: (msg) => {
        received.push(msg)
      },
      fetchFn,
      wsFactory: () => {
        const ws = new MockWebSocket()
        sockets.push(ws)
        return ws
      },
      reconnectBaseMs: 20
    })

    await client.start()
    assert.equal(sockets.length, 1)
    const ws1 = sockets[0]
    ws1.emitOpen()

    // Server sends Hello
    ws1.emitFrame({ op: OP_HELLO, d: { heartbeat_interval: 60_000 } })
    await new Promise((r) => setTimeout(r, 10))

    // Client must send Identify with ONLY GROUP_AND_C2C intent
    assert.equal(ws1.sent.length, 1)
    assert.equal(ws1.sent[0].op, OP_IDENTIFY)
    assert.equal((ws1.sent[0].d as { intents: number }).intents, INTENT_GROUP_AND_C2C)

    // Server sends READY
    ws1.emitFrame({ op: OP_DISPATCH, s: 1, t: 'READY', d: { session_id: 'sess_abc' } })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(client.getStatus(), 'connected')
    assert.equal(resumeState.sessionId, 'sess_abc')
    assert.equal(resumeState.seq, 1)

    // Heartbeat ACK
    ws1.emitFrame({ op: OP_HEARTBEAT_ACK })

    // C2C message + duplicate msg_id (should be deduplicated!)
    const c2cPayload = {
      op: OP_DISPATCH,
      s: 2,
      t: 'C2C_MESSAGE_CREATE',
      d: { id: 'msg_dup_1', content: '你好', author: { user_openid: 'u_openid_1' } }
    }
    ws1.emitFrame(c2cPayload)
    ws1.emitFrame(c2cPayload)

    // Group @ message (mention stripped)
    ws1.emitFrame({
      op: OP_DISPATCH,
      s: 3,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'msg_grp_1',
        content: '<@!99999> 查一下日报',
        group_openid: 'g_openid_1',
        author: { member_openid: 'm_openid_1' }
      }
    })

    await new Promise((r) => setTimeout(r, 10))
    assert.equal(received.length, 2)
    assert.equal(received[0].kind, 'c2c')
    assert.equal(received[0].msgId, 'msg_dup_1')
    assert.equal(received[1].kind, 'group')
    assert.equal(received[1].content, '查一下日报')
    assert.equal(resumeState.seq, 3)

    // Simulate disconnect -> reconnect -> must send Resume (op:6)
    ws1.close(1006, 'network drop')
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(sockets.length, 2)
    const ws2 = sockets[1]
    ws2.emitFrame({ op: OP_HELLO, d: { heartbeat_interval: 60_000 } })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(ws2.sent[0].op, OP_RESUME)
    assert.equal((ws2.sent[0].d as { session_id: string; seq: number }).session_id, 'sess_abc')
    assert.equal((ws2.sent[0].d as { session_id: string; seq: number }).seq, 3)

    // Invalid Session clears resume state
    ws2.emitFrame({ op: OP_INVALID_SESSION, d: false })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(resumeState.sessionId, undefined)

    client.stop()
  })

  test('stripGroupMention removes leading mention tags cleanly', () => {
    assert.equal(stripGroupMention('  <@!12345>   hello world '), 'hello world')
    assert.equal(stripGroupMention('<@123> <@!456> 测试'), '测试')
  })

  test('single-flight getAccessToken coalesces concurrent requests', async () => {
    let tokenCalls = 0
    const slowFetch = (async (url: string | URL) => {
      if (String(url).includes('getAppAccessToken')) {
        tokenCalls += 1
        await new Promise((r) => setTimeout(r, 25))
        return new Response(JSON.stringify({ access_token: 'single_tok', expires_in: 7200 }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof globalThis.fetch

    const client = new QQGatewayClient({
      getCredentials: async () => ({ appId: '10001', appSecret: 'sec' }),
      getResumeState: async () => ({}),
      saveResumeState: async () => {},
      onMessage: () => {},
      fetchFn: slowFetch
    })

    const [a, b, c] = await Promise.all([
      client.getAccessToken(),
      client.getAccessToken(),
      client.getAccessToken()
    ])
    assert.equal(a, 'single_tok')
    assert.equal(b, 'single_tok')
    assert.equal(c, 'single_tok')
    assert.equal(tokenCalls, 1)
  })

  test('concurrent start() calls dispose old socket and ignore stale close events', async () => {
    const sockets: MockWebSocket[] = []
    const { fetchFn } = createMockFetch()

    const client = new QQGatewayClient({
      getCredentials: async () => ({ appId: '10001', appSecret: 'sec' }),
      getResumeState: async () => ({}),
      saveResumeState: async () => {},
      onMessage: () => {},
      fetchFn,
      wsFactory: () => {
        const ws = new MockWebSocket()
        sockets.push(ws)
        return ws
      },
      reconnectBaseMs: 25
    })

    await client.start()
    const ws1 = sockets[0]
    assert.equal(sockets.length, 1)

    // Simulate rapid second credential save / restart
    await client.start({ freshSession: true })
    assert.equal(ws1.closed, true)
    assert.equal(sockets.length, 2)

    // Even if a delayed close fires on ws1, it must NOT spawn a 3rd socket
    ws1.close(1000, 'delayed-old-close')
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(sockets.length, 2)

    client.dispose()
  })

  test('close code 4902 clears session and falls back to Identify on reconnect', async () => {
    assert.equal(isNonResumableCloseCode(4902), true)
    assert.equal(isNonResumableCloseCode(4009), true)
    assert.equal(isNonResumableCloseCode(1006), false)

    const sockets: MockWebSocket[] = []
    let resumeState: GatewayResumeState = { sessionId: 'old_sess', seq: 12 }
    const { fetchFn } = createMockFetch()

    const client = new QQGatewayClient({
      getCredentials: async () => ({ appId: '10001', appSecret: 'sec' }),
      getResumeState: async () => resumeState,
      saveResumeState: async (next) => {
        resumeState = next
      },
      onMessage: () => {},
      fetchFn,
      wsFactory: () => {
        const ws = new MockWebSocket()
        sockets.push(ws)
        return ws
      },
      reconnectBaseMs: 20,
      random: () => 0.5
    })

    await client.start()
    const ws1 = sockets[0]
    ws1.emitFrame({ op: OP_HELLO, d: { heartbeat_interval: 60_000 } })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(ws1.sent[0].op, OP_RESUME)

    // Server closes with 4902 -> must clear session and re-Identify on next socket
    ws1.close(4902, 'session kicked')
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(resumeState.sessionId, undefined)
    assert.equal(sockets.length, 2)

    const ws2 = sockets[1]
    ws2.emitFrame({ op: OP_HELLO, d: { heartbeat_interval: 60_000 } })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(ws2.sent[0].op, OP_IDENTIFY)

    client.dispose()
  })

  test('falls back to Identify after N consecutive short Resume failures', async () => {
    const sockets: MockWebSocket[] = []
    let resumeState: GatewayResumeState = { sessionId: 'flaky_sess', seq: 9 }
    const { fetchFn } = createMockFetch()

    const client = new QQGatewayClient({
      getCredentials: async () => ({ appId: '10001', appSecret: 'sec' }),
      getResumeState: async () => resumeState,
      saveResumeState: async (next) => {
        resumeState = next
      },
      onMessage: () => {},
      fetchFn,
      wsFactory: () => {
        const ws = new MockWebSocket()
        sockets.push(ws)
        return ws
      },
      reconnectBaseMs: 15,
      maxResumeFailures: 2,
      stabilityResetMs: 10_000,
      random: () => 0.5
    })

    await client.start()
    // Attempt 1: Resume -> RESUMED -> immediate 1006 drop
    sockets[0].emitFrame({ op: OP_HELLO, d: { heartbeat_interval: 60_000 } })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(sockets[0].sent[0].op, OP_RESUME)
    sockets[0].emitFrame({ op: OP_DISPATCH, s: 10, t: 'RESUMED', d: {} })
    sockets[0].close(1006, 'drop1')
    await new Promise((r) => setTimeout(r, 40))

    // Attempt 2: Still tries Resume -> immediate 1006 drop -> hits maxResumeFailures=2 -> clears session!
    assert.equal(sockets.length, 2)
    sockets[1].emitFrame({ op: OP_HELLO, d: { heartbeat_interval: 60_000 } })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(sockets[1].sent[0].op, OP_RESUME)
    sockets[1].close(1006, 'drop2')
    await new Promise((r) => setTimeout(r, 70))

    // Attempt 3: Must fall back to Identify
    assert.equal(sockets.length, 3)
    sockets[2].emitFrame({ op: OP_HELLO, d: { heartbeat_interval: 60_000 } })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(sockets[2].sent[0].op, OP_IDENTIFY)

    client.dispose()
  })

  test('computes exponential backoff with jitter capped at 60s and formats OpenAPI errors safely', () => {
    const client = new QQGatewayClient({
      getCredentials: async () => null,
      getResumeState: async () => ({}),
      saveResumeState: async () => {},
      onMessage: () => {},
      reconnectBaseMs: 2000,
      reconnectMaxMs: 60_000,
      random: () => 0.5 // jitterFactor = 1.0
    })

    assert.equal(client.computeReconnectDelayMs(0), 2000)
    assert.equal(client.computeReconnectDelayMs(1), 4000)
    assert.equal(client.computeReconnectDelayMs(2), 8000)
    assert.equal(client.computeReconnectDelayMs(5), 60_000)
    assert.equal(client.computeReconnectDelayMs(10), 60_000)

    const formatted = formatOpenApiError(
      'GET /gateway',
      400,
      '{"code":11244,"message":"invalid ip QQBot secret_tok_123","trace_id":"t-1"}'
    )
    assert.ok(formatted.includes('HTTP 400'))
    assert.ok(formatted.includes('code=11244'))
    assert.ok(!formatted.includes('secret_tok_123'))
  })

  test('extracts attachments from msg_elements and logs sanitized structure without URLs or tokens', () => {
    const data = {
      attachments: [
        { url: 'https://cdn.qq.com/a.docx?token=SECRET_A', filename: 'a.docx', content_type: 'application/octet-stream', size: 120 }
      ],
      msg_elements: [
        {
          element_type: 7,
          reply_element: {
            ref_msg_id: 'm_prev',
            file_element: {
              file_url: 'https://cdn.qq.com/quoted.docx?token=SECRET_B',
              file_name: 'quoted.docx',
              file_size: 4096
            }
          }
        },
        {
          element_type: 2,
          duplicate_element: {
            url: 'https://cdn.qq.com/a.docx?token=SECRET_A',
            filename: 'a.docx'
          }
        }
      ]
    }

    const extracted = parseInboundAttachments(data)
    assert.equal(extracted.length, 2)
    assert.equal(extracted[0].filename, 'a.docx')
    assert.equal(extracted[1].filename, 'quoted.docx')
    assert.equal(extracted[1].size, 4096)

    const summary = summarizeMsgElements(data.msg_elements)
    assert.ok(summary)
    assert.ok(summary.includes('element_type'))
    assert.ok(summary.includes('hasUrl'))
    assert.ok(!summary.includes('SECRET_A'))
    assert.ok(!summary.includes('SECRET_B'))
    assert.ok(!summary.includes('https://cdn.qq.com'))
  })
})
