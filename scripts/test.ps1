# 自动化测试：协议工具单元测试、前端语法、DLL 导出与产物检查
param([switch]$BrowserTests)
. (Join-Path $PSScriptRoot 'common.ps1')
$Root = Get-ProjectRoot
Initialize-ProjectEnv -Root $Root
$results = New-Object System.Collections.Generic.List[string]
$failCount = 0

function Add-Result([string]$Name, [bool]$Ok, [string]$Detail) {
    $status = if ($Ok) { 'PASS' } else { 'FAIL' }
    $line = "[$status] $Name" + $(if ($Detail) { " - $Detail" } else { '' })
    $results.Add($line)
    Write-Output $line
    if (-not $Ok) { $script:failCount++ }
}

$node = Find-Node
$gcc = Find-Gcc -Root $Root

# 1. 前端 JS 语法检查（V1.1.2 不再包含独立信令服务器，无 HTTP/WS 信令测试）
if ($node) {
    $out = & $node --check (Join-Path $Root 'app\wwwroot\app.js') 2>&1
    Add-Result 'app/wwwroot/app.js 语法检查' ($LASTEXITCODE -eq 0) (($out | Out-String).Trim())
} else {
    Add-Result 'app/wwwroot/app.js 语法检查' $false 'node 未找到'
}

# 3. 协议工具单元测试（C）
if ($gcc) {
    $exe = Join-Path $Root 'build\test_util.exe'
    $args = @((Join-Path $Root 'tests\unit\test_util.c'), (Join-Path $Root 'plugin\src\util.c'), '-I', (Join-Path $Root 'plugin\src'), '-o', $exe, '-lbcrypt', '-lshell32', '-ladvapi32')
    & $gcc @args 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0 -and (Test-Path $exe)) {
        $out = & $exe 2>&1
        $code = $LASTEXITCODE
        $sum = ($out | Select-String -Pattern 'SUMMARY' | Select-Object -Last 1)
        Add-Result 'tests/unit/test_util.c' ($code -eq 0) ("exit=$code " + $sum)
    } else {
        Add-Result 'tests/unit/test_util.c' $false '编译失败'
    }
} else {
    Add-Result 'tests/unit/test_util.c' $false 'gcc 未找到'
}

# 3b. TS3 信令分片协议单元测试（C）
if ($gcc) {
    $exe2 = Join-Path $Root 'build\test_sig_proto.exe'
    $args2 = @((Join-Path $Root 'tests\unit\test_sig_proto.c'), (Join-Path $Root 'plugin\src\sig_proto.c'), (Join-Path $Root 'plugin\src\util.c'), '-I', (Join-Path $Root 'plugin\src'), '-o', $exe2, '-lbcrypt', '-lshell32', '-ladvapi32')
    & $gcc @args2 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0 -and (Test-Path $exe2)) {
        $out = & $exe2 2>&1
        $code = $LASTEXITCODE
        $sum = ($out | Select-String -Pattern 'SUMMARY' | Select-Object -Last 1)
        Add-Result 'tests/unit/test_sig_proto.c' ($code -eq 0) ("exit=$code " + $sum)
    } else {
        Add-Result 'tests/unit/test_sig_proto.c' $false '编译失败'
    }
} else {
    Add-Result 'tests/unit/test_sig_proto.c' $false 'gcc 未找到'
}

# 3c. 协议/状态机/前端逻辑测试（Node）
if ($node) {
    $out = & $node (Join-Path $Root 'tests\unit\sig_protocol_test.mjs') $Root 2>&1
    $code = $LASTEXITCODE
    $sum = ($out | Select-String -Pattern 'SUMMARY' | Select-Object -Last 1)
    Add-Result 'tests/unit/sig_protocol_test.mjs' ($code -eq 0) ("exit=$code " + $sum)
} else {
    Add-Result 'tests/unit/sig_protocol_test.mjs' $false 'node 未找到'
}

# 3d. STUN 池/健康恢复/候选/恢复计划/诊断/脱敏纯逻辑测试（Node）
if ($node) {
    $out = & $node (Join-Path $Root 'tests\unit\net_core_test.mjs') 2>&1
    $code = $LASTEXITCODE
    $sum = ($out | Select-String -Pattern 'SUMMARY' | Select-Object -Last 1)
    Add-Result 'tests/unit/net_core_test.mjs' ($code -eq 0) ("exit=$code " + $sum)
} else {
    Add-Result 'tests/unit/net_core_test.mjs' $false 'node 未找到'
}

# 3e. 配置迁移/白名单测试（C#，真实编译 app/HostConfig.cs）
$dotnet = Find-Dotnet -Root $Root
if ($dotnet) {
    $out = & $dotnet run --project (Join-Path $Root 'tests\config_test\ConfigTest.csproj') -c Release 2>&1
    $code = $LASTEXITCODE
    $sum = ($out | Select-String -Pattern 'SUMMARY' | Select-Object -Last 1)
    Add-Result 'tests/config_test (HostConfig migration/whitelist)' ($code -eq 0) ("exit=$code " + $sum)
} else {
    Add-Result 'tests/config_test (HostConfig migration/whitelist)' $false 'dotnet 未找到'
}

# 默认开播不应依赖独立信令服务器
if ($node) {
    $out = & $node (Join-Path $Root 'tests\unit\start_offline_test.mjs') (Join-Path $Root 'app\wwwroot\app.js') (Join-Path $Root 'app\wwwroot\net-core.js') 2>&1
    Add-Result 'TS3 offline share start' ($LASTEXITCODE -eq 0) (($out | Out-String).Trim())
}

if ($BrowserTests) {
    Push-Location $Root
    try {
        foreach ($suite in @('tests/preview_ui.cjs', 'tests/media_loopback.cjs')) {
            $out = & $node $suite 2>&1
            Add-Result $suite ($LASTEXITCODE -eq 0) (($out | Out-String).Trim())
        }
    } finally { Pop-Location }
}

# 4. 插件 DLL 导出验证
$dll = Join-Path $Root 'build\plugin\bin\TS3ScreenShare_win64.dll'
if (-not (Test-Path $dll)) {
    Add-Result '插件 DLL 导出验证' $false '缺少 build\plugin\bin\TS3ScreenShare_win64.dll（请先运行 build.ps1）'
} else {
    Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Ts3DllCheck {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr LoadLibrary(string path);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Ansi)] public static extern IntPtr GetProcAddress(IntPtr h, string name);
  [DllImport("kernel32.dll")] public static extern bool FreeLibrary(IntPtr h);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)] public delegate int IntFn();
}
"@
    $h = [Ts3DllCheck]::LoadLibrary($dll)
    $required = @('ts3plugin_name','ts3plugin_version','ts3plugin_apiVersion','ts3plugin_author','ts3plugin_description',
                  'ts3plugin_setFunctionPointers','ts3plugin_registerPluginID','ts3plugin_init','ts3plugin_shutdown',
                  'ts3plugin_initMenus','ts3plugin_onMenuItemEvent','ts3plugin_initHotkeys','ts3plugin_onHotkeyEvent',
                  'ts3plugin_onConnectStatusChangeEvent','ts3plugin_onClientMoveEvent','ts3plugin_onPluginCommandEvent')
    $missing = @()
    if ($h -ne [IntPtr]::Zero) {
        foreach ($fn in $required) { if ([Ts3DllCheck]::GetProcAddress($h, $fn) -eq [IntPtr]::Zero) { $missing += $fn } }
        $p = [Ts3DllCheck]::GetProcAddress($h, 'ts3plugin_apiVersion')
        $api = if ($p -ne [IntPtr]::Zero) { $d = [Runtime.InteropServices.Marshal]::GetDelegateForFunctionPointer($p, [Ts3DllCheck+IntFn]); $d.Invoke() } else { -1 }
        [Ts3DllCheck]::FreeLibrary($h) | Out-Null
        Add-Result '插件 DLL 导出验证' ($missing.Count -eq 0 -and $api -eq 26) ("apiVersion=$api missing=" + ($missing -join ','))
    } else {
        Add-Result '插件 DLL 导出验证' $false 'LoadLibrary 失败'
    }
}

# 5. 产物完整性
$appExe = Join-Path $Root 'build\app-125\ScreenShare.exe'
$appOk = (Test-Path $appExe) -and (Test-Path (Join-Path $Root 'build\app-125\wwwroot\index.html')) -and (Test-Path (Join-Path $Root 'build\app-125\locales\zh-CN.json'))
Add-Result '辅助程序产物完整性' $appOk 'ScreenShare.exe + wwwroot + locales'

# 6. 标准测试包文件检查（若已打包）
$pkg = Join-Path $Root 'dist\v1.2.5\TS3-ScreenShare.ts3_plugin'
if (Test-Path $pkg) { Add-Result '发布安装包存在' $true (Get-Item $pkg).FullName }

# 7. 安装维护回归（对最终单文件 TS3-ScreenShare.exe 实测；测试 EXE 需 Medium 完整性）
$mgr = Join-Path $Root 'dist\v1.2.5\TS3-ScreenShare.exe'
if (Test-Path $mgr) {
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $regExe = Join-Path $Root 'build\InstallerRegression.exe'
    & $csc /nologo /platform:x64 "/out:$regExe" /r:System.dll /r:System.Core.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll (Join-Path $Root 'tests\InstallerRegression.cs') 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0 -and (Test-Path $regExe)) {
        & icacls $regExe /setintegritylevel Medium 2>&1 | Out-Null
        $td = Join-Path $env:LOCALAPPDATA ('Temp\TS3S-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
        New-Item -ItemType Directory -Force $td | Out-Null
        $oldTemp = $env:TEMP; $oldTmp = $env:TMP
        $env:TEMP = $td; $env:TMP = $td
        try {
            $out = & $regExe $mgr 2>&1
            $code = $LASTEXITCODE
            $pass = @($out | Select-String -Pattern '^PASS ').Count
            $fail = @($out | Select-String -Pattern '^FAIL ').Count
            Add-Result 'tests/InstallerRegression.cs' ($code -eq 0) ("exit=$code PASS=$pass FAIL=$fail")
        } finally {
            $env:TEMP = $oldTemp; $env:TMP = $oldTmp
            Remove-Item -Recurse -Force $td -ErrorAction SilentlyContinue
        }
    } else {
        Add-Result 'tests/InstallerRegression.cs' $false '编译失败'
    }
} else {
    Add-Result 'tests/InstallerRegression.cs' $false '缺少 dist\v1.2.5\TS3-ScreenShare.exe（请先打包）'
}

$reportPath = Join-Path $Root 'build\test-results.txt'
New-Item -ItemType Directory -Force (Split-Path -Parent $reportPath) | Out-Null
$lines = @("TS3-ScreenShare test results $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')", '') + $results + @('', "FAILURES=$failCount")
Set-Content -Path $reportPath -Value $lines -Encoding UTF8
Write-Output ("测试完成：失败项 = " + $failCount + "；报告：" + $reportPath)
if ($failCount -gt 0) { exit 1 } else { exit 0 }
