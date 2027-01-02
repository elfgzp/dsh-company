# 故障排查

> 每条都给**原始证据片段**。没证据的不写。修复动作只作为建议给出，由有授权的人执行。

## 历史根因 1：退避没生效 —— `routes` 为空，插件静默放行

**症状**：模型被限流后没有自动切下一个；`~/.dsh/model-round-robin-state.json`
**根本不存在**（或从来没有记录过任何冷却）。

**根因**（三个叠加，2027-01-02 实测）：

1. **`routes` 为空（主因）**。各机 profile 的 `dsh-model-round-robin` 覆盖行里写着 `routes: []`。
   插件在列表为空时对每个请求**直接放行**：
   ```
   index.js:705   if (routes.length === 0) return next()
   ```
   → 退避整段被绕过，请求照常打到同一个模型。
   **证据**：Mac3 上 `~/.dsh/model-round-robin-state.json` 直到 2026-01-02 10:56 才首次出现
   ——此前从未记录过任何冷却。
2. **插件未安装**。W02 / PC1 / DevCloud(desktop) 的 profile 里根本没装这个插件。
3. **时区缺陷**（见下条）。

**判定**：`routes: []` → 退避等于没装。**先看 routes 非空，再看别的**。

**只改配置不够**：`applyPatches` 对 config 是**整体替换、不深合并** →
四个字段必须写全（`enabled` / `routes` / `defaultCooldownMs` / `includeSubagents`），
且 `id` 必须正好是 `dsh-model-round-robin`、全文件内**唯一**。
**重复 id 会让整条记录被丢弃、设置页不渲染，而 `--dump-config` 仍 exit 0**。

**注意**：执行器每次请求都从插件配置**重读** `routes`，配置为空时直接放行、
根本不进退避。所以只调运行态 `setRoutes` 不能让退避生效——**必须先写插件配置**。

## 历史根因 2：时区没按 `UTC+8` 解析，冷却时长算错

**症状**：冷却到期时间偏差数小时；UTC 机器偏差 +8h、`America/Los_Angeles` 偏差 +16h。

**根因**：429 文案自带时区标记——
```
网关返回：您的使用量已超出频率限制，将在 2027-01-02 19:20:25 UTC+8 重置，…
```
原实现用正则取出时间后按**本机时区**构造时刻，冷却时长随机器时区漂移。
网关同时给了结构化 `resetAt`（epoch 秒），插件**没用**。

**判定**：`node_modules/dsh-model-round-robin/lib/reset-time.js` 里
`grep -c ZONE_AFTER_STAMP` 命中数为 0 → 时区修复不在包内。

**修复**：基础设施层 `lib/reset-time.js` 识别并尊重紧跟时间戳的时区标记
（`UTC+8` / `UTC` / `UTC-05:30` / `GMT+0800`）。带标记 → 按标记解读，与机器时区无关；
无标记 → 保持原本机时区行为。标记必须紧跟（仅允许空格/制表符）且不能是更长单词前缀，
避免把「16:30 UTCX」「16:30 之后 UTC 另行通知」误读。

**验证**：三时区冷却解析偏差 **0h**（`parseResetAt` 纯函数，epoch `1798888825000`）。

## 根因 3：模型 id 写错 → 静默路由到空处

**症状**：配了退避但从不多模型切换；日志里没有对应模型的请求。

**根因**：执行器**不校验** id。`normalizeRoutes` 会照单全收 `hy4`，然后静默路由到空处。
`hy4` / `hy4-flash` 属于 `llm-pi-ai` 段的另一个 provider，在 `tencent-intranet` 下不存在；
真实 id 是 **`hy4std`**。

**判定**：`routes` 里的 model id 必须能在内网在线目录里查到。

## 根因 4：依赖没钉到具体 sha → 修复被覆盖回旧版

**症状**：时区修复明明配过，某次 `pnpm install` 后又失效。

**根因**：依赖写成 `github:elfgzp/dsh-model-round-robin`（无 `#commit`）或钉在分支上，
`pnpm install` 会拉回当时的 head，把修复覆盖掉。

**判定**：profile `package.json` 里
`dsh-model-round-robin` 的值必须是 `github:<owner>/<repo>#<40 位 sha>`。

**已验证的钉版**：`c0e5a2d920e74f6c99ba774c6787d40cf4a839b2`
（`lib/reset-time.js` sha256 = `9e9da7b755b269c7ee3504acf1b0715646f9e5ae02b19402424b4f70b1a7abc0`，
`ZONE_AFTER_STAMP` 命中 2）。

## 根因 5：`cordis.patch.yml` 重复 id → 整条覆盖记录被丢弃

**症状**：`--dump-config` exit 0、设置页里插件**不渲染**。

**根因**：插件包自带的 `cordis.patch.yml` 已经 `insert` 了这一行，profile 又 `insert` 一次
→ entry id 重复 → `entries()` 里 `counts.get(id)===1` 过滤失败 → 整条记录被丢弃。

**判定**：数 `- id: dsh-model-round-robin` 出现的次数，必须恰好 1。

## 根因 6：429 分不清形态 → 该降级时在空转

**症状**：额度池已耗尽，插件不停换模型重试，每次都 429。

**根因**：把**池级**额度耗尽当成**模型级**限流。积分额度是企业级、跨模型共享 →
切模型**无效**。

**判定**：429 **无** `resetAt`/重置时间，或文案明确说积分不足 → 额度耗尽 →
标 `quota_exhausted` + 长冷却（默认 30min）+ **降级**，不互退。

**互退的前提是限流域独立**：429 带 `resetAt` → 模型级限流 → 冷却到期即可切下一个。
实测 `hy4std` 与 `hy4.1-flash` 限流域独立。

## 根因 7：额度不可算 → 该降级时在付费空转

**症状**：预算部拿不到积分余额，仍然照常按高价模型池跑。

**判定**：余额接口不可得 / 返回不可解释 / 评分快照不可读 → 触发**降级模式**：
池收缩到仅两个 x0.00 内部模型、R 全局 ×0.70、**不自愈下发**、只出只读建议 +
房间通报「额度不可算已降级」。

**降级不付费空转**：内部池全冷却 → **明确报「无可用模型」并落审计**，
不盲转付费模型、不反复刷请求、不假装还在工作。

## 排查顺序（照这个走，别跳步）

1. `routes` 非空？ → 空就是主因，先修这个。
2. 覆盖行 id 唯一？四个字段写全？ → 重复 id 会让整条被丢弃。
3. route id 在 `tencent-intranet` 目录里真实存在？ → 写错会静默路由到空处。
4. `echo` / `auto` / `codewise-*` / 图像 / astra 混进来了？ → 违反排除清单。
5. 依赖钉到 40 位 sha？ → 没钉会被 `pnpm install` 覆盖。
6. `lib/reset-time.js` 在不在、`ZONE_AFTER_STAMP` 命中吗？ → 不在就冷却算错。
7. 冷却字段能解析吗（`cooldownUntil` / `code` / `model` / `provider`）？ → 不能解析则冷却记账失效。
8. 429 形态分清了吗？带 `resetAt` = 模型级可互退；不带 = 池级要降级。

## 只读体检

```bash
node scripts/audit-backoff-config.mjs --profile ~/.dsh/profiles/desktop
```

退出码 `0` 全过、`1` 有 BLOCKED、`2` 用法错误。报告每行带原始证据。
