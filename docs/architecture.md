# 接入和恢复约定

## 从卡片回调到执行回执

```mermaid
flowchart TD
  P[可信项目适配器] -->|原卡完整版本| I[本地事件收件箱]
  I --> L[重算当前阶段和候选]
  T[最近一次复查时间] --> L
  D[设备观测和额度窗口] --> L
  L --> S[项目和阶段订阅差异]
  L -->|按优先级逐项核对| A[调度端确认授权与预占]
  A -->|复查设备和绑定| J[写入执行记录]
  J -->|新绑定| W[执行端原子查忙并受理]
  W -->|按序回执| J
  J -->|核对原卡并提交新版本| P
  S --> V[只读视图适配器]
  J --> V
  V --> B[机主看板]
```

插件加载时注册服务和机主看板。项目、设备、授权和执行端由接入方提供。箭头表示接入后的数据流，跨端操作需要单独实现。每个工作空间使用一个可信调度实例和独立的本地数据库。

## 公共服务

在 DSH 中注入 `companyPolicies`，核对 `version === 1`。时间戳使用整数毫秒。服务接口也可以通过相应模块单独使用，子路径以 [package.json](../package.json) 的 `exports` 为准。下面各层可独立接入。

| 接口 | 作用 |
|---|---|
| `registerView(read)` | 注册唯一的快照读取函数，返回解除函数。看板只允许机主通过 GET 读取，移除提供方后返回空视图 |
| `openInbox(path)`、`openLoop(path, options)` | 本地持久收件和到期复查。只需判断候选时使用这一层 |
| `deriveProjects(company, cards, current)` | 给出缺少的项目、要退订的旧阶段、要订阅的新阶段 |
| `assessCard(card, now)`、`plan(cards, devices, now)` | 判断阶段，核对设备和预算，返回逐卡说明和首个候选 |
| `openCompany(path, definition, adapters)` | 组合收件、订阅推导、候选选择和执行记录。移交需要显式提供授权和执行端两个回调 |
| `openJournal(path)`、`isRunning(state, now)` | 保存执行绑定和按序回执，核对工具证据是否仍有效 |
| `planRecovery`、`classifyMessage`、`renderOwnerQuestion` | 分别计算阻塞复核建议、消息类别和问题文本。由接入方调用，不会自行发信 |
| `observeFlows`、`flowSummary()`、`inspectHopper` | 可选的流程摘要和远端会话观测 |

同一来源的新版本遗漏 `paused` 时沿用人工暂停。明确传入 `paused: false` 才能恢复订阅。消费端按当前订阅和卡片版本复核资源，不能长期沿用初次导入的名单。

普通展示使用 `flowSummary()` 读取缓存。收到变更或到期补查时，使用 `flowSummary({ fresh: true })` 重新读取当前来源。补查不会再发变更通知。读取失败、版本回退或同一版本的内容不一致时返回 `null`，保留原卡等待核对。

### 只读视图

`read()` 返回 `{ at, mode, cards, devices, pools }`。对照模式使用 `mode: 'shadow'`，可带 `subscriptionCount` 展示拟跟进数。看板把 `in_progress` 中有会话且 `active === true` 的卡片计入执行中。适配器应在每次读取时按原卡、同一次执行和近期工具回执重新计算 `active`。只有确认需要本人介入时才设置 `needsOwner`。

页面刷新只调用读取函数。不要把调度实例的 `refresh()` 放入读取函数，启用移交后它会重算候选并可能触发执行。只读快照中的展示名称、短编号和历史读数不能用作授权、路由或报价。

### 回调和阶段订阅

1. 调用 `openCompany` 时提供 `{ id, version, projects, paused? }`。模板版本为正整数，项目为唯一编号数组。接入方先核实来源、版本和原卡身份，再调用 `receive({ source, eventId, version, card })`。这是进程内调用，插件没有对外开放写入路由。
2. 每个新版本传完整事实。卡片至少包含 `id`、`project`、`status`、布尔值 `active` 和 `needsOwner`，以及时间戳或空值 `retryAt`。只接入原卡，显式标记来源时使用 `origin: 'original'`。事件编号在同一来源内唯一，卡片编号跨项目唯一。相同版本重复提交不会重算，旧版本不覆盖新版本，来源或内容冲突会拒绝写入。终态不能改回活动阶段。
3. `pending`、`todo`、`in_progress`、`blocked`、`review` 分别跟进当前阶段。订阅键包含公司、模板版本、项目、卡片、阶段和卡片版本。新版本替换旧订阅，完成或取消时退订。订阅只表示应跟进的对象，不会给每张卡建一个系统定时器。
4. 独立调用 `deriveProjects` 时，原卡必须带 `origin: 'original'`。提供同一时点的完整定义、原卡和 `current: { complete, projects, subscriptions }`。快照不完整或公司暂停时返回空变更。只在确认完整后才依据缺失项退订，保留人工暂停的现存订阅。返回的 `createProjects`、`retire`、`subscribe` 由接入方与实际平台对账。
5. `batch(fn)` 合并同步重算，每条事件独立提交。循环按卡片与判断结果中最近的未来期限唤醒。没有到期项时等待回调。重启读取持久化订阅，首次投影不报告新建。卡片版本变化会更新绑定，只有换阶段、换项目或暂停后恢复才更新阶段代次。模板变更须提高定义版本，过期的定义不能再写入。同步外部订阅时按稳定键去重。

## 受控移交

`openCompany` 启动时只恢复观察。后续新卡片版本、到期复查或显式 `refresh()` 可触发新一轮。通过 `onChange` 读取 `{ at, changes, subscriptions, decisions, candidate }`，不要据此直接投递。只接入观测时省略 `authority` 和 `acceptIfIdle`。

1. **筛选候选卡片。** 数值 `priority` 越高越优先，同级保留传给规划器的顺序。卡片传入 `requirements` 和 `routes`，每台设备只能对应一条路径。同步的 `devices()` 提供最新授权、能力、内存、目标卷空间、处理器和并发读数。相同额度池在所有路径上使用同一个编号，传齐所有窗口，余额、预留和成本使用同一单位。独立池可接替受限池，达到恢复时间后仍需有足够余额。
2. **确认绑定。** 仅跟进当前订阅、已有可复用会话且明确停写的候选。同步回调 `authority({ card, candidate, subscription })` 复核最新授权和独占范围，完成外部资源预占后返回绑定。拒绝时可跳过当前卡。绑定包含 `confirmed: true`、`cardId`、`version`、`deviceId`、`sessionId`、`poolId`、`domain`、`reservationId`、`operationId`、`runId`、`epoch` 和 `validUntil`。
3. **先记账，再受理。** `dispatchOnce` 通过 `/dispatch` 子路径导出。它重新核对候选与绑定，先写入本地执行记录，只有新绑定才调用 `acceptIfIdle(command)`。执行端要原子检查会话和队列、拒绝忙时排队，并在产生副作用前持久记录操作与代次。执行端应验证授权仍有效。接入方负责调用超时和资源预占的核销。
4. **区分拒绝与结果未知。** 本地 `hold`、`occupied`、`duplicate` 表示本次没有重新投递，可检查下一个候选。已受理或结果不明时停止本轮移交。通过 `onResult`、`onError` 跟进。遇到 `reconcile`，用 `readAttempt(operationId)` 核对原执行，保留预占和写入保护。断线、超时或重复事件都不能证明原执行已经停止。
5. **校验回执。** 执行端返回与绑定一致的 `accepted` 回执。后续调用 `receipt(event)`，序号 `sequence` 从 1 递增，有缺口先补查。受理后仍需 `tool.result` 携带 `evidenceRef` 和未过期的 `activeUntil` 才能确认正在执行。只有 `stopped` 同时确认 `writerStopped` 和 `reconciled` 后才可释放写入保护。下一次接管同一操作使用更高代次和新的运行号。
6. **回到原卡。** 执行回执写入执行记录。项目适配器核对事实后，再提交原卡新版本。调用 `await instance.settled()` 等待当前移交调用结束，业务验收仍需独立回执。停用时执行 `await instance.close()`。

## 阻塞、原题和本人确认

`planRecovery(input, now)` 用 `id`、`revision`、`questionId` 绑定回执。接入方核实原题没有发出过请求时显式传 `question: null`。缺少记录、版本不符、已过期或投递未知时先对账。在途只查原请求。已回答或已有有效结论时回项目岗复核授权、预算、设备和停写证据。

普通问题先内部复核，再交技术顾问。只有同版两级复核依次确认仍未解决，且涉及物理操作、本人权限或关键范围时，才可建议询问本人。复核岗不可用时可转合格替补。失败不能充当有效复核。模块生成的重查间隔从 30 秒递增至最多 15 分钟。接入方负责持久记录尝试次数、复查时间和投递状态。

`renderOwnerQuestion` 要求背景、原始诉求、当前进展、卡点、2 至 4 个选项及影响、推荐项与理由。超过 600 个字符会拒绝生成。`classifyMessage` 使用已验证的参与者、会话、原卡和结构化意图，忽略机器人回声及重复消息。忙时把已绑定内容归为补充。本人答复还要匹配开放原题、版本和选项。分类结果不授予执行权限。

## 可选观测与数据边界

- 可选来源提供 `subscribeState` 和 `getStateSummary` 时，插件订阅后读回摘要。解除接入后清除摘要。流程数与卡片执行数分开统计。
- 远端观察需要已授权的设备清单、同一连接实例、会话和独立队列读数。接口异常或证据不全返回 `unknown`。一次空闲观测不能代替执行端原子查忙。
- 公开材料只使用通用接口、合成用例和复现步骤。展示前剔除消息原文、凭据、身份标识、路径及私有链接。数据库留在受控主机，不用配置同步合并多个执行账本。

## 原生跟进

`openCompany().registry()` 返回已登记的项目和阶段订阅。一个数据库只绑定一份公司定义。不要把不同来源共用的短标题当作原单号。执行授权、设备和预留必须由适配器重新确认。没有这些接口时，只能核验状态与跟进登记。

`observeSession(ctx, binding, onChange)` 接收已核实的卡片、版本、执行、会话、轮次、起始序号和有效期。仅当运行状态、事件游标和同轮工具调用与成功结果相互印证时才输出活动标记。该函数不会发送消息、创建会话或自动重试。调用端应在阶段结束时释放订阅。`onFlowChange` 是重新读取摘要的通知，不能替代工具回执。

## 由等待关系派生检查

`openCompany` 可注册公司、项目和阶段检查。同一资源的等待者共用一次读取，回调和到期共用一个唤醒入口。参见[从公司定义和当前阶段派生检查](derived-checks.md)，包括只读接入、持久化和切换范围。
