import fs from 'node:fs/promises'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  buildRedactedDiagnostics,
  computeQQWizardStep,
  didWeChatAccountChange,
  filterLogs,
  findWeChatBinding,
  formatCountdown,
  formatQQErrorFriendly,
  maskId,
  resolveWeChatQrViewState,
  shouldAutoStartWeChatQr,
  shouldShowWeChatQrView
} from './panel-view'
import type { BridgeSnapshot } from './protocol'

function makeSnap(overrides: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return {
    status: 'unconfigured',
    statusDetail: '',
    hasSecret: false,
    wechat: {
      status: 'unconfigured',
      statusDetail: '',
      hasToken: false,
      account: null,
      qr: { status: 'idle' },
      queueDepth: 0
    },
    settings: {
      appId: '',
      defaultBot: 'my-bot',
      groupEnabled: false,
      redactLevel: 'strict',
      autoConnect: true,
      sandbox: false,
      wechatAutoConnect: true
    },
    pairingCode: null,
    bindings: [],
    members: [],
    groups: [],
    queueDepth: 0,
    logs: [],
    ...overrides
  }
}

describe('微信 & QQ Bridge HTML panel view-model & asset checks', () => {
  test('computes linear 3-step QQ wizard progression cleanly', () => {
    const s1 = makeSnap()
    assert.equal(computeQQWizardStep(s1), 1)

    const s2 = makeSnap({
      status: 'connected',
      hasSecret: true,
      settings: { ...s1.settings, appId: 'test-app-id' }
    })
    assert.equal(computeQQWizardStep(s2), 2)
    assert.equal(computeQQWizardStep(s2, true), 1)

    const s3 = makeSnap({
      status: 'connected',
      hasSecret: true,
      settings: { ...s1.settings, appId: 'test-app-id' },
      bindings: [
        {
          scope: 'c2c:owner_1',
          kind: 'c2c',
          targetId: 'owner_1',
          bot: 'my-bot',
          sessionId: 'orca_session_id:home-1',
          role: 'owner',
          enabled: true,
          createdAt: 1000
        }
      ]
    })
    assert.equal(computeQQWizardStep(s3), 3)
  })

  test('translates raw QQ connection errors into friendly guidance and masks IDs', () => {
    assert.ok(formatQQErrorFriendly('HTTP 403 IP whitelist denied').includes('IP 白名单'))
    assert.ok(formatQQErrorFriendly('4004 invalid secret').includes('AppID 或 AppSecret'))
    assert.ok(formatQQErrorFriendly('ETIMEDOUT network').includes('网络连接超时'))
    assert.equal(maskId('TESTOPENID0000000000ABCD'), 'TESTOP…ABCD')
    assert.equal(maskId('short'), 'short')
  })

  test('formats countdown, filters logs, and redacts diagnostics', () => {
    const cd = formatCountdown(10_000 + 125_000, 10_000, 300_000)
    assert.equal(cd.label, '2:05')
    assert.equal(cd.expired, false)
    assert.ok(cd.percent > 40 && cd.percent < 45)

    const logs = [
      { ts: 1, level: 'info' as const, message: 'ok' },
      { ts: 2, level: 'warn' as const, message: 'slow' },
      { ts: 3, level: 'error' as const, message: 'boom' }
    ]
    assert.equal(filterLogs(logs, 'all').length, 3)
    assert.equal(filterLogs(logs, 'error').length, 1)
    assert.equal(filterLogs(logs, 'warn').length, 1)

    const diag = buildRedactedDiagnostics(
      makeSnap({
        wechat: {
          status: 'connected',
          statusDetail: 'ok',
          hasToken: true,
          account: {
            ilinkBotId: 'wx_bot_very_long_id_999',
            ilinkUserId: 'wx_user_very_long_id_888',
            baseUrl: 'https://ilinkai.weixin.qq.com',
            cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
            boundAt: 1000
          },
          qr: { status: 'idle' },
          queueDepth: 0
        }
      })
    )
    assert.ok(!diag.includes('wx_user_very_long_id_888'))
    assert.ok(diag.includes('wx_use…_888'))
  })

  test('auto-triggers WeChat QR on clean idle state, guards re-entrancy, and degrades cleanly on error', () => {
    const idleSnap = makeSnap()
    assert.equal(
      shouldAutoStartWeChatQr({ channel: 'wechat', snap: idleSnap, qrLoading: false, qrError: null }),
      true
    )
    // Re-entrancy guard while in-flight
    assert.equal(
      shouldAutoStartWeChatQr({ channel: 'wechat', snap: idleSnap, qrLoading: true, qrError: null }),
      false
    )
    // Does not loop endlessly when in error state
    assert.equal(
      shouldAutoStartWeChatQr({ channel: 'wechat', snap: idleSnap, qrLoading: false, qrError: '请求超时' }),
      false
    )
    // View state shows readable error instead of infinite spinner
    const errView = resolveWeChatQrViewState({ snap: idleSnap, qrLoading: false, qrError: '获取二维码超时' })
    assert.equal(errView.mode, 'error')
    assert.equal(errView.errorMessage, '获取二维码超时')

    // Idle without loading must NOT show infinite loading spinner
    const idleView = resolveWeChatQrViewState({ snap: idleSnap, qrLoading: false, qrError: null })
    assert.equal(idleView.mode, 'idle')

    // Ready when qrSvg arrives
    const readySnap = makeSnap({
      wechat: {
        ...idleSnap.wechat,
        status: 'qr_pending',
        qr: { status: 'wait', qrSvg: '<svg></svg>', expiresAt: Date.now() + 60_000 }
      }
    })
    const readyView = resolveWeChatQrViewState({ snap: readySnap, qrLoading: false, qrError: null })
    assert.equal(readyView.mode, 'ready')

    // Expired state even after qrSvg is cleared
    const expiredSnap = makeSnap({
      wechat: {
        ...idleSnap.wechat,
        status: 'disconnected',
        qr: { status: 'expired', message: '二维码已多次过期' }
      }
    })
    assert.equal(resolveWeChatQrViewState({ snap: expiredSnap, qrLoading: false, qrError: null }).mode, 'expired')
  })

  test('shows WeChat QR view during rebind even when an account is already bound, and detects account switch cleanly', () => {
    const boundAccount = {
      ilinkBotId: 'wx_bot_1',
      ilinkUserId: 'wx_user_1',
      baseUrl: 'https://ilinkai.weixin.qq.com',
      cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
      boundAt: 1000
    }
    const connectedSnap = makeSnap({
      wechat: {
        status: 'connected',
        statusDetail: '已连接',
        hasToken: true,
        account: boundAccount,
        qr: { status: 'confirmed' },
        queueDepth: 0
      },
      bindings: [
        {
          scope: 'wechat:wx_user_1',
          kind: 'wechat',
          targetId: 'wx_user_1',
          bot: 'my-bot',
          sessionId: 'orca_session_id:s1',
          role: 'owner',
          enabled: true,
          createdAt: 1000
        }
      ]
    })

    // Normal connected state stays on workbench
    assert.equal(
      shouldShowWeChatQrView({ snap: connectedSnap, rebindMode: false, qrLoading: false, qrError: null }),
      false
    )
    // Clicking "重新扫码换绑" switches to QR view immediately
    assert.equal(
      shouldShowWeChatQrView({ snap: connectedSnap, rebindMode: true, qrLoading: true, qrError: null }),
      true
    )
    // Worker in qr_pending shows QR view even when panel reopens with rebindMode=false
    const rebindingSnap = makeSnap({
      wechat: {
        ...connectedSnap.wechat,
        status: 'qr_pending',
        qr: { status: 'wait', qrSvg: '<svg></svg>', expiresAt: Date.now() + 60_000 }
      }
    })
    assert.equal(
      shouldShowWeChatQrView({ snap: rebindingSnap, rebindMode: false, qrLoading: false, qrError: null }),
      true
    )
    // Expired QR during rebind keeps user on QR view so they can refresh or cancel
    const rebindExpiredSnap = makeSnap({
      wechat: {
        ...connectedSnap.wechat,
        status: 'disconnected',
        qr: { status: 'expired' }
      }
    })
    assert.equal(
      shouldShowWeChatQrView({ snap: rebindExpiredSnap, rebindMode: true, qrLoading: false, qrError: null }),
      true
    )

    // Account change detection covers userId, botId, or boundAt updates
    assert.equal(didWeChatAccountChange(boundAccount, { ...boundAccount }), false)
    assert.equal(didWeChatAccountChange(boundAccount, { ...boundAccount, ilinkUserId: 'wx_user_2' }), true)
    assert.equal(didWeChatAccountChange(boundAccount, { ...boundAccount, boundAt: 2000 }), true)

    // findWeChatBinding does not fall back to another user's binding when userId is given
    assert.equal(findWeChatBinding(connectedSnap.bindings, 'wx_user_1')?.targetId, 'wx_user_1')
    assert.equal(findWeChatBinding(connectedSnap.bindings, 'wx_user_2'), undefined)
  })

  test('every RPC called by src/panel.html is registered in src/worker.ts and input is strict-JSON sanitized', async () => {
    const html = await fs.readFile(path.resolve('src/panel.html'), 'utf8')
    const workerSrc = await fs.readFile(path.resolve('src/worker.ts'), 'utf8')

    // Extract all static RPC names called via request('...') in panel.html
    const panelRpcs = new Set<string>()
    for (const m of html.matchAll(/request\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
      panelRpcs.add(m[1])
    }
    // Also account for ternary request(cond ? 'a' : 'b')
    for (const m of html.matchAll(/request\([^)]*\?\s*['"]([a-zA-Z0-9_.-]+)['"]\s*:\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
      panelRpcs.add(m[1])
      panelRpcs.add(m[2])
    }

    // Extract all handlers registered via orca.panels.handle('...') in worker.ts
    const workerRpcs = new Set<string>()
    for (const m of workerSrc.matchAll(/orca\.panels\.handle\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
      workerRpcs.add(m[1])
    }

    assert.ok(panelRpcs.size >= 15, `expected >= 15 panel RPCs, got ${panelRpcs.size}`)
    for (const rpcName of panelRpcs) {
      assert.ok(workerRpcs.has(rpcName), `panel.html calls unregistered worker RPC: ${rpcName}`)
    }

    // Verify strict-JSON input sanitization and UI rollback on error
    assert.ok(html.includes('toStrictJsonInput'))
    assert.ok(html.includes('JSON.parse(JSON.stringify(value))'))
    assert.ok(!html.includes('sessionId: undefined'))
    // Verify rebind QR flow, cancel RPC, and collapsible open-state preservation
    assert.ok(panelRpcs.has('wechat.startQrLogin'))
    assert.ok(panelRpcs.has('wechat.cancelQrLogin'))
    assert.ok(panelRpcs.has('wechat.logout'))
    assert.ok(html.includes('shouldShowWeChatQrView'))
    assert.ok(html.includes('data-action="wx-cancel-qr"'))
    assert.ok(html.includes('data-collapsible="wx-advanced"'))
    assert.ok(html.includes('state.wxAdvancedOpen || state.confirmLogoutWx'))
  })

  test('src/panel.html uses Orca CSS variables and contains zero external CDN/network assets', async () => {
    const html = await fs.readFile(path.resolve('src/panel.html'), 'utf8')
    assert.ok(html.includes('--orca-background'))
    assert.ok(html.includes('--orca-card'))
    assert.ok(html.includes('--orca-primary'))
    assert.ok(html.includes("api.on('theme'"))
    // Ensure no external stylesheet/script/img CDN URLs
    assert.ok(!/<link[^>]+href="https?:/i.test(html))
    assert.ok(!/<script[^>]+src="https?:/i.test(html))
  })
})
