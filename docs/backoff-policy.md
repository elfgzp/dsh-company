# 模型退避策略：公司流程侧受控写入

## 职责边界

预算岗（`local_ai_16570`）负责核算额度、重置窗口、费用与预占，并据此决定
**哪些模型互为退避、按什么顺序退避、默认冷却多久**。这一层是基础设施层的
退避规则，可以被设置。

预算岗仍然**不可以**：

| 不可以 | 原因 |
| --- | --- |
| 授权付费用量 | 额度放行属于机主与项目预算，不是退避规则 |
| 修改执行器本体 | `dsh-model-round-robin` 的实现、插件版本与部署不属于退避策略 |
| 派单 | 派工是调度岗的职责，退避规则不产生任务 |
| 外发 | 退避结论只回本岗位会话 |
| 试跑 | 试跑会消耗额度，预算岗只依据已核验读数 |

退避规则**不等于**额度放行：把某模型放进优先级列表，只影响「它被限流后下一个
是谁」，不改变任何额度窗口，也不会绕过配额。

## 通道

公司流程代码跑在 DSH Host 进程内，所以执行器是**同进程的 Cordis 服务**，不需要
RPC、端口或第二个进程：

```
预算岗（DSH 会话内的岗位）
  └─ company_backoff_set_routes  工具   ← 只对机主允许的 agent 开放
       └─ packages/backoff/host.js  createBackoffService(ctx)
            └─ ctx.get('ModelRoundRobinService')   ← dsh-model-round-robin 的 Remote 服务
                 └─ setRoutes(routes) / clearCooldown(key) / snapshot()
```

机主本人也可以走 HTTP 路由 `/plugins/company-policies/backoff`（owner 认证）：
`GET` 读，`POST` 写。

### 谁能写

工具和路由都按机主维护的私有名单放行：

```json
// <DSH_HOME>/state/company/backoff-writers.json
["local_ai_16570"]
```

名单缺失、为空或不可读时，**没有 agent 能写**，只有机主本人能用 HTTP 路由。

## 策略 → routes 的映射

策略写成「同一 provider 下的优先级模型列表」：

```json
{ "provider": "tencent-intranet", "models": ["hy4.1-flash", "hy4std"] }
```

映射结果是 `[{provider, model}]`，顺序即优先级。写入前会拒绝：

| 拒绝原因 | 含义 |
| --- | --- |
| `provider-not-allowed` | provider 不在批准名单内 |
| `unknown-model` | 该 provider 下没有这个模型 id（例如 `hy4`、`hy4-flash` 在 `tencent-intranet` 下不存在） |
| `duplicate-model` | 同一个模型出现两次 |
| `no-models` / `too-many-models` | 优先级列表为空或过长 |
| `bad-provider` / `bad-model` / `bad-route` / `bad-policy` | 结构不合法 |
| `missing-attribution` | 没有写明是谁、依据什么 |

`unknown-model` 这条很重要：写错的模型 id 会被执行器接受然后**静默路由到空处**，
退避等于没装。

## 幂等、回滚与审计

- **幂等**：写入前先读回当前 routes；目标与现状一致时不写任何东西，返回
  `changed: false`。
- **读回核对**：写入后再次读回，读到的 routes 与目标不一致时判定
  `verify-failed`，并把 routes 写回旧值；能否还原会在 `rolledBack` 里如实回答。
- **单写者**：同一台机同一时刻只有一个写者（`createWriterLock()`）；不同机器互不
  阻塞。
- **审计**：每次尝试都追加一行 JSON 到
  `<DSH_HOME>/state/company/backoff-audit.jsonl`（0600），字段为
  `action / at / actor / reason / before / after / changed`，失败与回滚同样留痕。
  审计里不会出现执行器的原始报错文案。

## 跨机

公司流程插件装在哪台 DSH Host 上，就只能管那台机的退避规则。多机下发目前没有
一条干净的通道：

| 通道 | 现状 | 授权边界 |
| --- | --- | --- |
| 本机工具 / owner 路由 | 可用（本页描述的通道） | 单机 |
| HTalk agent 派活 | 可用，但需逐台派活 | 每台单独授权，agent 侧仍受 owner 名单约束 |
| HTalk remote shell | 后端 kill switch 停用 | 不可用 |
| SSH | 只有 DevCloud 可达 | 单机 |
| dsh-cluster | 只有会话中继，没有配置下发 | 不可用 |

### 写配置才是真正生效的那一步

执行器每次请求都从插件配置重读 `routes`，并且在配置为空时**直接放行**、根本不进入
退避。所以：

- 只调 `setRoutes`（运行态）**不能**让退避生效：下一次请求就用配置覆盖回来了，
  配置为空时更是整段绕过。
- 因此受控写入先写**插件配置**（`ctx.settings.update('dsh-model-round-robin',
  { routes }, revision)`，落进 profile 的 patch），再写运行态（`setRoutes`）让效果
  立刻出现。写后两处都读回核对。

这也意味着执行器**自己**不校验模型 id：`normalizeRoutes` 会照单全收 `hy4`，然后
静默路由到空处。执行器层那道 `unknown-model` 检查是公司流程补上的。

配置写入走的是 Host 的 settings 服务，带乐观修订号；写失败或修订号过期会被拒绝，
不会静默覆盖别人的改动。

## 执行器入口的键

| 键 | 值 |
| --- | --- |
| Cordis 服务（ctx key） | `ModelRoundRobinService` |
| Remote 命名空间 | `dsh-model-round-robin` |
| 设置命名空间 / profile entry id | `dsh-model-round-robin` |
| 运行态状态文件 | `<DSH_HOME>/model-round-robin-state.json` |
| 审计 | `<DSH_HOME>/state/company/backoff-audit.jsonl` |
| 写者名单 | `<DSH_HOME>/state/company/backoff-writers.json` |

## 接口

```js
import { applyPolicy, clearCooldown, planRoutes, readSnapshot } from '@elfgzp/dsh-company/backoff'
import { createBackoffService, registerBackoffTools } from '@elfgzp/dsh-company/backoff/host'
```

`applyPolicy(service, { policy, actor, reason, audit, target })` 与
`clearCooldown(service, { key, actor, reason, audit, target })` 都是纯函数式的，
`service` 是执行器服务（`snapshot` / `setRoutes` / `clearCooldown`）。
