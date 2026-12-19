# 安全策略

本文说明 **微信 & QQ Bridge**（`wx-qq-bridge`）的安全边界、凭据存储机制，以及如何反馈安全漏洞。

## 支持的版本

| 版本 | 是否接收安全修复 |
| --- | --- |
| 1.x（最新版本） | ✅ |
| 更早版本 | ❌ |

请始终使用最新版本：`orca plugin update`。

## 安全边界

### 运行方式

- 插件以 Orca `trusted-worker` 方式运行：在独立的 Node.js 进程中、以**当前操作系统用户的权限**执行。安装前 Orca 会展示完整的权限清单与发布者信息，请仅在信任本仓库源码时批准安装。
- 插件申请的 Orca 权限：`secrets:own`、`settings:own`、`storage:own`、`notifications:show`、`agent:read`，均为插件自身范围，不读取其他插件的数据。
- 插件通过本机 `orca` CLI（`orca bot list`、`orca agent send / wait / read` 等）与 Bot 交互，不修改 Orca 自身配置。
- 零外部 npm 运行时依赖，降低供应链风险。

### 网络访问

插件只会主动访问以下腾讯官方服务：

| 渠道 | 域名 |
| --- | --- |
| 微信 iLink | `ilinkai.weixin.qq.com`（及登录时官方返回的重定向节点）、`novac2c.cdn.weixin.qq.com`（媒体 CDN） |
| QQ 开放平台 | `bots.qq.com`（获取 AccessToken）、`api.sgroup.qq.com` / `sandbox.api.sgroup.qq.com`（OpenAPI 与 WebSocket 网关） |

此外仅下载 QQ 消息中由平台下发的附件地址。面板为纯本地 HTML，**不引用任何外网脚本、样式、字体或图片**；微信登录二维码在本地编码为 SVG。

### 身份与授权

- **微信**：只接受扫码绑定的本人（`ilink_user_id`）发来的消息，其他来源一律丢弃。
- **QQ**：owner 需在面板生成 6 位一次性配对码（10 分钟有效、仅一次）并私聊 `/bind` 完成绑定；成员必须由 owner 在面板或通过 `/allow` 显式授权。未授权私聊每 24 小时最多提示一次。
- **QQ 群聊**：默认关闭，需要「全局开关 + 单群开关」同时开启；群内只处理 owner 与已授权成员的 `@` 消息，非 `@` 消息仅本地归档、绝不转发给 Bot。
- 转发给 Bot 的消息都带来源前缀（如 `[来自微信·已验证 owner]`、`[QQ私聊·成员 xxx·非 owner]`），便于 Bot 按身份控制敏感操作。

### 出站文件门禁

Bot 回复中引用的本地文件需同时满足以下条件才会回传：

1. 在本轮请求开始之后新建或修改（`mtime >= turnStartedAt`）；
2. 解析软链接后位于白名单目录：插件 `outbox` / `inbox`、`~/Downloads`、`~/.orca/bots/`、系统临时目录；
3. 未命中硬拒绝规则：`SOUL.md`、`MEMORY.md`、`AGENTS.md`、`CLAUDE.md`、`bot.json`，`memory/`、`skills/`、`.ssh/`、`.git/` 目录，隐藏文件，路径含 `secret` / `credential` / `token`；
4. 扩展名在白名单内且单文件不超过 20 MB。

上传失败时只向聊天端提示文件名，不暴露本地路径。

### 出站文本脱敏

回复发往微信 / QQ 前按 `redactLevel` 处理：

- `strict`（默认）：密钥 / Token（OpenAI / GitHub / AWS / Slack 风格、`Bearer` 头、`password=` 等键值）+ 邮箱 + 中国大陆手机号 + 19 位数字 UID；
- `basic`：仅密钥 / Token；
- `off`：不处理（不推荐）。

脱敏基于正则匹配，属于「尽力而为」的最后一道防线，**不能替代** Bot 自身的数据访问控制。请勿通过微信 / QQ 传输生产密钥或完整的用户明细。

## 凭据存储机制

| 数据 | 存储位置 |
| --- | --- |
| QQ `AppSecret` | `secrets:own`（Orca 插件私有加密密钥存储，由 Orca 通过系统安全存储加密，macOS 上为钥匙串） |
| 微信 `bot_token` | `secrets:own`（同上） |
| QQ AppID、默认 Bot、开关类设置 | `settings:own`（非敏感） |
| 绑定关系、群配置、长轮询游标、`context_token` | `storage:own`（非敏感运行状态） |
| 入站附件、出站文件、群归档 | `~/.orca/plugin-data/wx-qq-bridge/` |

- 凭据**永不**写入 `storage`、设置、日志、诊断信息或代码仓库；单元测试会断言这一点。
- 运行日志与「复制诊断」中的 openid、会话 ID 等标识均做截断处理。
- 在面板中「退出微信」会删除 `bot_token`，「清除 AppSecret」会删除 QQ 凭据。

## 反馈安全漏洞

**请不要通过公开 Issue 报告安全漏洞。**

1. 优先使用 GitHub 私密漏洞报告：在仓库 [hongweihao/orca-wx-qq-bridge](https://github.com/hongweihao/orca-wx-qq-bridge) 的 **Security → Report a vulnerability** 提交。
2. 报告中请包含：影响版本、复现步骤、影响范围，以及（如有）修复建议。**请勿附带任何真实凭据、Token 或个人信息**，必要时使用脱敏后的示例。
3. 我们会尽快确认并评估，修复发布后在 Release 说明中致谢（如你愿意署名）。

感谢你帮助这个项目变得更安全。
