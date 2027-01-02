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

## 性价比选型与自愈（基础层 · 2027-01-02 第二轮）

完整算法口径见 `docs/COST-SCORE-SPEC.md`（该文件在主工作区的 `docs/` 下；本仓库以
`skills/model-backoff-cost/references/` 里的规范摘要与候选池快照为准）。

### 三层分工
| 层 | 归属 | 职责 |
|---|---|---|
| 数据层 | 内网模型目录 `credits` + `~/.dsh/native-collab/model-ratings.json` | 倍率 M、评分 S |
| 策略层（预算部） | `packages/backoff/lib/*` | 算 K、生成有序候选池、下发 routes、审计 |
| 运行层 | `dsh-model-round-robin` 0.2.2 | 冷却记账、失败分级、运行时选下一个、消费可选续航因子 |

### 公式与排除
```
S = 0.30·intelligence + 0.35·engineering + 0.35·codingAgent   (coding；缺失按剩余权重归一)
C = max(M, 0.05)^α        (α=1 默认；α<1 偏能力、α>1 偏省钱)
V = (S/100)/C             R = 乘法可靠性因子
K = V × R                 排序：K 降序 → 倍率低 → S 高 → 恢复早
```
硬排除：**echo**（用户明令）、图像/音频模型、`disabled`、`auto`/`codewise-*`、
`gpt-*-astra`（高倍率顾问专用，可算分不进自动池）。
内网 id → 评分 slug 用 `lib/model-alias.js` 的显式映射表；模糊匹配会把
`gpt-5.6-luna` 错配成 `openai/gpt-5`，已禁用。

### 降级（额度算不出时）
`quotaAvailable !== true` → 池收缩为仅 x0.00 内部模型（`hy4std`/`hy4.1-flash`）
+ 全局 R×0.70 + 只读建议清单 + 显式声明「额度不可算已降级」。
**不自愈下发、不空转**：内部池全冷却时运行层报 `NO_AVAILABLE_MODEL` 并写审计。
评分快照超过 12h → R×0.90；不可读 → 评分不可算 → 降级。

续航只接受显式 opt-in 的策略快照。实际执行使用状态/因子时仍按同池、同窗口的已核验
数据预测。由于尚无经确认的生产快照写入者，默认只展示 `unknown`，`applyFactor` 缺省
false，不改当前 8 条优先链。

### 自愈调度（5h 同频）
`lib/heal-scheduler.js` 的 `healTick()`：周期重算 → 算有序链幂等键
（`fnv1a` over `v<version>:<chain>`）→ 与 `lastKey` 及运行态链比对 →
**仅链变化才调用 `applyPolicy`**（内部已有单写者锁、写前读回、写后核对、不符自动回滚、审计 JSONL）。
白名单由本次实算候选池派生，不写死模型清单，避免执行器把错 id 静默路由到空处。
房间通报只报增量；降级 tick 只发只读建议与声明，不写配置。

额度续航输入由预算/可信采集适配器可选提供：`<DSH_HOME>/state/company/quota-runway.v1.json`，
内容 `{version:1,sampledAt:<epoch ms>,applyFactor:false,models:{<model-id>:[<window>]}}`。
每个窗口必须沿用 `quota-runway.js` 的完整 poolId/windowId/unit/resetAt/sample/remaining/reserved
契约，不能用 Codex 订阅窗代替腾讯内网模型积分窗，也不能把 hy4 与 hy4.1-flash 合池。
快照超过 10 分钟或格式/来源未验证时按未知处理。只有预算部与机主明确核验数据源并
把 `applyFactor` 置为 true，续航因子才参与调序；默认只提供状态元数据。该文件目前没有
已验证的生产写入者，不能宣称线上自动调序已启用。

### 验收口径（缺证据按未完成计）
- 配置落盘 + 宿主重启加载证据；
- 三时区冷却解析偏差 0h（epoch `1798888825000`）；
- 端到端 429 → 冷却到 resetAt → 自动切下一个（不打真实 429 接口）；
- §3 表格前 13 条排序与 K 值一致（单测固化）、42 条自动池 / 3 条顾问 / 7 条排除；
- 幂等：同链零写入零审计噪声；链被改坏能自愈恢复；降级不产生写入。

### 故障排查
- **退避没生效的历史根因**：`routes` 为空 → 执行器 `if (routes.length === 0) return next()`
  静默放行；且 `setRoutes` 只是运行态，必须先写插件配置（`ctx.settings.update`）。
- **冷却算错**：429 文案带 `UTC+8`，旧版按本机时区解析（UTC 偏 +8h、LA 偏 +16h）。
  以网关结构化 `resetAt`（epoch 秒）为准，文案作兜底。
- **付费模型切不过去**：积分额度是**企业池级**，耗尽时切模型无效；429 限流窗口是
  **模型级**，到期可互退（已实测 hy4.1-flash 429 时 hy4std 200）。
