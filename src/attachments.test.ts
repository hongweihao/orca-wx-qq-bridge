import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  downloadAttachment,
  formatAttachmentForBot,
  normalizeAttachmentUrl,
  RecentAttachmentCache,
  sanitizeFilename
} from './attachments'

describe('attachments', () => {
  test('sanitizes filenames against path traversal and infers extension from MIME type', () => {
    assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd')
    assert.equal(sanitizeFilename('..\\..\\secret\\file:name?.docx'), 'file_name_.docx')
    assert.equal(sanitizeFilename('...hidden'), 'hidden')
    assert.equal(
      sanitizeFilename('unnamed', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      'unnamed.docx'
    )
    assert.equal(sanitizeFilename('', 'image/png'), 'attachment.png')
    assert.equal(normalizeAttachmentUrl('//multimedia.nt.qq.com.cn/a.docx'), 'https://multimedia.nt.qq.com.cn/a.docx')
  })

  test('downloads attachment into scoped date inbox and enforces size limit', async () => {
    const tmpInbox = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-inbox-'))
    try {
      const payload = Buffer.from('mock docx content')
      const mockFetch = (async () =>
        new Response(payload, {
          status: 200,
          headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
        })) as unknown as typeof globalThis.fetch

      const saved = await downloadAttachment(
        { url: '//cdn.qq.com/test.docx', filename: '../题库.docx', size: payload.byteLength },
        { inboxRoot: tmpInbox, scope: 'group:GRP_1', fetchFn: mockFetch, now: () => 1797589000000 }
      )

      assert.ok(saved.localPath.startsWith(tmpInbox + path.sep))
      assert.ok(saved.localPath.endsWith('题库.docx'))
      assert.equal(saved.size, payload.byteLength)
      const onDisk = await fs.readFile(saved.localPath, 'utf8')
      assert.equal(onDisk, 'mock docx content')

      const line = formatAttachmentForBot(saved)
      assert.ok(line.includes('[附件] 题库.docx'))
      assert.ok(line.includes(saved.localPath))

      // Reject oversized file
      let rejected = false
      try {
        await downloadAttachment(
          { url: 'https://cdn.qq.com/huge.docx', filename: 'huge.docx', size: 100 * 1024 * 1024 },
          { inboxRoot: tmpInbox, scope: 'c2c:U1', maxSizeBytes: 1024, fetchFn: mockFetch }
        )
      } catch (err) {
        rejected = err instanceof Error && err.message.includes('超过上限')
      }
      assert.equal(rejected, true)
    } finally {
      await fs.rm(tmpInbox, { recursive: true, force: true })
    }
  })

  test('RecentAttachmentCache resolves by refMsgId/refMsgIdx and falls back to recent file intent', () => {
    let now = 1_000_000
    const cache = new RecentAttachmentCache({ ttlMs: 60_000, now: () => now })
    const fileA = { localPath: '/tmp/a.docx', filename: 'a.docx', contentType: 'application/octet-stream', size: 10 }
    cache.record('group:g1', 'msg_100', [fileA], 'REFIDX_100')

    // Exact match by refMsgIdx
    const byRef = cache.resolveReferenced({
      scope: 'group:g1',
      refMsgIdx: 'REFIDX_100',
      content: '看看这个'
    })
    assert.equal(byRef.matchedBy, 'ref')
    assert.equal(byRef.attachments[0].filename, 'a.docx')

    // Fallback by file intent ("拆成 2 个 Word")
    const byRecent = cache.resolveReferenced({
      scope: 'group:g1',
      content: '拆成 2 个 Word 文件'
    })
    assert.equal(byRecent.matchedBy, 'recent')
    assert.equal(byRecent.attachments[0].filename, 'a.docx')

    // Expired after TTL
    now += 61_000
    const expired = cache.resolveReferenced({ scope: 'group:g1', content: '上一个文件' })
    assert.equal(expired.matchedBy, 'none')
    assert.equal(expired.attachments.length, 0)
  })
})
