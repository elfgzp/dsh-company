# 接收端如何防止重复发送

调度方把一次执行写进自己的日志。接收方还需要判断，本机是否已经收过这次执行。两个进程或重启前后都可能同时拿到同一份移交记录。接收方必须使用同一份持久化数据库。

```js
import { openReceiver } from '@elfgzp/dsh-company/receiver'

// privateDbPath 指向机主控制的私有文件。应用退出时调用 ledger.close()。
const ledger = openReceiver(privateDbPath)
```

1. 先核对机主授权、工作区、模型、预算预占及旧写者停写。用 `ledger.canClaim(command)` 预检。它不占位。
2. 在目标 Agent 的独占维护区内核对空闲、输入队列和当前授权，分配唯一消息编号。调用 `ledger.claim(command, messageId)`。只有同步返回 `true` 才能立刻向该会话投递一次。两步之间不能等待异步工作。
3. 进程崩溃、回执丢失、超时或预算到期都不能自动重发。通过原编号查询投递情况。等原写者确认已停、独立核销通过、调度方持久化终态后，调用 `ledger.release(command, messageId, proof)`。若此时崩溃，重启只补做核销。
4. 下一轮必须使用更高的卡片版本和操作代次，新运行编号及新预占。相同工作域、卡片或会话上尚有未核销操作时拒绝接单。跨机唯一写入权仍由外部移交协议保证。

### 输入

- `command` 只含 `operationId, epoch, deviceId, runId, cardId, version, domain, sessionId, poolId, reservationId, validUntil, selection`。时间单位为毫秒。操作编号绑定卡片和写入域。代次和版本是正整数。
- `command.poolId` 沿用调度候选的报价编号，必须等于 `selection.quoteId`。共享额度池编号是 `selection.poolId`。其余选择字段是 `provider, modelId, deviceId, windows`。各窗口按原顺序提供 `windowId, unit, cost`。调用方负责核价。
- `proof.writerStopped` 和 `proof.reconciled` 都必须是布尔真。凭据必须先由可信宿主核实，不接受聊天文本或用户输入代替。数据库只留去重摘要、版本、代次和核销状态。
- 真实运行还须校验消息实际进入的轮次、同轮工具回执与实时会话游标。若挂接观察时已有事件，可在 `startEvent.following` 中传入最多 128 个连续的脱敏事件。跳号、跨轮、过期或只收到签收时不会显示进行中。

### 复测

`node --test test/receiver.test.js test/session-receipts.test.js` 覆盖并发连接、重开数据库、过期占用、旧版重放、核销错配、延迟挂接和实时游标核验。测试使用临时文件和内存，不接入实际模型。
