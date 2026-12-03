# dsh-dingtalk

把钉钉变成 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) 的第二客户端：在钉钉里和你的 agent 聊天，文字、图片、文件和语音双向传输，用 slash 命令管理会话、工作区、模型、权限等等。


## 它是怎么连上的

用钉钉官方推荐的 **Stream 模式长连接**，不占端口、不要域名：

- **收消息**：插件保持一条到钉钉的长连接，钉钉通过 Stream 回调把机器人消息推过来（`/v1.0/im/bot/messages/get`）。
- **发消息**：走机器人接口（`/v1.0/robot/oToMessages/batchSend`），因为只有它会渲染 Markdown；会话 webhook 只作为没有 staff id 的外部联系人的兜底，且兜底时正文自动转成纯文本（webhook 在钉钉里不渲染 Markdown）。
- **回答怎么显示**：用 **AI 卡片**流式呈现，边想边更新；卡片创建失败会自动回退成普通文本消息，不会没反应。
- **文件与图片**：走钉钉媒体上传 + 文件/图片消息，附件先落到本机再交给 agent。

## 安装

要求 DSH `>=0.2.1-0 <0.3.0-0`。

**方式一：设置页**（推荐）— 打开 **设置 → 插件 → 添加插件**，填 `dsh-dingtalk`，点安装，然后重启 DSH。国内网络慢时把安装源切到**中国大陆镜像源**。

**方式二：命令行**（桌面版）

```bash
dsh plugin --profile desktop add dsh-dingtalk
dsh plugin --profile desktop list --depth 0    # 查看已装版本
```

## 准备一个钉钉机器人

在[钉钉开放平台](https://open-dev.dingtalk.com/)建一个**企业内部应用**机器人：

1. 创建企业内部应用；
2. 给应用添加**机器人**，消息接收模式选 **Stream 模式**；
3. 记下应用凭证 **AppKey**（即 Client ID）、**AppSecret**，以及机器人 **RobotCode**；
4. 回到 DSH，打开 **设置 → 钉钉**，把这三项填进去保存。

**不需要公网回调地址，也不需要扫码。** 保存后立刻建立长连接，这时在钉钉里给这个机器人发一条消息，它就绑定了你（第一个发消息的人成为唯一对端，可用 `allowedUsers` 白名单限制）。

不想在设置页填也可以用环境变量：`DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET` / `DINGTALK_ROBOT_CODE`，卡片模板用 `DINGTALK_CARD_TEMPLATE_ID`。凭据保存在 `~/.dsh-dingtalk/credentials.json`（`0600`），不写进 `config.json`。

## 钉钉命令

| 命令 | 说明 |
|---|---|
| `/help`（`/h`、`/?`） | 命令一览，含当前 profile 已注册的 DSH 原生命令 |
| `/help <命令>` | 该命令的全部例子，如 `/help s`、`/help merge` |
| `/status` | 工作区、会话、模型、权限、各开关状态；末尾会话级状态默认只显示模式和后台任务（`/status full` 看全部） |
| `/workspace`（`/ws`） | `list` / `status` / `switch <编号\|路径>` / `add <路径>` |
| `/session`（`/s`） | `list [current]` / `switch [current]` / `pin` / `unpin` / `new` / `status` |
| `/fork` | `list [all\|数量]` 看每轮提问与最终回复，`show <编号>` 看全文，`switch <编号>` 从那轮分叉新会话 |
| `/preset`（`/p`） | `list` / `switch <名称\|编号>` 切当前会话（第一条消息前）/ `default [名称\|编号]` 改新会话默认 / `status` |
| `/model` | `list` / `switch <提供商/模型>` / `status` |
| `/perm` | `status` / `list` / `switch <名称\|编号>` / `default [名称\|编号]` |
| `/reasoning` | 查看或切换推理等级 |
| `/enter`（`/busy`） | 繁忙时 `queue` 排队还是 `steer` 插话 |
| `/steps [极简\|简洁\|标准]` | 工作步骤展示：极简=整条任务只发结论，简洁=每轮只发最终回复，标准=过程与回复都发 |
| `/merge`（`/mg`） | 打字合并开关与状态 |
| `/media`（`/md`） | 图片/文件合并开关；`at\|path` 切换附件交付措辞 |
| `/at` | 引用其它会话（`s`）或文件/目录（`f`），附加到下一条消息 |
| `/notify`（`/watch`） | 跨会话决策推送；`tasks on\|off` 单独控制任务提醒 |
| `/history` | 按轮次回看：默认最近 5 轮，末轮全文；`list all\|数量` 换窗口，`show <编号>` 看全文 |
| `/skill` | 查看当前会话的技能；`/skill 2` 或 `/skill office` 看详细说明 |
| `/flush`（`/f`） | 立即取回极简模式暂存的结论 |
| `/surface`（`/wxprompt`） | 钉钉渠道提示词注入开关 |
| `/raw` | `on` / `off` / `once` / `status` — 强制透传，命令和文本原样转给 agent，不拦截 |
| `/stop` | 中断当前任务 |
| `/next` | 继续发送被钉钉限流或发送失败而暂存的消息 |
| `/rq` | 关闭当前会话的待处理卡 |

其它 `/xxx` 作为文本转发给 agent。DSH 原生 slash 命令（`/plan`、`/goal`、`/compact` 等）由 bridge 直接交给原生 handler，钉钉端无需改动即可识别。另外注册了 `send_dingtalk` 工具，agent 可以主动给你发消息或发文件。

## 已知限制

下面几条是钉钉通道本身的特性，插件改不了；设置页底部的「已知限制」里也是这几条。

1. **需要出网**：Stream 长连接要能访问 `api.dingtalk.com` 与 `oapi.dingtalk.com`，网络不通时会一直自动重试。
2. **只回应发起会话的人**：插件是单聊单用户绑定——第一个发消息的 staffId 成为唯一对端，其他人发消息会被忽略（可用 `allowedUsers` 明确白名单）。
3. **AI 卡片依赖钉钉模板**：默认用内置模板 ID，想换样式可在钉钉开发者后台自建卡片模板并把模板 ID 填进设置；卡片创建失败时会自动回退成普通文本消息。
4. **附件大小受钉钉限制**：文件和图片走钉钉上传接口，超出限制的会被拒绝。
5. **入站语音是文字**：钉钉默认把语音转写成文字再发过来，所以语音按文字处理，DSH 无需配置语音转文本。

## 开发

```bash
npm install
npm run build    # tsc → dist/
npm test         # vitest
```

改动代码后需**重启 DSH** 才会生效。架构、配置参考、命令接入细节、已知边界与宿主版本兼容见 **[docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md)**。

## 许可

MIT。本项目由 [dsh-wechat](https://github.com/pan17/dsh-wechat) 改写而来（MIT）：IM 连接层已整体替换为钉钉（Stream 模式 + OpenAPI + AI 卡片），`src/weixin/` 已删除，新增 `src/dingtalk/`；`src/adapter/` 等层的设计源自 [wechat-opencode](https://github.com/pan17/wechat-opencode)（MIT）。

## 免责声明

本项目与 DeepSeek Harness、钉钉官方**互不隶属**，非官方项目，纯属个人学习用途。使用本项目即表示你自行承担由此产生的一切后果。