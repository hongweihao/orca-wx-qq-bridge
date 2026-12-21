import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

describe('微信 & QQ Bridge worker', () => {
  test('stores secrets only in secrets:own, manages QQ + WeChat state, and returns strict JSON', async () => {
    process.env.WX_QQ_BRIDGE_NO_AUTOCONNECT = '1'
    const host = mockHost({
      settings: {
        appId: '',
        defaultBot: 'my-bot',
        groupEnabled: false,
        redactLevel: 'strict',
        autoConnect: false,
        sandbox: false,
        wechatAutoConnect: false
      }
    })

    const worker = await mountWorker(main, { host })

    // Initial state is unconfigured for both channels
    const initial = await worker.request('bridge.getState')
    assert.equal(initial.status, 'unconfigured')
    assert.equal(initial.hasSecret, false)
    assert.equal(initial.wechat.status, 'unconfigured')
    assert.equal(initial.wechat.hasToken, false)

    // Save QQ credentials: AppSecret goes to secrets:own, never to storage or logs
    const afterCreds = await worker.request('bridge.saveCredentials', {
      appId: 'test-app-id',
      appSecret: 'super-secret-value-xyz',
      sandbox: true
    })
    assert.equal(afterCreds.hasSecret, true)
    assert.equal(afterCreds.settings.appId, 'test-app-id')
    assert.equal(afterCreds.settings.sandbox, true)

    const hostData = host.data()
    assert.equal(hostData.secrets['qq.appSecret'], 'super-secret-value-xyz')
    assert.ok(!JSON.stringify(hostData.storage).includes('super-secret-value-xyz'))
    assert.ok(!worker.logs.join('\n').includes('super-secret-value-xyz'))

    // Generate pairing code
    const pair = await worker.request('bridge.generatePairingCode')
    assert.equal(pair.pairingCode.code.length, 6)
    assert.equal(pair.pairingCode.used, false)

    // Add member and toggle group
    const afterMember = await worker.request('bridge.addMember', { openid: 'mem_1', nickname: 'Alice' })
    assert.equal(afterMember.members.length, 1)
    assert.equal(afterMember.members[0].nickname, 'Alice')

    const afterGroup = await worker.request('bridge.toggleGroup', {
      groupOpenid: 'grp_9',
      enabled: true,
      name: 'Ops'
    })
    assert.equal(afterGroup.groups.length, 1)
    assert.equal(afterGroup.groups[0].enabled, true)

    // Verify toggleGroup with omitted optional fields returns strict JSON (no undefined properties)
    const afterToggleNoOpt = await worker.request('bridge.toggleGroup', {
      groupOpenid: 'grp_no_opt',
      enabled: true
    })
    assert.deepEqual(afterToggleNoOpt, JSON.parse(JSON.stringify(afterToggleNoOpt)))
    for (const g of afterToggleNoOpt.groups) {
      for (const v of Object.values(g)) {
        assert.notEqual(v, undefined)
      }
    }

    // Command returns dual-channel status string
    const statusText = await worker.command('wx-qq-bridge.status')
    assert.ok(typeof statusText === 'string' && statusText.includes('微信 & QQ Bridge') && statusText.includes('微信'))

    // Agent blocked event is logged cleanly
    await worker.emit('agent.status.changed', {
      workspaceId: null,
      paneKey: 'tab-1:pane-1',
      state: 'blocked',
      receivedAt: 100
    })
    assert.ok(worker.logs.some((l) => l.includes('blocked')))

    // Rename group persists custom alias and returns strict JSON
    const afterRename = await worker.request('bridge.renameGroup', {
      groupOpenid: 'grp_9',
      name: '产品研发群'
    })
    const renamed = afterRename.groups.find((g) => g.groupOpenid === 'grp_9')
    assert.equal(renamed?.name, '产品研发群')
    assert.deepEqual(afterRename, JSON.parse(JSON.stringify(afterRename)))

    // WeChat test message reports clear human guidance when not logged in
    const testMsgRes = await worker.request('wechat.sendTestMessage')
    assert.equal(testMsgRes.ok, false)
    assert.ok(testMsgRes.message.includes('扫码'))

    // WeChat clearInboxCache succeeds cleanly on empty state
    const clearCacheRes = await worker.request('wechat.clearInboxCache')
    assert.equal(clearCacheRes.removedFiles, 0)

    // WeChat logout on unconfigured state is safe and returns strict JSON
    const afterWxLogout = await worker.request('wechat.logout')
    assert.equal(afterWxLogout.wechat.status, 'unconfigured')
    assert.equal(afterWxLogout.wechat.hasToken, false)

    // Clear QQ secret
    const afterClear = await worker.request('bridge.clearSecret')
    assert.equal(afterClear.hasSecret, false)
    assert.equal(afterClear.status, 'unconfigured')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('defaultBot defaults to empty (auto-select) and can be cleared back to auto from the panel', async () => {
    process.env.WX_QQ_BRIDGE_NO_AUTOCONNECT = '1'
    const host = mockHost({ settings: { autoConnect: false, wechatAutoConnect: false } })
    const worker = await mountWorker(main, { host })

    const initial = await worker.request('bridge.getState')
    assert.equal(initial.settings.defaultBot, '')

    const chosen = await worker.request('bridge.updateSettings', { defaultBot: 'demo-bot' })
    assert.equal(chosen.settings.defaultBot, 'demo-bot')

    const cleared = await worker.request('bridge.updateSettings', { defaultBot: '   ' })
    assert.equal(cleared.settings.defaultBot, '')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('WeChat rebind, cancel, thorough logout, and sendTestMessage prepare-failed recovery', async () => {
    process.env.WX_QQ_BRIDGE_NO_AUTOCONNECT = '1'
    const originalFetch = globalThis.fetch

    let qrConfirmed = false
    let sendMessageMode: 'prepare_failed' | 'stale_token' | 'ok' = 'prepare_failed'
    const getUpdatesTokens: string[] = []
    const getUpdatesCursors: string[] = []
    let newPollStartedResolve!: () => void
    const newPollStarted = new Promise<void>((r) => {
      newPollStartedResolve = r
    })

    globalThis.fetch = (async (input, init) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      const auth = headers.Authorization ?? headers.authorization ?? ''

      if (url.includes('get_bot_qrcode')) {
        return new Response(
          JSON.stringify({
            qrcode: 'qr_worker_rebind',
            qrcode_img_content: 'https://liteapp.weixin.qq.com/q/WorkerRebind?qrcode=qr_worker_rebind&bot_type=3',
            ret: 0
          }),
          { status: 200 }
        )
      }

      if (url.includes('get_qrcode_status')) {
        if (!qrConfirmed) {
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
        return new Response(
          JSON.stringify({
            status: 'confirmed',
            bot_token: 'wx_new_secret_token',
            ilink_bot_id: 'wx_bot_new_222',
            ilink_user_id: 'wx_user_new_222',
            baseurl: 'https://rebind.ilinkai.weixin.qq.com'
          }),
          { status: 200 }
        )
      }

      if (url.includes('getupdates')) {
        const body = JSON.parse(String(init?.body || '{}')) as { get_updates_buf?: string }
        getUpdatesTokens.push(auth)
        getUpdatesCursors.push(body.get_updates_buf ?? '')
        if (auth === 'Bearer wx_new_secret_token') {
          newPollStartedResolve()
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

      if (url.includes('sendmessage')) {
        if (sendMessageMode === 'prepare_failed') {
          return new Response(
            JSON.stringify({ ret: -2, errcode: 0, errmsg: 'prepare failed' }),
            { status: 200 }
          )
        }
        if (sendMessageMode === 'stale_token') {
          return new Response(
            JSON.stringify({ ret: 0, errcode: -14, errmsg: 'session expired' }),
            { status: 200 }
          )
        }
        return new Response(JSON.stringify({ ret: 0, message_id: 'm_ok' }), { status: 200 })
      }

      return new Response('{}', { status: 200 })
    }) as typeof globalThis.fetch

    const host = mockHost({
      settings: {
        appId: '',
        defaultBot: 'my-bot',
        groupEnabled: false,
        redactLevel: 'strict',
        autoConnect: false,
        sandbox: false,
        wechatAutoConnect: false
      },
      secrets: {
        'wechat.botToken': 'wx_old_secret_token'
      },
      storage: {
        'bridge.state': {
          bindings: [
            {
              scope: 'wechat:wx_user_old_111',
              kind: 'wechat',
              targetId: 'wx_user_old_111',
              bot: 'my-bot',
              sessionId: 'orca_session_id:old-home',
              role: 'owner',
              enabled: true,
              createdAt: 100
            },
            {
              scope: 'c2c:qq_owner_keep',
              kind: 'c2c',
              targetId: 'qq_owner_keep',
              bot: 'my-bot',
              sessionId: 'orca_session_id:qq-home',
              role: 'owner',
              enabled: true,
              createdAt: 100
            }
          ],
          members: [],
          groups: {},
          pairingCode: null,
          gateway: {},
          pending: [],
          unauthorizedNotified: {},
          wechat: {
            account: {
              ilinkBotId: 'wx_bot_old_111',
              ilinkUserId: 'wx_user_old_111',
              baseUrl: 'https://ilinkai.weixin.qq.com',
              cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
              boundAt: 100
            },
            getUpdatesBuf: 'stale_sync_buf_111',
            lastContextToken: 'stale_ctx_token_111'
          }
        }
      }
    })

    const worker = await mountWorker(main, { host })
    try {
      // 1. sendTestMessage with stale context_token -> ret=-2 prepare failed -> clears lastContextToken & guides user
      const prepareFailRes = await worker.request('wechat.sendTestMessage')
      assert.equal(prepareFailRes.ok, false)
      assert.ok(prepareFailRes.message.includes('prepare failed'))
      assert.ok(prepareFailRes.message.includes('你好'))

      const storedAfterPrepareFail = host.data().storage['bridge.state'] as {
        wechat: { lastContextToken?: string }
      }
      assert.equal(storedAfterPrepareFail.wechat.lastContextToken, undefined)

      // Next sendTestMessage immediately reports missing context_token without hitting API
      const noCtxRes = await worker.request('wechat.sendTestMessage')
      assert.equal(noCtxRes.ok, false)
      assert.ok(noCtxRes.message.includes('context_token'))

      // 2. Start WeChat long-poll, then start QR rebind -> test cancel -> then confirm rebind
      await worker.request('wechat.connect')
      const qrSnap = await worker.request('wechat.startQrLogin')
      assert.equal(qrSnap.wechat.status, 'qr_pending')
      assert.equal(qrSnap.wechat.qr.status, 'wait')
      assert.ok(qrSnap.wechat.qr.qrSvg?.startsWith('<svg'))

      // sendTestMessage while qr_pending reports clear guidance
      const duringQrRes = await worker.request('wechat.sendTestMessage')
      assert.equal(duringQrRes.ok, false)
      assert.ok(duringQrRes.message.includes('扫码换绑'))

      // Cancel QR rebind returns cleanly and resumes previous connection
      const afterCancel = await worker.request('wechat.cancelQrLogin')
      assert.equal(afterCancel.wechat.qr.status, 'idle')
      assert.equal(afterCancel.wechat.account?.ilinkUserId, 'wx_user_old_111')

      // Now perform real rebind (confirm new account)
      qrConfirmed = true
      await worker.request('wechat.startQrLogin')
      await newPollStarted

      const afterRebind = await worker.request('bridge.getState')
      assert.equal(afterRebind.wechat.account?.ilinkUserId, 'wx_user_new_222')
      assert.equal(afterRebind.wechat.account?.ilinkBotId, 'wx_bot_new_222')
      assert.equal(afterRebind.wechat.account?.baseUrl, 'https://rebind.ilinkai.weixin.qq.com')
      assert.equal(afterRebind.wechat.hasToken, true)

      const hostDataAfterRebind = host.data()
      assert.equal(hostDataAfterRebind.secrets['wechat.botToken'], 'wx_new_secret_token')
      const storedAfterRebind = hostDataAfterRebind.storage['bridge.state'] as {
        bindings: Array<{ scope: string; kind: string }>
        wechat: { getUpdatesBuf: string; lastContextToken?: string }
      }
      assert.equal(storedAfterRebind.wechat.getUpdatesBuf, '')
      assert.equal(storedAfterRebind.wechat.lastContextToken, undefined)
      // Old WeChat binding removed while QQ binding preserved
      assert.ok(!storedAfterRebind.bindings.some((b) => b.scope === 'wechat:wx_user_old_111'))
      assert.ok(storedAfterRebind.bindings.some((b) => b.scope === 'c2c:qq_owner_keep'))

      // New long-poll started with new token and empty cursor
      const newIdx = getUpdatesTokens.indexOf('Bearer wx_new_secret_token')
      assert.ok(newIdx >= 0)
      assert.equal(getUpdatesCursors[newIdx], '')

      // Secrets never leak to logs or storage
      assert.ok(!JSON.stringify(hostDataAfterRebind.storage).includes('wx_new_secret_token'))
      assert.ok(!worker.logs.join('\n').includes('wx_new_secret_token'))

      // 3. Thorough logout clears secrets, account, syncBuf, contextToken, and wechat bindings
      await worker.request('bridge.setWeChatTarget', { bot: 'my-bot', sessionId: 'orca_session_id:new-home' })
      const afterLogout = await worker.request('wechat.logout')
      assert.equal(afterLogout.wechat.status, 'unconfigured')
      assert.equal(afterLogout.wechat.hasToken, false)
      assert.equal(afterLogout.wechat.account, null)
      assert.ok(!afterLogout.bindings.some((b) => b.kind === 'wechat'))
      assert.ok(afterLogout.bindings.some((b) => b.scope === 'c2c:qq_owner_keep'))

      const hostDataAfterLogout = host.data()
      assert.equal(hostDataAfterLogout.secrets['wechat.botToken'], undefined)
      const storedAfterLogout = hostDataAfterLogout.storage['bridge.state'] as {
        wechat: { account: unknown; getUpdatesBuf: string; lastContextToken?: string }
      }
      assert.equal(storedAfterLogout.wechat.account, null)
      assert.equal(storedAfterLogout.wechat.getUpdatesBuf, '')
      assert.equal(storedAfterLogout.wechat.lastContextToken, undefined)

      assert.deepEqual(worker.refusals, [])
    } finally {
      globalThis.fetch = originalFetch
      await worker.deactivate()
    }
  })
})
