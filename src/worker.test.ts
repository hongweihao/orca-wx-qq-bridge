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
})
