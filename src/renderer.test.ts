import { assert, describe, test } from 'orca/testing'
import { redactSensitive, renderForQQ, splitIntoChunks } from './renderer'

describe('renderer', () => {
  test('transforms file:// links and item:N links and strips cards/HTML', () => {
    const raw = [
      '### 报告摘要',
      '已更新 [MEMORY.md](file:///Users/demo/.orca/bots/demo-bot/MEMORY.md#L10-L20) 与 file:///tmp/report.csv。',
      '关联事项：[备用 ICP 采集](item:78) 和 item:99。',
      '<automation-card>{"id":"1"}</automation-card>',
      '更多请看 [官网](https://example.com/path)。'
    ].join('\n')

    const res = renderForQQ(raw, { redactLevel: 'off' })
    assert.equal(res.hadCardOrHtml, true)
    assert.ok(res.text.includes('【报告摘要】'))
    assert.ok(res.text.includes('MEMORY.md'))
    assert.ok(!res.text.includes('file://'))
    assert.ok(res.text.includes('report.csv'))
    assert.ok(res.text.includes('「备用 ICP 采集」'))
    assert.ok(res.text.includes('事项 #99'))
    assert.ok(!res.text.includes('automation-card'))
    assert.ok(res.text.includes('请在 Orca 中查看/决定'))
    assert.ok(!res.text.includes('https://example.com'))
  })

  test('redacts tokens, emails, phones, and 19-digit UIDs in strict mode', () => {
    // 假数据在运行时拼接，避免仓库中出现形似真实密钥 / 手机号的字面量
    const fakeApiKey = ['s', 'k-', 'test0000000000000000'].join('')
    const fakeGhToken = ['gh', 'p_', '0000000000test00000000000000000'].join('')
    const fakeAwsKey = ['AK', 'IA', '0000000000TEST00'].join('')
    const fakePhone = ['139', '0000', '1111'].join('')
    const raw =
      `Key: ${fakeApiKey}, GH: ${fakeGhToken}, AWS: ${fakeAwsKey}, ` +
      `Mail: alice.smith@example.com, Phone: ${fakePhone}, UID: 1234567890123456789`

    const strict = redactSensitive(raw, 'strict')
    assert.ok(!strict.text.includes(fakeApiKey))
    assert.ok(!strict.text.includes(fakeGhToken))
    assert.ok(!strict.text.includes(fakeAwsKey))
    assert.ok(!strict.text.includes('alice.smith@example.com'))
    assert.ok(strict.text.includes('a***@example.com'))
    assert.ok(strict.text.includes('139****1111'))
    assert.ok(strict.text.includes('1234***********6789'))
    assert.ok(strict.redactedCount >= 6)

    const basic = redactSensitive(raw, 'basic')
    assert.ok(!basic.text.includes(fakeApiKey))
    assert.ok(basic.text.includes('alice.smith@example.com'))
    assert.ok(basic.text.includes(fakePhone))
  })

  test('splits long text into chunks and truncates with Orca hint when maxChunks is exceeded', () => {
    const paragraphs = Array.from({ length: 10 }, (_, i) => `段落${i + 1}：` + '测试内容'.repeat(30)).join('\n\n')
    const chunks = splitIntoChunks(paragraphs, 200)
    assert.ok(chunks.length > 3)
    for (const c of chunks) {
      assert.ok(c.length <= 200)
    }

    const capped = renderForQQ(paragraphs, { maxChunkLength: 200, maxChunks: 3, redactLevel: 'off' })
    assert.equal(capped.truncated, true)
    assert.equal(capped.chunks.length, 3)
    assert.ok(capped.chunks[2].includes('详见 Orca'))
  })
})
