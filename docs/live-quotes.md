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
