# 接入和恢复约定

## 同一个动作只由一个组件签发

```mermaid
flowchart TD
  P[Project adapter] -->|Trusted card revision| I[Inbox]
  I --> L[Stage assessment]
  T[One deadline] -->|Recheck| L
  L --> R[Rank eligible work]
  D[Device availability] --> R
  Q[Budget windows] --> R
  R -->|Candidate| A[Authorized coordinator]
  A -->|Confirmed grant| J[Execution journal]
  E[Execution adapter] -->|Ordered receipts| J
  J -->|Verified facts| P
  F[Flowboard commit] -->|Summary| V[Owner view]
  H[Hopper session] -->|Occupancy evidence| A
  I --> V
```

图中项目适配器、授权调度端和执行端由部署者提供。默认插件只计算决定、记录回执和展示结果。实际派发、预占和确认停写属于可信调度端。不得直接把候选交给聊天接口。

## 插件服务

DSH 侧通过 `companyPolicies` 注入，先核对 `version === 1`。所有时间均为整数毫秒。各模块也可按 package.json 的子路径导入。

| 接口 | 调用约定 |
|---|---|
| `registerView(read)` | 单一视图提供方，返回解除函数。read 返回 {at,mode,cards,devices,pools}。机主看板只读取允许展示的字段。原始事件、凭据和会话正文由接入方预先剔除 |
| `openLoop(path, options)` | 单个调度实例持有本地数据库。receive 接受 {source,eventId,version,card}。高版本携带完整事实，不能传增量补丁。batch 合并同步重算，每条事件独立提交。启动和最近期限到达时重算。onChange 只供更新视图，可被重复调用，不能当投递命令。停用时 close |
| `openInbox(path)` | 支持 ingest、snapshot、due 和 close。按来源和事件去重，按卡片稳定编号及版本检查冲突。重放终态不能重建，交接来源需独立迁移。冲突时隔离原卡并保留证据 |
| `plan(cards, devices, now)` | 数值 priority 越高越优先，同级保留上游顺序。每张卡传完整 requirements 和每台设备可用的 routes。共享实际池必须使用同一个稳定 ID。余额、预占和成本须为同一单位，当前报价的全部窗口都要在场 |
| `openJournal(path)` | grant 绑定操作、设备、会话、运行号与执行权代次。receive 处理 accepted、tool.result、stopped。回执按执行序号递增，遇 gap 先补查。重复请求返回 duplicate，不代表允许再发送。停写和副作用均核清后才可用更高代次承接 |
| `observeFlows(source, onSummary)` | 接入支持 subscribeState 及 getStateSummary 的 Flowboard。先订阅再读回。重连重新取摘要。流程状态不能单独证明工具正在运行 |
| `inspectHopper(binding, readers)` | 授权的只读设备清单、指定会话元数据与独立队列观测。缺少任何证据返回 unknown。调用方提供硬超时，状态检查不能代替执行端原子拒绝忙时排队 |

每个项目使用全局唯一的卡片和操作编号。授权、身份、最新阶段、工作区和已审定写入范围从可信适配器取得。适配器负责先核实事件的真实性与时效，限制工具证据的有效期。旧设备重连时先对账。网络中断、超时和没有回执都不能释放原写者。数据库只在本机写入，不能用配置同步工具合并多个运行账本。

## 可以公开的内容

源码、通用接口、合成用例、复现实验步骤。设置同步只处理明确允许共享的配置，设备授权、在途任务和计费事实逐端重新核验。不要上传真实快照、内部系统地址、会话链接、机主标识、密钥、证书、运行数据库、原始日志或真实业务截图。
