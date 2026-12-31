# DSH Company Roles

每个项目的岗位复用一个 DSH 会话。岗位会话负责核对候选工作。执行端仍要独立核对原单、许可、预算、设备、同一工作区和正在写入的会话。插件不发提示词、不替换默认模型、不把会话空闲算成正在工作。

## 安装与登记

这是一个可选的独立 DSH 包。先用 Node 24 在本目录运行 `node --test`。将 package.json、cordis.patch.yml、index.js、desk.js、slots.js 连同各自摘要交给已验证的宿主安装程序。宿主需要提供 companyResources v1、agents、sessionController、workspaceRegistry 和 permissionPresets。仅安装通用看板不会创建会话。

在私有 DSH 状态目录下预建 `state/company-roles`，仅机主可读写。将命名为 roster.json 的登记文件保存在该目录。目录权限 0700、文件权限 0600。实际编号、路径和会话内容不得提交仓库。下例仅说明结构。

```json
{
  "schema": 1,
  "release": "replace-with-reviewed-release-digest",
  "deviceId": "demo-host",
  "bindings": [
    {"project":"Demo","role":"Coordinator","workspaceId":"dedicated-review","allowCreate":true},
    {"project":"Demo","role":"Reviewer","workspaceId":"existing-review","sessionId":"approved-session"}
  ]
}
```

- 首选已登记、未归档的只读会话。不要把个人聊天作为岗位会话。使用独立工作区并以项目和岗位命名。部分宿主将首轮前的空白会话显示为“新会话”，可从卡片的岗位入口定位。
- 只有配置了 allowCreate、收到对应岗位的待核事项、设备允许创建且没有历史绑定时才尝试创建。先持久化唯一编号，回包不明时保留编号待核。每个设备、项目、岗位、工作区的组合只登记一次。切换工作区前必须核实原岗位退出。请保留 slots.sqlite 和 slots.pin。
- 运行、排队、等待输入、绑定冲突、离线或权限变化均不产生可用候选。已有的冷会话不会被强行激活。轮次变化、岗位登记和资源变化唤醒重新核对。每 30 秒补查本机状态，无模型调用。停用先撤回名册并核实在途，再卸载，保留原会话和登记记录。

## 新建会话的权限

未配置的岗位保持只读。机主可在现有 `company-roles` 插件配置中按项目和岗位指定创建策略。下例中的协调岗沿用 DSH 为新会话设置的默认权限，复核岗固定只读。

```yaml
- insert:
    - id: company-roles
      name: '@elfgzp/dsh-company-roles'
      config:
        permissionPolicy:
          - project: Demo
            role: Coordinator
            mode: inherit
          - project: Demo
            role: Reviewer
            mode: read-only
```

每对项目和岗位只能配置一次。配置只接受 `inherit` 和 `read-only`，最多 128 项。机主应先核对宿主默认预设的沙箱与审批范围。任务和名册不能指定权限。选择继承时，插件让 DSH 在新建时应用默认值，不调用权限写入接口。创建期间权限变化、出现排队或审批、无法核对宿主默认值时暂停登记，保留已分配的编号待核实。

更改创建策略或宿主默认值不会改写原有会话。需要调整已有会话时，请机主先暂停该岗接单，核实原会话、工作区、待结算记录，确认没有在途、排队、待审批和未撤销的执行许可。再在该会话的 DSH 权限选择器里明确选择目标预设。宿主启用命令时，也可用 `/permission` 查看当前预设和选项，用 `/permission read-only` 切回只读。修改后重新查询并核对，确认符合该岗用途再恢复接单。

在已连接的宿主中调用 `ctx.companyRoles.permission('Demo', 'Coordinator')`，例如返回 `{mode:'inherit',preset:'workspace-write',sandbox:'workspace-write',approval:'ask'}`。`mode` 仅表示下次新建的策略，其余三项来自当前登记会话。离线、归属不唯一、预设无法解析或尚未完成登记时返回 `null`。查询不会激活会话。DSH 0.4.0-rc.2 在 `agent/created` 时固定 `permissionPresets.defaultPreset`，插件用 `current(session)` 和 `resolve(preset)` 回读实际预设和配置。

选择 `inherit` 后，原有和新建的岗位会话都保留机主选定的实际权限。用 `await ctx.companyRoles.probe('Demo', 'Coordinator')` 查询宿主状态。可写会话也能返回 `idle`、`busy` 或 `approval`。权限在检查中发生变化或无法核实时返回 `uncertain`，稍后重查。未配置继承的岗位仍按固定只读策略核验。

只有实际预设和沙箱均为 `read-only` 时，才可通过只读候选和成员席位检查。宿主空闲但权限不匹配时，岗位工作队列的 `snapshot()` 返回 `{state:'permission',hostState:'idle',readOnly:false,head:null}` 及岗位和数量。此时 `candidates()` 不提供该岗，`offer()` 和 `memberSeat()` 返回 `null`，旧候选也无法通过实时复核。更改权限不会签发任务，也不会自动处理审批。

## 自动登记专用工作区

首次安装也可以只放 `enroll.json`，私有目录和文件分别使用 0700、0600 权限。已有人工名册优先。示例中的摘要要换成宿主核验通过的完整发布摘要。

```json
{
  "schema": 1,
  "release": "replace-with-reviewed-release-digest",
  "deviceId": "demo-host",
  "positions": [{"project":"Demo","role":"Coordinator"}]
}
```

宿主确认设备可以创建后，插件为每个已授权的项目与岗位登记一个专用空工作区。核对登记结果后才原子生成名册。空间已存在但找不到匹配凭据、创建结果不明或目录被改动时停下复核，保留现场。只有出现待核事项才建立会话。撤回自动登记可移走授权文件。恢复时放回原始字节并保留名册、工作区及登记凭据，版本变化后须重新核实原绑定。全程不提交消息、启动模型或领取业务写权限。

## 接口

宿主提供 `companyResources.demand()`、`onUpdate(fn)` 及 `roleDevice()`。第一项返回 release 和 rows。每行有 id、project、version、status、priority 和 reviewRole。主机负责按职责确定跟进岗位，保留原有执行岗位。最后一项返回已核验的 release、deviceId 和 canCreate，失效时返回空值。

订阅 `companyRoles.onUpdate(fn)` 后重新读取 `candidates()`。每个空闲岗位只给本轮尚未核对、已到期的最高优先级卡，附同一设备、工作区与会话。用 `await offer(item)` 再核对。无法判定时，`defer(candidate, retryAt)` 接受从当前时间起 1 秒到 5 分钟的绝对毫秒时间，当前岗位可以先看下一单。默认到期即恢复原优先级。父流程可用 `defer(candidate, retryAt, true)` 启用轮换。轮换时短退避到期后，同一轮中尚未核对的卡仍然优先，避免队首反复抢占。新版本立即按优先级加入。临时退避仅在进程存活期间有效，持久限流与在途记录仍由执行端负责。没有计时需求时不维护逐单定时器。

`snapshot()` 给看板提供岗位、状态、队首和数量。`await verify(candidate)` 在跳转前只核对已绑定会话。岗位会话和原工单的执行会话分开，后者优先显示。只有实际执行回执可以改变运行状态。

`await companyRoles.memberSeat(project, role)` 供成员流转查询已登记且空闲的只读岗位。仅在工作区和会话归属唯一、登记与发布核对一致、没有常规候选占用时返回 `{project,role,deviceId,workspaceId,sessionId}`，其余情况返回 `null`。查询不登记、不创建或唤醒会话，不发送提示词。结果只代表本次核验，不能锁定席位、签发授权或替代原单回执。

### 为待办准备空白成员会话

仅受信任的宿主事件处理器可调用 `await companyRoles.ensureMemberSeat({id,version,project,role,deviceId,release},{signal,current})`。先用 `memberSeat` 核对现有会话。页面读取、会话导航和回执查询保持被动。

- 原单须在同版待办中，有跟进岗、明确的 `needsOwner: false` 且尚无执行岗或执行会话。当前成员岗位不能有竞争中的跟进、执行或审批。设备须明确允许创建，沿用旧发布登记时不能新增。
- 本机名册须有唯一且专属的项目岗位工作区，明确 `allowCreate: true` 且未指定 `sessionId`。仅有岗位定义不能创建。不会领用已有未登记会话，也不会另建工作区。
- `signal` 为 AbortSignal。`current()` 必须同步复核宿主服务、原单、规则、当前动作和独立建席许可并严格返回 true。授权撤回或上下文更换时取消信号。中断可能留下未完成的保留编号，核清前不重建。
- 在本次新建的槽位完成登记后，服务会调用 `current({workspaceId,sessionId})`。此时本机导航可能已经显示该席位。调用方必须继续核验全部条件，仅允许本次登记的工作区和会话，拒绝换绑。已有槽位和未完成的预占均不会提供这个参数。该参数不表示签收或执行许可。
- 只返回与 `memberSeat` 同格式的已核实只读空闲席位。其余情况返回 `null`，包括继承了可写权限的会话。创建后从登记重读，不用返回值推断是否需要重建。该接口不发提示、不签收、不触发业务执行。

## 在原会话处理审批

工作台显示“岗位会话待审批”时，点岗位组或卡片详情中的“查看岗位审批”。在 DSH 原会话底部核对请求和影响，再决定如何处理。同一岗位只提醒一次，无需逐张审批。看板只负责定位，不能批准操作、重发提示或激活离线会话。入口失效时请刷新快照。

- 已登记会话需要宿主返回 `active: true` 和含 `approval` 的 `pendingInput`。普通运行、排队和提问只显示忙碌。跟进状态为 `approval` 时，`head` 为空，该岗不产生开工候选。
- 宿主用 `approvals()` 读取每岗一条的 `{release,project,role,deviceId,workspaceId,sessionId,cursor}`。只给看板显示岗位名称和短期引用。点击时调用 `await verifyApproval(pick)` 重新核对原绑定、最新游标及待处理状态。不要用 `verify()` 或工作签收入口处理审批。
- `approval/asked` 和 `approval/decided` 触发合并复查，延迟 120 毫秒让宿主登记请求。网关单独撤销请求时可能没有回合事件。只要还有待审批岗位，插件就用一个共享计时器，每隔 2 秒只复查这些会话，全部解除后停止。检查不调用模型。审批结束后，工具仍在运行或有排队输入时继续让位。`turn/end` 触发岗位复核，另有 30 秒定期复查。审批结果不授予工单执行权限。

## 从跟进到签收

欠缺执行岗位时，原跟进会话继续补查。宿主可以用 `companyRoles.registered(target)` 核实升级前已登记的设备、项目、岗位、工作区和会话是否唯一匹配。核对不会唤醒会话，也不代表空闲。核实失败时请移交方重选，保留跟进岗位。

已通过移交检查的队列可用 `nominations()` 读取不含会话地址的候选清单。宿主可以把已有执行会话对应的岗位作为当前 `reviewRole`，另传大于原版的整数 `handoffVersion`。原卡版本和原执行人保持不变。相同优先级先核对已移交事项，旧的让位计时不会阻止新版签收。相同版本重发不重置让位。许可撤回、过期或证据变化后，重新读取清单，撤下失效候选。

批量核对时，`refresh({individual:true})` 与 `offer(candidate,{individual:true})` 只复用仍与原单和登记一致的候选索引。随后必须逐岗调用 `verify(candidate)` 复查实时状态。已有会话最多同时检查四个，登记与创建保持串行。执行端还要独立重查许可、预算、负载、在途任务与工作区，收到真实开工证据后才能显示执行中。

## 更新后找回岗位

升级时由宿主提供旧版本、原名册和原槽库的 SHA-256，分别写入 `roleDevice().carry` 下的 `release`、`roster`、`slots`。设置 `canCreate: false`。三项均来自升级前独立复核的原始文件。新版本仍需自己的验收回执。只有自动登记且全部写入完成的原绑定才可沿用。

宿主重启后，插件通过 `sessionQuery` 检查未载入的会话。仅当工作区唯一、会话未归档、日志只有初始只读设置和岗位标题、没有待处理输入时，才按原编号请求 `sessionController.resolveAgent`。同一实例对每个编号至多请求一次。随后重查实际收件箱、控制器和权限。任何有对话记录的冷会话都留给原持有人恢复。不会按标题猜测归属、补建岗位、恢复队列或发送提示词。
