# DSH Company · 一人公司

一个面向 DeepSeek Harness 的开源插件。用回调跟进项目中的每张卡，遇到限流、设备离线、验收缺件或交接不清时，显示原因、责任人和下一次复查条件。

**0.1.0-alpha.4** 新增[实时预算接入](docs/live-quotes.md)。调度前复查设备报价和共享额度，限流到期后等新读数。原单、回执和当前阶段订阅在同一事务保存。可选的会话观察器只跟踪已绑定的运行。插件默认提供只读看板和进程内服务。加载时不扫描本机项目，不启动派工，不外发消息，也不调用模型。

需要把工作交给已授权的原会话时，执行插件可以单独接入[接收端防重记录](docs/receiver.md)。它只核对投递、写入占用和停写，不授予执行权。

需要按项目复用岗位会话时，可选装 [DSH Company Roles](plugins/dsh-company-roles/README.md)。它在岗位空闲时给出一张优先候选，支持单卡退避和岗位会话跳转。

使用 [DSH Position](https://github.com/elfgzp/dsh-position) 和 [DSH Position Tasks](https://github.com/elfgzp/dsh-position-tasks) 时，原单宿主可提供可选的 `companyPositionFlow` 服务。工作台读取同步的 `snapshot()`，形如 `{schema:1, available:true, items:[{id,version,project,status,reviewRole,step,nextRole,deviceReady,seatVerified}]}`。按卡号、版本、项目和状态唯一匹配。跟进岗与待复核的下一岗分开显示，保留原卡的会话跳转。服务撤销、卡片冲突或已移交时沿用原视图。看板不发票、不审批，不会据此推进原单。

需要与已有 Codex 线程互通时，可单独安装 [DSH Company Channel](plugins/dsh-company-channel/README.md)。消息回执与执行回执分开记录。

## 快速验证

使用 Node.js 22.19 及以上的 22.x 版本，或 Node.js 24 及以上版本。事件和执行记录使用内置的 `node:sqlite`。

```sh
git clone https://github.com/elfgzp/dsh-company.git
cd dsh-company
node --test
node examples/callback.mjs
```

示例在内存数据库中重放一条重复事件，再提交恢复和结束两个新版本。预期输出 `hold → recheck → retire`。要查看一张原卡怎样派生当前阶段的订阅，可在仓库根目录用 Node.js 的 ESM 模式运行下面的示例。

```js
import { openCompany } from '@elfgzp/dsh-company/company'

const app = openCompany(':memory:', { id: 'demo', version: 1, projects: ['design'] }, {
  onChange({ subscriptions, decisions }) {
    console.log(subscriptions.length, decisions[0].action)
  }
})
try {
  app.receive({
    source: 'demo', eventId: 'first', version: 1,
    card: { id: 'proof', project: 'design', status: 'blocked', blockedBy: 'device',
      active: false, needsOwner: false, retryAt: null }
  })
} finally {
  await app.close()
}
```

输出 `1 recheck`，表示一张卡正在跟进，下一步要复核设备。示例只计算订阅和判断，没有配置交接权限或执行端。

## 在 DSH 里打开

在已配置 Web 应用的 DSH 测试环境中，可从插件管理页安装此仓库的 Git 地址。命令行安装本地副本时，在仓库目录执行下列命令。把 `trial` 换成目标测试配置。

```sh
dsh plugin --profile trial add "link:$PWD"
```

检查目标配置的 `dsh.profile.bundles` 包含 `@elfgzp/dsh-company`，使用 `dsh --profile trial --dump-config` 核对 `company-policies`。启动对应实例，从侧栏打开「一人公司」。首次打开没有卡片是正常的。机主授权的适配器通过 `companyPolicies.registerView(read)` 提供一份经过筛选的快照。同一时间只接入一个视图提供方。

| 页面 | 看什么 |
|---|---|
| 工作台 | 展开“岗位会话”，按项目和岗位筛选未结卡片。点卡片详情定位原会话。岗位等待审批时，点“查看岗位审批”回到 DSH 核对原请求。同岗多张卡共用一个岗位提醒，无需逐张审批。岗位忙碌不会增加执行中计数 |
| 收件箱 | 查看已标记为需要本人处理的事项。内部复核和技术咨询留在原卡 |
| 流程追踪 | 从原卡查父级、模板和最近的状态回执。拟跟进数与接入的流程摘要数分别显示 |
| 资源 | 查看设备负载、可用内存和磁盘，以及按实际额度池分组的窗口、预留、过期和退避 |

页面刷新只重新读取快照。视图提供方应只读，移除后刷新恢复为空。看板不会把拟跟进、投递受理或历史会话计为执行中。

### 打开关联会话

看板跟随 DSH 的深浅主题。按设备名搜索或从收件箱、回调记录打开详情。已有明确绑定的执行中任务提供「打开当前会话」，其他阶段提供「查看原会话」。从远端返回时保留筛选和详情。本机跳转后，在同一窗口五分钟内重新进入看板，若绑定仍一致，会恢复上次选中的卡和筛选条件。远端界面切离绑定的会话时返回原卡。

入口仅定位已有会话，不发消息、不恢复任务。DSH Web 首次载入远端工作区时可能预备一个空白会话。展示前会核对已选中的原会话。读取超时或临时故障时保留原快照并提示刷新。机主权限被拒绝时清除原快照。

视图适配器可使用 `registerView(read, resolveSession)`。给已验证的卡片提供 `sessionLink: {ref, label}`，其中 `ref` 是随机生成的 32 位小写十六进制临时引用，`label` 是可供机主查看的设备名。地址留在宿主内存。解析时重新核对原卡版本、唯一关联、实例和访问权限。失效或有歧义时返回 `null`，有效时返回 `{local, deviceId, instance, workspaceId, sessionId}`。本地目标须显式指定 `local: true`。远端依赖支持原生会话的 Hopper，设备实例须为 32 位小写十六进制。

页面离开 DSH 时只支持浏览快照。没有可信绑定时保留原有只读流程。单独的目录匹配、会话标题或运行信号都不能生成执行证据。

## 设备岗位技能

仓库带一份给设备岗位用的 Windows 自检技能：[`skills/windows-env-bootstrap`](skills/windows-env-bootstrap/)。
拿到一台新的 Windows 机器时，一条命令判断它能不能干活：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/Invoke-WindowsEnvAudit.ps1
```

脚本只读，输出「能用 / 坏了 / 需授权」能力矩阵，每项带原始错误证据，末尾给出
READY / DEGRADED / BLOCKED 结论。修复配方在
[`PLAYBOOK.md`](skills/windows-env-bootstrap/PLAYBOOK.md)，含每个坏点的最小修复命令、
授权级别、副作用、回滚方式，以及把包投喂到装不上的 Windows 机器的决策树。
技能只做检查与建议，不改机器。

## 按需接入

| 用途 | 接口和边界 |
|---|---|
| 观察卡片 | `openInbox` 保存事件，`openLoop` 按回调和最近复查时间重算。只使用这两个模块即可观察候选 |
| 推导项目流程 | `deriveProjects` 比对完整快照，给出项目和订阅变更。每张未暂停的原卡只跟进当前阶段，换版或转阶段时替换旧订阅 |
| 核对执行条件 | `assessCard`、`plan` 结合优先级、设备、会话和预算给出建议。共享额度池要一起检查所有窗口 |
| 处理阻塞和回复 | `planRecovery`、`classifyMessage`、`renderOwnerQuestion` 分别给出复核建议、消息分类和可供检查的问题文本。接入方负责身份、投递和去重 |
| 受控移交 | `openCompany` 组合订阅、调度和执行记录。只有接入方同时提供授权回调和执行端，才可能向指定会话移交。执行回执由 `openJournal` 记录 |
| 可选观测 | `observeFlows` 读取流程摘要，`inspectHopper` 查询已授权远端会话和队列状态。缺少接口时基础看板仍可独立使用 |

参见[接入和恢复约定](docs/architecture.md)及[测试记录](docs/validation.md)。本仓库采用 [MIT](LICENSE) 许可。

[个人岗位任务与现有流程](docs/position-tasks.md)说明可选筛选服务的接入范围。
