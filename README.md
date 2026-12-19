# 微信 & QQ Bridge（Orca 插件）

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
![Orca](https://img.shields.io/badge/Orca-%3E%3D1.4.291-blue)
![Runtime deps](https://img.shields.io/badge/runtime%20deps-0-brightgreen)

把你在 Orca 里的 Bot 接入**微信**与 **QQ**：在手机上发一句话，Orca Bot 就能在本机替你干活，并把结果（包括生成的文件）发回给你。

- 插件 ID：`wx-qq-bridge`
- 运行方式：`trusted-worker`（独立 Node.js 进程）+ 原生 HTML 侧边栏面板
- 外部 npm 运行时依赖：**0**

> [!NOTE]
> 本项目为社区插件，与腾讯公司无关。微信 iLink 与 QQ 开放平台的接入能力、频率限制与使用条款以官方为准。

---

## 核心特性

| 能力 | 说明 |
| --- | --- |
| **微信官方 iLink 扫码私聊** | 手机微信扫码即可绑定，无需公网 IP、无需服务器；仅放行扫码绑定的本人（owner）消息 |
| **QQ 官方机器人** | 基于 QQ 开放平台 OpenAPI + WebSocket 网关，支持私聊（C2C）与群聊 `@机器人`，带 owner / 成员两级授权 |
| **原生主题自适应面板** | 320px 窄宽侧边栏面板，跟随 Orca 明暗主题，零外网资源引用；状态栏实时显示 `IM: 微信● QQ●` |
| **高清离线 SVG 二维码** | 微信登录二维码在本地纯 JS 编码并渲染为 SVG，不请求任何第三方二维码服务 |
| **双向文件传输** | 入站图片 / 文件自动下载（微信 CDN AES-128-ECB 解密）并交给 Bot；Bot 生成的文件自动回传 |
| **出站安全门禁** | 时间门禁 + 目录白名单 + 敏感文件硬拒绝 + 扩展名白名单，四重校验后才允许回传文件 |
| **出站脱敏** | 回复发出前按级别对密钥 / Token、手机号、邮箱、长数字 UID 打码 |
| **多 Bot 路由** | 默认 Bot 可留空自动选择；面板与聊天指令（`/bots`、`/use`、`/chats`）均可随时切换 Bot 与对话 |

## 架构

```mermaid
flowchart LR
  subgraph Phone["手机"]
    WX["微信（owner 本人）"]
    QQ["QQ 私聊 / 群 @"]
  end

  subgraph Tencent["腾讯官方通道"]
    ILINK["微信 iLink API<br/>(HTTP 长轮询 + CDN)"]
    QQAPI["QQ 开放平台<br/>(WebSocket 网关 + OpenAPI)"]
  end

  subgraph Orca["本机 Orca"]
    subgraph Worker["插件 Worker（trusted-worker）"]
      WXA["WeChat 适配器<br/>扫码登录 / 长轮询"]
      QQG["QQ 网关客户端<br/>鉴权 / 心跳 / 重连"]
      R["路由器<br/>鉴权 · 串行队列 · 指令"]
      SEC["安全层<br/>脱敏 · 出站文件门禁"]
      BR["OrcaBridge<br/>(orca CLI)"]
    end
    PANEL["HTML 面板 + 状态栏"]
    BOT["Orca Bot 对话"]
    STORE[("secrets:own（加密）<br/>storage:own<br/>~/.orca/plugin-data/wx-qq-bridge")]
  end

  WX <--> ILINK <--> WXA
  QQ <--> QQAPI <--> QQG
  WXA --> R
  QQG --> R
  R --> SEC
  R <--> BR <--> BOT
  PANEL <--> Worker
  Worker --- STORE
```

## 快速安装

```bash
orca plugin install hongweihao/orca-wx-qq-bridge
```

首次安装会返回 `approval_required`，并列出插件申请的权限与一条带 `--approve <fingerprint>` 的命令；**核对无误后**再执行该命令完成安装：

```bash
orca plugin install hongweihao/orca-wx-qq-bridge --approve <fingerprint>
```

安装后在 Orca 右侧边栏打开 **「微信 & QQ Bridge」** 面板即可开始配置。

### 权限说明

| 权限 | 用途 |
| --- | --- |
| `trusted-worker` | 在独立 Node.js 进程中运行：维持微信长轮询与 QQ WebSocket 连接、调用本机 `orca` CLI 与 Bot 对话、读写插件数据目录中的附件 |
| `secrets:own` | 加密保存 QQ `AppSecret` 与微信 `bot_token`（仅插件自身可读） |
| `settings:own` | 读写本插件设置（默认 Bot、脱敏级别、自动连接等） |
| `storage:own` | 保存绑定关系、群配置、长轮询游标等**非敏感**状态 |
| `notifications:show` | 微信登录失效时弹出桌面通知，提醒重新扫码 |
| `agent:read` | 监听 Agent 状态变化（用于运行日志） |

## 微信扫码接入

1. 打开面板，停留在 **「微信」** 标签页，插件会自动生成登录二维码（5 分钟有效，可随时刷新）。
2. 用手机微信扫码，并在手机上点击 **「确认登录」**。
3. 面板显示「已连接」后，直接在微信里给机器人发消息即可。首条消息会自动绑定到默认 Bot 的 Home 对话。

要求与说明：

- 手机微信需为较新版本（iOS ≥ 8.0.70 / Android ≥ 8.0.69）。
- 仅支持**个人私聊**，暂不支持微信群。
- iLink 协议要求回复必须携带你最近一条消息的 `context_token`，因此机器人只能「回复」你，不能主动推送；在面板点「发测试」前，请先在微信里给机器人发一句话。

微信私聊可用指令：`/bots`、`/use <Bot 名称>`、`/chats`、`/chats <序号>`、`/now <消息>`、`/status`、`/help`。

## QQ 3 步接入

1. **连接机器人**：在 [QQ 开放平台](https://q.qq.com/) 创建机器人，开通「单聊」与「群聊 @」能力，在「开发管理」中复制 **AppID / AppSecret** 并把本机公网出口 IP 加入 **IP 白名单**；然后在面板 **「QQ」** 标签页填写并点击「保存并连接」。
2. **绑定本人 QQ**：连接成功后面板会生成 6 位一次性配对码（10 分钟有效），用你的 QQ 私聊机器人发送 `/bind <配对码>`，即成为 owner。
3. **完成**：在面板中可切换 owner 私聊路由的 Bot / 对话、授权成员、按群启用群聊并指定群对应的 Bot。

QQ 私聊（owner）可用指令：`/help`、`/status`、`/bots`、`/chats`、`/use <bot> [序号/ID前缀]`、`/now <消息>`、`/allow <openid> [昵称]`、`/unbind`。
群聊中 `@机器人` 可用：`/status`、`/help`、`/history [条数|时长]`，owner 还可用 `/allow`。

> [!TIP]
> 群聊默认关闭：需同时开启「全局群聊开关」与「单群开关」才会响应。群内非 `@` 消息（需平台授权接收）只做本地归档，绝不转发给 Bot、也不回复。

## 默认 Bot 选择

- 设置项 `defaultBot` 默认为空：此时插件自动使用 `orca bot list` 中**第一个未暂停**的 Bot。
- 本机没有任何 Bot 时，插件会在面板与聊天中给出引导：请先在 Orca 中创建 Bot。
- 你可以在面板「全局设置」中把默认 Bot 固定为任意 Bot，或切回「自动」。

## 安全与隐私设计

- **凭据只进加密存储**：QQ `AppSecret` 与微信 `bot_token` 仅保存在 Orca 为插件提供的加密密钥存储（`secrets:own`，由 Orca 通过系统安全存储加密，macOS 上即钥匙串）中，绝不写入 `storage`、设置、日志或仓库。
- **身份白名单**：微信只放行扫码绑定的 owner；QQ 只放行 `/bind` 配对的 owner 与 owner 授权的成员，未授权私聊每 24 小时最多提示一次。成员消息会带「非 owner」来源前缀交给 Bot。
- **出站文件四重门禁**（Bot → 微信 / QQ）：
  1. **时间门禁**：只回传本轮请求开始后新建或修改的文件；
  2. **目录白名单**：仅限插件 `outbox` / `inbox`、`~/Downloads`、`~/.orca/bots/` 与系统临时目录（解析软链接后校验）；
  3. **硬拒绝规则**：拒绝 `SOUL.md`、`MEMORY.md`、`AGENTS.md`、`CLAUDE.md`、`bot.json`，`memory/`、`skills/`、`.ssh/`、`.git/` 目录，隐藏文件，以及路径含 `secret` / `credential` / `token` 的文件；
  4. **扩展名白名单**：仅 `docx/doc/xlsx/xls/pptx/pdf/csv/txt/zip/png/jpg/jpeg/gif/webp/mp3/mp4`，单文件 ≤ 20 MB。
- **出站脱敏**：`strict`（默认）对密钥 / Token、手机号、邮箱、19 位 UID 打码；`basic` 仅密钥 / Token；`off` 关闭。
- **严格脱敏的诊断信息**：面板「复制诊断」与运行日志只包含状态信息与截断后的标识（openid / 会话 ID 仅保留前缀），不含任何凭据。

更多细节见 [SECURITY.md](SECURITY.md)。

## 数据目录

插件启动时自动创建，独立于任何代码仓库：

```text
~/.orca/plugin-data/wx-qq-bridge/
├── inbox/     # 入站附件（按来源与日期分目录）
├── outbox/    # 推荐 Bot 把要回传的文件保存在这里
└── archive/   # QQ 群聊本地归档（JSONL，按日期）
```

## 已知限制

- 微信：仅个人私聊；无法主动推送；`context_token` 失效后（如长任务超时）回复会保留在 Orca 中。
- 微信：会话失效（HTTP 401 / `errcode -14`）时会自动停止轮询并提示重新扫码。
- QQ：需要固定公网出口 IP 加入白名单；被动回复有时间窗口与条数限制，超出后自动改为主动消息（受平台配额限制）。
- QQ：群里发文件时无法同时 `@机器人`，请私聊先发文件再发要求。
- 插件 Worker 无终端句柄，无法替 Bot 新建「Bot 身份」对话；默认路由到 Bot 的 Home 对话，可在面板中改选其他已有对话。

## FAQ

**Q：面板提示「未找到可用的 Orca Bot」？**
A：先在 Orca 中创建至少一个 Bot，用 `orca bot list` 确认后刷新面板。

**Q：QQ 连接报 IP 白名单错误？**
A：在 QQ 开放平台「开发管理 → IP 白名单」添加本机公网出口 IP，然后在面板重新连接。

**Q：微信「发测试」失败，提示缺少 context_token？**
A：iLink 协议限制，先用微信给机器人发一句话，再点「发测试」。

**Q：Bot 生成的文件没有发回来？**
A：确认文件在本轮对话开始后生成、位于白名单目录（推荐 `outbox`）、扩展名在白名单内且未命中硬拒绝规则；被拦截的原因会记录在面板「运行日志」中。

**Q：卸载后如何彻底清理数据？**
A：卸载前可先在面板中「退出微信」并「清除 AppSecret」。附件与群归档位于 `~/.orca/plugin-data/wx-qq-bridge/`，如需彻底清理请手动删除该目录。

## 本地开发与测试

```bash
git clone https://github.com/hongweihao/orca-wx-qq-bridge.git
cd orca-wx-qq-bridge

# 生成 Orca 插件类型声明（写入 .orca/，已被 Git 忽略）
orca plugin types .

# 校验 / 单测 / 静态检查 / 查看贡献与权限
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json

# 以开发模式加载到本机 Orca（首次需按提示 --approve）
orca plugin dev load . --json
```

目录结构：

```text
src/
├── worker.ts              # 插件入口：面板 RPC、命令、状态栏
├── panel.html             # 原生 HTML 面板（零外网资源）
├── orca-bridge.ts         # 封装 orca CLI：bot list / agent send / wait / read
├── renderer.ts            # 链接清洗、脱敏、长文分片
├── attachments.ts         # 入站附件下载与缓存
├── outbound-files.ts      # 出站文件安全门禁
├── group-archive.ts       # QQ 群聊本地归档
└── channels/
    ├── wechat/            # iLink API、扫码登录、长轮询、AES 媒体、二维码
    └── qq/                # WebSocket 网关、路由、被动 / 主动消息投递
```

欢迎提交 Issue 与 Pull Request。提交前请确保上述校验命令全部通过，且不包含任何真实凭据或个人信息。

## 许可证

[MIT](LICENSE) © 2026 hongweihao
