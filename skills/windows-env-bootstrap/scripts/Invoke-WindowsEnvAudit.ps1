<#
.SYNOPSIS
    Windows 环境初始化自检（只读）。输出能力矩阵：可用 / 坏了 / 需授权 / 有风险 / 未知。

.DESCRIPTION
    给「设备岗位」用的 Windows 机器体检脚本。只读：不写文件、不改配置、不装软件、不改 git 配置。
    关键项做真实探测（git ls-remote / curl / Invoke-WebRequest / gh api），每项带原始错误片段。
    修复动作只输出建议命令（见 PLAYBOOK.md），脚本自身不执行任何修复。

.PARAMETER Profile
    指定要检查的 DSH profile 目录。不传时自动发现 DSH_HOME / live profile / 常见安装位置。

.PARAMETER Fast
    跳过所有网络探测（只做本机工具链 / 权限 / DSH 本体检查）。

.PARAMETER Json
    报告末尾额外输出一段 JSON（result / area / item / status / evidence / fix）。

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File Invoke-WindowsEnvAudit.ps1

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File Invoke-WindowsEnvAudit.ps1 -Profile "C:\Users\Administrator\AppData\Local\DSH-Hopper-W02\home\profiles\web"
#>
[CmdletBinding()]
param(
    [string]$Profile = '',
    [switch]$Fast,
    [switch]$Json
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$script:Results = New-Object System.Collections.ArrayList
$script:Warnings = New-Object System.Collections.ArrayList

# ---------------------------------------------------------------- 基础设施函数

function Add-Result {
    param(
        [string]$Status,   # OK / BROKEN / AUTH / WARN / UNKNOWN / SKIP
        [string]$Area,
        [string]$Item,
        [string]$Evidence,
        [string]$Fix
    )
    $ev = ''
    if ($Evidence) {
        $ev = ($Evidence -replace "`r`n", ' / ' -replace "`n", ' / ' -replace "`r", ' / ') -replace '\s+', ' '
        if ($ev.Length -gt 320) { $ev = $ev.Substring(0, 320) + '…' }
    }
    $label = switch ($Status) {
        'OK'      { 'OK      可用' }
        'BROKEN'  { 'BROKEN  坏了' }
        'AUTH'    { 'AUTH    受限/需授权' }
        'WARN'    { 'WARN    有风险' }
        'UNKNOWN' { 'UNKNOWN 未知' }
        'SKIP'    { 'SKIP    跳过' }
        default   { $Status }
    }
    $line = "[$label] $Area | $Item"
    if ($ev) { $line += " | 证据: $ev" }
    if ($Fix) { $line += " | 修法: $Fix" }
    Write-Output $line
    $null = $script:Results.Add([pscustomobject]@{
        status = $Status; area = $Area; item = $Item; evidence = $ev; fix = $Fix
    })
}

function Add-Section {
    param([string]$Title)
    Write-Output ''
    Write-Output "=== $Title ==="
}

function Get-CommandPath {
    param([string]$Name)
    if (-not $Name) { return $null }
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) {
        if ($cmd.Source) { return $cmd.Source }
        if ($cmd.Path) { return $cmd.Path }
        if ($cmd.Definition) { return $cmd.Definition }
    }
    return $null
}

function Quote-Arg {
    param([string]$Value)
    if ($null -eq $Value) { return '""' }
    if ($Value -notmatch '[\s"]') { return $Value }
    $escaped = $Value -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\*)$', '$1$1'
    return '"' + $escaped + '"'
}

<#
    运行一个外部命令并抓取输出，带超时。绝不修改机器状态：只设置子进程环境变量。
#>
function Invoke-Probe {
    param(
        [string]$File,
        [string[]]$Arguments = @(),
        [int]$TimeoutSec = 8,
        [hashtable]$EnvVars = $null
    )
    $out = [pscustomobject]@{
        Exit = 'NOTFOUND'; Output = ''; TimedOut = $false; Path = $null; Error = ''
    }
    $path = Get-CommandPath $File
    if (-not $path) {
        $out.Error = "$File 不在 PATH"
        return $out
    }
    # pwsh 7 会把 pnpm/npm/dsh 解析成 .ps1 包装脚本，Process 不能直接执行它，改用同目录的 .cmd/.exe/.bat
    if ($path -match '\.ps1$') {
        foreach ($ext in @('.cmd', '.exe', '.bat')) {
            $alt = [System.IO.Path]::ChangeExtension($path, $ext)
            if (Test-Path -LiteralPath $alt) { $path = $alt; break }
        }
    }
    $out.Path = $path
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $path
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $argList = @()
    foreach ($a in $Arguments) { $argList += (Quote-Arg $a) }
    $psi.Arguments = ($argList -join ' ')
    if ($EnvVars) {
        foreach ($k in $EnvVars.Keys) { $psi.EnvironmentVariables[$k] = [string]$EnvVars[$k] }
    }
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    try {
        $null = $proc.Start()
    } catch {
        $out.Exit = 'STARTFAIL'
        $out.Error = $_.Exception.Message
        return $out
    }
    $stdout = $null
    $stderr = $null
    try {
        $tOut = $proc.StandardOutput.ReadToEndAsync()
        $tErr = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
            $out.TimedOut = $true
            try { $proc.Kill() } catch { }
            $null = $proc.WaitForExit(2000)
        }
        try { $stdout = $tOut.Result } catch { $stdout = '' }
        try { $stderr = $tErr.Result } catch { $stderr = '' }
        $out.Exit = [string]$proc.ExitCode
    } catch {
        $out.Error = $_.Exception.Message
    } finally {
        try { $proc.Dispose() } catch { }
    }
    $text = ''
    if ($stdout) { $text += $stdout }
    if ($stderr) { $text += ' ' + $stderr }
    $out.Output = $text.Trim()
    return $out
}

function Invoke-PowerShellProbe {
    <# 在子 PowerShell 里跑一段脚本片段，绕开本进程 sandbox 差异。 #>
    param([string]$Snippet, [int]$TimeoutSec = 8)
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Snippet))
    return Invoke-Probe -File 'powershell.exe' -Arguments @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',$encoded) -TimeoutSec $TimeoutSec
}

function Test-TcpPort {
    param([string]$HostName, [int]$Port = 443, [int]$TimeoutMs = 3000)
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $async = $client.BeginConnect($HostName, $Port, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) {
            $client.Close()
            return $false
        }
        $client.EndConnect($async)
        $client.Close()
        return $true
    } catch {
        return $false
    }
}

function Get-Truncated {
    param([string]$Text, [int]$Max = 400)
    if (-not $Text) { return '' }
    $flat = ($Text -replace "`r`n", ' / ' -replace "`n", ' / ') -replace '\s+', ' '
    if ($flat.Length -gt $Max) { return $flat.Substring(0, $Max) + '…' }
    return $flat
}

# ---------------------------------------------------------------- 0. 机器身份

Add-Section '机器身份'
$psVersion = ''
try { $psVersion = $PSVersionTable.PSVersion.ToString() } catch { }
$psEditionName = ''   # 不要用 $psEdition：$PSEdition 是只读自动变量，赋值会直接报错
try { $psEditionName = [string]$PSVersionTable.PSEdition } catch { }
Write-Output ("计算机: " + $env:COMPUTERNAME)
Write-Output ("用户: " + $env:USERNAME + "  域: " + $env:USERDOMAIN)
Write-Output ("系统: " + [System.Environment]::OSVersion.VersionString + "  架构: " + $env:PROCESSOR_ARCHITECTURE)
$tzId = ''
try { $tzId = [System.TimeZoneInfo]::Local.Id } catch { }
Write-Output ("时区: " + $tzId + "  当前时间: " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'))
Write-Output ("PowerShell: " + $psVersion + "  版次: " + $psEditionName)

$isAdmin = $false
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch { }
if ($isAdmin) {
    Add-Result 'OK' '身份' '管理员权限' '当前进程具备管理员令牌' ''
} else {
    Add-Result 'WARN' '身份' '管理员权限' '当前进程不是管理员，部分安装/服务类修复需要提权' '需要时用「以管理员身份运行」重新执行'
}

$consoleEnc = ''
try { $consoleEnc = [Console]::OutputEncoding.WebName } catch { }
Write-Output ("控制台输出编码: " + $consoleEnc)
if ($consoleEnc -and $consoleEnc -notmatch 'utf-?8') {
    Add-Result 'WARN' '身份' '控制台编码' ("console_out=" + $consoleEnc) `
        'PLAYBOOK A-1：Windows PowerShell 5.1 按 GBK 读 UTF-8 脚本会乱码并报 ParserError；用 pwsh 7，或把 .ps1 存成 UTF-8 with BOM'
}

# ---------------------------------------------------------------- A. 工具链

Add-Section 'A 工具链'

$psOk = $false
try {
    $psVerObj = [version]$psVersion
    $psOk = ($psVerObj.Major -gt 5) -or ($psVerObj.Major -eq 5 -and $psVerObj.Minor -ge 1)
} catch { }
if ($psOk) {
    Add-Result 'OK' '工具链' 'Windows PowerShell' ("version=" + $psVersion + " edition=" + $psEditionName) ''
} else {
    Add-Result 'UNKNOWN' '工具链' 'Windows PowerShell' ("version=" + $psVersion + " edition=" + $psEditionName) '确认 powershell.exe 可用'
}

$pwshCandidates = @(
    'C:\Program Files\PowerShell\7\pwsh.exe',
    'C:\Program Files (x86)\PowerShell\7\pwsh.exe'
)
$pwshFound = $null
foreach ($c in $pwshCandidates) { if (Test-Path $c) { $pwshFound = $c; break } }
if (-not $pwshFound) {
    $pwshFound = Get-CommandPath 'pwsh'
}
if ($pwshFound) {
    $r = Invoke-Probe -File $pwshFound -Arguments @('-NoProfile','-Command','$PSVersionTable.PSVersion.ToString()') -TimeoutSec 10
    Add-Result 'OK' '工具链' 'PowerShell 7 (pwsh)' ("path=" + $pwshFound + " version=" + $r.Output) ''
} else {
    Add-Result 'BROKEN' '工具链' 'PowerShell 7 (pwsh)' '未找到 C:\Program Files\PowerShell\7\pwsh.exe，PATH 里也没有 pwsh' `
        'PLAYBOOK A-2：需要时用 winget install Microsoft.PowerShell（或从内网镜像取安装包）；装完再重跑本脚本'
}

$gitPath = Get-CommandPath 'git'
$gitDir = $null
if ($gitPath) { $gitDir = Split-Path -Parent (Split-Path -Parent $gitPath) }
$r = Invoke-Probe -File 'git' -Arguments @('--version') -TimeoutSec 8
if ($r.Exit -ne 'NOTFOUND' -and $r.Exit -eq '0' -and $r.Output) {
    Add-Result 'OK' '工具链' 'git' ("path=" + $gitPath + " version=" + $r.Output) ''
} elseif ($r.Exit -eq '0') {
    Add-Result 'WARN' '工具链' 'git' ("path=" + $gitPath + " 退出码 0 但版本号取不到：" + (Get-Truncated $r.Output 80)) 'PLAYBOOK A-3：用 git.exe 而不是包装脚本再试'
} elseif ($r.Exit -eq 'NOTFOUND') {
    Add-Result 'BROKEN' '工具链' 'git' 'git 不在 PATH' 'PLAYBOOK A-3：装 Git for Windows，并把 cmd 与 usr\bin 都加进 PATH'
} else {
    Add-Result 'BROKEN' '工具链' 'git' ("exit=" + $r.Exit + " " + $r.Output) 'PLAYBOOK A-3：重装 Git for Windows'
}

$gitSsh = $null
if ($gitDir) {
    foreach ($c in @((Join-Path $gitDir 'usr\bin\ssh.exe'), (Join-Path $gitDir 'mingw64\bin\ssh.exe'))) {
        if (Test-Path $c) { $gitSsh = $c; break }
    }
}
if ($gitSsh) {
    Add-Result 'OK' '工具链' 'Git 自带 ssh' $gitSsh 'git 走 SSH 时用 GIT_SSH_COMMAND 指向它，绕开 sh.exe 的 signal pipe 限制'
} else {
    Add-Result 'BROKEN' '工具链' 'Git 自带 ssh' ("git 目录里找不到 usr\bin\ssh.exe（gitdir=" + $gitDir + "）") `
        'PLAYBOOK A-4：换用 HTTPS+凭据助手，或改用内网 git 镜像'
}

$nodePath = Get-CommandPath 'node'
if ($nodePath) {
    $r = Invoke-Probe -File 'node' -Arguments @('--version') -TimeoutSec 8
    Add-Result 'OK' '工具链' 'node' ("path=" + $nodePath + " version=" + $r.Output) ''
} else {
    Add-Result 'BROKEN' '工具链' 'node' 'node 不在 PATH；DSH 与插件都用 node，缺它整套跑不起来' 'PLAYBOOK A-5：装 Node 22.19+ / 24+'
}

$corepackPath = Get-CommandPath 'corepack'
$pnpmPath = Get-CommandPath 'pnpm'
if ($pnpmPath) {
    $r = Invoke-Probe -File 'pnpm' -Arguments @('--version') -TimeoutSec 10
    if ($r.Exit -eq '0' -and $r.Output) {
        Add-Result 'OK' '工具链' 'pnpm' ("path=" + $pnpmPath + " version=" + $r.Output) ''
    } else {
        Add-Result 'WARN' '工具链' 'pnpm' ("path=" + $pnpmPath + " exit=" + $r.Exit + " out=" + (Get-Truncated $r.Output 80)) 'PLAYBOOK A-6：改用 corepack pnpm <cmd>，或直接用同目录 pnpm.cmd'
    }
} elseif ($corepackPath) {
    $r = Invoke-Probe -File 'corepack' -Arguments @('--version') -TimeoutSec 8
    Add-Result 'WARN' '工具链' 'pnpm' ("pnpm 不在 PATH，但 corepack 可用（" + $r.Output + "）") `
        'PLAYBOOK A-6：corepack enable 会写 shim（改 PATH），需授权；不想改 PATH 时直接用 corepack pnpm <cmd>'
} else {
    Add-Result 'BROKEN' '工具链' 'pnpm / corepack' 'pnpm 与 corepack 都不在 PATH' 'PLAYBOOK A-6：corepack enable（需授权）或随 Node 一起安装'
}

foreach ($py in @('python','python3')) {
    $pyPath = Get-CommandPath $py
    if (-not $pyPath) {
        Add-Result 'BROKEN' '工具链' $py "$py 不在 PATH" 'PLAYBOOK A-7：装 Python 并勾选 Add to PATH；WindowsApps 的占位 python 不能用'
        continue
    }
    $r = Invoke-Probe -File $py -Arguments @('--version') -TimeoutSec 8
    $stub = ($pyPath -match 'WindowsApps')
    if ($stub -and $r.Exit -ne '0') {
        Add-Result 'BROKEN' '工具链' $py ("path=" + $pyPath + " exit=" + $r.Exit + " out=" + (Get-Truncated $r.Output 120)) `
            '这是 WindowsApps 的应用商店占位执行别名，未安装真 Python；装真 Python 后重跑'
    } elseif ($r.Exit -eq '0') {
        Add-Result 'OK' '工具链' $py ("path=" + $pyPath + " version=" + (Get-Truncated $r.Output 60)) ''
    } else {
        Add-Result 'BROKEN' '工具链' $py ("path=" + $pyPath + " exit=" + $r.Exit + " out=" + (Get-Truncated $r.Output 120)) 'PLAYBOOK A-7：重装 Python 并勾选 Add to PATH'
    }
}

$bashPath = Get-CommandPath 'bash'
$gitBash = $null
if ($gitDir) {
    foreach ($c in @((Join-Path $gitDir 'bin\bash.exe'), (Join-Path $gitDir 'usr\bin\bash.exe'))) {
        if (Test-Path $c) { $gitBash = $c; break }
    }
}
if ($bashPath) { $gitBash = $bashPath }
if ($gitBash) {
    $r = Invoke-Probe -File $gitBash -Arguments @('-c','echo ok') -TimeoutSec 8
    $out = Get-Truncated $r.Output 200
    if ($r.Exit -eq '0') {
        Add-Result 'OK' '工具链' 'bash' ("path=" + $gitBash + " " + $out) '可以用 bash，但 Windows 上默认仍优先用 PowerShell'
    } elseif ($out -match 'couldn''t create signal pipe' -or $out -match 'Win32 error 5') {
        Add-Result 'AUTH' '工具链' 'bash' ("path=" + $gitBash + " 原始错误: " + $out) `
            '会话沙箱限制，不是缺 bash：Windows 上默认用 PowerShell 执行命令，不要指望 bash -s'
    } elseif ($r.TimedOut) {
        Add-Result 'BROKEN' '工具链' 'bash' ("path=" + $gitBash + " 超时 " + $r.TimeoutSec + "s 无输出") 'PLAYBOOK A-8：改用 PowerShell 执行；或换 bash 的可用通道'
    } else {
        Add-Result 'BROKEN' '工具链' 'bash' ("path=" + $gitBash + " exit=" + $r.Exit + " out=" + $out) 'PLAYBOOK A-8：改用 PowerShell 执行'
    }
} else {
    Add-Result 'BROKEN' '工具链' 'bash' '未找到 bash（Git 自带的也没装）' 'PLAYBOOK A-8：Windows 上默认用 PowerShell；需要 bash 时随 Git for Windows 一起装'
}

$wslBash = 'C:\WINDOWS\system32\bash.exe'
if (Test-Path $wslBash) {
    $r = Invoke-Probe -File $wslBash -Arguments @('-c','echo ok') -TimeoutSec 8
    if ($r.Exit -eq '0' -and $r.Output) {
        Add-Result 'OK' '工具链' 'WSL bash' ("path=" + $wslBash + " " + (Get-Truncated $r.Output 80)) ''
    } else {
        Add-Result 'WARN' '工具链' 'WSL bash' ("C:\WINDOWS\system32\bash.exe exit=" + $r.Exit + " out=" + (Get-Truncated $r.Output 80)) `
            '这是 WSL 启动器占位（未装发行版时 exit=1 无输出）；不要拿它当 bash 用'
    }
}

$ghPath = Get-CommandPath 'gh'
if ($ghPath) {
    $r = Invoke-Probe -File $ghPath -Arguments @('--version') -TimeoutSec 8
    Add-Result 'OK' '工具链' 'gh (GitHub CLI)' ("path=" + $ghPath + " version=" + (Get-Truncated $r.Output 60)) 'gh 走 Go TLS 栈，不受 schannel 限制，是 HTTPS 拿包的首选通道'
} else {
    Add-Result 'WARN' '工具链' 'gh (GitHub CLI)' 'gh 不在 PATH' 'PLAYBOOK B-1：装 gh 并登录（gh auth login），是绕过 schannel 的首选通道'
}

# ---------------------------------------------------------------- B. 网络与凭据

Add-Section 'B 网络与凭据'

if ($Fast) {
    Add-Result 'SKIP' '网络' '网络探测' '-Fast 已跳过全部网络探测' '去掉 -Fast 重跑以获得真实网络证据'
} else {
    $sshEnv = $null
    if ($gitSsh) { $sshEnv = @{ 'GIT_SSH_COMMAND' = ('"' + $gitSsh + '" -o StrictHostKeyChecking=accept-new') } }
    $r = Invoke-Probe -File 'git' -Arguments @('ls-remote','--heads','git@github.com:elfgzp/dsh-company.git') -TimeoutSec 15 -EnvVars $sshEnv
    $out = Get-Truncated $r.Output 240
    if ($r.Exit -eq '0') {
        Add-Result 'OK' '网络' 'git SSH 拉取 (github)' $out 'GIT_SSH_COMMAND 路径有效，可直接 ssh 方式取包'
    } elseif ($out -match 'couldn''t create signal pipe' -or $out -match 'sh\.exe') {
        Add-Result 'BROKEN' '网络' 'git SSH 拉取 (github)' ("原始错误: " + $out) `
            'PLAYBOOK B-2：GIT_SSH_COMMAND 指向 Git 自带 ssh（' + $gitSsh + '）绕开 sh.exe'
    } elseif ($out -match 'Permission denied \(publickey\)' -or $out -match 'Host key verification failed') {
        Add-Result 'BROKEN' '网络' 'git SSH 拉取 (github)' ("原始错误: " + $out) `
            'PLAYBOOK B-8：这台机器没配 SSH key 或 host key 不在 known_hosts；改用 HTTPS + 凭据助手，或内网 git 镜像'
    } elseif ($out -match 'port 22' -or $out -match 'Connection closed' -or $out -match 'Connection refused') {
        Add-Result 'BROKEN' '网络' 'git SSH 拉取 (github)' ("原始错误: " + $out) `
            'PLAYBOOK B-3：22 端口不可达，改用内网 git 镜像 git.woa.com，或改 HTTPS + 凭据助手'
    } else {
        Add-Result 'BROKEN' '网络' 'git SSH 拉取 (github)' ("exit=" + $r.Exit + " 原始错误: " + $out) 'PLAYBOOK B-2 / B-3：换通道后再判定'
    }

    $r = Invoke-Probe -File 'git' -Arguments @('ls-remote','--heads','https://github.com/elfgzp/dsh-company.git') -TimeoutSec 15
    $out = Get-Truncated $r.Output 240
    if ($r.Exit -eq '0') {
        Add-Result 'OK' '网络' 'git HTTPS 拉取 (github)' $out ''
    } elseif ($out -match 'SEC_E_NO_CREDENTIALS' -or $out -match 'AcquireCredentialsHandle') {
        Add-Result 'BROKEN' '网络' 'git HTTPS 拉取 (github)' ("原始错误: " + $out) `
            'PLAYBOOK B-4：schannel 拿不到客户端证书；用 gh / 内网 git 镜像 / curl(OpenSSL) 通道'
    } else {
        Add-Result 'BROKEN' '网络' 'git HTTPS 拉取 (github)' ("exit=" + $r.Exit + " 原始错误: " + $out) 'PLAYBOOK B-4：换通道后再判定'
    }

    $r = Invoke-Probe -File 'curl.exe' -Arguments @('-V') -TimeoutSec 8
    if ($r.Exit -eq '0' -and $r.Output) {
        $sslBackend = 'unknown'
        if ($r.Output -match 'OpenSSL') { $sslBackend = 'OpenSSL' }
        elseif ($r.Output -match 'Schannel') { $sslBackend = 'Schannel' }
        if ($sslBackend -eq 'OpenSSL') {
            Add-Result 'OK' '网络' 'curl SSL 后端' (Get-Truncated $r.Output 200) 'curl 走 OpenSSL，可以直连 HTTPS'
        } else {
            Add-Result 'BROKEN' '网络' 'curl SSL 后端' (Get-Truncated $r.Output 200) `
                'curl 用 schannel，同样会被 SEC_E_NO_CREDENTIALS 切掉；换 OpenSSL 版 curl 或用内网镜像'
        }
    } else {
        Add-Result 'BROKEN' '网络' 'curl' ("exit=" + $r.Exit + " " + (Get-Truncated $r.Output 120)) 'PLAYBOOK B-5：装带 OpenSSL 的 curl（内网镜像已有版本）'
    }

    $r = Invoke-Probe -File 'curl.exe' -Arguments @('-sS','-m','10','-o','NUL','-w','%{http_code}','https://api.github.com') -TimeoutSec 15
    $out = Get-Truncated $r.Output 200
    if ($r.Exit -eq '0' -and $out -match '^2\d\d$') {
        Add-Result 'OK' '网络' 'curl HTTPS 到 api.github.com' ("http_code=" + $out) ''
    } else {
        Add-Result 'BROKEN' '网络' 'curl HTTPS 到 api.github.com' ("exit=" + $r.Exit + " 原始错误: " + $out) 'PLAYBOOK B-4 / B-5'
    }

    $iwr = Invoke-PowerShellProbe -Snippet "`$ProgressPreference='SilentlyContinue'; try { `$r = Invoke-WebRequest -Uri 'https://api.github.com' -UseBasicParsing -TimeoutSec 10; 'HTTP ' + `$r.StatusCode } catch { 'ERR ' + `$_.Exception.Message }" -TimeoutSec 20
    $iwrOut = Get-Truncated $iwr.Output 200
    if ($iwr.Exit -eq '0' -and $iwrOut -match '^HTTP 2') {
        Add-Result 'OK' '网络' 'Invoke-WebRequest 到 api.github.com' $iwrOut ''
    } else {
        Add-Result 'BROKEN' '网络' 'Invoke-WebRequest 到 api.github.com' ("原始错误: " + $iwrOut) `
            'PLAYBOOK B-4：5.1 的 .NET TLS 被切断；用 pwsh 7 或 curl/gh 通道'
    }

    if ($ghPath) {
        $r = Invoke-Probe -File $ghPath -Arguments @('api','rate_limit') -TimeoutSec 15
        $out = Get-Truncated $r.Output 160
        if ($r.Exit -eq '0') {
            Add-Result 'OK' '网络' 'gh api 到 github' ("已连通（返回 " + $out + "）") 'gh 是本机唯一在 github 被切断时仍可用的通道'
        } else {
            Add-Result 'BROKEN' '网络' 'gh api 到 github' ("exit=" + $r.Exit + " 原始错误: " + $out) 'PLAYBOOK B-6：gh 需先 gh auth login（需授权，机器上会留凭据）'
        }
    }

    # 注意：不要用 $host 作循环变量——$Host 是 PowerShell 只读自动变量，赋值会直接报错。
    foreach ($hostName in @('git.woa.com','registry.npmjs.org','api.github.com')) {
        $tcpOk = Test-TcpPort -HostName $hostName -Port 443 -TimeoutMs 3000
        if ($tcpOk) {
            Add-Result 'OK' '网络' ("TCP 443 " + $hostName) '443 可连接' ''
        } else {
            Add-Result 'BROKEN' '网络' ("TCP 443 " + $hostName) '443 连接失败/超时' 'PLAYBOOK B-7：确认出网策略与内网镜像可达性'
        }
    }

    $npmPath = Get-CommandPath 'npm'
    if ($npmPath) {
        $r = Invoke-Probe -File 'npm' -Arguments @('config','get','registry') -TimeoutSec 15
        if ($r.Exit -eq '0') {
            Add-Result 'OK' '网络' 'npm registry' (Get-Truncated $r.Output 120) '内网 registry 通常不受 github 切断影响'
        } else {
            Add-Result 'WARN' '网络' 'npm registry' ("exit=" + $r.Exit + " " + (Get-Truncated $r.Output 80)) 'PLAYBOOK B-7'
        }
    }
}

# ---------------------------------------------------------------- C. 权限与沙箱

Add-Section 'C 权限与沙箱'

$r = Invoke-PowerShellProbe -Snippet "try { Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object -First 1 | Out-Null; 'OK' } catch { 'ERR ' + `$_.Exception.Message }" -TimeoutSec 15
$out = Get-Truncated $r.Output 200
if ($out -match '^OK') {
    Add-Result 'OK' '权限' 'Get-CimInstance Win32_Process' '可用' ''
} elseif ($out -match '拒绝访问|Access is denied|UnauthorizedAccess') {
    Add-Result 'AUTH' '权限' 'Get-CimInstance Win32_Process' ("原始错误: " + $out) `
        '会话沙箱/权限限制：改用 Get-Process（PID/StartTime/Path 可用），要命令行再走 NtQueryInformationProcess'
} else {
    Add-Result 'UNKNOWN' '权限' 'Get-CimInstance Win32_Process' ("原始错误: " + $out) '退路同 Get-Process'
}

$r = Invoke-Probe -File 'wmic.exe' -Arguments @('process','where','name="explorer.exe"','get','ProcessId') -TimeoutSec 10
$out = Get-Truncated $r.Output 200
if ($r.Exit -eq '0' -and $out) {
    Add-Result 'OK' '权限' 'wmic process' (Get-Truncated $out 120) ''
} elseif ($out -match 'Alias not found|不是内部或外部命令|not recognized') {
    Add-Result 'BROKEN' '权限' 'wmic process' ("原始错误: " + $out) 'wmic 已废弃：改用 Get-Process'
} elseif ($r.Exit -eq 'NOTFOUND') {
    Add-Result 'BROKEN' '权限' 'wmic process' 'wmic.exe 不在 PATH（Win11 起已随 WMI 一并移除/禁用）' 'wmic 已废弃：改用 Get-Process'
} else {
    Add-Result 'BROKEN' '权限' 'wmic process' ("exit=" + $r.Exit + " " + $out) 'wmic 已废弃：改用 Get-Process'
}

$procOk = $false
try {
    $p = Get-Process -ErrorAction Stop | Select-Object -First 1
    $procOk = $null -ne $p
} catch { }
if ($procOk) {
    Add-Result 'OK' '权限' 'Get-Process' '可用（PID / StartTime / Path 可取）' '进程信息的主通道'
} else {
    Add-Result 'BROKEN' '权限' 'Get-Process' 'Get-Process 不可用' 'PLAYBOOK C-1'
}

$netTool = $null
try {
    $null = Get-NetTCPConnection -ErrorAction Stop | Select-Object -First 1
    $netTool = 'Get-NetTCPConnection'
} catch {
    $ns = Get-CommandPath 'netstat.exe'
    if ($ns) {
        $r = Invoke-Probe -File 'netstat.exe' -Arguments @('-ano') -TimeoutSec 10
        if ($r.Exit -eq '0') { $netTool = 'netstat -ano' }
    }
}
if ($netTool) {
    Add-Result 'OK' '权限' '端口查询' $netTool ''
} else {
    Add-Result 'BROKEN' '权限' '端口查询' 'Get-NetTCPConnection 与 netstat 都不可用' 'PLAYBOOK C-2'
}

try {
    $acl = Get-Acl -LiteralPath $env:USERPROFILE -ErrorAction Stop
    $access = ($acl.Access | Select-Object -First 1)
    Add-Result 'OK' '权限' '用户目录 ACL' ("path=" + $env:USERPROFILE + " rule=" + $access.IdentityReference + " rights=" + $access.FileSystemRights) ''
} catch {
    Add-Result 'WARN' '权限' '用户目录 ACL' (Get-Truncated $_.Exception.Message 160) 'PLAYBOOK C-1'
}

if ($env:DSH_HOME) {
    Add-Result 'OK' '权限' 'DSH_HOME 环境变量' $env:DSH_HOME ''
} else {
    Add-Result 'WARN' '权限' 'DSH_HOME 环境变量' '未设置 DSH_HOME；Windows 桌面端常用独立 DSH_HOME（C:\Users\<u>\AppData\Local\DSH-Hopper-<name>\home）' `
        'PLAYBOOK D-2：先定位 live profile 再动手，别默认 ~/.dsh/profiles/desktop'
}

# ---------------------------------------------------------------- D. DSH 本体

Add-Section 'D DSH 本体'

$dshRoots = New-Object System.Collections.ArrayList
$dshInstallCandidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources')
)
foreach ($c in $dshInstallCandidates) { if (Test-Path $c) { $null = $dshRoots.Add($c) } }
$dshExe = Get-CommandPath 'dsh'
if ($dshExe) { $null = $dshRoots.Add((Split-Path -Parent $dshExe)) }

$dshVersion = ''
foreach ($root in $dshRoots) {
    foreach ($pj in @((Join-Path $root 'package.json'), (Join-Path (Split-Path -Parent $root) 'package.json'))) {
        if (Test-Path $pj) {
            try {
                $pkg = Get-Content -LiteralPath $pj -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($pkg.version) { $dshVersion = [string]$pkg.version; break }
            } catch { }
        }
    }
    if ($dshVersion) { break }
}
if ($dshVersion) {
    Add-Result 'OK' 'DSH' 'DSH 安装与版本' ("version=" + $dshVersion + " root=" + ($dshRoots -join '; ')) '与其它机器比对版本号（0.10.0-rc.3.intranet.N）'
} elseif ($dshExe) {
    $r = Invoke-Probe -File $dshExe -Arguments @('--version') -TimeoutSec 10
    if ($r.Exit -eq '0' -and $r.Output) {
        Add-Result 'OK' 'DSH' 'DSH 安装与版本' ("exe=" + $dshExe + " version=" + (Get-Truncated $r.Output 80)) ''
    } else {
        Add-Result 'WARN' 'DSH' 'DSH 安装与版本' ("exe=" + $dshExe + " exit=" + $r.Exit + " out=" + (Get-Truncated $r.Output 80)) '版本号取不到：用同目录的 dsh.cmd / package.json 核对'
    }
} else {
    Add-Result 'BROKEN' 'DSH' 'DSH 安装与版本' ('未找到 DSH 安装目录（试过 ' + ($dshInstallCandidates -join '; ') + '），PATH 里也没有 dsh') `
        'PLAYBOOK D-1：装 DSH 桌面端；装完记下 profile 根目录位置'
}

# live profile：先看 DSH_HOME，再看常见安装位置，再看 ~/.dsh/profiles
$profileRoots = New-Object System.Collections.ArrayList
if ($env:DSH_HOME) {
    foreach ($p in @((Join-Path $env:DSH_HOME 'profiles'), (Join-Path $env:DSH_HOME 'profile'))) {
        if (Test-Path $p) { $null = $profileRoots.Add($p) }
    }
}
$localApp = $env:LOCALAPPDATA
if ($localApp) {
    try {
        foreach ($dir in (Get-ChildItem -LiteralPath $localApp -Directory -Filter 'DSH-Hopper*' -ErrorAction SilentlyContinue)) {
            $p = Join-Path $dir.FullName 'home\profiles'
            if (Test-Path $p) { $null = $profileRoots.Add($p) }
        }
    } catch { }
}
$userDot = Join-Path $env:USERPROFILE '.dsh\profiles'
if (Test-Path $userDot) { $null = $profileRoots.Add($userDot) }

$liveHint = ''
try {
    foreach ($proc in (Get-Process -ErrorAction SilentlyContinue)) {
        $pPath = $null
        $pName = ''
        try { $pPath = $proc.Path } catch { $pPath = $null }
        try { $pName = $proc.Name } catch { $pName = '' }
        $isDsh = ($pName -match 'dsh|hopper|harness') -or ($pPath -and $pPath -match 'DSH-Hopper|\.dsh')
        if (-not $isDsh) { continue }
        if ($pPath -match 'profiles\\([^\\]+)') { $liveHint = $Matches[1]; break }
        if (-not $liveHint) { $liveHint = $pPath }
    }
} catch { }
if ($liveHint) {
    Add-Result 'OK' 'DSH' 'live profile 线索' ("running process path => " + $liveHint) '以这个 profile 为准，别动别的 profile'
} else {
    Add-Result 'UNKNOWN' 'DSH' 'live profile 线索' '没抓到运行中的 DSH 进程路径（Get-Process 受限时更可能）' 'PLAYBOOK D-2：手工确认哪个 profile 在跑'
}

$profileList = New-Object System.Collections.ArrayList
if ($Profile) {
    $null = $profileList.Add((Resolve-Path -LiteralPath $Profile -ErrorAction SilentlyContinue).Path)
} else {
    foreach ($root in $profileRoots) {
        try {
            foreach ($d in (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
                if (-not $profileList.Contains($d.FullName)) { $null = $profileList.Add($d.FullName) }
            }
        } catch { }
    }
}
if ($profileList.Count -eq 0) {
    Add-Result 'BROKEN' 'DSH' 'profile 发现' ('没找到任何 profile 目录（试过 ' + ($profileRoots -join '; ') + '）') 'PLAYBOOK D-2：用 -Profile <dir> 显式指定'
} else {
    Write-Output ("发现 profile: " + ($profileList -join '; '))
}

foreach ($prof in $profileList) {
    if (-not $prof) { continue }
    Write-Output ''
    Write-Output ("--- profile: " + $prof + " ---")
    $pkgJson = Join-Path $prof 'package.json'
    $lockFile = Join-Path $prof 'pnpm-lock.yaml'
    $modulesYaml = Join-Path $prof 'node_modules\.modules.yaml'
    $patchFile = Join-Path $prof 'cordis.patch.yml'
    foreach ($f in @(
        @{ n = 'package.json'; p = $pkgJson },
        @{ n = 'pnpm-lock.yaml'; p = $lockFile },
        @{ n = 'node_modules/.modules.yaml'; p = $modulesYaml },
        @{ n = 'cordis.patch.yml'; p = $patchFile }
    )) {
        if (Test-Path $f.p) {
            $item = Get-Item -LiteralPath $f.p
            Add-Result 'OK' 'DSH' ("依赖文件 " + $f.n) ("mtime=" + $item.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')) ''
        } else {
            Add-Result 'WARN' 'DSH' ("依赖文件 " + $f.n) ("缺失: " + $f.p) 'PLAYBOOK D-3：确认这是不是活 profile；非活 profile 缺文件属正常'
        }
    }

    $rr = Join-Path $prof 'node_modules\dsh-model-round-robin'
    $rrInstalled = Test-Path $rr
    if ($rrInstalled) {
        $ver = ''
        try {
            $p = Get-Content -LiteralPath (Join-Path $rr 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            $ver = [string]$p.version
        } catch { }
        $tzFix = 'no'
        if (Test-Path (Join-Path $rr 'lib\reset-time.js')) {
            try {
                if (Select-String -LiteralPath (Join-Path $rr 'lib\reset-time.js') -Pattern 'ZONE_AFTER_STAMP' -Quiet -ErrorAction SilentlyContinue) { $tzFix = 'yes' }
            } catch { }
        }
        Add-Result 'OK' 'DSH' 'dsh-model-round-robin 插件' ("version=" + $ver + " tz_fix=" + $tzFix + " path=" + $rr) ''
    } else {
        Add-Result 'WARN' 'DSH' 'dsh-model-round-robin 插件' ("未安装于 " + $rr) '退避规则由该插件提供；未装则没有模型退避'
    }

    if (Test-Path $patchFile) {
        $routes = ''
        $dupIds = 0
        try {
            $lines = Get-Content -LiteralPath $patchFile -Encoding UTF8
            $inBlock = $false
            $idCount = @{}
            foreach ($line in $lines) {
                if ($line -match '^\s*-\s*id:\s*(\S+)') {
                    $id = $Matches[1]
                    if ($idCount.ContainsKey($id)) { $idCount[$id] = $idCount[$id] + 1 } else { $idCount[$id] = 1 }
                    $inBlock = ($id -eq 'dsh-model-round-robin')
                }
                if ($inBlock -and $line -match '^\s*routes:\s*(.*)$') { $routes = $Matches[1] }
            }
            foreach ($k in $idCount.Keys) { if ($idCount[$k] -gt 1) { $dupIds = $dupIds + 1 } }
            if ($dupIds -gt 0) {
                Add-Result 'BROKEN' 'DSH' 'cordis.patch.yml 重复 id' ("重复 id 组数=" + $dupIds) '重复 id 会让整条覆盖记录被丢弃且 --dump-config 仍 exit 0；必须去重'
            } else {
                Add-Result 'OK' 'DSH' 'cordis.patch.yml id 唯一' '无重复 id' ''
            }
        } catch {
            Add-Result 'UNKNOWN' 'DSH' 'cordis.patch.yml 解析' (Get-Truncated $_.Exception.Message 160) ''
        }
        if ($routes -eq '[]' -or $routes -eq '') {
            if ($rrInstalled) {
                Add-Result 'BROKEN' 'DSH' '退避 routes 配置' ("routes=" + $routes + "（插件已装但没配路由）") `
                    'PLAYBOOK D-4：routes 为空等于没装退避；按性价比候选池下发有序 routes'
            } else {
                Add-Result 'SKIP' 'DSH' '退避 routes 配置' ("插件未安装于本 profile，routes 检查跳过；当前 routes=" + $routes) `
                    'PLAYBOOK D-4：先装 dsh-model-round-robin 0.2.2，再按候选池下发有序 routes'
            }
        } else {
            Add-Result 'OK' 'DSH' '退避 routes 配置' ("routes=" + $routes) ''
        }
    }

    $depSpecs = @()
    if (Test-Path $pkgJson) {
        try {
            $pkg = Get-Content -LiteralPath $pkgJson -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($pkg.dependencies) {
                foreach ($prop in $pkg.dependencies.PSObject.Properties) {
                    if ($prop.Value -match '^(github:|file:|git\+)' ) { $depSpecs += ($prop.Name + '=' + $prop.Value) }
                }
            }
        } catch { }
    }
    if ($depSpecs.Count -gt 0) {
        Add-Result 'OK' 'DSH' '插件依赖形态' ($depSpecs -join '; ') 'github:owner/repo#commit 形式依赖 pnpm install 会拉源码；file: 为本地 tgz'
    }
}


# ---------------------------------------------------------------- 退避配置体检

# 允许出现在退避 routes 里的模型 id（2027-01-02 性价比池实算，42 条自动池）。
# 来源：skills/model-backoff-cost/references/allowlist.json —— 策略层维护，本脚本只读这份快照。
$script:BackoffAllow = @(
    'hy4std', 'hy4.1-flash', 'kimi-k3.2-flash', 'glm-5.3-flash-ioa', 'gpt-6-luna',
    'deepseek-v4.1-flash-ioa', 'mimo-v2.6-pro', 'glm-5.3-flashx-ioa', 'gpt-5.6-luna',
    'deepseek-v4-flash-ioa', 'minimax-m4', 'deepseek-v4.1-flash-1017-aicc', 'claude-haiku-5.5',
    'minimax-m4-highspeed', 'glm-5.4', 'glm-5.3-ioa', 'deepseek-v4-pro-ioa', 'gpt-6.2-sol',
    'kimi-k2.8-preview', 'kimi-k3.1-pro', 'claude-sonnet-5.6', 'claude-haiku-4.5',
    'claude-sonnet-5.5', 'gpt-6.1-sol', 'gemini-3.5-flash', 'claude-sonnet-5',
    'claude-sonnet-5-1m', 'gpt-6-sol', 'gpt-5.6-terra', 'claude-opus-5.6',
    'kimi-k3.1-pro-highspeed', 'glm-5.3-aicc', 'claude-opus-5.5', 'kimi-k3-ioa',
    'claude-opus-5', 'claude-opus-4.8-1m', 'claude-opus-4.8', 'claude-opus-4.7-1m',
    'claude-opus-4.7', 'claude-opus-4.6-1m', 'claude-opus-4.6', 'gpt-5.6-sol'
)

# 用户明令禁用，即使 x0.00 内部免费也不进任何池。
$script:BackoffBanned = @('echo')

# 顾问专用（高倍率），禁止写进自动 routes。
$script:BackoffAdvisorOnly = @('gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra')

# 路由/工具类与图像模型，不是固定候选。
$script:BackoffToolish = @('auto', 'completion-gf', 'codewise-rewrite', 'codewise-jump', 'hunyuan-image-alpha', 'wb-lite')

function Get-BackoffRouteModels {
    <#
        从 cordis.patch.yml 的 dsh-model-round-robin 覆盖行里读出 routes 的模型 id。
        只读：只 Get-Content，不写回。
    #>
    param([string]$PatchPath)
    $out = New-Object System.Collections.ArrayList
    if (-not (Test-Path $PatchPath)) { return @() }
    $lines = @()
    try { $lines = @(Get-Content -LiteralPath $PatchPath -Encoding UTF8) } catch { return @() }
    $inBlock = $false
    $inRoutes = $false
    $routeIndent = 0
    foreach ($line in $lines) {
        if ($line -match '^\s*-\s*id:\s*(\S+)') {
            $inBlock = ($Matches[1] -eq 'dsh-model-round-robin')
            $inRoutes = $false
            continue
        }
        if (-not $inBlock) { continue }
        if ($line -match '^\s*routes:\s*(.*)$') {
            $inline = $Matches[1].Trim()
            if ($inline -and $inline -ne '[]') {
                foreach ($mm in [regex]::Matches($inline, 'model:\s*["'']?([^"'',\s}]+)')) {
                    $null = $out.Add($mm.Groups[1].Value)
                }
            }
            $routeIndent = ($line -replace '^(\s*).*', '$1').Length
            $inRoutes = $true
            continue
        }
        if ($inRoutes) {
            $trimmed = $line.Trim()
            if (-not $trimmed) { continue }
            $indent = ($line -replace '^(\s*).*', '$1').Length
            if ($indent -le $routeIndent -and ($line -notmatch '^\s*-\s')) { $inRoutes = $false; continue }
            if ($line -match '^\s*model:\s*["'']?([^"''\s]+)["'']?') { $null = $out.Add($Matches[1]) }
        }
    }
    return @($out)
}

function Get-BackoffDependencySpec {
    <#
        从 profile 的 package.json 里读退避插件的依赖值。只读。
    #>
    param([string]$PkgPath)
    if (-not (Test-Path $PkgPath)) { return '' }
    try {
        $pkg = Get-Content -LiteralPath $PkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch { return '' }
    foreach ($bucket in @('dependencies', 'devDependencies')) {
        $props = $null
        try { $props = $pkg.$bucket } catch { $props = $null }
        if (-not $props) { continue }
        foreach ($prop in $props.PSObject.Properties) {
            if ($prop.Name -eq 'dsh-model-round-robin') { return [string]$prop.Value }
        }
    }
    return ''
}


# ---------------------------------------------------------------- E 退避配置体检

Add-Section 'E 退避配置体检'

# 冷却状态文件在 DSH_HOME 根下（不在 profile 里）。Windows 上 DSH_HOME 可能是独立目录。
$stateCandidates = New-Object System.Collections.ArrayList
if ($env:DSH_HOME) { $null = $stateCandidates.Add((Join-Path $env:DSH_HOME 'model-round-robin-state.json')) }
$userDotState = Join-Path $env:USERPROFILE '.dsh\model-round-robin-state.json'
if (Test-Path $userDotState) { $null = $stateCandidates.Add($userDotState) }
try {
    foreach ($dir in (Get-ChildItem -LiteralPath $localApp -Directory -Filter 'DSH-Hopper*' -ErrorAction SilentlyContinue)) {
        $null = $stateCandidates.Add((Join-Path $dir.FullName 'home\model-round-robin-state.json'))
    }
} catch { }

foreach ($prof in $profileList) {
    if (-not $prof) { continue }
    Write-Output ''
    Write-Output ("--- profile: " + $prof + " ---")

    $patchFile = Join-Path $prof 'cordis.patch.yml'
    $pkgJson = Join-Path $prof 'package.json'
    $rrDir = Join-Path $prof 'node_modules\dsh-model-round-robin'

    # E-1 routes 非空
    $models = @(Get-BackoffRouteModels $patchFile)
    if ($models.Count -eq 0) {
        Add-Result 'BROKEN' '退避' 'routes 非空' ("routes=[] （" + $patchFile + "）") `
            'PLAYBOOK D-4：routes 为空等于没装退避；插件对每个请求直接放行'
    } else {
        Add-Result 'OK' '退避' 'routes 非空' ("routes=" + ($models -join ' -> ')) ''
    }

    # E-2 route id 在白名单内
    $illegal = @()
    foreach ($m in $models) {
        if ($script:BackoffAllow -notcontains $m) { $illegal += $m }
    }
    if ($illegal.Count -gt 0) {
        Add-Result 'BROKEN' '退避' 'route id 在白名单' ("不在白名单: " + (($illegal | Select-Object -Unique) -join '; ')) `
            'PLAYBOOK D-5：执行器不校验 id，写错会被照单全收然后静默路由到空处；改成白名单内的真实 id'
    } else {
        Add-Result 'OK' '退避' 'route id 在白名单' ($models.Count.ToString() + ' 条 route 全部在白名单内') ''
    }

    # E-3 echo 未误入
    $echoHit = @()
    foreach ($m in $models) { if ($script:BackoffBanned -contains $m) { $echoHit += $m } }
    if ($echoHit.Count -gt 0) {
        Add-Result 'BROKEN' '退避' 'echo 未误入' ("routes 里出现: " + (($echoHit | Select-Object -Unique) -join '; ')) `
            'PLAYBOOK D-5：echo 是用户明令禁用的模型，即使 x0.00 内部免费也不进任何池'
    } else {
        Add-Result 'OK' '退避' 'echo 未误入' 'routes 里没有 echo' ''
    }

    # E-4 顾问池 / 工具类 / 图像模型未入池
    $wrongKind = @()
    foreach ($m in $models) {
        if (($script:BackoffAdvisorOnly -contains $m) -or ($script:BackoffToolish -contains $m)) { $wrongKind += $m }
    }
    if ($wrongKind.Count -gt 0) {
        Add-Result 'BROKEN' '退避' '顾问/工具/图像模型未入池' ("routes 里出现: " + (($wrongKind | Select-Object -Unique) -join '; ')) `
            'PLAYBOOK D-5：astra 是顾问专用禁止自动切换；auto/codewise-*/图像音频不是固定候选'
    } else {
        Add-Result 'OK' '退避' '顾问/工具/图像模型未入池' 'routes 里没有 astra / auto / codewise-* / 图像音频模型' ''
    }

    # E-5 时区修复文件存在
    $tzFile = Join-Path $rrDir 'lib\reset-time.js'
    if (-not (Test-Path $rrDir)) {
        Add-Result 'WARN' '退避' '时区修复文件' ("插件未安装于 " + $rrDir) `
            'PLAYBOOK D-5：先装 dsh-model-round-robin，再确认 lib\reset-time.js 在包内'
    } elseif (-not (Test-Path $tzFile)) {
        Add-Result 'BROKEN' '退避' '时区修复文件' ("缺失: " + $tzFile) `
            'PLAYBOOK D-5：没有这个文件，429 冷却会按本机时区算，偏差可达 16h'
    } else {
        $hits = 0
        try {
            if (Select-String -LiteralPath $tzFile -Pattern 'ZONE_AFTER_STAMP' -Quiet -ErrorAction SilentlyContinue) { $hits = 1 }
        } catch { }
        if ($hits -gt 0) {
            Add-Result 'OK' '退避' '时区修复文件' ("ZONE_AFTER_STAMP 命中: " + $tzFile) ''
        } else {
            Add-Result 'BROKEN' '退避' '时区修复文件' ("ZONE_AFTER_STAMP 命中 0 次: " + $tzFile) `
                'PLAYBOOK D-5：依赖要钉到带时区修复的 commit，否则 429 冷却按本机时区算'
        }
    }

    # E-6 依赖钉到具体 sha
    $spec = Get-BackoffDependencySpec $pkgJson
    if (-not $spec) {
        Add-Result 'BROKEN' '退避' '依赖钉到具体 sha' ("package.json 里没有 dsh-model-round-robin 依赖（" + $pkgJson + "）") `
            'PLAYBOOK D-5：钉到 40 位 commit sha，否则下次 pnpm install 会把修复覆盖回旧版'
    } elseif ($spec -match '#([0-9a-fA-F]{40})$') {
        Add-Result 'OK' '退避' '依赖钉到具体 sha' ($spec + ' → ' + $Matches[1]) ''
    } else {
        Add-Result 'BROKEN' '退避' '依赖钉到具体 sha' ("依赖没有 40 位 sha: " + $spec) `
            'PLAYBOOK D-5：钉到 40 位 commit sha，否则下次 pnpm install 会把修复覆盖回旧版'
    }
}

# E-7 冷却字段可解析（DSH_HOME 级，不在 profile 里）
$statePath = ''
foreach ($c in $stateCandidates) { if (Test-Path $c) { $statePath = $c; break } }
if (-not $statePath) {
    Add-Result 'UNKNOWN' '退避' '冷却字段可解析' ('没找到 model-round-robin-state.json（试过 ' + (($stateCandidates | Select-Object -Unique) -join '; ') + '）') `
        'PLAYBOOK D-5：退避从未记录过冷却 → 多半是没生效；先确认 routes 非空'
} else {
    $stateOk = $true
    $stateDetail = ''
    try {
        $state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $modelKeys = @()
        if ($state.PSObject.Properties.Name -contains 'models') {
            $modelKeys = @($state.models.PSObject.Properties | ForEach-Object { $_.Name })
        } else {
            $stateOk = $false
            $stateDetail = '缺少 models 字段'
        }
        if ($stateOk) {
            foreach ($k in $modelKeys) {
                $entry = $state.models.PSObject.Properties[$k].Value
                $until = $null
                $code = $null
                try { $until = $entry.cooldownUntil } catch { }
                try { $code = $entry.code } catch { }
                if ($null -eq $until -or $until -isnot [int] -and $until -isnot [long] -and $until -isnot [double]) {
                    $stateOk = $false
                    $stateDetail = ($stateDetail + ' ' + $k + ': cooldownUntil 不可解析').Trim()
                }
                if (-not $code) {
                    $stateOk = $false
                    $stateDetail = ($stateDetail + ' ' + $k + ': 缺 code 字段').Trim()
                }
            }
        }
    } catch {
        $stateOk = $false
        $stateDetail = '解析失败: ' + $_.Exception.Message
    }
    if ($stateOk) {
        Add-Result 'OK' '退避' '冷却字段可解析' ($statePath + ' → 字段齐全') ''
    } else {
        Add-Result 'BROKEN' '退避' '冷却字段可解析' ($statePath + ' → ' + $stateDetail) `
            'PLAYBOOK D-5：冷却记账不可解析 → 运行时选不出下一个；先确认插件版本与状态文件版本'
    }
}

# ---------------------------------------------------------------- 结论

Add-Section '结论'

$counts = @{}
foreach ($r in $script:Results) {
    if (-not $counts.ContainsKey($r.status)) { $counts[$r.status] = 0 }
    $counts[$r.status] = $counts[$r.status] + 1
}
$broken = 0; if ($counts.ContainsKey('BROKEN')) { $broken = $counts['BROKEN'] }
$auth = 0; if ($counts.ContainsKey('AUTH')) { $auth = $counts['AUTH'] }
$ok = 0; if ($counts.ContainsKey('OK')) { $ok = $counts['OK'] }
$warn = 0; if ($counts.ContainsKey('WARN')) { $warn = $counts['WARN'] }

Write-Output ("统计: OK=" + $ok + " BROKEN=" + $broken + " AUTH=" + $auth + " WARN=" + $warn)
if ($broken -eq 0 -and $auth -eq 0) {
    Write-Output '结论: READY —— 工具链、网络、权限、DSH 本体均可用，可正常承接岗位任务。'
} elseif ($broken -eq 0) {
    Write-Output '结论: DEGRADED —— 主体可用，但有受限项（多为会话沙箱限制，不是机器坏了）；按 PLAYBOOK 走替代通道。'
} else {
    Write-Output '结论: BLOCKED —— 存在硬伤，按报告里的「修法」逐条处理后再派活。'
}
Write-Output '注意: 本脚本只读。上面所有「修法」都需要人授权后手工执行，脚本不会自动改机器。'

if ($Json) {
    Write-Output ''
    Write-Output '##JSON##'
    $payload = [pscustomobject]@{
        computer = $env:COMPUTERNAME
        user = $env:USERNAME
        timezone = $tzId
        powershell = $psVersion
        profile = $Profile
        results = $script:Results
    }
    try { Write-Output ($payload | ConvertTo-Json -Depth 5) } catch { Write-Output ('JSON 序列化失败: ' + $_.Exception.Message) }
}
