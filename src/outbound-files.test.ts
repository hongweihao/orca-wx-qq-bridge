import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { QQDelivery, type SendMessagePayload, type UploadMediaPayload } from './channels/qq/delivery'
import { GroupArchiveStore } from './group-archive'
import { OrcaBridge } from './orca-bridge'
import {
  extractOutboundFilePaths,
  getDefaultOutboundWhitelistRoots,
  getDefaultOutboxRoot,
  inferQQFileType,
  resolveAllowedOutboundFiles
} from './outbound-files'
import { QQRouter } from './channels/qq/router'
import { createEmptyState, type BridgeSettings } from './types'

describe('outbound-files & media delivery', () => {
  test('extracts file:// and absolute paths, enforces whitelist, and rejects outside paths', async () => {
    const allowedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-allowed-'))
    const blockedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-blocked-'))
    try {
      const okDocx = path.join(allowedDir, '题目.docx')
      const okPng = path.join(allowedDir, 'chart.png')
      const blockedFile = path.join(blockedDir, 'secret.txt')
      await fs.writeFile(okDocx, 'docx-bytes')
      await fs.writeFile(okPng, 'png-bytes')
      await fs.writeFile(blockedFile, 'secret')

      const reply = [
        `已生成 [题目.docx](file://${encodeURI(okDocx)})`,
        `附图：${okPng}`,
        `非白名单：${blockedFile}`
      ].join('\n')

      const extracted = extractOutboundFilePaths(reply)
      assert.equal(extracted.length, 3)

      const resolved = resolveAllowedOutboundFiles(reply, {
        allowedRoots: [allowedDir],
        maxSizeBytes: 1024 * 1024
      })
      assert.equal(resolved.allowed.length, 2)
      assert.equal(resolved.allowed[0].filename, '题目.docx')
      assert.equal(resolved.allowed[0].fileType, 4)
      assert.equal(resolved.allowed[1].filename, 'chart.png')
      assert.equal(resolved.allowed[1].fileType, 1)

      assert.equal(resolved.rejected.length, 1)
      assert.equal(resolved.rejected[0].reason, 'outside_whitelist')
      assert.equal(inferQQFileType('voice.silk'), 3)
    } finally {
      await fs.rm(allowedDir, { recursive: true, force: true })
      await fs.rm(blockedDir, { recursive: true, force: true })
    }
  })

  test('uploads rich media and sends passive msg_type=7, degrading cleanly on upload failure', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-media-'))
    try {
      const filePath = path.join(tmpDir, 'test.docx')
      await fs.writeFile(filePath, 'hello-docx')

      const sentPayloads: SendMessagePayload[] = []
      const uploads: UploadMediaPayload[] = []

      const delivery = new QQDelivery(
        async (_t, payload) => {
          sentPayloads.push(payload)
          return { ok: true, status: 200 }
        },
        {
          mediaUploader: async (_t, payload) => {
            uploads.push(payload)
            return { ok: true, status: 200, fileInfo: 'FILE_INFO_TOKEN_1' }
          }
        }
      )

      const now = Date.now()
      const res = await delivery.deliverMediaFile(
        { kind: 'c2c', targetId: 'u1' },
        { resolvedPath: filePath, filename: 'test.docx', fileType: 4 },
        { msgId: 'm1', receivedAt: now }
      )
      assert.equal(res.ok, true)
      assert.equal(res.mode, 'passive')
      assert.equal(uploads[0].file_type, 4)
      assert.equal(uploads[0].srv_send_msg, false)
      assert.equal(sentPayloads[0].msg_type, 7)
      assert.equal(sentPayloads[0].media?.file_info, 'FILE_INFO_TOKEN_1')
      assert.equal(sentPayloads[0].msg_seq, 1)

      // Test graceful degradation when QQ rejects file_type=4
      const failingDelivery = new QQDelivery(
        async () => ({ ok: true, status: 200 }),
        {
          mediaUploader: async () => ({ ok: false, status: 400, error: 'file_type=4 unsupported' })
        }
      )
      const deg = await failingDelivery.deliverMediaFile(
        { kind: 'group', targetId: 'g1' },
        { resolvedPath: filePath, filename: 'test.docx', fileType: 4 }
      )
      assert.equal(deg.ok, false)
      assert.equal(deg.degradedNotice, '文件已生成，请在 Orca 中查看：test.docx')
      assert.ok(!deg.degradedNotice?.includes(tmpDir))
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('hard-denies bot internal files (MEMORY.md, SOUL.md, bot.json, memory/, skills/, hidden, secret/token) and disallowed extensions', async () => {
    const botRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-bot-'))
    try {
      await fs.mkdir(path.join(botRoot, 'memory'), { recursive: true })
      await fs.mkdir(path.join(botRoot, 'skills'), { recursive: true })
      await fs.mkdir(path.join(botRoot, '.hidden'), { recursive: true })

      const files = {
        memoryMd: path.join(botRoot, 'MEMORY.md'),
        soulMd: path.join(botRoot, 'SOUL.md'),
        botJson: path.join(botRoot, 'bot.json'),
        memDirTxt: path.join(botRoot, 'memory', '2026-12-18.txt'),
        skillTxt: path.join(botRoot, 'skills', 'guide.txt'),
        hiddenTxt: path.join(botRoot, '.hidden', 'out.txt'),
        secretTxt: path.join(botRoot, 'my_secret_dump.txt'),
        tokenPdf: path.join(botRoot, 'auth_token.pdf'),
        envFile: path.join(botRoot, 'config.env'),
        ymlFile: path.join(botRoot, 'deploy.yml'),
        keyFile: path.join(botRoot, 'private.key'),
        validDocx: path.join(botRoot, '题目.docx')
      }
      for (const p of Object.values(files)) {
        await fs.writeFile(p, 'content')
      }

      const reply = Object.values(files)
        .map((p) => `[f](file://${encodeURI(p)})`)
        .join('\n')

      const res = resolveAllowedOutboundFiles(reply, { allowedRoots: [botRoot] })
      assert.equal(res.allowed.length, 1)
      assert.equal(res.allowed[0].filename, '题目.docx')
      assert.equal(res.rejected.length, Object.keys(files).length - 1)
      assert.ok(res.rejected.some((r) => r.filename === 'MEMORY.md' && r.reason === 'hard_denied'))
      assert.ok(res.rejected.some((r) => r.filename === 'SOUL.md' && r.reason === 'hard_denied'))
      assert.ok(res.rejected.some((r) => r.filename === 'bot.json' && r.reason === 'hard_denied'))
      assert.ok(res.rejected.some((r) => r.filename === '2026-12-18.txt' && r.reason === 'hard_denied'))
      assert.ok(res.rejected.some((r) => r.filename === 'guide.txt' && r.reason === 'hard_denied'))
      assert.ok(res.rejected.some((r) => r.filename === 'out.txt' && r.reason === 'hard_denied'))
      assert.ok(res.rejected.some((r) => r.filename === 'my_secret_dump.txt' && r.reason === 'hard_denied'))
      assert.ok(res.rejected.some((r) => r.filename === 'auth_token.pdf' && r.reason === 'hard_denied'))
      assert.ok(res.rejected.some((r) => r.filename === 'config.env' && r.reason === 'disallowed_extension'))
      assert.ok(res.rejected.some((r) => r.filename === 'deploy.yml' && r.reason === 'disallowed_extension'))
      assert.ok(res.rejected.some((r) => r.filename === 'private.key' && r.reason === 'disallowed_extension'))
    } finally {
      await fs.rm(botRoot, { recursive: true, force: true })
    }
  })

  test('rejects pre-existing old files (mtime < turnStartedAt) and sends safe notice without leaking path', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-mtime-'))
    try {
      const oldDocx = path.join(tmpRoot, 'old.docx')
      const memMd = path.join(tmpRoot, 'MEMORY.md')
      const freshDocx = path.join(tmpRoot, 'new.docx')

      await fs.writeFile(oldDocx, 'old-bytes')
      await fs.writeFile(memMd, 'memory-bytes')
      const past = new Date(Date.now() - 60_000)
      await fs.utimes(oldDocx, past, past)

      // Set up router where agent reply mentions old.docx, MEMORY.md, and newly created new.docx
      let state = createEmptyState()
      const settings: BridgeSettings = {
        appId: '10001',
        defaultBot: 'demo-bot',
        groupEnabled: false,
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

      const sentPayloads: SendMessagePayload[] = []
      const uploadedNames: string[] = []
      let lastSentUser = ''

      const bridge = new OrcaBridge(async (args) => {
        if (args[0] === 'agent' && args[1] === 'send') {
          lastSentUser = args[3]
          // Create freshDocx AFTER agent send started
          await fs.writeFile(freshDocx, 'fresh-bytes')
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: { receipt: { requestId: 'req-m1', orcaSessionId: 'home-4' }, mutation: { requestId: 'req-m1' } }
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
                  { kind: 'message', role: 'user', text: lastSentUser },
                  {
                    kind: 'message',
                    role: 'assistant',
                    text: `已记入 [MEMORY.md](file://${memMd})，旧文件 ${oldDocx}，新文件 [new.docx](file://${freshDocx})`
                  }
                ]
              }
            })
          }
        }
        return { exitCode: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: {} }) }
      })

      const delivery = new QQDelivery(
        async (_t, payload) => {
          sentPayloads.push(payload)
          return { ok: true, status: 200 }
        },
        {
          mediaUploader: async (_t, payload) => {
            uploadedNames.push(payload.file_name || '')
            return { ok: true, status: 200, fileInfo: 'FI_FRESH' }
          }
        }
      )

      const router = new QQRouter({
        getState: () => state,
        saveState: async (next) => {
          state = next
        },
        getSettings: () => settings,
        getConnectionStatus: () => 'connected',
        orcaBridge: bridge,
        delivery,
        groupArchive: new GroupArchiveStore({ root: path.join(tmpRoot, 'archive') }),
        allowedOutboundRoots: [tmpRoot]
      })

      await router.handleMessage({
        kind: 'c2c',
        msgId: 'm_sec_1',
        authorOpenid: 'owner_1',
        content: '帮我生成新文档',
        timestamp: Date.now()
      })

      // Only freshDocx should be uploaded; MEMORY.md and old.docx must NOT be uploaded
      assert.deepEqual(uploadedNames, ['new.docx'])
      // Forwarded prompt includes outbox guidance
      assert.ok(lastSentUser.includes('[出站文件指引]'))
      assert.ok(lastSentUser.includes(getDefaultOutboxRoot()))
      // Safe rejection notice sent without leaking paths
      const noticeMsg = sentPayloads.find((p) => p.content?.includes('有文件未回传，请在 Orca 中查看'))
      assert.ok(noticeMsg)
      assert.ok(!noticeMsg.content?.includes(tmpRoot))
      assert.ok(!noticeMsg.content?.includes('MEMORY.md'))
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('default whitelist includes outbox and ~/Downloads while still enforcing mtime and extension rules', async () => {
    const defaults = getDefaultOutboundWhitelistRoots()
    const outboxRoot = getDefaultOutboxRoot()
    const downloadsRoot = path.join(os.homedir(), 'Downloads')
    assert.ok(defaults.some((r) => r.endsWith(path.join('.orca', 'plugin-data', 'wx-qq-bridge', 'outbox'))))
    assert.ok(defaults.some((r) => r === downloadsRoot || r.endsWith('/Downloads')))
    assert.ok(outboxRoot.endsWith(path.join('.orca', 'plugin-data', 'wx-qq-bridge', 'outbox')))

    // Simulate outbox + Downloads roots with fresh docx vs old docx vs disallowed .md
    const fakeBase = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-outbox-dl-'))
    const fakeOutbox = path.join(fakeBase, 'outbox')
    const fakeDownloads = path.join(fakeBase, 'Downloads')
    const outsideDir = path.join(fakeBase, 'other')
    try {
      await fs.mkdir(fakeOutbox, { recursive: true })
      await fs.mkdir(fakeDownloads, { recursive: true })
      await fs.mkdir(outsideDir, { recursive: true })

      const turnStart = Date.now()
      const freshOutboxDocx = path.join(fakeOutbox, '题目卷.docx')
      const freshDlDocx = path.join(fakeDownloads, '答案卷.docx')
      const oldDlDocx = path.join(fakeDownloads, '历史旧文件.docx')
      const blockedOtherDocx = path.join(outsideDir, 'outside.docx')

      await fs.writeFile(freshOutboxDocx, 'q')
      await fs.writeFile(freshDlDocx, 'a')
      await fs.writeFile(oldDlDocx, 'old')
      await fs.writeFile(blockedOtherDocx, 'out')
      const past = new Date(turnStart - 120_000)
      await fs.utimes(oldDlDocx, past, past)

      const reply = [freshOutboxDocx, freshDlDocx, oldDlDocx, blockedOtherDocx].join('\n')
      const res = resolveAllowedOutboundFiles(reply, {
        allowedRoots: [fakeOutbox, fakeDownloads],
        minMtimeMs: turnStart - 1000
      })

      assert.deepEqual(
        res.allowed.map((f) => f.filename),
        ['题目卷.docx', '答案卷.docx']
      )
      assert.ok(res.rejected.some((r) => r.filename === '历史旧文件.docx' && r.reason === 'stale_mtime'))
      assert.ok(res.rejected.some((r) => r.filename === 'outside.docx' && r.reason === 'outside_whitelist'))
    } finally {
      await fs.rm(fakeBase, { recursive: true, force: true })
    }
  })
})
