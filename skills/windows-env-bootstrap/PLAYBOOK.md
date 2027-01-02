# Windows 环境修复配方（PLAYBOOK）

配套 `SKILL.md` 与 `scripts/Invoke-WindowsEnvAudit.ps1`。脚本只读，本文件给的是**建议命令**，
每条都要人确认后手工执行。执行前先确认目标机器与当前任务匹配（同名工具在不同机器上位置不同）。

**授权约定**

| 标记 | 含义 |
|---|---|
| 免授权 | 只读操作，或只影响当前 shell 的临时环境变量 |
| 需授权 | 会写机器状态（装软件、写 PATH、写 shim、改 git 配置、删文件） |
| 需机主 | 涉及账号凭据、订阅额度、付费、内网权限、证书 |

任何「需授权」「需机主」的动作都不要由 agent 自动执行。先把命令给机主，等明确同意。

---

## A 工具链

### A-1 控制台不是 UTF-8（`console_out=GB2312` 之类）

- 症状：PowerShell 5.1 跑 UTF-8 中文脚本报 `ParserError : Unexpected token '宸查儴缃?'`（按 GBK 解 UTF-8）。
- 最小修复（免授权，改本次会话）：`chcp 65001` + `[Console]::OutputEncoding=[Text.Encoding]::UTF8`。
- 最小修复（免授权，改文件）：把 `.ps1` 另存为 **UTF-8 with BOM**，5.1 会按 BOM 正确识别。
- 根治（需授权）：装 PowerShell 7，用 `pwsh` 跑（见 A-2）。
- 回滚：无副作用或删掉临时文件即可。

### A-2 缺 PowerShell 7

- 症状：`C:\Program Files\PowerShell\7\pwsh.exe` 不存在，PATH 里也没有 `pwsh`。
- 最小修复（需授权）：`winget install --id Microsoft.PowerShell --source winget`
- 内网替代（需授权）：从内网镜像取 `PowerShell-7.x.x-win-x64.msi`，静默安装
  `msiexec /i PowerShell-7.4.6-win-x64.msi /qn`。
- 副作用：新增 ~200MB 程序；不影响 5.1。
- 回滚：`winget uninstall Microsoft.PowerShell` 或控制面板卸载。

### A-3 缺 git

- 症状：`git 不在 PATH`。
- 最小修复（需授权）：装 Git for Windows（内网镜像的安装包优先），安装时勾选
  `Add to PATH`；装完确认 `C:\Program Files\Git\cmd` 与 `C:\Program Files\Git\usr\bin` 都在 PATH。
- 回滚：卸载 Git for Windows。

### A-4 缺 Git 自带 ssh

- 症状：`<gitdir>\usr\bin\ssh.exe` 不存在。
- 影响：git 走 SSH 时会退回到 `sh.exe` 通道，在被沙箱限制的会话里必失败。
- 最小修复（需授权）：重装 Git for Windows（默认带 `usr\bin\ssh.exe`）。
- 替代（免授权）：改用 HTTPS + 凭据助手，或改用内网 git 镜像（见 B-4 / B-3）。

### A-5 缺 node

- 症状：`node 不在 PATH`。DSH 与所有插件都用 node，缺它整套跑不起来。
- 最小修复（需授权）：装 Node 22.19+ 或 24+（内网镜像的 zip 版可免安装：解压后加进 PATH）。
- 副作用：新增 PATH 项；如与旧 node 共存，先确认 `node --version` 命中的是新版本。
- 回滚：移除 PATH 项并删解压目录。

### A-6 缺 pnpm（但有 corepack）

- 症状：`pnpm 不在 PATH`，`corepack --version` 正常。
- 最小修复（需授权，会写 shim 并改 PATH）：`corepack enable`
- 免改动的替代：直接用 `corepack pnpm <cmd>`（不写 shim）。
- 注意：本 skill 的自检脚本**不会**执行 `corepack pnpm --version`，因为它可能触发下载并写 corepack 缓存。
- 回滚：`corepack disable`。

### A-7 python 是 WindowsApps 占位

- 症状：`python --version` 退出码非 0，路径在 `C:\Users\<u>\AppData\Local\Microsoft\WindowsApps\`。
- 说明：那是应用商店的**执行别名**，装了 Store 版也可能是占位，等于没有真 Python。
- 最小修复（需授权）：装真 Python（内网镜像的 exe 优先），安装时勾选 `Add python.exe to PATH`；
  装完删掉 WindowsApps 里残留的 `python.exe`/`python3.exe` 别名，否则 PATH 命中顺序仍是占位。
- 回滚：卸载 Python，恢复别名。

### A-8 bash 不可用

- 症状 1：`C:\Program Files\Git\bin\bash.exe -s` → `fatal error - couldn't create signal pipe, Win32 error 5`。
  这是**会话沙箱限制**，不是缺 bash。
- 症状 2：`C:\WINDOWS\system32\bash.exe` 退出码 1 且无输出 —— 它是 WSL 启动器占位（没装发行版）。
- 结论：**Windows 上默认用 PowerShell**。不要把 `bash -s` 当成投递脚本的通道。
- 最小修复（需授权）：确实需要 bash 时，随 Git for Windows 安装，或 `wsl --install` 装发行版。

---

## B 网络与凭据

### B-1 缺 GitHub CLI

- 最小修复（需授权 + 需机主）：`winget install --id GitHub.cli`，然后 `gh auth login`（会在这台机器留凭据）。
- 为什么优先：`gh` 走 Go 的 TLS 栈，**不受 schannel 切断影响**，是这台机器上最可靠的取包通道。

### B-2 git SSH 报 `sh.exe: *** fatal error - couldn't create signal pipe, Win32 error 5`

- 根因：git 通过 `sh.exe` 起 ssh，会话沙箱拦了信号管道。
- 最小修复（免授权，只影响本次命令）：
  ```
  $env:GIT_SSH_COMMAND = '"C:\Program Files\Git\usr\bin\ssh.exe" -o StrictHostKeyChecking=accept-new'
  git ls-remote --heads git@github.com:owner/repo.git
  ```
- 若仍然失败，看错误是 `port 22` 还是 `Permission denied`，转 B-3。

### B-3 git SSH 报 `port 22` / `Connection closed` / `Connection refused`

- 根因：22 端口出网被拒（内网环境常见）。
- 最小修复（免授权）：改用 `git@git.woa.com:owner/repo.git` 内网镜像。
- 替代（免授权）：改 HTTPS + 内网凭据助手。
- 注意：`url.git@github.com:.insteadof https://github.com/` 这类全局重写会把 HTTPS 也变成 SSH，
  在本机会被 22 端口拒掉；改用 `GIT_CONFIG_GLOBAL=/dev/null` + `-c credential.helper=...` 绕过。

### B-4 HTTPS 被 schannel 切断

- 症状：`git ls-remote https://github.com/...` → `schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS (0x8009030e)`；
  `Invoke-WebRequest https://api.github.com` → 「基础连接已经关闭: 接收时发生错误」；
  `curl.exe -k --ssl-no-revoke` → 同样 `SEC_E_NO_CREDENTIALS`。
- 根因：Windows 证书存储（schannel）拿不到客户端证书，TLS 握手在凭据阶段就断了。
- 最小修复（按优先级探测）：
  1. `gh api <path>` —— Go TLS 栈，已验证可用。
  2. `curl.exe -V` 看 SSL 后端：OpenSSL 版可直接用；schannel 版不可用。
  3. 内网 git 镜像 `git.woa.com` / 内网 npm 镜像。
  4. 兜底：把文件用 base64 内联投喂（见下方「投喂决策树」）。

### B-8 git SSH 报 `Permission denied (publickey)` / `Host key verification failed`

- 根因：这台机器没配 SSH key，或 github 的 host key 不在 `known_hosts`。
- 最小修复（免授权，只影响本次命令）：
  ```
  $env:GIT_SSH_COMMAND = '"C:\Program Files\Git\usr\bin\ssh.exe" -o StrictHostKeyChecking=accept-new'
  ```
  仍 publickey → 说明这台机器根本没有可用私钥，走 HTTPS + 凭据助手或内网 git 镜像。
- 不要在这台机器上生成密钥或改 `known_hosts`（那是写操作，需授权）。

### B-5 curl 不可用或 SSL 后端是 schannel

- 最小修复（需授权）：从内网镜像取带 OpenSSL 的 curl（x86_64 zip 版），
  解压到 `%LOCALAPPDATA%\tools\curl` 并把该目录加进 PATH（免安装、不写注册表）。
- 回滚：移除 PATH 项并删目录。

### B-6 `gh api` 失败

- 先 `gh auth status`：未登录 → `gh auth login`（需机主，机器上会留凭据）。
- 已登录仍失败 → 网络侧被切断，走 B-4 的其它通道。

### B-7 内网镜像不可达

- 探测：`Test-NetConnection git.woa.com -Port 443`、`npm config get registry`。
- 最小修复（需机主）：确认该机所在网段是否被允许访问内网镜像；必要时改用离线包（见投喂决策树）。

---

## C 权限与沙箱

### C-1 进程信息受限

- 症状：`Get-CimInstance Win32_Process` → 「拒绝访问」；`Get-Acl` 也可能失败。
- 结论：会话沙箱/权限限制，不是机器坏了。
- 替代：`Get-Process`（PID / StartTime / Path 可用）；
  需要命令行时读 `NtQueryInformationProcess`（ProcessCommandLineInformation）；
  需要目录 mtime 判断「哪个 profile 在跑」时用 `Get-ChildItem`。
- 不要反复重试被拒的调用。

### C-2 端口查询不可用

- 退路顺序：`Get-NetTCPConnection` → `netstat -ano` → `Get-Process` 里比对 PID。
- 都不可用时只能从「监听中的 DSH 进程 + 已知默认端口」推断，并如实标注是推断不是证据。

### 自己写 PowerShell 探针时的两个硬坑（实测踩过）

1. **只读自动变量不能赋值**：`$Host`、`$PSEdition`、`$PID`、`$Matches` 这类是只读自动变量，
   拿来当循环变量会直接报 `Cannot overwrite variable Host because it is read-only or constant`。
   实测：用 `foreach ($host in @('a','b'))` 做 TCP 探测就炸了；改名成 `$hostName` 才通。
   同理 `$psEdition` 要改名成 `$psEditionName`。
2. **版本号不要用 `[double]` 转换**：`$PSVersionTable.PSVersion.ToString()` 在 7.x 上是 `"7.5.4"`，
   `[double]"7.5.4"` 会抛 `Cannot convert value "7.5.4" to type "System.Double"`。
   用 `[version]` 解析再比 Major/Minor。

---

## D DSH 本体

### D-1 找不到 DSH 安装

- 探测顺序：`%LOCALAPPDATA%\Programs\DeepSeek Harness`、`%LOCALAPPDATA%\DSH-Hopper-*`、PATH 里的 `dsh`。
- 最小修复（需授权）：装桌面端；装完立刻确认 profile 根目录（见 D-2）。

### D-2 不知道哪个 profile 在跑

- 关键事实：Windows 桌面端**不一定**用 `~/.dsh/profiles/desktop`。
  现场实测有独立 DSH_HOME：`C:\Users\Administrator\AppData\Local\DSH-Hopper-W02\home\profiles\web`。
- 定位顺序：
  1. `$env:DSH_HOME`；
  2. `%LOCALAPPDATA%\DSH-Hopper-*\home\profiles\*`；
  3. `%USERPROFILE%\.dsh\profiles\*`；
  4. 运行中 DSH 进程的 `Path`（`Get-Process | ? {$_.Path -match 'profiles\\'}`）。
- 铁律：**先确认 live profile，再动手**。非活 profile 缺依赖文件属正常，不是故障。

### D-3 依赖文件缺失

- profile 的依赖三件套：`package.json`、`pnpm-lock.yaml`、`node_modules\.modules.yaml`。
- 插件本体来源有两种：`github:owner/repo#commit`（走源码）或 `file:`（本地 tgz）。
- 最小修复（需授权）：`corepack pnpm install --frozen-lockfile`（在 profile 目录内跑）。
- 回滚：先备份 `pnpm-lock.yaml`，失败时 `git checkout pnpm-lock.yaml`。

### D-4 退避 `routes` 为空或配置被丢弃

- 症状：`routes: []` → 插件对每个请求直接放行，等于没装退避；重复 id 的覆盖行会被整条丢弃，
  而 `--dump-config` 仍然 exit 0，看起来「配了」其实没生效。
- 最小修复（需授权，改 `cordis.patch.yml` 的覆盖行）：写全四个字段
  `enabled` / `routes` / `defaultCooldownMs` / `includeSubagents`，
  且 `id` 必须正好是 `dsh-model-round-robin`、全文件内唯一。
  `routes` 按 K 降序取自候选池头部（当前 8 条：`hy4std` → `hy4.1-flash` →
  `kimi-k3.2-flash` → …，见 `skills/model-backoff-cost/references/candidate-pool.md`），
  每条可带 `score` / `cost` / `value` / `reliability` 元信息供运行层算 K。
- 校验：改完回读 `dsh --profile <p> --dump-config`，确认 `routes` 非空且没有重复 id。

### D-5 退避配置体检（routes 合法 / echo / 时区修复 / 依赖钉版 / 冷却字段）

体检脚本的 E 节逐项给出证据。**先看 E-1**：routes 为空是所有退避故障的主因，
routes 非空之后再按 E-2~E-7 逐项排除。

| 检查项 | BROKEN 证据 | 含义 | 最小修复（需授权） |
|---|---|---|---|
| E-1 `routes 非空` | `routes=[]` | 插件对每个请求直接放行，等于没装退避 | 按性价比候选池下发有序 routes，字段写全（见 D-4） |
| E-2 `route id 在白名单` | `不在白名单: <id>` | 执行器**不校验 id**，写错会被照单全收然后静默路由到空处 | 换成内网在线目录里的真实 id |
| E-3 `echo 未误入` | `routes 里出现: echo` | 违反用户禁用令（即使 x0.00 内部免费） | 移除 echo |
| E-4 `顾问/工具/图像模型未入池` | `routes 里出现: gpt-*-astra / auto / codewise-*` | astra 是顾问专用禁止自动切换；工具类与图像模型不是固定候选 | 移除这些 id |
| E-5 `时区修复文件` | `缺失: ...\lib\reset-time.js` 或 `ZONE_AFTER_STAMP 命中 0 次` | 429 文案里的 `UTC+8` 不会被按标记解析，冷却时长按本机时区漂移（UTC 机器 +8h） | 把依赖钉到带时区修复的 commit |
| E-6 `依赖钉到具体 sha` | `依赖没有 40 位 sha: <spec>` | 下次 `pnpm install` 会把修复覆盖回旧版 | 钉到 40 位 commit sha |
| E-7 `冷却字段可解析` | `cooldownUntil 不可解析` / `缺 code 字段` | 冷却记账失效，运行时选不出下一个 | 确认插件版本与状态文件版本 |

- 模型 id 白名单来自 `skills/model-backoff-cost/references/allowlist.json`
  （2027-01-02 性价比池实算：42 条自动池；`echo` 在排除清单里，astra 在顾问池里）。
- 现行钉版：`github:elfgzp/dsh-model-round-robin#963368884c06a15c390f266cc7299db613f9d3f5`（0.2.2）；
  历史修复起点 `c0e5a2d920e74f6c99ba774c6787d40cf4a839b2` 的时区文件内容未变，但勿再钉回旧版。
  （`lib/reset-time.js` sha256 = `9e9da7b755b269c7ee3504acf1b0715646f9e5ae02b19402424b4f70b1a7abc0`，
  `ZONE_AFTER_STAMP` 命中 2）。
- 校验：改完回读 `dsh --profile <p> --dump-config`，再跑一次本脚本确认 E 节全 OK。

---

## 投喂决策树：把一个 GitHub 上的包弄到装不上的 Windows 机器

按顺序试，成功即停：

```
1. gh api 能不能通？
   ├─ 能 → 用 gh 下载（release 走 gh release download，仓库内容走 gh api repos/<o>/<r>/contents/...）
   │        这是最省事的一条：Go TLS 栈，不受 schannel 影响。
   └─ 不能 ↓
2. curl 的 SSL 后端是 OpenSSL 吗？
   ├─ 是 → curl -L -o <file> <https url>
   └─ 否（schannel）↓
3. 内网 git 镜像 / 内网 npm / 内网制品库可达吗？
   ├─ 可达 → 从镜像取包（git clone / npm pack / artifactory）
   └─ 不可达 ↓
4. 内网 base64 通道：把文件内容 base64 内联到命令里，在目标机落地并校验
   ├─ PowerShell:  [IO.File]::WriteAllBytes('<path>', [Convert]::FromBase64String('<b64>'))
   ├─ 校验:        Get-FileHash '<path>' -Algorithm SHA256   （与源端 SHA-256 对比）
   └─ 落盘位置选 %TEMP%，用完删
```

### 落地时的编码坑

- **PowerShell 5.1 按 GBK 读 UTF-8**：脚本文件存成 **UTF-8 with BOM**，或用 pwsh 7。
  实测：一份 34KB 的 UTF-8 无 BOM 脚本在 5.1 上直接 `-File` 报
  `ParserError: Unexpected token 'OK'      { 'OK      鍙敤' }`（中文全变乱码），
  换 pwsh 7 执行同一个文件立刻正常。本 skill 的脚本已带 BOM，可直接 `powershell.exe -File` 跑。
- **`-EncodedCommand` 的 payload 必须是 UTF-16LE base64**：
  ```
  [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  ```
  注意是 `Unicode`（UTF-16LE），不是 `UTF8`。
- **命令行长度上限**：`cmd.exe` 8191 字符，`CreateProcess` 32767 字符。
  脚本太长时用 gzip + base64 内联，再在目标机解压执行：
  ```
  # 源端
  gzip -9 -c script.ps1 | base64 -w0 > payload.b64
  # 目标端（PowerShell）——注意别把类型名和括号写在一起：
  # “New-Object <类型名>(,<表达式>)” 这种写法会被解析成“命令 <类型名> + 参数 (,...)”，
  # 多出一个右括号，5.1 直接报 ParserError: Unexpected token ')'。
  # 先把字节取出来，再构造流。
  $bytes=[Convert]::FromBase64String($b)
  $ms=New-Object System.IO.MemoryStream(,$bytes)
  $gz=New-Object System.IO.Compression.GzipStream -ArgumentList @($ms,[System.IO.Compression.CompressionMode]::Decompress)
  $sr=New-Object System.IO.StreamReader($gz,[Text.Encoding]::UTF8); $s=$sr.ReadToEnd()
  & ([scriptblock]::Create($s))
  ```
- **`--file` 附件在远端拿不到**：文件必须走上面的内联通道。
  （实测：Mac2 的 agent 能读到附件内容并原样交给 `bash -s`；W02 的 agent 也读到了附件并落盘执行，
  但 PC1 的 agent 通道拿不到附件。跨机器投递前先确认目标 agent 能不能读附件。）
- **`pnpm.ps1` / `npm.ps1` / `dsh.ps1` 这类包装脚本不能被 `Process` 直接 exec**：
  pwsh 7 会把它们解析成 `.ps1` 当命令候选。探针里要把路径换成同目录的 `.cmd`/`.exe`，
  否则版本号取回来是空的。

---

## 跨机版本/插件清单比对

每台机器跑一次本脚本，把这几行抽出来做横向比对：

- `DSH 安装与版本` → `version=0.10.0-rc.3.intranet.N`（现场见过 `.2` 与 `.3` 不一致）
- `dsh-model-round-robin 插件` → `version=` 与 `tz_fix=`（时区修复是否已进到该机）
- `退避 routes 配置` → `routes=[...]` 是否非空
- `cordis.patch.yml id 唯一` → 有没有重复 id
- `插件依赖形态` → 依赖是 `github:owner/repo#commit` 还是 `file:` tgz

比对结论要落到「哪些机还没拿到修复」，而不是笼统说「版本不一致」。
