# DSH Company Channel

把一个既有的 DSH 会话与一个既有的 Codex 主线程配对。两边都能发一条短消息、领取、直接回复或确认处理结果。可以单独安装，不要求加载公司看板。默认没有配对，消息不会启动模型、创建会话、执行任务或改变工单状态。

## 怎么接入

目前只支持同一台机器、同一受信任操作系统账号和本地 SQLite 文件。两个程序需要使用同一个私有目录。不要用同步盘、共享网络卷或跨机器复制数据库。目录和线程编号都属于机主的私有配置，勿提交到 Git。

1. 使用支持内置 `node:sqlite` 的 Node.js 22.19+ 或 24+。从本目录执行 `npm pack --ignore-scripts` 生成独立插件包，通过 DSH 的插件管理安装到目标实例。也可以使用本目录的本地包。该包无第三方运行时依赖。
2. 在源码目录之外创建机主专用目录，权限设为 `0700`。在其中保存 `pair.json`，权限设为 `0600`。将下面的值分别换成已核实的原始会话 ID 与原生线程 ID。只配主线程，两个系统的 ID 不能互换。不要把房间号、卡号、设备名或子线程的父 ID 当成目标。
3. 为 DSH 宿主设置 `DSH_COMPANY_CHANNEL_DIR`，值为该私有目录的绝对路径。加载插件后，当前配对的会话可见四个工具。
4. 在 Codex 侧将包里的 `mcp.js` 注册成 stdio MCP 服务，使用同一个私有目录。由宿主提供 `_meta.threadId`，缺少或不匹配时禁止收发。即使能列出工具，也不能代替配对。使用 CLI 时可运行下方命令，三个变量均为绝对路径。注册应在目标机完成，重载 MCP 后继续使用原线程。
5. 如需下一轮提醒，在机主允许的 Codex `UserPromptSubmit` 钩子中使用 `node /absolute/plugin/hook.js /absolute/private-directory`，使用绝对路径并按终端规则引用。它只提示消息编号，忽略正文和当前提问。DSH 在原会话下一次进入首个用户步骤时提示。两者都不会主动开启新一轮。未安装提醒时可直接调用领取工具。

```json
{"enabled":true,"dsh":"session-example","codex":"thread-example"}
```

```sh
codex mcp add company_channel -- "$NODE_BIN" "$PLUGIN_DIR/mcp.js" "$PAIR_DIR"
```

## 如何传话

| 工具 | 示例参数 | 结果 |
| --- | --- | --- |
| `company_channel_send` | `{"id":"ask-1","text":"请核对这次验收的文件范围。"}` | 对端有一条可领取消息 |
| `company_channel_receive` | `{}` | 显式读取原消息，重复读取仍为同一条 |
| `company_channel_send` | `{"id":"answer-1","replyTo":"ask-1","text":"只核对约定的五个文件。"}` | 在同一事务确认原消息并投递一次答复 |
| `company_channel_ack` | `{"id":"answer-1"}` | 确认已读的答复，删除正文 |
| `company_channel_status` | `{"id":"ask-1"}` | 只返回编号与状态 |

- 每个方向只允许一条未确认消息。收到 `busy` 就保留当前工作，等原回执，禁止换编号反复催办。相同编号幂等，换编号重发同文在未确认期间及发出后五分钟内也会合并。不同内容沿用旧编号返回 `conflict`。每对会话每小时最多接收 24 条新消息，每条最多 1,200 UTF-8 字节。
- `pending` 表示已写入，`received` 表示对端已领取，`acknowledged` 表示对端显式确认或已回复。每条请求只允许一层直接回复，不能回复答复触发循环。收到超时或不确定结果，先查原编号。任何消息状态都不能证明业务开始或完成。
- 关闭配对时把 `enabled` 改为 `false`。每次操作都会重读配置。禁用会暂停交付，重新启用同一配对时未过期的消息仍在。更换配对时旧记录不会交给新对象。正文仅保留在本机，确认时清除，未确认正文在 24 小时后下次访问时清除，去重记录在 30 天后下次访问时清除。卸载后按需删除专用目录。操作系统账号是信任边界，线程编号不构成跨用户认证。
- 可选的受信宿主服务 `companyCodexNotice` 必须提供 `version:1` 和绑定已有 App Server 的 `rpc(method,params)`。只在已加载、归属一致且空闲的主线程上补充固定编号提醒，不附带正文。投递状态不明时不重发。此接口默认未接线，无需为本地收发开放端口。

## 复测

`node --test` 运行隔离回归。macOS 和支持非特权用户及网络命名空间的 Linux 主机上，可在源码目录运行以下联调。需要两个已安装的可执行文件。测试使用临时主目录、隔离的 Codex App Server、一次性线程、只监听回环的 DSH Web 和本地回声模型。它验证真正的 MCP 调用和 DSH 工具结果。Codex 下一轮提示采用合成钩子输入单独验证。脚本不会配对现有账号或改写默认配置。

```sh
CODEX_BIN="$(command -v codex)" DSH_BIN="$(command -v dsh)" node examples/roundtrip.js
```

Codex 接入说明可查阅 [MCP](https://developers.openai.com/codex/mcp/)、[Hooks](https://developers.openai.com/codex/hooks/) 和 [App Server](https://developers.openai.com/codex/app-server/)。
