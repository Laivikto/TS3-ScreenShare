# 环境检查与依赖获取（固定版本，可重复构建）
param(
    [switch]$SkipDownloads
)
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'common.ps1')
$Root = Get-ProjectRoot
$Tools = Join-Path $Root '.tools'
$driveRoot = (Split-Path -Qualifier $Root) + '\'
$MingwDir = if ($env:TS3SS_TOOLS) { Join-Path $env:TS3SS_TOOLS 'mingw64' } else { Join-Path $driveRoot 'ts3ss-tools\mingw64' }
New-Item -ItemType Directory -Force $Tools | Out-Null
Initialize-ProjectEnv -Root $Root

$missing = New-Object System.Collections.Generic.List[string]

Write-Output '=== 系统信息 ==='
Write-Output ("OS: " + (Get-CimInstance Win32_OperatingSystem).Caption + " " + (Get-CimInstance Win32_OperatingSystem).Version + " " + $env:PROCESSOR_ARCHITECTURE)

Write-Output '=== 工具检查 ==='
$git = (Get-Command git.exe -ErrorAction SilentlyContinue)
if ($git) { Write-Output ("git: " + $git.Source) } else { $missing.Add('git'); Write-Output 'git: 缺失' }
$node = Find-Node
if ($node) { Write-Output ("node: " + $node + " (" + (& $node --version) + ")") } else { $missing.Add('node'); Write-Output 'node: 缺失（信令服务器运行与测试需要 Node.js 18+）' }

# 官方 TS3 SDK（固定提交）
$sdk = Join-Path $Root 'third_party\ts3sdk'
$sdkOk = Test-Path (Join-Path $sdk 'include\ts3_functions.h')
if (-not $sdkOk -and -not $SkipDownloads) {
    if ($git) {
        Write-Output '获取官方 TS3 Plugin SDK...'
        if (-not (Test-Path $sdk)) {
            & $git.Source clone https://github.com/teamspeak/ts3client-pluginsdk.git $sdk 2>&1 | Out-Null
        }
        if (Test-Path (Join-Path $sdk '.git')) {
            & $git.Source -C $sdk fetch --depth 1 origin 4aa90a53aa150cbf81e13bc97e68c0431b26499f 2>&1 | Out-Null
            & $git.Source -C $sdk checkout 4aa90a53aa150cbf81e13bc97e68c0431b26499f 2>&1 | Out-Null
        }
        $sdkOk = Test-Path (Join-Path $sdk 'include\ts3_functions.h')
    }
}
if ($sdkOk) { Write-Output ("TS3 SDK: " + $sdk + " (API 26 预期提交 4aa90a53)") } else { $missing.Add('third_party/ts3sdk'); Write-Output 'TS3 SDK: 缺失' }

# CMake
$cmake = Find-CMake -Root $Root
if (-not $cmake -and -not $SkipDownloads) {
    Write-Output '下载便携 CMake 4.5.1...'
    $zip = Join-Path $Tools 'cmake.zip'
    Invoke-WebRequest 'https://github.com/Kitware/CMake/releases/download/v4.5.1/cmake-4.5.1-windows-x86_64.zip' -OutFile $zip -UseBasicParsing
    Expand-Archive $zip -DestinationPath (Join-Path $Tools 'cmake') -Force
    $cmake = Find-CMake -Root $Root
}
if ($cmake) { Write-Output ("cmake: " + $cmake) } else { $missing.Add('cmake'); Write-Output 'cmake: 缺失' }

# Ninja
$ninja = Find-Ninja -Root $Root
if (-not $ninja -and -not $SkipDownloads) {
    Write-Output '下载 Ninja 1.13.2...'
    $zip = Join-Path $Tools 'ninja.zip'
    Invoke-WebRequest 'https://github.com/ninja-build/ninja/releases/download/v1.13.2/ninja-win.zip' -OutFile $zip -UseBasicParsing
    Expand-Archive $zip -DestinationPath (Join-Path $Tools 'ninja') -Force
    $ninja = Find-Ninja -Root $Root
}
if ($ninja) { Write-Output ("ninja: " + $ninja) } else { $missing.Add('ninja'); Write-Output 'ninja: 缺失' }

# .NET SDK 8
$dotnet = Find-Dotnet -Root $Root
$dotnetHasSdk = $false
if ($dotnet) {
    $sdks = & $dotnet --list-sdks 2>$null
    if ($sdks -match '8\.') { $dotnetHasSdk = $true }
}
if (-not $dotnetHasSdk -and -not $SkipDownloads) {
    Write-Output '下载便携 .NET SDK 8.0...'
    $dd = Join-Path $Tools 'dotnet'
    New-Item -ItemType Directory -Force $dd | Out-Null
    $inst = Join-Path $Tools 'dotnet-install.ps1'
    Invoke-WebRequest 'https://dot.net/v1/dotnet-install.ps1' -OutFile $inst -UseBasicParsing
    & powershell -NoProfile -ExecutionPolicy Bypass -File $inst -Channel 8.0 -InstallDir $dd -NoPath | Out-Null
    $dotnet = Find-Dotnet -Root $Root
    if ($dotnet) { $sdks = & $dotnet --list-sdks 2>$null; if ($sdks -match '8\.') { $dotnetHasSdk = $true } }
}
if ($dotnetHasSdk) { Write-Output ("dotnet: " + $dotnet + " (SDK 8 可用)") } else { $missing.Add('.NET SDK 8'); Write-Output 'dotnet: 缺失 .NET SDK 8' }

# MinGW-w64（必须位于无空格路径）
$gcc = Find-Gcc -Root $Root
if (-not $gcc -and -not $SkipDownloads) {
    Write-Output ("下载 MinGW-w64 (WinLibs GCC 16.2.0) 到无空格路径 " + $MingwDir + " ...")
    $parent = Split-Path -Parent $MingwDir
    New-Item -ItemType Directory -Force $parent | Out-Null
    $zip = Join-Path $parent 'mingw.zip'
    Invoke-WebRequest 'https://github.com/brechtsanders/winlibs_mingw/releases/download/16.2.0posix-23.1.3-14.0.0-ucrt-r3/winlibs-x86_64-posix-seh-gcc-16.2.0-llvm-23.1.3-mingw-w64ucrt-14.0.0-r3.zip' -OutFile $zip -UseBasicParsing
    $extract = Join-Path $parent 'extract'
    Expand-Archive $zip -DestinationPath $extract -Force
    Move-Item (Join-Path $extract 'mingw64') $MingwDir -Force
    Remove-Item $zip,$extract -Recurse -Force -ErrorAction SilentlyContinue
    $gcc = Find-Gcc -Root $Root
}
if ($gcc) {
    if ($gcc -match ' ') { Write-Output ("WARN: gcc 路径含空格，可能链接失败: " + $gcc) }
    Write-Output ("gcc: " + $gcc + " (" + ((& $gcc --version) | Select-Object -First 1) + ")")
} else { $missing.Add('MinGW-w64 gcc'); Write-Output 'gcc: 缺失' }

# WebView2 Runtime
$wv = Test-VsRuntime
if ($wv) { Write-Output ("WebView2 Runtime: " + $wv) } else { Write-Output 'WARN: 未检测到 WebView2 Runtime，请安装 Microsoft Edge WebView2 Runtime' }

# TS3 客户端（仅检查）
$ts3 = $null
$runningClient = Get-Process ts3client_win64 -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path
foreach ($p in @($env:TS3_CLIENT_EXE, $runningClient, 'C:\Program Files\TeamSpeak 3 Client\ts3client_win64.exe', 'C:\Program Files (x86)\TeamSpeak 3 Client\ts3client_win64.exe')) {
    if ($p -and (Test-Path -LiteralPath $p)) { $ts3 = $p; break }
}
if ($ts3) { Write-Output ("TeamSpeak 3 Client: " + $ts3) } else { Write-Output 'INFO: 未在常见路径找到 TeamSpeak 3 客户端（仅运行测试需要，不影响构建）' }

Write-Output ''
if ($missing.Count -eq 0) {
    Write-Output '环境检查通过：所需依赖齐全。'
    exit 0
} else {
    Write-Output ("以下依赖仍然缺失，请手动安装或检查网络后重试: " + ($missing -join ', '))
    exit 1
}
