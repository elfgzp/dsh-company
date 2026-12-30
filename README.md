# DSH Company · 一人公司

一个面向 DeepSeek Harness 的开源插件。用回调跟进项目中的每张卡，遇到限流、设备离线、验收缺件或交接不清时，显示原因、责任人和下一次复查条件。

**0.1.0-alpha.1** 提供只读看板、状态判断、候选选择、持久化事件收件箱、执行回执和到期复核。默认没有数据源、外发、自动派工或模型调用。加载插件不会扫描本机项目。数据由机主安装并授权的适配器提供。

## 快速验证

使用 Node.js 22.19 或 24 及以上的兼容版本。事件和执行记录使用内置的 `node:sqlite`。

```sh
git clone https://github.com/elfgzp/dsh-company.git
cd dsh-company
node --test
node examples/callback.mjs
```

示例使用内存数据库。先报告预算不足，再提交恢复后的新版本，输出每次判断。相同事件重复到达只处理一次。

在已配置 Web 应用的 DSH 测试环境中，可从插件管理页安装此仓库的 Git 地址。命令行安装本地副本时，在仓库目录执行下列命令。把 `trial` 换成目标测试配置。

```sh
dsh plugin --profile trial add "link:$PWD"
```

检查目标配置的 `dsh.profile.bundles` 包含 `@elfgzp/dsh-company`，使用 `dsh --profile trial --dump-config` 核对 `company-policies`。启动对应实例，从侧栏打开「一人公司」。首次打开没有卡片是正常的。只加载一个已检查的视图适配器。移除适配器后页面恢复为空，刷新可以重新取数。

## 四个视图

| 页面 | 看什么 |
|---|---|
| 工作台 | 按项目、状态和关键词筛选，点卡片查看责任岗、执行证据、恢复条件和复查时间 |
| 收件箱 | 只显示已确认需要本人处理的事项。普通阻塞留在内部跟进 |
| 流程追踪 | 从原卡查父级、模板和最近的状态回执 |
| 资源 | 按设备看负载和容量，按额度池及窗口区分剩余、预留、过期与退避 |

## 模块边界

| 模块 | 能力 |
|---|---|
| `events`、`loop` | 每个来源和事件一次收件。按卡片版本更新。保留一个最近期限，恢复后从本地记录重算 |
| `workflow`、`planner` | 七种阶段、跨项目排序、跳过缺条件项，给出一项候选和每张卡的理由 |
| `budget`、`devices` | 多窗口、预留、冷却时间、设备能力、内存、磁盘、处理器和并发 |
| `control`、`runtime` | 绑定操作、执行、设备和会话。检查序号、旧写者停写及结果核清 |
| `flowboard`、`hopper` | 显式接入流程摘要和远端会话查忙。缺少接口或证据时不推断执行成功 |
| `host`、`board` | DSH 服务、仅机主可读的页面及隔离渲染 |

[设置同步](https://github.com/elfgzp/dsh-settings-sync)、[跨设备会话](https://github.com/elfgzp/dsh-session-hopper)、[流程管理](https://github.com/elfgzp/dsh-flowboard)和[模型切换](https://github.com/elfgzp/dsh-model-round-robin)各自独立维护。基础看板可以独立运行。适配器能力需要逐项确认。

参见[接入和恢复约定](docs/architecture.md)及[测试记录](docs/validation.md)。本仓库采用 [MIT](LICENSE) 许可。
