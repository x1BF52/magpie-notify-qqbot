# magpie-notify-qqbot

基于 Magpie 官方 `gateway-notify` 的增强版通知插件：在 Agent 长任务完成或出错时推送到手机 / 群聊，新增 **QQ 官方机器人**、**网页一键扫码绑定**、**网关密钥过滤** 与 **中文预设**。

## 核心特性

- 支持 10 种推送渠道，同一份配置可同时推送到多个渠道
- QQ 官方机器人（OpenAPI v2）：支持网页扫码绑定与 CLI 绑定
- 网关密钥过滤（`callerKeys`）：按密钥名 / ID 精确路由，适合共享 VPS 网关
- 默认中文（`lang: "zh"`），附带网页管理页（侧边栏 `Plugins -> 通知`）
- 不阻塞 Agent 请求，推送在后台异步发送
- 自动识别子代理 / 上下文压缩，避免误报

## 快速安装

```sh
magpie plugin add github:x1BF52/magpie-notify-qqbot
```

安装后在 Magpie 侧边栏进入 **`Plugins -> 通知`** 配置渠道与触发条件（页面顶部开关即 `enabled`）。

- 启用 / 停用：页面顶部开关，或修改 `enabled`
- 更新：执行 `magpie plugin update`（或重新 `magpie plugin add github:x1BF52/magpie-notify-qqbot`）
- 也可用 CLI 修改配置：`magpie plugin options notify '<JSON>'`

## QQ 官方机器人配置

### 方式一：网页一键扫码绑定（推荐）

1. 打开 Magpie 侧边栏 **通知** 页面
2. 点击 **添加渠道 → QQ 官方机器人**
3. 点击卡片上的 **扫码绑定**，用手机 QQ 扫码（或打开绑定链接）
4. 点击 **测试** 确认收到消息，然后 **保存**

### 方式二：CLI 绑定

```sh
node qqbot-login.mjs --keys my-mac,my-pc --include-text
```

| 参数 | 说明 |
| --- | --- |
| `--keys <k1,k2>` | 仅提醒这些网关密钥名 / ID（写入 `callerKeys`） |
| `--min-minutes <n>` | 最短触发时长（分钟） |
| `--include-text` | 附带模型回复 / 错误文本开头 |
| `--lang <zh\|en>` | 通知语言，默认 `zh` |
| `--plugin <name>` | 插件名（默认自动探测） |
| `--no-test` | 绑定后不发送测试消息 |
| `--no-save` | 仅打印配置 JSON，不写入 Magpie |
| `--show-secret` | 配合 `--no-save` 输出明文凭据（默认脱敏） |

> 说明：`--no-save` 默认对 `appSecret`、`token`、`webhook` 等字段脱敏；只有显式加 `--show-secret` 才输出明文。自动写入失败时，凭据会落盘到仅当前用户可读（`0600`）的临时文件，并打印导入命令，避免凭据进入终端日志。

### 方式三：手动配置字段

| 字段 | 说明 |
| --- | --- |
| `appId` | QQ 开放平台（`q.qq.com`）机器人 AppID |
| `appSecret` | 机器人 AppSecret（兼容 `clientSecret`） |
| `scene` | `c2c`（私聊，默认）/ `group`（群）/ `channel`（频道）/ `dms`（频道私信） |
| `target` | `user_openid` / `group_openid` / `channel_id` / `guild_id`（兼容 `openid`、`groupOpenid`、`channelId`、`guildId`） |
| `sandbox` | `true` 使用沙箱域名，默认 `false` |
| `markdown` | C2C / 群聊原生 Markdown，默认 `true`；无权限时自动降级为纯文本（`msg_type: 0`） |
| `sanitizeUrls` | C2C / 群聊纯文本中清洗 URL，默认 `true`，用于避开 `40054005` 错误 |
| `server` | 自定义 API 地址（HTTPS） |

**重要提醒**：在 `q.qq.com` 机器人后台「开发设置 → IP 白名单」添加 VPS 公网出口 IP，否则发送会失败。

## 支持的推送渠道

| 类型 | 必填 / 常用字段 |
| --- | --- |
| `qqbot` | `appId`, `appSecret`, `scene`, `target`（可选 `sandbox`, `markdown`, `sanitizeUrls`, `server`） |
| `telegram` | `token`, `chatId`（可选 `server`） |
| `ntfy` | `topic`（可选 `server`, `token`, `priority`, `tags`） |
| `bark` | `key`（可选 `server`, `group`, `sound`） |
| `gotify` | `server`, `token`（可选 `priority`, `extras`） |
| `serverchan` | `key` |
| `feishu` | `webhook`（可选 `secret` 加签） |
| `dingtalk` | `webhook`（可选 `secret` 加签） |
| `wecom` | `webhook` |
| `webhook` | `url`（可选 `headers`, `markdown`；`markdown: true` 时额外附带格式化后的 `markdown` 字段） |

任一渠道可加 `"off": true` 临时停用；缺必填字段的渠道会被跳过。

## 网关密钥过滤（`callerKeys`）

共享 VPS 网关时，可只让指定密钥的请求触发通知（按密钥名或 ID 匹配，不区分大小写）。

```json
{
  "callerKeys": ["my-mac", "my-*", "local"]
}
```

- 留空表示不过滤；全局 `callerKeys` 与单渠道 `callerKeys` 均可配置，单渠道优先
- 支持 `*` 通配：`my-*` 前缀匹配，`*` 匹配全部
- 特殊值 `local`（本机无密钥请求）、`remote`（其他设备请求）也可加入白名单

## 常用配置项

```json
{
  "enabled": true,
  "channels": [],
  "minMinutes": 3,
  "cooldownSeconds": 30,
  "errors": true,
  "failureHoldSeconds": 60,
  "agents": [],
  "callerKeys": [],
  "allOrigins": true,
  "includeText": true,
  "maxTextLength": 500,
  "lang": "zh",
  "accounts": true,
  "servicePort": 18427
}
```

| 配置 | 说明 |
| --- | --- |
| `minMinutes` | 仅推送时长 ≥ 该值的轮次（`0` 表示每次都推） |
| `errors` / `failureHoldSeconds` | 请求失败也推送；失败后等待指定秒数，重试则取消 |
| `allOrigins` | 默认 `true`，同时接收网关密钥请求与 `remote` 请求 |
| `includeText` / `maxTextLength` | 是否附带回复开头文本及其最大长度 |
| `lang` | 通知语言，默认 `zh` |
| `servicePort` | 网页服务端口，默认 `18427` |

反向代理访问通知页面时，可用环境变量 `NOTIFY_ALLOWED_HOSTS`（逗号分隔）追加允许的 Host。

## 触发规则与隐私

- 一轮对话结束且耗时 ≥ `minMinutes` 时推送；请求失败也会推送（❌）
- 自动忽略子代理与上下文压缩，不会打断或阻塞请求
- 关闭 `includeText` 时只包含 Agent、项目名、模型与耗时，不含提示词与回复内容；本仓库预设开启 `includeText`，共享渠道请按需关闭

## 测试

```sh
bun test
```
