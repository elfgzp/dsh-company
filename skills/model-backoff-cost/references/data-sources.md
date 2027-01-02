# 数据源路径与拉取方式

> 只读。任何一项拿不到或不可解释 → 记「不可算」，不要猜、不要从成功响应反推。

## 1. 倍率 M（成本轴）

| 项 | 值 |
|---|---|
| 来源 | 腾讯内网模型目录 `getConfig(...)` → `models[].credits` |
| 形态 | `x0.07` / `x0.00` / `x3.33` |
| 语义 | 同一企业积分池内的**相对每 token 消耗倍率**，同 provider 同币种，可直接横比 |
| 解析规则 | 只认 `^x\d+(\.\d+)?$`；缺失或不合规 → 该模型**不参与自动池** |
| 换算参考 | `¥/1M tokens ≈ M × 1000 × 0.05`（1 积分 ≈ ¥0.05），**仅报告用，非实际计费** |
| 原始样本 | `probe/intranet-catalog-52.jsonl`（2027-01-02 实拉 52 条） |

`x0.00` = 内部模型（积分不计费），但**限流/企业额度独立计算**。

### 拉取方式

宿主已装 `dsh-llm-tencent-intranet`，`getConfig` 在该插件的 `lib/codebuddy-api.js`：
控制面 root 由 `controlRootOf('https://copilot.tencent.com/v2')` 给出，凭据取
`~/.dsh/tencent-intranet-auth.json`。**只读拉取不消耗模型额度**。

拉完立刻核对三件事，任一不符就停下来：
1. 目录模型总数（样本基线 52 条）；
2. 候选模型的 `credits` 是不是 `^x\d+(\.\d+)?$`；
3. 候选模型 id 在 `tencent-intranet` 下**真实存在**（`hy4` / `hy4-flash` 不存在，别写）。

### 排除判定（拉完就做）

| 判据 | 动作 |
|---|---|
| id = `echo` | 排除（用户明令） |
| id 以 `codewise-` 开头，或 id = `auto` | 排除（工具类非固定模型） |
| 图像/音频模型（如 tags 含 `text-to-image`） | 排除 |
| `disabled = true` | 排除 |
| id 匹配 `gpt-*-astra` | 移出自动池，进**顾问池** |
| `credits` 缺失或不合规 | 排除，不猜 |

## 2. 评分 S（能力轴）

| 项 | 值 |
|---|---|
| 快照文件 | `~/.dsh/native-collab/model-ratings.json` |
| 结构 | `version` / `fetchedAt` / `source` / `models[]` / `aliases` |
| 字段 | `aa.intelligence` / `aa.engineering` / `aa.codingAgent`（0~100） |
| 缓存上限 | `CACHE_MAX_AGE_MS = 12h` |

### 优先用宿主工具，不要自己编

```
get_model_ratings(task=cheap|coding|frontend|agentic|reasoning)
get_model_ratings(query="<模型名>")
```

工具原文：`Never invent scores for unrated routes.`

### 内网 id → openrouter slug：必须显式映射

映射表在 `packages/backoff/lib/model-alias.js`（策略层维护，单一来源）。
**不允许模糊猜测**——实测模糊匹配会把 `gpt-5.6-luna` 错配成 `openai/gpt-5`。

### 缺分处理（按序）

1. 同族已知分的**保守估计**（同系列下四分位，**禁止取乐观值**）→ `estimated: true` → R×0.85；
2. 无同族可依 → 评分不可算 → R×0.60，**不进自动池**，只进只读建议清单。

### 快照新鲜度

| `fetchedAt` 距今 | 处理 |
|---|---|
| ≤ 12h | 正常 |
| > 12h | **R×0.90**（快照陈旧，降置信度） |
| 文件不可读 / 评分缺失 | **降级模式**（见 SKILL.md） |

### 与 native-collab `cheap` 口径交叉校验

native-collab 的 `cheap` 口径用 **USD 参考价**：
`score = engineering / log10(10 + blended×1000)`，`blended = inputPrice×3 + outputPrice`。
本规范用**内网倍率 M**（实际扣积分）。

**同一模型两口径排序差异过大 → 判数据可疑 → R×0.85，并在审计里标注**。
不要因为两套口径打架就取平均或挑顺眼的那套——记下差异、标出来、交总负责人裁决。

## 3. 冷却状态与失败计数

| 项 | 值 |
|---|---|
| 状态文件 | `~/.dsh/model-round-robin-state.json` |
| 字段 | `cooldownUntil` / `code` / `model` / `provider` / `failures` |
| 近 30 分钟 429 次数 n | 按模型 key 从状态文件统计 |

`R` 的运行时惩罚：`×1/(1+0.5n)`。

### 429 文案里的时区

```
网关返回：您的使用量已超出频率限制，将在 2027-01-02 19:20:25 UTC+8 重置，…
```

- 时间戳后面紧跟的时区标记（`UTC+8` / `UTC` / `UTC-05:30` / `GMT+0800`）**必须按标记解析**；
- 网关同时给结构化 epoch `resetAt`，**以 epoch 为准**；
- 修复已上线 `c0e5a2d`（`lib/reset-time.js` 的 `ZONE_AFTER_STAMP`）。

## 4. 额度余额（可能拿不到）

企业积分余额/用量的接口**可能不可得或返回不可解释**。此时：

- 走**降级模式**（SKILL.md §降级模式）；
- **不自愈下发** routes，只出只读建议 + 房间通报「额度不可算已降级」；
- 不猜剩余百分比——只报告最近实测。

## 5. 写侧落点（策略层，不是本 skill 的写域）

| 项 | 值 |
|---|---|
| 策略层代码 | `dsh-company/packages/backoff` |
| 写者名单 | `<DSH_HOME>/state/company/backoff-writers.json`（只有名单内 agent 能写） |
| 审计 | `<DSH_HOME>/state/company/backoff-audit.jsonl`（JSONL 追加） |
| 插件配置 | profile 的 `cordis.patch.yml`，覆盖行 id = `dsh-model-round-robin` |
| 幂等键 | `hash(sorted chain + policy version)` |
