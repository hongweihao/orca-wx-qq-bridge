# 微信 & QQ Bridge 部署与配置指南

本指南介绍如何在 Orca 中安装 **微信 & QQ Bridge**（插件 ID：`wx-qq-bridge`），并完成微信与 QQ 两个渠道的接入与日常配置。

> [!IMPORTANT]
> 微信 `bot_token` 与 QQ `AppSecret` 只保存在 Orca 为插件提供的加密密钥存储（`secrets:own`）中，绝不会写入插件 `storage`、设置、日志或任何代码仓库。请勿把这些凭据粘贴到 Issue、聊天或截图中。

---

## 一、准备工作

| 项目 | 要求 |
| --- | --- |
| Orca | ≥ 1.4.291，已启用插件系统 |
| Orca Bot | 至少创建 1 个 Bot（`orca bot list` 可见） |
| 微信（可选） | 手机微信 iOS ≥ 8.0.70 / Android ≥ 8.0.69 |
| QQ（可选） | QQ 开放平台机器人应用（AppID / AppSecret）+ 本机固定公网出口 IP |

两个渠道相互独立，可以只启用其中一个。

## 二、安装插件

### 2.1 从 GitHub 安装（推荐）

```bash
orca plugin install hongweihao/orca-wx-qq-bridge
```

该插件会运行代码，首次安装会返回 `approval_required`，并打印：

- 申请的执行方式与权限：`trusted-worker`、`secrets:own`、`settings:own`、`storage:own`、`notifications:show`、`agent:read`；
- 发布者（GitHub 仓库 owner）与源码仓库；
- 一条带 `--approve <fingerprint>` 的完整命令。

核对无误后执行该命令完成安装：

```bash
orca plugin install hongweihao/orca-wx-qq-bridge --approve <fingerprint>
```

### 2.2 从源码以开发模式加载

```bash
git clone https://github.com/hongweihao/orca-wx-qq-bridge.git
cd orca-wx-qq-bridge
orca plugin dev load . --json                         # 首次返回 approval_required
orca plugin dev load . --json --approve <fingerprint>  # 核对后批准
```

### 2.3 打开面板

安装完成后，在 Orca 右侧边栏打开 **「微信 & QQ Bridge」** 面板。状态栏会显示两个渠道的实时状态，例如 `IM: 微信● QQ○`（● 已连接、◐ 连接中、! 异常、○ 未连接）。

## 三、选择默认 Bot

- 设置项「默认 Bot 名称」（`defaultBot`）**默认为空**，此时插件自动使用 `orca bot list` 中第一个未暂停的 Bot。
- 在面板右上角「全局设置」中可以把默认 Bot 固定为任意 Bot，或切回「自动」。
- 默认 Bot 只影响**新建立**的路由（微信首条消息、QQ `/bind` 配对、新发现的群）；已有路由可在面板或通过聊天指令单独切换。
- 若本机没有任何 Bot，面板与聊天回复都会提示先在 Orca 中创建 Bot。

## 四、微信接入（官方 iLink 扫码）

### 4.1 扫码登录

1. 在面板切换到 **「微信」** 标签页，插件会自动生成登录二维码（本地离线编码为 SVG，不请求第三方服务；同时在 `~/.orca/plugin-data/wx-qq-bridge/wechat-login-qr.svg` 写入一份本地备份）。
2. 用手机微信扫码，并在手机上点击 **「确认登录」**。
3. 面板依次显示「待扫码 → 已扫码 → 已连接」。登录成功后插件自动开始长轮询接收消息。
4. 在微信里给机器人发一句话，首条消息会自动绑定到默认 Bot 的 Home 对话，并带 `[来自微信·已验证 owner]` 前缀转发给 Bot。

二维码 5 分钟有效，过期会自动刷新，也可手动点击「重新生成二维码」。

### 4.2 身份与限制

- 只放行**扫码绑定的本人**，其他来源的消息一律丢弃并记录日志。
- 仅支持**个人私聊**，暂不支持微信群。
- iLink 协议要求每条回复携带你最近一条消息的 `context_token`，因此机器人只能回复、不能主动推送。若长任务导致 `context_token` 失效，结果仍保留在 Orca 中。
- 会话失效（HTTP 401 / `errcode -14`）时插件会停止轮询、面板切换为「需重扫」并弹出桌面通知，重新扫码即可恢复。

### 4.3 收发文件

- **先发文件、再发要求**：单独发送的图片 / 文件会先解密保存到 `inbox/wechat_<用户>/YYYY-MM-DD/`，插件立即回复「已收到文件：…，请直接发消息告诉我如何处理」，不会空跑一次 Bot。下一条文字消息会自动带上这些文件路径。
- **回传文件**：Bot 把文件保存到 `~/.orca/plugin-data/wx-qq-bridge/outbox/` 并在回复中写出完整路径，插件校验通过后经微信 CDN 加密上传发回。上传失败时只提示文件名，不暴露本地路径。

### 4.4 微信私聊指令

| 指令 | 说明 |
| --- | --- |
| `/bots` | 查看可用 Orca Bot |
| `/use <Bot 名称>` | 切换到指定 Bot（进入其 Home 对话） |
| `/chats` / `/chats <序号>` | 查看 / 切换当前 Bot 的对话 |
| `/now <消息>` | 立即插话（打断当前轮次） |
| `/status` | 查看渠道状态与当前路由 |
| `/help` | 查看帮助 |

## 五、QQ 接入（官方机器人，3 步）

### 步骤 1：连接机器人

1. 登录 [QQ 开放平台](https://q.qq.com/)，创建机器人应用。
2. 开通 **单聊（C2C）** 与 **群聊 @机器人** 能力。插件只订阅 `GROUP_AND_C2C_EVENT`（`1 << 25`）。
3. 在「开发管理」中复制 **AppID** 与 **AppSecret**，并把本机公网出口 IP 加入 **IP 白名单**。
4. 未上架前，在平台沙箱配置中添加你的 QQ 号与测试群。面板「使用沙箱环境」开关默认关闭（连接 `api.sgroup.qq.com`），仅在需要独立沙箱域名时开启。
5. 在面板 **「QQ」** 标签页填写 AppID 与 AppSecret，点击「保存并连接」。

### 步骤 2：绑定本人 QQ

连接成功后，面板自动生成 **6 位一次性配对码**（10 分钟有效，仅可使用一次）。用你的 QQ 私聊机器人发送：

```text
/bind <6位配对码>
```

绑定成功后你即为 owner，私聊消息会转发到默认 Bot 的 Home 对话。

### 步骤 3：完成与日常管理

- **私聊路由**：在面板中切换 owner 私聊对应的 Bot 与对话。
- **成员授权**：在面板添加成员 openid，或由 owner 在私聊 / 群里发送 `/allow <openid> [昵称]`。成员消息会带「非 owner」来源前缀转发给默认 Bot，便于 Bot 区分身份与权限。
- **群聊**：默认关闭。需先开启「全局群聊开关」，再在群列表中单独启用某个群。把机器人拉进群并 `@` 它发一句话，群会自动出现在列表中；可为每个群指定 Bot、对话与备注名。
- **群归档**：`@` 消息与（平台授权后的）非 `@` 消息会归档到 `archive/` 目录；非 `@` 消息只归档，绝不转发或回复。群内可用 `/history [条数|时长]` 查看摘录。

### QQ 指令速查

| 场景 | 指令 |
| --- | --- |
| owner 私聊 | `/help`、`/status`、`/bots`、`/chats`、`/use <bot> [序号或 ID 前缀]`、`/now <消息>`、`/allow <openid> [昵称]`、`/unbind` |
| 成员私聊 | `/help`、`/status` |
| 群内 `@机器人` | `/status`、`/help`、`/history [条数|时长]`；owner 额外可用 `/allow` |

## 六、数据目录与出站文件门禁

插件启动时自动创建数据目录（与任何代码仓库、`~/.orca/bots/` 相互独立）：

| 目录 | 用途 |
| --- | --- |
| `~/.orca/plugin-data/wx-qq-bridge/inbox/` | 入站附件（按来源与日期分目录，单文件 ≤ 50 MB） |
| `~/.orca/plugin-data/wx-qq-bridge/outbox/` | 推荐 Bot 保存待回传文件的位置 |
| `~/.orca/plugin-data/wx-qq-bridge/archive/` | QQ 群聊归档（按日期的 JSONL） |

Bot 回复中出现的本地文件，必须同时通过以下四重校验才会回传：

1. **时间门禁**：文件在本轮请求开始之后新建或修改。
2. **目录白名单**：位于插件 `outbox` / `inbox`、`~/Downloads`、`~/.orca/bots/` 或系统临时目录内（解析软链接后的真实路径）。
3. **硬拒绝规则**：不是 `SOUL.md`、`MEMORY.md`、`AGENTS.md`、`CLAUDE.md`、`bot.json`；不在 `memory/`、`skills/`、`.ssh/`、`.git/` 目录下；不是隐藏文件；路径不含 `secret`、`credential`、`token`。
4. **扩展名白名单**：`docx/doc/xlsx/xls/pptx/pdf/csv/txt/zip/png/jpg/jpeg/gif/webp/mp3/mp4`，单文件 ≤ 20 MB。

被拦截的文件会在「运行日志」中记录原因；QQ 渠道还会在聊天中提示「有文件未回传，请在 Orca 中查看」。

## 七、设置项一览

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `defaultBot` | 空（自动） | 新路由默认使用的 Bot |
| `redactLevel` | `strict` | 出站脱敏级别：`strict` / `basic` / `off` |
| `wechatAutoConnect` | `true` | 启动时自动恢复微信长轮询 |
| `appId` | 空 | QQ 机器人 AppID |
| `groupEnabled` | `false` | QQ 群聊全局开关 |
| `autoConnect` | `true` | 启动时自动连接 QQ 网关 |
| `sandbox` | `false` | 使用 QQ 沙箱环境 |

## 八、故障排查

| 现象 | 处理方式 |
| --- | --- |
| 提示「未找到可用的 Orca Bot」 | 在 Orca 中创建 Bot，用 `orca bot list` 确认后刷新面板 |
| 获取微信二维码失败 / 超时 | 检查本机网络后点击「重新生成二维码」 |
| 微信状态为「需重扫」 | 登录已失效，重新扫码即可 |
| 微信「发测试」提示缺少 `context_token` | 先在微信里给机器人发一句话 |
| QQ 报 IP 白名单错误 | 在开放平台「开发管理 → IP 白名单」添加本机公网出口 IP |
| QQ 报 AppID / AppSecret 校验失败 | 核对凭据后重新「保存并连接」 |
| 群里 `@` 机器人无响应 | 确认「全局群聊开关」与该群开关均已开启 |
| Bot 生成的文件未回传 | 对照第六节的四重门禁，并查看面板「运行日志」中的拦截原因 |

需要反馈问题时，可使用面板「复制诊断」按钮获取脱敏后的状态信息附在 Issue 中（发出前仍请自行检查一遍）。
