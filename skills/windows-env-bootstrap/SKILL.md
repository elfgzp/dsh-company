---
name: windows-env-bootstrap
description: 在 Windows 机器上做环境初始化体检并给出只读自检报告——判断这台机器能不能干活，产出「能用/坏了/需授权」能力矩阵、每项原始错误证据和最小修复建议，覆盖 PowerShell 5.1 编码坑、bash signal pipe 沙箱限制、git SSH 走 sh.exe 失败、HTTPS 被 schannel 的 SEC_E_NO_CREDENTIALS 切断、pnpm/python 占位符、PATH 缺工具、Get-CimInstance 拒绝访问、wmic 已废弃、独立 DSH_HOME 与 live profile 定位、DSH 版本与插件/退避 routes 比对、退避配置体检（routes 合法性、echo 误入、时区修复、依赖钉版、冷却字段）。Use when 接手一台新的或异常的 Windows 设备（设备岗位 / device-ops），需要判断环境是否可用、定位坏点、给出可授权执行的修复命令，或做多机环境横向比对，或排查「模型退避没生效」。
metadata:
  version: "1.0.0"
allowed-tools: Read,Bash
---

# Windows 环境初始化检查

给**设备岗位（device-ops）**用的 Windows 机器体检。一分钟回答两个问题：
**这台机器能不能干活？缺什么？下一步做什么？**

## 铁律

1. **只读**。自检脚本不改任何东西：不写配置、不装软件、不改 git 配置、不改 PATH、不删文件。
   所有修复动作**只作为命令建议给出**，由人确认后手工执行。
2. **先定位 live profile，再动手**。Windows 桌面端不一定用 `~/.dsh/profiles/desktop`：
   现场实测有独立 `DSH_HOME`（`C:\Users\<u>\AppData\Local\DSH-Hopper-<name>\home\profiles\<profile>`）。
   非活 profile 缺依赖文件是正常的，不是故障。
3. **Windows 上默认用 PowerShell**，不要指望 `bash -s`（沙箱会挡）。
4. **区分「机器坏了」和「会话被限制」**。`Win32 error 5` / `拒绝访问` / `schannel` 这类是环境限制，
   报告里必须标成受限并给出替代通道，不能写成机器故障。
5. **每个结论都要带原始错误片段**。没证据的不写。
6. **失败换方法最多试 2~3 次**，仍不通就记录「卡在哪一步 + 证据 + 已试过什么」，不要死磕、不要伪造结果。

## 快速开始

脚本文件是 **UTF-8 with BOM**，Windows PowerShell 5.1 可以直接 `-File` 执行（不需要先转码）。
一条命令跑完整检：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File Invoke-WindowsEnvAudit.ps1
```

输出就是报告本体：分节的能力矩阵，每行形如
`[BROKEN  坏了] 网络 | git HTTPS 拉取 (github) | 证据: schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS (0x8009030e) | 修法: PLAYBOOK B-4 …`，
末尾给出 `READY / DEGRADED / BLOCKED` 结论。

常用参数：

| 参数 | 用途 |
|---|---|
| `-Profile <dir>` | 指定要检查的 DSH profile 目录；不传时自动发现 `DSH_HOME` / live profile / 常见安装位置 |
| `-Fast` | 跳过全部网络探测，只查本机工具链 / 权限 / DSH 本体（网络不通时先跑这个） |
| `-Json` | 报告末尾附一段 JSON，便于跨机聚合比对 |

## 检查清单

脚本分四节。人工复核时按同样的顺序走。

### A 工具链

PowerShell 版本与版次 / PowerShell 7 / git 与 Git 自带 ssh / node / pnpm 与 corepack /
python 与 python3 占位符识别 / bash 可用性 / WSL bash 占位符识别 / gh / 控制台编码。

### B 网络与凭据（真实探测，带超时）

- `git ls-remote` 走 SSH（子进程 `GIT_SSH_COMMAND` 指向 Git 自带 ssh，**不写全局配置**）
- `git ls-remote` 走 HTTPS
- `curl.exe -V` 的 SSL 后端（schannel 还是 OpenSSL）
- `curl.exe` 到 `api.github.com`
- `Invoke-WebRequest` 到 `api.github.com`
- `gh api rate_limit`（验证 Go TLS 通道是否可用）
- TCP 443 连通性：`git.woa.com` / `registry.npmjs.org` / `api.github.com`
- `npm config get registry`

### C 权限与沙箱

`Get-CimInstance Win32_Process` / `wmic process` / `Get-Process` / 端口查询 / 用户目录 ACL / `DSH_HOME` 环境变量。

### D DSH 本体

DSH 安装目录与版本 / live profile 线索 / 每个 profile 的依赖三件套
（`package.json`、`pnpm-lock.yaml`、`node_modules/.modules.yaml`）/ `cordis.patch.yml` 覆盖行 /
`dsh-model-round-robin` 插件版本与时区修复标记 / 退避 `routes` 是否非空 / 插件依赖形态
（`github:owner/repo#commit` 还是 `file:` tgz）。

### E 退避配置体检

**退避没生效**时按这个顺序查，别跳步。E-1 是所有退避故障的主因。

| # | 检查项 | BROKEN 的含义 |
|---|---|---|
| E-1 | `routes 非空` | `routes=[]` → 插件对每个请求直接放行，等于没装退避 |
| E-2 | `route id 在白名单` | 执行器**不校验 id**，写错会被照单全收然后静默路由到空处 |
| E-3 | `echo 未误入` | 违反用户禁用令（即使 x0.00 内部免费） |
| E-4 | 顾问/工具/图像模型未入池 | astra 是顾问专用禁止自动切换；`auto`/`codewise-*`/图像音频不是固定候选 |
| E-5 | 时区修复文件 | 缺 `lib\reset-time.js` 或 `ZONE_AFTER_STAMP` 命中 0 → 429 冷却按本机时区算，偏差可达 16h |
| E-6 | 依赖钉到具体 sha | 没有 40 位 sha → 下次 `pnpm install` 把修复覆盖回旧版 |
| E-7 | 冷却字段可解析 | `cooldownUntil` / `code` 不可解析 → 冷却记账失效，运行时选不出下一个 |

模型 id 白名单来自 `skills/model-backoff-cost/references/allowlist.json`
（2027-01-02 性价比池实算：42 条自动池；`echo` 在排除清单里，astra 在顾问池里）。

## 已知错误指纹（一眼认出同款故障）

| 原始错误特征 | 结论 | 修法 |
|---|---|---|
| `fatal error - couldn't create signal pipe, Win32 error 5`（`bash.exe -s` 或 `sh.exe`） | 会话沙箱限制，不是缺 bash | 用 PowerShell；git SSH 用 `GIT_SSH_COMMAND` 指向 `usr\bin\ssh.exe` |
| `C:\WINDOWS\system32\bash.exe` exit=1 无输出 | WSL 启动器占位 | 忽略，别当 bash 用 |
| `schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS (0x8009030e)` | 证书存储拿不到凭据，HTTPS 被切断 | 走 `gh` / 内网镜像 / OpenSSL 版 curl |
| `基础连接已经关闭: 接收时发生错误`（Invoke-WebRequest） | 5.1 的 .NET TLS 被切断 | 用 pwsh 7 或 curl/gh 通道 |
| `Connection closed by ... port 22` | 22 端口出网被拒 | 换内网 git 镜像或 HTTPS |
| `Permission denied (publickey)` | 这台机器没有可用 SSH key | 换 HTTPS + 凭据助手或内网镜像 |
| `ParserError : Unexpected token '宸查儴缃?'` | 5.1 按 GBK 读 UTF-8 脚本 | pwsh 7，或存成 UTF-8 with BOM |
| `python --version` 退出码 9009 / 路径在 `WindowsApps` | 应用商店占位执行别名 | 装真 Python 并清掉别名 |
| `pnpm 不在 PATH` 但 `corepack` 可用 | 依赖装在 corepack 里 | `corepack enable`（需授权）或直接 `corepack pnpm` |
| `Get-CimInstance Win32_Process` → `拒绝访问` | 会话权限受限 | 改 `Get-Process` / `NtQueryInformationProcess` |
| `wmic` → `Alias not found` | wmic 已废弃 | 改 `Get-Process` |
| `routes: []`（退避覆盖行） | 退避等于没装 | 按性价比候选池下发有序 routes，字段写全 |
| `不在白名单: hy4`（退避 route id） | 执行器不校验 id，静默路由到空处 | 改成 `hy4std`（内网真实 id） |
| `ZONE_AFTER_STAMP 命中 0 次` | 429 冷却按本机时区算 | 依赖钉到带时区修复的 commit |
| `依赖没有 40 位 sha` | 下次 install 覆盖回旧版 | 钉到 40 位 commit sha |
| `model-round-robin-state.json` 从没出现 | 退避从未记录冷却 → 多半没生效 | 先修 `routes` |
| `cordis.patch.yml` 重复 id | 整条覆盖记录被丢弃，且 `--dump-config` 仍 exit 0 | 去重，回读 `--dump-config` 校验 |
| `找不到 live profile` | 独立 DSH_HOME 没被扫到 | 按 D-2 顺序定位 |
| 5.1 直接 `-File` 跑 UTF-8 无 BOM 脚本报 `ParserError` 且中文乱码 | 5.1 按 GBK 解码 | 本 skill 的脚本已带 UTF-8 BOM；自带脚本请存成 UTF-8 with BOM，或用 pwsh 7 |

## 产出报告

脚本的输出已经是报告。人工补三样：

1. **结论**：`READY`（可干活）/ `DEGRADED`（主体可用，有受限项）/ `BLOCKED`（有硬伤，先修再派活）。
2. **缺什么**：列出 BROKEN 与 AUTH 项，一行一项，带证据片段。
3. **下一步**：按 PLAYBOOK 编号给出命令，并标明「免授权 / 需授权 / 需机主」。

写报告时不要把「会话沙箱限制」写成「机器故障」，也不要把「机器缺工具」写成「临时故障」。

## 修复配方

见 [PLAYBOOK.md](PLAYBOOK.md)：每个坏点的最小修复命令、授权级别、副作用、回滚方式，
以及「怎么把一个 GitHub 上的包弄到装不上的 Windows 机器」的投喂决策树
（`gh` → 内网 git 镜像 → curl(OpenSSL) → base64 内联）。

## 多机横向比对

每台机器跑一次，抽出这几行做比对，结论要落到「哪些机还没拿到修复」：

- DSH 版本（现场见过 `0.10.0-rc.3.intranet.2` 与 `.intranet.3` 不一致）
- `dsh-model-round-robin` 版本与时区修复标记
- 退避 `routes` 是否非空
- 退避 route id 是否在白名单内、有无 `echo` 误入
- 退避依赖是否钉到 40 位 sha
- `cordis.patch.yml` 有无重复 id
- 插件依赖形态（`github:` 源码依赖还是 `file:` tgz）

## 设备岗位怎么接入

1. 把 `skills/windows-env-bootstrap/` 整目录放进 DSH 的 skill 根目录（默认根目录由
   `dsh-skill-filesystem` 的 `includeDefaultRoots` 管理），或直接放进
   `<DSH_HOME>/profiles/<profile>/skills/windows-env-bootstrap/`。
2. 岗位会话里按「何时使用」触发：拿到一台新 Windows 机器、或某台机器开始异常时先跑一次自检。
3. 自检结论进岗位记录；BROKEN 项按 PLAYBOOK 修，修复动作需要机主授权。
4. 修完再跑一次自检，同一项从 BROKEN 变成 OK 才算闭环。
