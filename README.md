# dsh-channel-wechat-ilink

> **什么时候该用它**：想把 DSH 接到微信、在微信里和本机 Agent 说话、用手机通过微信驱动电脑上的 DSH（iLink / ClawBot 通道）。
> **一条命令装**：`dsh plugin add dsh-channel-wechat-ilink`
> **装完是什么样**：微信里给机器人发一句话 → 收到一条完整文字回答；左侧会话列表多一条「微信会话」。
> **需要准备**：跑一次扫码登录脚本拿 bot token；入站默认关闭，需显式打开。

微信通道（ClawBot / iLink 协议）——与 `dsh-channel-feishu` 同一套框架，独立包、独立工作区，可同时在线。

> 注意包名：npm 上的 `dsh-channel-wechat` 是**另一个作者**的插件（卡片转发路线）。这个包叫 `dsh-channel-wechat-ilink`，走纯文本路线。

**配套（建议一并安装）**：

- [`dsh-im-indicator`](https://github.com/Poy-Coder/dsh-im-indicator) —— **推荐装**：在 DSH 左侧会话列表直接看出「哪条会话正被微信驱动、它现在在回答还是已完成」，一行胶囊 + 一个状态点，零依赖约 7 kB；
- [`dsh-channel-feishu`](https://github.com/Poy-Coder/dsh-channel-feishu) —— 同一套框架的飞书通道，可与微信同时在线。

## 安装

```bash
dsh plugin add dsh-channel-wechat-ilink
```

或从 GitHub 仓库 / Release（内容一致）：

```bash
dsh plugin add https://github.com/Poy-Coder/dsh-channel-wechat-ilink
dsh plugin add https://github.com/Poy-Coder/dsh-channel-wechat-ilink/releases/download/v0.1.49/dsh-channel-wechat-ilink-0.1.49.tgz
```

依赖必须用扁平结构装（非 ASCII 目录下 pnpm 的软链会把路径写坏）：`pnpm install --node-linker=hoisted`。

## 版本兼容（DSH 0.4.x）

manifest 里声明了 `engines.dsh`（当前 `>=0.2.2-rc.3 <0.5.0`），DSH 在加载前会按这个范围检查。0.1.49 起支持 DSH 0.4.x 全系，包括 `0.4.1-alpha.1`（此前从共享框架继承的 `<0.4.0` 上限会把它拒载）；`0.5.0` 仍会被拒。内置 runtime-mismatch 告警读取同一字段。更新到 0.1.49 后需要重启 DSH。

## 第一次安装：五步

1. **装插件**（上面那条 `dsh plugin add`）。这一步只是把代码装进来，还没有登录微信。

2. **扫码登录**，让插件拿到机器人 token。命令要在**插件目录**里跑——`dsh plugin add` 之后它就在 profile 的 `node_modules` 下：

   ```bash
   cd ~/.dsh/profiles/<你的 profile>/node_modules/dsh-channel-wechat-ilink
   node scripts/wechat-login.mjs --qr
   ```

   - 终端会直接画出二维码（同时落一张 PNG），用手机微信扫；
   - 成功后 token 写进 `~/.dsh/wechat-channel.json`（权限 0600），扫码的那个微信号同时被记为通道 owner；
   - 想确认之前登录过没有：`node scripts/wechat-login.mjs --status`。

3. **把入站打开**：在 profile 的 `cordis.patch.yml` 找到 `wechat-channel` 那行，把 `inboundEnabled: false` 改成 `true`。

   > 不改这一行，重启后就是「装好了但没在听」：你发消息不会有任何反应——**而且因为微信要求你先发过消息、插件才能主动推送，它连一句提醒都发不出来**。这是首次安装最容易卡住的一步。
   >
   > 这一行的其余字段（`sessionMode`、`workspacePath` 等）装 bundle 时会自动插入，通常不用手写。

4. **重启 DSH**（插件在启动时加载，没有热更新）。

5. **在微信里给这个机器人发一句话**，预期看到：
   - 你的消息立刻出现「对方正在输入…」；
   - 几秒到几十秒后收到**一条完整的文字回答**；
   - DSH 左侧会话列表里多出一条新会话（装了 [`dsh-im-indicator`](https://github.com/Poy-Coder/dsh-im-indicator) 的话，那一行还有「微信」胶囊和状态点）。

   完全没有反应时，先确认第 3 步的 `inboundEnabled` 真的是 `true`，再看 `~/.dsh/wechat-inbound.log` 有没有新行——**入站关着的时候，连日志都不会写**。
   如果日志里有 `inbound/delivered` 但聊天窗口没收到回答，发 `/status` 看会话、权限与模型状态。

### 开启入站前先看这三个默认值

| 配置 | 默认 | 含义 |
|---|---|---|
| `inboundEnabled` | `false` | 打开后，能给它发消息的人就能驱动本地 Agent |
| `allowedUsers` | `[]` | 空不是"谁都可以"：扫码登录的那个微信号会**自动绑定**为 owner，其他人被拒；要加人再显式列出 |
| `permissionPreset` / `applyPermissionPreset` | 不配置 / `true` | 不写 `permissionPreset` 时插件**不改会话原有权限**（升级不会改变已有 profile 的行为）。要固定就显式设：`workspace-write` 只允许写工作区内、越界要批准（IM 里没人能点，那一轮会停住）；`danger-full-access` 全自动。`/status` 会标出该值来自配置还是未配置 |

## 怎么用

开启入站并重启后，直接在微信里给这个机器人发消息就行，不需要任何前缀。它把消息原样交给 DSH 会话，回答回到微信。

**日常用法**

| 你发 | 会发生什么 |
|---|---|
| 任意一句话 | 当前会话继续对话；回答**一条完整消息**发回（超过 1800 字才拆续条） |
| 图片 / 文件 | 存到工作区，模型能看到（图片按视觉输入，文件给路径） |
| 语音 | 直接用微信给的转写文字（`voice_item.text`）当提问；没带转写文字的语音记一条 `voice:no-text` 后忽略（不解码音频） |
| 让它发文件 | 用 `wechat_send_file` 工具回传，图片走图片消息，其他走文件消息 |

**斜杠命令**（发 `/` 会回命令列表）

| 命令 | 作用 |
|---|---|
| `/help` | 命令列表 |
| `/status` | 当前会话、工作区、权限、入站状态 |
| `/why` | 这一轮在做什么、是否正常（一句话；长任务期间随时可问，首条进度会提醒） |
| `/new [内容]` | 开一段新会话（带内容则作为第一条消息） |
| `/rename <标题>` | 给当前会话改名 |
| `/stop` | 中断进行中的回合 |
| `/model` | 看当前模型；`/model provider/model` 切换 |
| `/think` | 看思考强度；`/think low`、`/think medium`、`/think high`，或 `/think default` 恢复默认 |

**会话怎么落**：一个微信私聊对应一个 DSH 会话，落在独立工作区。默认：Windows 取非系统盘 `<盘符>/dsh/wechat`；Linux/macOS 优先 `$DSH_HOME/dsh/wechat`（没设 `DSH_HOME` 才回落到 `~/dsh/wechat`）。显式 `workspacePath` 永远优先，升级不会覆盖你写死的值。`/new` 之后换一段新的，旧的不删。

**进度感**：收到消息立刻显示「对方正在输入…」，每 5 秒续期，长任务期间不会消失；超过 `textProgressSeconds`（默认 30 秒）还没有正文才补一条文字进度（`还在跑 · 正在执行 xxx · 已用时 35s`）。嫌吵把 `textProgressSeconds` 设成 `0`，就只剩「正在输入」。

**它不会做的**：不改你的消息、不撤回、不发卡片；群聊不支持（只处理一对一的私聊）。

### 需要批准时会在聊天里问你

权限预设 `workspace-write` 会拦住"写工作区以外"的操作。微信里没有批准按钮，所以插件把审批转到聊天里：

```
微信通道需要你批准一次工具调用
工具：pwsh
原因：写入工作区以外的路径

回复 1 允许这一次，回复 2 拒绝。
超过 5 分钟没回复，按拒绝处理。
```

- 回 `1` / `允许` / `同意` → 只放行这一次；
- 回 `2` / `拒绝` / `取消` → 拒绝；
- 回别的内容不当审批答案，照常交给模型（可以先解释为什么需要它）；
- 超时按拒绝处理——沉默不等于同意。

不想被问就把 `permissionPreset` 设成 `danger-full-access`（不再拦截，也不再问）。

### 长回答发不出去时会告诉你

超过 1800 字的回答会拆续条，**每一段独立重试**（0 / 0.8s / 2s / 5s）。如果某段最终还是失败，你会收到一句明确说明，而不是"看到前半段、后半段永远不来"。

## 与飞书的差异

- 没有卡片、不能编辑消息：**一轮回答一条完整消息**（超过 1800 字才拆续条），进度用「正在输入」+ 阶段性文本；
- **没有历史消息接口**：断线后无法像飞书那样按时间补拉。用三层兜底——长轮询 2 分钟没完成就重建、游标 20 分钟没新消息就重置、每 2 分钟用**记下来的旧游标**冷读一次补投漏掉的消息（旧游标会重放它已越过的消息，实测有效）；
- 只能在用户最近一次发消息后的 24 小时内主动推送；
- 问答是纯文本编号：回数字选择，直接回文字就是补充。
- **同步共享框架 0.9.60 的稳定性修复**（0.1.49）：裸 `/new` 现在会立即把新会话绑定到当前聊天并落盘；若状态文件里残留 `staleDefaultChatId`，状态探测或发送成功确认同一会话可用后会立刻清除，启动时立即复探、后台按 1→2→4…最多 30 分钟退避复探（健康时零 API 调用）。

**换了 bot 重新扫码**：每次扫码写一份全新凭据，不继承旧的 `defaultChatId`；`ilink_bot_id` 和状态文件里记的不一样时，启动会丢弃旧的「会话→聊天」绑定、owner 和排队入站（`seenEvents` 保留），默认会话（你的微信号）不受影响。`context_token` 按 bot 分开存（`<ilink_bot_id>|<userId>`）：同一个微信号登录两个 bot，各自只用自己的 token；升级前写下的旧条目仍只给单账号那个 bot。

### 连接断开时不会吵你

长轮询断开后要**持续 90 秒**才发通知——正常重连只要几秒，那种抖动你察觉不到，所以完全静默。只有通知过「断开」才会补发「已恢复」；10 分钟内断开 3 次以上只发一条「连接不稳定」。连接类通知最多 10 分钟一条。

## 多账号（多个微信 bot）

一个通道可以同时接多个微信 bot：每个账号有自己的状态文件、会话和子工作区。

### 配置

```yaml
accounts:
  - id: wx1            # 状态文件名用，仅 ASCII
    label: 账号A         # 子工作区目录名，可中文
    accountId: 514c648b28c5@im.bot
    botToken: <token>   # 可留空：从 ~/.dsh/wechat-accounts.json 读
  - id: wx2
    label: 账号B
    accountId: ...
```

多账号时 `allowedUsers` 建议留空：每个账号第一次发言的人自动成为该账号的 owner（owner 记在各自状态文件里）。要固定 owner 就把所有账号的 owner 都列上。

- **账号级白名单**：`allowedUsers` 也可以写在账号条目里覆盖全局；留空继承全局。
- **扫码免重启**：新账号写进 `~/.dsh/wechat-accounts.json` 后，最多 15 秒自动接入（删账号仍需重启）。

### 操作步骤

1. 每个微信号登录一次（`--begin` 出二维码，`--poll` 收结果，避免一条命令卡住等扫码）：

   ```powershell
   node <插件目录>\scripts\wechat-login.mjs --account wx1 --begin
   # 把 qrImage 发给手机微信扫，然后：
   node <插件目录>\scripts\wechat-login.mjs --account wx1 --poll
   ```

2. 在 profile 的 `cordis.patch.yml` 里给 `wechat-channel` 行加 `accounts`（override 会整体替换 config，原有字段保留）。

3. 重启 DSH。

4. 每个微信各发一句话，然后验证：
   - `D:\dsh\wechat\<label>\` 出现子工作区；
   - `~/.dsh/wechat-channel-state.<id>.json` 出现；
   - 发 `/status` 能看到「账号：…」。

5. 回滚：删掉 `accounts` 再重启，回到单账号；旧状态文件还在，旧会话继续用。

### 实现路径

- `index.js`：`channelAccounts()` 解析账号；`configForAccount()` 派生每账号的 `stateFile` / `workspacePath`；`startInbound()` 按账号各起一份（连接、补拉、空闲释放）；`channelRuntime` 与 `ownedHandle` 改成按账号的 Map。
- `providers/wechat.js`：`connect({accountId})` 每账号一条长轮询；入站消息打 `__wechatAccountId`；`chatAccounts` 记 chat→账号，发送/正在输入/附件据此选 token。
- `scripts/wechat-login.mjs`：`--account <id>` 把凭据写进 `~/.dsh/wechat-accounts.json`。

## 更新计划

- [x] **多账号**（issue #1）：一个实例绑定多个微信 bot，每个 bot 独立状态文件、会话与子工作区（已实现，见上）。iLink 协议本身支持多 Bot（同类项目 [openilink-hub](https://github.com/openilink/openilink-hub) 已做「多 Bot 管理」），难点是把 provider 单例、状态文件与 cursor 改成按账号隔离。
- [x] ~~**答案分段实时推送**（issue #3）~~ / ~~**过程消息即时推送**（issue #4）~~：0.1.40/0.1.41 实现后实机发现会连续刷屏，**0.1.42 已改回一轮一条**；v0.1.41 已撤回。
- **多账号尚未实机验证**：目前只有单元/回归测试，没有用两个真实微信号走过完整链路；真机问题请提到 issue #1。
- [ ] **多联系人分会话**：同一个 bot 下按发送者隔离会话；现在所有入站共用一个会话。
- [x] 单 bot 接入（当前版本）。
- [x] **语音消息**（issue #6）：读取 iLink 带来的 `voice_item.text` 转写当提问；没有转写的语音保持丢弃（日志写 `voice:no-text`），暂不解码 SILK 音频。
- [x] **出站媒体被截断**（issue #7）：0.1.48 修掉 `aesEncrypt` 用两个 cipher 导致非 16 字节倍数的文件/图片尾部丢失；上传后能完整解回。

同类项目参考：openilink-hub 支持多账号绑定与自动续期；ComWeChatRobot 支持微信多开；wechaty 一个实例对应一个账号（多账号靠多实例）；chatgpt-on-wechat 以单账号运行为主。

## 遇到问题

发现 bug、行为不符合预期，或者想加功能，直接开 issue：<https://github.com/Poy-Coder/dsh-channel-wechat-ilink/issues>

开之前先看一眼 `~/.dsh/wechat-inbound.log`，把相关几行贴进去（每行一条 JSON，带 `event` / `result` / `reason` 就够定位）。`botToken`、`context_token` 这类凭据不要贴。

## 自测

`node scripts/wechat-e2e.mjs`：从微信发一条消息，脚本按两段回复并打印耗时；`--dry-run` 只检查凭据与状态。
