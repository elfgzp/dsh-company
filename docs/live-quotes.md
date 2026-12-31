# 给调度器接入实时预算

对同一订阅，多台机器读到的是同一份余额。例子中两个设备都看到 12 点，只有 12 点可用于计算。各设备可以使用的模型和费用仍由各自的授权报价决定。

```js
const cached = {
  sources: [
    { origin: 'local', trusted: true, poolId: 'garden', windowId: 'week',
      unit: 'points', sampledAt: 90, validUntil: 160, remaining: 12 },
    { origin: 'remote', trusted: true, poolId: 'garden', windowId: 'week',
      unit: 'points', sampledAt: 90, validUntil: 160, remaining: 12 }
  ],
  holds: [{ poolId: 'garden', windowId: 'week', unit: 'points', reserved: 2, validUntil: 150 }],
  offers: [{ quoteId: 'offer-a', deviceId: 'desk', modelId: 'ink', poolId: 'garden',
    deviceAllowed: true, modelAllowed: true, validUntil: 150,
    windows: [{ windowId: 'week', unit: 'points', cost: 10 }] }]
}
```

时间使用 Unix 毫秒，示例时钟为 100。调用 `quoteRoutes({ ...cached, now: 100 })` 可在进程内复核报价。通过 `openCompany` 的第三个参数传入同步的 `budget({id, version, project, status, at})`，按具体卡片版本返回上面这种快照。数据更新后原子替换缓存并调用 `app.refresh()`，无需伪造新卡或改写版本。调用期间不能发送网络请求。异步回调、异常和读数缺失均停止使用该卡旧报价。没有安装预算回调的已有宿主，沿用原有静态配置。

1. 在接入端验证发布设备和账号归属，把共享权益映射到同一个稳定的 `poolId`。不要信任网络报文自行声明的 `trusted`。不同订阅、地区、付费积分和独立套餐分别建池。过期、未知和冲突都不能推断为有余额。
2. 每次提供所有限制窗口。即使预留为零也要有可信的汇总记录。按可用模型的优先顺序提供报价。报价标识必须唯一，设备、模型、费用、池或授权变化时更换标识。每项报价的所有窗口必须覆盖对应的成本。
3. 同池限流用读数中的 `retryAt`，单个模型限流用报价中的 `retryAt`。其他已授权的可用路径可以立即接手。只有限流截止时间时，调度器到期复查一次。到期不自动补充余额，采集器负责保留限流至实际截止并在恢复时提供新样本。
4. 在实时模式下，候选的 `poolId` 是本次报价标识。授权适配器要反查其设备、模型和实际共享池，先校验报价仍与该版本相符，再在共享账本原子预留。派工前调度器再次核价。再次核价时预留数应排除同一笔已持有的预留，其他并发预留必须计入。拒绝或绑定失效时，按账本证据释放未使用的预留。结果不确定时先核对原请求。
5. 预算可用仍需独立的设备负载检查、会话空闲证据、停写和权限确认。禁止把采集凭证、私有设备名或账单内容写入卡片。

参见 [报价计算测试](../test/quote.test.js) 和 [回调、限流与切换测试](../test/live-budget.test.js)。

## 由移交事件触发核价

`openTransferQueue({ read, inspect, publish, prepare, attempt })` 由受信的宿主接入。调用 `wake()` 只提示检查，不携带命令。宿主在连接、待办变化、预算更新、故障恢复和写入权核销时触发。没有移交方时插件不会主动寻找任务。

1. `read()` 同步返回完整快照，含 `complete: true`、`issuedAt`、`validUntil` 和 `transfers`。时间使用毫秒，快照最多有效五分钟，最多 256 条。原单和事件各自唯一。过期、撤权、重复或版本倒退时不能消费。
2. `inspect(row)` 同步核对来源、停写证明、当前订阅和范围，返回原单的 `{ priority }`，缺证据时返回空。调度按优先级从高到低，同级沿用快照顺序。由移交方负责同级项目轮转。
3. `publish(tickets)` 通知预算岗。工单只提供编号、目标版本、项目、目标状态和岗位。预算岗可以通过 `tickets()` 重读。每批候选只调用一次可选的 `prepare()` 采样。报价需与目标版本一致。
4. `attempt(row, valid)` 在预占前、预占后及交给执行器前重查 `valid()`、独占授权、设备和价格。用 `isOccupied(cardId, sessionId)` 和 `canBind(grant)` 在变更版本前检查当前账本。写入时仍需原子预占。可选的 `selectionHash` 是由接入方生成的 64 位小写十六进制摘要。迟到回执需要由接入方核对同一选择。
5. 明确未发的 `hold` 或 `deferred` 允许检查下一张。已签收或结果不明时结束本轮。接收端按操作号和代次去重，同一工作区只允许一个写入方，等待核销后再恢复。接收回调内部仅通知变化，不能等待自己当前的投递完成。
6. `close()` 撤下核价请求。待移交的事实由原发证方持久保存。重连后重读仍有效的完整快照，禁止回放旧命令。

## 单一预算写入方如何预占

`import { openHolds } from '@elfgzp/dsh-company/holds'` 提供独立的持久化账本。一个共享资金池只能由一个预算服务管理。多个设备把已鉴别身份的请求送到该服务。不要在各设备分别创建同一订阅的账本，不要在网络盘同步 SQLite。

1. 在预算服务所在主机用 `openHolds(privateDbPath)` 打开机主私有数据库。预算服务事先核对授权、实际模型、读数和倍率。账本不负责授予权限。
2. `reserve(request, capacity)` 的 request 是[执行命令](receiver.md)去掉 reservationId。外层 poolId 是本次唯一报价编号，selection.poolId 是资金池编号。各窗口的 cost 是实际正消耗量。免费通道也应计算独立用量。capacity 必须为每个计费窗口提供且仅提供一份 windowId、unit、sampledAt、validUntil、remaining 和 reserved。其中 reserved 只计外部占用，可选的 floor 为该单位的保留额。
3. 在同一写事务中按真实池和窗口扣除外部预占、本账本的未核销数量和本次成本。提供 floor 时，剩余量必须严格大于 floor。窗口不全、单位冲突、换绑、低版本重放或并发占用均拒绝。任一窗口失败，整次回滚。
4. 成功返回原请求字段、唯一的 reservationId 和 confirmed。去掉 confirmed 后得到 command。重试相同请求不会追加占用。需要按授权范围隔离时，在第三个参数中提供 `scope` 和 `requestedUntil`。前者绑定项目和岗位等范围，后者是按资源期限缩短前的原请求截止时间。使用 `recover(originalRequest,scope)` 找回原命令，重新核验授权及余额后才可复用，不能延长原期限。用 `isHeld(command,scope)` 确认仍在有效期内。用 `reserved(poolId,windowId,unit)` 看累计占用，返回 null 表示不可核实。
5. 过期阻止继续使用，但仍要核实是否已消费。预算方拿到原写者停写、独立核销及更新的余额后，调用 `settle(command,{writerStopped:true,reconciled:true,accountedAt})`。`accountedAt` 是严格晚于预占且不晚于当前的毫秒时间。旧版无时间基准的记录保持占用，需由原预算方独立对账。相同凭据只能成功一次。保留去重记录，最后调用 `close()`。

运行 `node --test test/holds.test.js` 验证并发连接、重启、跨设备共享、多窗口回滚、保留额和核销。

如果接收方必须在预算服务重启后补写完成回执，使用 `settleWithProof(command, { writerStopped, reconciled, accountedAt, evidence })`。`evidence` 是调用方对已核实停写证明计算的 64 位小写十六进制摘要。账本在同一个事务中释放预占并记下证据。重开账本后，`wasSettled(command, evidence)` 核对命令和摘要，`isSettled(command, proof)` 还核对结算时间。无证据记录的旧核销无法补签。新用例覆盖两次打开、证据冲突及旧记录。

已过期、且接收账本能证明从未启动的节点，可由可信接收方调用 `releaseUnstarted(command, evidence)`。账本验证原预占和期限，持久保留旧操作及证据，并允许同一节点以新的操作号重新报价。同报价编号仍绑定原节点、版本和模型路线。已经结算的预占不能转换成未启动。

## 按窗口估算基础成本

`@elfgzp/dsh-company/budget/estimate` 导出 `estimateWindows(windows, multiplier)`。每个窗口提供 windowId、unit、total、reserved 和 baseCosts。调用方先核实订阅、路线和结算批次，确保每个窗口都来自同一批已结算的任务。缺样本或混用已乘倍率的费用时不要报价。

函数按数值排序，用从 1 开始的第 ceil(0.9 × 样本数) 个值作为基础成本。同一批窗口的计量单位和样本数必须一致。估算结果保留原单位，返回的 cost 仍是基础值。非用量窗口的实际扣用由下游乘一次倍率。以 tokens 计量时，即使倍率为零也须核对每个窗口的正用量。输入不完整或费用不合法时返回 null，不产生授权和预占。
