import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { OrcaBridge, type CliExecutor } from '../../orca-bridge'
import {
  createEmptyState,
  type BridgeSettings,
  type PersistedState,
  type WeChatAccountInfo,
  type WeChatChannelStatus,
  type WeChatQrState
} from '../../types'
import { computeWeChatBackoffMs, MAX_BACKOFF_MS, WeChatILinkAdapter } from './adapter'
import {
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_ILINK_CDN_BASE_URL,
  MessageItemType,
  MessageType,
  STALE_TOKEN_ERRCODE,
  WeChatILinkApi,
  type WeixinMessage
} from './api'
import {
  aesEcbPaddedSize,
  decryptAesEcb,
  encryptAesEcb,
  parseAesKey,
  parseWeixinApiJson
} from './crypto'
import { encodeQrMatrix, renderQrSvg, renderQrUnicodeHalfBlocks } from './qrcode'
import { WeChatRouter } from './router'

describe('WeChat iLink QR & Crypto', () => {
  test('encodes QR matrix, renders compact Unicode half-blocks and SVG offline', () => {
    const url = 'https://liteapp.weixin.qq.com/q/TestQr?qrcode=0123456789abcdef0123456789abcdef&bot_type=3'
    const matrix = encodeQrMatrix(url)
    assert.equal(matrix.version, 5)
    assert.equal(matrix.size, 37)

    const normal = renderQrUnicodeHalfBlocks(url, { quietZone: 0, invert: false })
    const lines = normal.split('\n')
    assert.equal(lines[0].length, 37)
    assert.equal(lines.length, Math.ceil(37 / 2))

    const inverted = renderQrUnicodeHalfBlocks(url, { quietZone: 1, invert: true })
    assert.ok(inverted.startsWith('█'))

    const svg = renderQrSvg(url)
    assert.ok(svg.startsWith('<svg') && svg.includes('<rect'))
  })

  test('encrypts and decrypts AES-128-ECB media buffers and parses both aes_key wire formats', () => {
    const key = crypto.randomBytes(16)
    const plaintext = Buffer.from('Hello 微信 iLink CDN 加密媒体测试 1234567890!', 'utf8')
    const ciphertext = encryptAesEcb(plaintext, key)
    assert.equal(ciphertext.length, aesEcbPaddedSize(plaintext.length))

    const decrypted = decryptAesEcb(ciphertext, key)
    assert.deepEqual(decrypted, plaintext)

    // Format 1: base64(16 raw bytes)
    const rawB64 = key.toString('base64')
    assert.deepEqual(parseAesKey(rawB64), key)

    // Format 2: base64(32 ASCII hex chars)
    const hexB64 = Buffer.from(key.toString('hex'), 'ascii').toString('base64')
    assert.deepEqual(parseAesKey(hexB64), key)
  })

  test('losslessly preserves uint64 message_id / msg_id / svr_id during JSON parsing', () => {
    const raw = '{"ret":0,"msgs":[{"message_id":9007199254740993123,"item_list":[{"msg_id":1844674407370955161,"type":1,"text_item":{"text":"hi"}}]}]}'
    const parsed = parseWeixinApiJson<{ msgs: WeixinMessage[] }>(raw)
    assert.equal(parsed.msgs[0].message_id, '9007199254740993123')
    assert.equal(parsed.msgs[0].item_list?.[0].msg_id, '1844674407370955161')
  })

  test('computes exponential backoff with jitter capped at 60s', () => {
    const b1 = computeWeChatBackoffMs(1, () => 0)
    const b2 = computeWeChatBackoffMs(2, () => 0)
    const b10 = computeWeChatBackoffMs(10, () => 1)
    assert.ok(b2 > b1)
    assert.equal(b10, MAX_BACKOFF_MS)
  })
})

describe('WeChatILinkAdapter (QR login & long-poll)', () => {
  test('drives QR login state machine wait -> scaned -> redirect -> confirmed, stores token only in secret store', async () => {
    let pollStep = 0
    let redirectHit = false
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url.includes('get_bot_qrcode')) {
        return new Response(
          JSON.stringify({
            qrcode: 'qr_123',
            qrcode_img_content: 'https://liteapp.weixin.qq.com/q/TestQr?qrcode=qr_123&bot_type=3',
            ret: 0
          }),
          { status: 200 }
        )
      }
      if (url.includes('get_qrcode_status')) {
        pollStep += 1
        if (pollStep === 1) {
          return new Response(JSON.stringify({ status: 'scaned' }), { status: 200 })
        }
        if (pollStep === 2) {
          return new Response(
            JSON.stringify({ status: 'scaned_but_redirect', redirect_host: 'idc.ilinkai.weixin.qq.com' }),
            { status: 200 }
          )
        }
        if (url.startsWith('https://idc.ilinkai.weixin.qq.com/')) {
          redirectHit = true
        }
        return new Response(
          JSON.stringify({
            status: 'confirmed',
            bot_token: 'wx_secret_token_abc',
            ilink_bot_id: 'bot_999',
            ilink_user_id: 'user_owner_1',
            baseurl: 'https://idc.ilinkai.weixin.qq.com'
          }),
          { status: 200 }
        )
      }
      // getupdates after login -> hold like a real long-poll until aborted
      return await new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal
        if (sig?.aborted) {
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
          return
        }
        sig?.addEventListener(
          'abort',
          () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          },
          { once: true }
        )
      })
    }

    let savedToken: string | null = null
    let savedAccount: WeChatAccountInfo | null = null
    const qrHistory: WeChatQrState['status'][] = []
    const logs: string[] = []

    const adapter = new WeChatILinkAdapter({
      api: new WeChatILinkApi({ fetchFn: mockFetch }),
      getBotToken: async () => savedToken,
      saveBotToken: async (t) => {
        savedToken = t
      },
      clearBotToken: async () => {
        savedToken = null
      },
      getAccount: () => savedAccount,
      saveAccount: async (acc) => {
        savedAccount = acc
      },
      getUpdatesBuf: () => '',
      saveUpdatesBuf: async () => undefined,
      onMessage: async () => undefined,
      onStatusChange: () => undefined,
      onQrChange: (q) => qrHistory.push(q.status),
      onLog: (_lvl, msg) => logs.push(msg),
      qrSvgPath: null,
      sleepFn: async () => undefined
    })

    await adapter.startQrLogin()
    // Wait briefly for background poll loop to finish
    await new Promise((r) => setTimeout(r, 40))
    adapter.dispose()

    assert.equal(redirectHit, true)
    assert.equal(savedToken, 'wx_secret_token_abc')
    const account = savedAccount as WeChatAccountInfo | null
    assert.equal(account?.ilinkUserId, 'user_owner_1')
    assert.equal(account?.baseUrl, 'https://idc.ilinkai.weixin.qq.com')
    assert.ok(qrHistory.includes('wait'))
    assert.ok(qrHistory.includes('scaned'))
    assert.ok(qrHistory.includes('confirmed'))
    // Token must never leak into logs or account object
    assert.ok(!logs.join('\n').includes('wx_secret_token_abc'))
    assert.ok(!JSON.stringify(savedAccount).includes('wx_secret_token_abc'))
  })

  test('persists get_updates_buf, deduplicates message_id, and handles errcode -14 session expiry with notification', async () => {
    let callCount = 0
    const receivedIds: string[] = []
    const statuses: WeChatChannelStatus[] = []
    let expiredReason = ''
    let savedBuf = ''

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = String(input)
      if (url.includes('getupdates')) {
        callCount += 1
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: 'cursor_v2',
              msgs: [
                { message_id: '10001', from_user_id: 'u1', message_type: MessageType.USER, item_list: [{ type: 1, text_item: { text: 'a' } }] },
                { message_id: '10001', from_user_id: 'u1', message_type: MessageType.USER, item_list: [{ type: 1, text_item: { text: 'a dup' } }] }
              ]
            }),
            { status: 200 }
          )
        }
        return new Response(JSON.stringify({ ret: 0, errcode: STALE_TOKEN_ERRCODE, errmsg: 'session expired' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }

    const account: WeChatAccountInfo = {
      ilinkBotId: 'bot_1',
      ilinkUserId: 'u1',
      baseUrl: DEFAULT_ILINK_BASE_URL,
      cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
      boundAt: 1000
    }

    const adapter = new WeChatILinkAdapter({
      api: new WeChatILinkApi({ fetchFn: mockFetch }),
      getBotToken: async () => 'tok_1',
      saveBotToken: async () => undefined,
      clearBotToken: async () => undefined,
      getAccount: () => account,
      saveAccount: async () => undefined,
      getUpdatesBuf: () => savedBuf,
      saveUpdatesBuf: async (b) => {
        savedBuf = b
      },
      onMessage: async (m) => {
        if (m.message_id) receivedIds.push(m.message_id)
      },
      onStatusChange: (s) => statuses.push(s),
      onQrChange: () => undefined,
      onSessionExpired: (reason) => {
        expiredReason = reason
      },
      onLog: () => undefined,
      sleepFn: async () => undefined
    })

    await adapter.startLongPoll()
    await new Promise((r) => setTimeout(r, 40))
    adapter.dispose()

    assert.equal(savedBuf, 'cursor_v2')
    assert.deepEqual(receivedIds, ['10001'])
    assert.ok(statuses.includes('connected'))
    assert.ok(statuses.includes('reauth_required'))
    assert.ok(expiredReason.includes('-14'))
  })

  test('rebinds while already connected: aborts old long-poll, overwrites credentials, clears syncBuf/contextToken/seenIds, and restarts long-poll with new account', async () => {
    let oldPollAborted = false
    const getUpdatesAuthHeaders: string[] = []
    const getUpdatesCursors: string[] = []
    const getUpdatesUrls: string[] = []
    const receivedFromNew: string[] = []
    let oldPollStartedResolve!: () => void
    const oldPollStarted = new Promise<void>((r) => {
      oldPollStartedResolve = r
    })
    let newPollHandledResolve!: () => void
    const newPollHandled = new Promise<void>((r) => {
      newPollHandledResolve = r
    })

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      const auth = headers.Authorization ?? headers.authorization ?? ''

      if (url.includes('getupdates')) {
        const body = JSON.parse(String(init?.body || '{}')) as { get_updates_buf?: string }
        getUpdatesAuthHeaders.push(auth)
        getUpdatesCursors.push(body.get_updates_buf ?? '')
        getUpdatesUrls.push(url)

        if (auth === 'Bearer tok_old') {
          if (getUpdatesAuthHeaders.filter((h) => h === 'Bearer tok_old').length === 1) {
            // First poll delivers msg_shared so seenMsgIds records it on old account
            return new Response(
              JSON.stringify({
                ret: 0,
                get_updates_buf: 'cursor_old_2',
                msgs: [
                  {
                    message_id: 'msg_shared',
                    from_user_id: 'user_old',
                    message_type: MessageType.USER,
                    item_list: [{ type: 1, text_item: { text: 'old hi' } }]
                  }
                ]
              }),
              { status: 200 }
            )
          }
          // Second poll blocks until aborted by startQrLogin
          oldPollStartedResolve()
          return await new Promise<Response>((_resolve, reject) => {
            const sig = init?.signal
            const abortNow = () => {
              oldPollAborted = true
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            }
            if (sig?.aborted) {
              abortNow()
              return
            }
            sig?.addEventListener('abort', abortNow, { once: true })
          })
        }

        // New account poll
        if (auth === 'Bearer tok_new' && receivedFromNew.length === 0) {
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: 'cursor_new_1',
              msgs: [
                {
                  message_id: 'msg_shared',
                  from_user_id: 'user_new',
                  message_type: MessageType.USER,
                  item_list: [{ type: 1, text_item: { text: 'new hi' } }]
                }
              ]
            }),
            { status: 200 }
          )
        }
        return await new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal
          const abortNow = () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          }
          if (sig?.aborted) {
            abortNow()
            return
          }
          sig?.addEventListener('abort', abortNow, { once: true })
        })
      }

      if (url.includes('get_bot_qrcode')) {
        return new Response(
          JSON.stringify({
            qrcode: 'qr_rebind_1',
            qrcode_img_content: 'https://liteapp.weixin.qq.com/q/Rebind?qrcode=qr_rebind_1&bot_type=3',
            ret: 0
          }),
          { status: 200 }
        )
      }

      if (url.includes('get_qrcode_status')) {
        return new Response(
          JSON.stringify({
            status: 'confirmed',
            bot_token: 'tok_new',
            ilink_bot_id: 'bot_new',
            ilink_user_id: 'user_new',
            baseurl: 'https://new.ilinkai.weixin.qq.com'
          }),
          { status: 200 }
        )
      }

      return new Response('{}', { status: 200 })
    }

    let savedToken: string | null = 'tok_old'
    let savedAccount: WeChatAccountInfo | null = {
      ilinkBotId: 'bot_old',
      ilinkUserId: 'user_old',
      baseUrl: DEFAULT_ILINK_BASE_URL,
      cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
      boundAt: 1000
    }
    let savedBuf = 'cursor_old_1'
    let contextToken: string | undefined = 'ctx_old'
    let clearCtxCalls = 0
    const logs: string[] = []

    const adapter = new WeChatILinkAdapter({
      api: new WeChatILinkApi({ fetchFn: mockFetch }),
      getBotToken: async () => savedToken,
      saveBotToken: async (t) => {
        savedToken = t
      },
      clearBotToken: async () => {
        savedToken = null
      },
      getAccount: () => savedAccount,
      saveAccount: async (acc) => {
        savedAccount = acc
      },
      getUpdatesBuf: () => savedBuf,
      saveUpdatesBuf: async (b) => {
        savedBuf = b
      },
      clearContextToken: async () => {
        clearCtxCalls += 1
        contextToken = undefined
      },
      onMessage: async (m) => {
        if (m.from_user_id === 'user_new' && m.message_id) {
          receivedFromNew.push(m.message_id)
          newPollHandledResolve()
        }
      },
      onStatusChange: () => undefined,
      onQrChange: () => undefined,
      onLog: (_lvl, msg) => logs.push(msg),
      qrSvgPath: null,
      sleepFn: async () => undefined
    })

    await adapter.startLongPoll()
    await oldPollStarted

    // Trigger rebind while connected
    await adapter.startQrLogin()
    await newPollHandled
    adapter.dispose()

    assert.equal(oldPollAborted, true)
    assert.equal(savedToken, 'tok_new')
    assert.equal(savedAccount?.ilinkUserId, 'user_new')
    assert.equal(savedAccount?.ilinkBotId, 'bot_new')
    assert.equal(savedAccount?.baseUrl, 'https://new.ilinkai.weixin.qq.com')
    assert.equal(clearCtxCalls, 1)
    assert.equal(contextToken, undefined)

    // New long-poll started with empty cursor and new token/baseUrl
    const firstNewIdx = getUpdatesAuthHeaders.indexOf('Bearer tok_new')
    assert.ok(firstNewIdx >= 0)
    assert.equal(getUpdatesCursors[firstNewIdx], '')
    assert.ok(getUpdatesUrls[firstNewIdx].startsWith('https://new.ilinkai.weixin.qq.com/'))
    // seenMsgIds was cleared on rebind so msg_shared is accepted on new account
    assert.deepEqual(receivedFromNew, ['msg_shared'])
    assert.ok(!logs.join('\n').includes('tok_new'))
    assert.ok(!logs.join('\n').includes('tok_old'))
  })

  test('cancelQrLogin aborts QR polling and resumes previous long-poll; logout clears all credentials and caches without resuming', async () => {
    let pollStarts = 0
    let qrPollAborted = false
    let firstPollBlockedResolve!: () => void
    const firstPollBlocked = new Promise<void>((r) => {
      firstPollBlockedResolve = r
    })
    let qrPollStartedResolve!: () => void
    const qrPollStarted = new Promise<void>((r) => {
      qrPollStartedResolve = r
    })
    let resumedPollResolve!: () => void
    const resumedPoll = new Promise<void>((r) => {
      resumedPollResolve = r
    })

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url.includes('getupdates')) {
        pollStarts += 1
        if (pollStarts === 1) firstPollBlockedResolve()
        if (pollStarts === 2) resumedPollResolve()
        return await new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal
          const abortNow = () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          }
          if (sig?.aborted) {
            abortNow()
            return
          }
          sig?.addEventListener('abort', abortNow, { once: true })
        })
      }
      if (url.includes('get_bot_qrcode')) {
        return new Response(
          JSON.stringify({
            qrcode: 'qr_cancel_1',
            qrcode_img_content: 'https://liteapp.weixin.qq.com/q/Cancel?qrcode=qr_cancel_1&bot_type=3',
            ret: 0
          }),
          { status: 200 }
        )
      }
      if (url.includes('get_qrcode_status')) {
        qrPollStartedResolve()
        return await new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal
          const abortNow = () => {
            qrPollAborted = true
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          }
          if (sig?.aborted) {
            abortNow()
            return
          }
          sig?.addEventListener('abort', abortNow, { once: true })
        })
      }
      return new Response('{}', { status: 200 })
    }

    let savedToken: string | null = 'tok_keep'
    let savedAccount: WeChatAccountInfo | null = {
      ilinkBotId: 'bot_keep',
      ilinkUserId: 'user_keep',
      baseUrl: DEFAULT_ILINK_BASE_URL,
      cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
      boundAt: 1000
    }
    let savedBuf = 'buf_keep'
    let contextToken: string | undefined = 'ctx_keep'

    const adapter = new WeChatILinkAdapter({
      api: new WeChatILinkApi({ fetchFn: mockFetch }),
      getBotToken: async () => savedToken,
      saveBotToken: async (t) => {
        savedToken = t
      },
      clearBotToken: async () => {
        savedToken = null
      },
      getAccount: () => savedAccount,
      saveAccount: async (acc) => {
        savedAccount = acc
      },
      getUpdatesBuf: () => savedBuf,
      saveUpdatesBuf: async (b) => {
        savedBuf = b
      },
      clearContextToken: async () => {
        contextToken = undefined
      },
      onMessage: async () => undefined,
      onStatusChange: () => undefined,
      onQrChange: () => undefined,
      onLog: () => undefined,
      qrSvgPath: null,
      sleepFn: async () => undefined
    })

    await adapter.startLongPoll()
    await firstPollBlocked

    await adapter.startQrLogin()
    await qrPollStarted

    await adapter.cancelQrLogin()
    await resumedPoll
    assert.equal(qrPollAborted, true)
    assert.equal(adapter.getQrState().status, 'idle')
    assert.equal(pollStarts, 2)

    // Logout must NOT resume polling and must clear token, account, buf, contextToken
    await adapter.logout()
    adapter.dispose()

    assert.equal(savedToken, null)
    assert.equal(savedAccount, null)
    assert.equal(savedBuf, '')
    assert.equal(contextToken, undefined)
    assert.equal(adapter.getStatus().status, 'unconfigured')
    assert.equal(pollStarts, 2)
  })
})

describe('WeChatRouter (auth, anti-disorder file cache, commands, outbound files)', () => {
  test('caches pure-file message without running bot turn, then attaches file to next text message and uploads outbound file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-wx-test-'))
    const inboxRoot = path.join(tmpDir, 'inbox')
    const outboxRoot = path.join(tmpDir, 'outbox')
    await fs.mkdir(outboxRoot, { recursive: true })

    try {
      const aesKey = crypto.randomBytes(16)
      const inboundContent = Buffer.from('PDF-CONTENT-SAMPLE', 'utf8')
      const inboundCipher = encryptAesEcb(inboundContent, aesKey)
      const sentTexts: Array<{ text: string; contextToken?: string }> = []
      const sentMediaItems: Array<{ type?: number; fileName?: string }> = []
      const botPrompts: string[] = []
      const sendArgsList: string[][] = []
      const waitArgsList: string[][] = []

      const outFile = path.join(outboxRoot, 'result.docx')

      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = String(input)
        if (url.includes('/download')) {
          return new Response(new Uint8Array(inboundCipher), { status: 200 })
        }
        if (url.includes('ilink/bot/getuploadurl')) {
          return new Response(
            JSON.stringify({ upload_full_url: 'https://cdn.test/upload-target', upload_param: 'p1' }),
            { status: 200 }
          )
        }
        if (url === 'https://cdn.test/upload-target') {
          return new Response('', { status: 200, headers: { 'x-encrypted-param': 'dl_param_99' } })
        }
        if (url.includes('ilink/bot/sendmessage')) {
          const body = JSON.parse(String(init?.body || '{}')) as { msg: WeixinMessage }
          const item = body.msg.item_list?.[0]
          if (item?.type === MessageItemType.TEXT) {
            sentTexts.push({ text: item.text_item?.text || '', contextToken: body.msg.context_token })
          } else {
            sentMediaItems.push({ type: item?.type, fileName: item?.file_item?.file_name })
          }
          return new Response(JSON.stringify({ ret: 0, message_id: '99999' }), { status: 200 })
        }
        return new Response('{}', { status: 200 })
      }

      const cliExec: CliExecutor = async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: { bots: [{ id: 'b1', name: 'my-bot', agent: 'antigravity', paused: false }] }
            }),
            stderr: ''
          }
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                chats: [{ id: 'wx-home-1', title: 'Home', home: true, closed: false, lastActivityAt: 100 }]
              }
            }),
            stderr: ''
          }
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          sendArgsList.push(args)
          const prompt = args[3] || ''
          botPrompts.push(prompt)
          // Simulate bot creating an outbound file after turn starts
          await fs.writeFile(outFile, 'DOCX-OUT-DATA', 'utf8')
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, result: { receipt: { requestId: 'req_1' } } }),
            stderr: ''
          }
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          waitArgsList.push(args)
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, result: { status: 'done' } }),
            stderr: ''
          }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          const lastPrompt = botPrompts[botPrompts.length - 1] || ''
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                entries: [
                  { role: 'user', kind: 'message', text: lastPrompt },
                  { role: 'assistant', kind: 'message', text: `处理完成！输出文件：${outFile}` }
                ]
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
      }

      const state: PersistedState = createEmptyState()
      state.wechat.account = {
        ilinkBotId: 'bot_1',
        ilinkUserId: 'owner_wx_1',
        baseUrl: DEFAULT_ILINK_BASE_URL,
        cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
        boundAt: 1000
      }

      const settings: BridgeSettings = {
        appId: '',
        defaultBot: 'my-bot',
        groupEnabled: false,
        redactLevel: 'strict',
        autoConnect: false,
        sandbox: false,
        wechatAutoConnect: true
      }

      const router = new WeChatRouter({
        getState: () => state,
        saveState: async () => undefined,
        getSettings: () => settings,
        getBotToken: async () => 'tok_owner',
        getStatus: () => 'connected',
        api: new WeChatILinkApi({ fetchFn: mockFetch }),
        orcaBridge: new OrcaBridge(cliExec),
        onLog: () => undefined,
        onStateChanged: () => undefined,
        inboxRoot,
        outboundWhitelistRoots: [outboxRoot, inboxRoot]
      })

      // 1. Unauthorized sender must be silently dropped
      await router.handleMessage({
        message_id: 'm_unauth',
        from_user_id: 'stranger_wx_99',
        message_type: MessageType.USER,
        context_token: 'ctx_bad',
        item_list: [{ type: MessageItemType.TEXT, text_item: { text: '偷看记忆' } }]
      })
      assert.equal(botPrompts.length, 0)
      assert.equal(sentTexts.length, 0)

      // 2. Pure file message from owner -> downloaded & cached, immediate ack, NO bot turn!
      await router.handleMessage({
        message_id: 'm_file_1',
        from_user_id: 'owner_wx_1',
        message_type: MessageType.USER,
        context_token: 'ctx_1',
        item_list: [
          {
            type: MessageItemType.FILE,
            file_item: {
              file_name: '合同.pdf',
              media: {
                encrypt_query_param: 'enc_p1',
                aes_key: Buffer.from(aesKey.toString('hex'), 'ascii').toString('base64')
              }
            }
          }
        ]
      })
      assert.equal(botPrompts.length, 0)
      assert.equal(sentTexts.length, 1)
      assert.ok(sentTexts[0].text.includes('已收到文件：合同.pdf'))
      assert.equal(sentTexts[0].contextToken, 'ctx_1')

      // 3. Follow-up text message -> automatically attaches cached file + owner prefix + outbox guide!
      await router.handleMessage({
        message_id: 'm_text_2',
        from_user_id: 'owner_wx_1',
        message_type: MessageType.USER,
        context_token: 'ctx_2',
        item_list: [{ type: MessageItemType.TEXT, text_item: { text: '帮我总结并导出 docx' } }]
      })
      assert.equal(botPrompts.length, 1)
      assert.ok(!sendArgsList[0].includes('--retry-request'))
      assert.equal(waitArgsList[0][2], 'req_1')
      assert.ok(botPrompts[0].includes('[来自微信·已验证 owner]'))
      assert.ok(botPrompts[0].includes('合同.pdf'))
      assert.ok(botPrompts[0].includes('[出站文件指引]'))
      assert.ok(sentTexts.some((s) => s.text.includes('处理完成') && s.contextToken === 'ctx_2'))
      assert.equal(sentMediaItems.length, 1)
      assert.equal(sentMediaItems[0].type, MessageItemType.FILE)
      assert.equal(sentMediaItems[0].fileName, 'result.docx')

      // 4. Unified /status and /help commands
      await router.handleMessage({
        message_id: 'm_cmd_status',
        from_user_id: 'owner_wx_1',
        message_type: MessageType.USER,
        context_token: 'ctx_3',
        item_list: [{ type: MessageItemType.TEXT, text_item: { text: '/status' } }]
      })
      assert.ok(sentTexts.some((s) => s.text.includes('微信渠道状态：connected')))
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('gracefully degrades with safe filename notice when CDN upload fails', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wx-qq-bridge-wx-fail-'))
    const outboxRoot = path.join(tmpDir, 'outbox')
    await fs.mkdir(outboxRoot, { recursive: true })
    const outFile = path.join(outboxRoot, 'report.pdf')

    try {
      const sentTexts: string[] = []
      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = String(input)
        if (url.includes('ilink/bot/getuploadurl')) {
          return new Response('server error', { status: 500 })
        }
        if (url.includes('ilink/bot/sendmessage')) {
          const body = JSON.parse(String(init?.body || '{}')) as { msg: WeixinMessage }
          const txt = body.msg.item_list?.[0]?.text_item?.text
          if (txt) sentTexts.push(txt)
          return new Response(JSON.stringify({ ret: 0, message_id: '888' }), { status: 200 })
        }
        return new Response('{}', { status: 200 })
      }

      let lastPrompt = ''
      const cliExec: CliExecutor = async (args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, result: { chats: [{ id: 'wx-home-2', title: 'Home', home: true }] } }),
            stderr: ''
          }
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          lastPrompt = args[3] || ''
          await fs.writeFile(outFile, 'PDF-DATA', 'utf8')
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { receipt: { requestId: 'r2' } } }), stderr: '' }
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { status: 'done' } }), stderr: '' }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                entries: [
                  { role: 'user', kind: 'message', text: lastPrompt },
                  { role: 'assistant', kind: 'message', text: `报告已生成：${outFile}` }
                ]
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
      }

      const state: PersistedState = createEmptyState()
      state.wechat.account = {
        ilinkBotId: 'bot_1',
        ilinkUserId: 'owner_wx_1',
        baseUrl: DEFAULT_ILINK_BASE_URL,
        cdnBaseUrl: DEFAULT_ILINK_CDN_BASE_URL,
        boundAt: 1000
      }

      const router = new WeChatRouter({
        getState: () => state,
        saveState: async () => undefined,
        getSettings: () => ({
          appId: '',
          defaultBot: 'my-bot',
          groupEnabled: false,
          redactLevel: 'strict',
          autoConnect: false,
          sandbox: false,
          wechatAutoConnect: true
        }),
        getBotToken: async () => 'tok_owner',
        getStatus: () => 'connected',
        api: new WeChatILinkApi({ fetchFn: mockFetch }),
        orcaBridge: new OrcaBridge(cliExec),
        onLog: () => undefined,
        onStateChanged: () => undefined,
        outboundWhitelistRoots: [outboxRoot]
      })

      await router.handleMessage({
        message_id: 'm_fail_1',
        from_user_id: 'owner_wx_1',
        message_type: MessageType.USER,
        context_token: 'ctx_f1',
        item_list: [{ type: MessageItemType.TEXT, text_item: { text: '生成 PDF 报告' } }]
      })

      assert.ok(sentTexts.some((t) => t.includes('文件已生成，请在 Orca 中查看：report.pdf')))
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
