import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { QQDelivery, type SendMessagePayload } from './channels/qq/delivery'
import { GroupArchiveStore, parseHistoryQuery } from './group-archive'
import { OrcaBridge } from './orca-bridge'
import { QQRouter } from './channels/qq/router'
import { createEmptyState, type BridgeSettings } from './types'

describe('GroupArchiveStore & non-@ archiving', () => {
  test('appends JSONL per group/date, reads recent, prunes expired, and clears group archive', async () => {
    const tmpArchive = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-archive-'))
    try {
      const now = Date.UTC(2026, 11, 18, 10, 0, 0)
      const store = new GroupArchiveStore({ root: tmpArchive, retentionDays: 30, now: () => now })

      await store.append('GRP_A', {
        ts: now - 5 * 60 * 1000,
        isoTime: new Date(now - 5 * 60 * 1000).toISOString(),
        msgId: 'm1',
        isAt: false,
        authorOpenid: 'u1',
        authorName: 'Alice',
        content: '大家看下这个题库'
      })
      await store.append('GRP_A', {
        ts: now - 1 * 60 * 1000,
        isoTime: new Date(now - 1 * 60 * 1000).toISOString(),
        msgId: 'm2',
        isAt: true,
        authorOpenid: 'u2',
        authorName: 'Bob',
        content: '收到'
      })

      // Create an old file (>30 days ago) and verify prune removes it
      const oldFile = path.join(store.getGroupDir('GRP_A'), '2026-10-01.jsonl')
      await fs.writeFile(oldFile, '{"ts":1}\n', 'utf8')
      const pruned = await store.pruneExpired('GRP_A')
      assert.equal(pruned, 1)

      const recent = await store.readRecent('GRP_A', { limit: 10, windowMs: 60 * 60 * 1000 })
      assert.equal(recent.length, 2)
      assert.equal(recent[0].content, '大家看下这个题库')

      assert.equal(parseHistoryQuery('50').limit, 50)
      assert.equal(parseHistoryQuery('6h').windowMs, 6 * 60 * 60 * 1000)

      const cleared = await store.clearGroup('GRP_A')
      assert.equal(cleared, 1)
      assert.equal((await store.readRecent('GRP_A')).length, 0)
    } finally {
      await fs.rm(tmpArchive, { recursive: true, force: true })
    }
  })

  test('non-@ GROUP_MESSAGE_CREATE archives & caches file without forwarding, then @ message receives both', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-grp-flow-'))
    try {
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
        sessionId: 'orca_session_id:home-4',
        role: 'owner',
        enabled: true,
        createdAt: 1
      })
      state.groups['GRP_1'] = {
        groupOpenid: 'GRP_1',
        name: '测试群',
        enabled: true,
        bot: 'demo-bot',
        sessionId: 'orca_session_id:home-4',
        updatedAt: 1
      }

      const delivered: SendMessagePayload[] = []
      const sentToOrca: string[] = []
      const archive = new GroupArchiveStore({ root: path.join(tmpRoot, 'archive') })
      const bridge = new OrcaBridge(async (args) => {
        if (args[0] === 'agent' && args[1] === 'send') {
          sentToOrca.push(args[3])
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: { receipt: { requestId: 'req-1', orcaSessionId: 'home-4' }, mutation: { requestId: 'req-1' } }
            })
          }
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { status: 'done', outcome: 'success' } }) }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                entries: [
                  { kind: 'message', role: 'user', text: sentToOrca[0] || '' },
                  { kind: 'message', role: 'assistant', text: '已拆分完成' }
                ]
              }
            })
          }
        }
        return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: {} }) }
      })

      const router = new QQRouter({
        getState: () => state,
        saveState: async (next) => {
          state = next
        },
        getSettings: () => settings,
        getConnectionStatus: () => 'connected',
        orcaBridge: bridge,
        delivery: new QQDelivery(async (_t, payload) => {
          delivered.push(payload)
          return { ok: true, status: 200 }
        }),
        groupArchive: archive,
        downloadAttachmentFn: async (att) => ({
          localPath: path.join(tmpRoot, 'inbox', att.filename || 'file.docx'),
          filename: att.filename || 'file.docx',
          contentType: att.contentType || 'application/octet-stream',
          size: 42
        })
      })

      const now = Date.now()
      // 1. Non-@ message with a file -> archived & cached, NEVER forwarded or replied
      await router.handleMessage({
        kind: 'group',
        isAt: false,
        msgId: 'm_non_at_1',
        groupOpenid: 'GRP_1',
        authorOpenid: 'owner_1',
        content: '刚上传了题库',
        timestamp: now - 10_000,
        attachments: [{ url: 'https://cdn.qq.com/exam.docx', filename: '题库.docx', size: 42 }]
      })
      assert.equal(sentToOrca.length, 0)
      assert.equal(delivered.length, 0)

      // 2. Subsequent @ message -> receives cached attachment + group history archive path & digest!
      await router.handleMessage({
        kind: 'group',
        isAt: true,
        msgId: 'm_at_2',
        groupOpenid: 'GRP_1',
        authorOpenid: 'owner_1',
        content: '拆成 2 个 Word 文件',
        timestamp: now
      })
      assert.equal(sentToOrca.length, 1)
      assert.ok(sentToOrca[0].includes('[引用/最近附件] 题库.docx'))
      assert.ok(sentToOrca[0].includes('[群历史归档目录]'))
      assert.ok(sentToOrca[0].includes('刚上传了题库'))

      // 3. /history command replies archive digest
      const beforeHistory = delivered.length
      await router.handleMessage({
        kind: 'group',
        isAt: true,
        msgId: 'm_hist_3',
        groupOpenid: 'GRP_1',
        authorOpenid: 'owner_1',
        content: '/history 10',
        timestamp: now + 1000
      })
      assert.equal(delivered.length, beforeHistory + 1)
      assert.ok((delivered[delivered.length - 1].content || '').includes('刚上传了题库'))
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })
})
