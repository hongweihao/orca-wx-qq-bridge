import { assert, describe, test } from 'orca/testing'
import { PASSIVE_WINDOW_MS, QQDelivery, type SendMessagePayload } from './delivery'

describe('QQDelivery', () => {
  test('enforces C2C passive budget (1 ack + 3 chunks) then switches to proactive', async () => {
    const sent: SendMessagePayload[] = []
    let now = 1_000_000

    const delivery = new QQDelivery(
      async (_target, payload) => {
        sent.push(payload)
        return { ok: true, status: 200 }
      },
      { now: () => now }
    )

    const target = { kind: 'c2c' as const, targetId: 'user_1' }
    await delivery.sendAck(target, 'msg_1', now, '收到，处理中…')
    const outcome = await delivery.deliverChunks(target, 'msg_1', now, ['片1', '片2', '片3', '片4'])

    assert.equal(outcome.sentCount, 4)
    assert.equal(outcome.passiveUsed, 3)
    assert.equal(outcome.proactiveUsed, 1)
    assert.equal(outcome.proactiveFailed, false)

    // Verify msg_seq increments 1..4 on passive replies, and 5th message is proactive (no msg_id)
    assert.equal(sent.length, 5)
    assert.deepEqual(
      sent.slice(0, 4).map((p) => ({ id: p.msg_id, seq: p.msg_seq })),
      [
        { id: 'msg_1', seq: 1 },
        { id: 'msg_1', seq: 2 },
        { id: 'msg_1', seq: 3 },
        { id: 'msg_1', seq: 4 }
      ]
    )
    assert.equal(sent[4].msg_id, undefined)
    assert.equal(sent[4].content, '片4')
  })

  test('switches to proactive after 60-minute passive window expires and reports fallback notice on failure', async () => {
    const sent: SendMessagePayload[] = []
    let now = 1_000_000

    const delivery = new QQDelivery(
      async (_target, payload) => {
        sent.push(payload)
        // Simulate proactive message rejected due to frequency cap
        if (!payload.msg_id) {
          return { ok: false, status: 429, error: 'proactive rate limited' }
        }
        return { ok: true, status: 200 }
      },
      { now: () => now }
    )

    const target = { kind: 'c2c' as const, targetId: 'user_1' }
    const receivedAt = now
    await delivery.sendAck(target, 'msg_long', receivedAt, '收到，处理中…')

    // Advance clock past 60 minutes
    now += PASSIVE_WINDOW_MS + 1000

    const outcome = await delivery.deliverChunks(target, 'msg_long', receivedAt, ['长任务最终结果'])
    assert.equal(outcome.passiveUsed, 0)
    assert.equal(outcome.proactiveUsed, 0)
    assert.equal(outcome.proactiveFailed, true)
    assert.ok(outcome.fallbackNotice?.includes('详见 Orca'))
    assert.equal(sent[1].msg_id, undefined)
  })
})
