# TS3-ScreenShare 构建脚本公共函数（PowerShell 5.1+）
$ErrorActionPreference = 'Stop'

function Get-ProjectRoot {
    return (Split-Path -Parent $PSScriptRoot)
}

function Initialize-ProjectEnv {
    param([string]$Root)
    if (-not $Root) { $Root = Get-ProjectRoot }
    $tmp = Join-Path $Root '.tools\tmp'
    New-Item -ItemType Directory -Force $tmp | Out-Null
    $env:TEMP = $tmp
    $env:TMP  = $tmp
    $appData = Join-Path $Root '.tools\appdata'
    New-Item -ItemType Directory -Force (Join-Path $appData 'Roaming') | Out-Null
    New-Item -ItemType Directory -Force (Join-Path $appData 'Local') | Out-Null
    # 仅影响本脚本启动的子进程（dotnet 隔离的 NuGet/CLI 配置位置）
    $env:APPDATA = Join-Path $appData 'Roaming'
    $env:LOCALAPPDATA = Join-Path $appData 'Local'
    $env:NUGET_PACKAGES = Join-Path $Root '.tools\nuget'
    $env:DOTNET_CLI_HOME = Join-Path $Root '.tools\dotnet-home'
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
    $env:DOTNET_NOLOGO = '1'
}

function Find-Gcc {
    param([string]$Root)
    $cands = @()
    if ($env:TS3SS_MINGW) { $cands += (Join-Path $env:TS3SS_MINGW 'gcc.exe'); $cands += (Join-Path $env:TS3SS_MINGW 'bin\gcc.exe') }
    $cands += (Join-Path $Root '.tools\mingw\mingw64\bin\gcc.exe')
    $driveRoot = (Split-Path -Qualifier $Root) + '\'
    $cands += (Join-Path $driveRoot 'ts3ss-tools\mingw64\bin\gcc.exe')
    $cands += 'C:\ts3ss-tools\mingw64\bin\gcc.exe'
    $cmd = Get-Command gcc.exe -ErrorAction SilentlyContinue
    if ($cmd) { $cands += $cmd.Source }
    foreach ($c in $cands) {
        if ($c -and (Test-Path $c)) { return (Resolve-Path $c).Path }
    }
    return $null
}

function Find-CMake {
    param([string]$Root)
    $c = Join-Path $Root '.tools\cmake\cmake-4.5.1-windows-x86_64\bin\cmake.exe'
    if (Test-Path $c) { return $c }
    $cmd = Get-Command cmake.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Find-Ninja {
    param([string]$Root)
    $c = Join-Path $Root '.tools\ninja\ninja.exe'
    if (Test-Path $c) { return $c }
    $cmd = Get-Command ninja.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Find-Dotnet {
    param([string]$Root)
    $c = Join-Path $Root '.tools\dotnet\dotnet.exe'
    if (Test-Path $c) { return $c }
    $cmd = Get-Command dotnet.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Find-Node {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @('C:\Program Files\nodejs\node.exe')
    foreach ($c in $candidates) { if (Test-Path $c) { return $c } }
    return $null
}

function Test-VsRuntime {
    $keys = @(
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
        'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
        'HKCU:\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    )
    foreach ($k in $keys) {
        try {
            $p = Get-ItemProperty $k -ErrorAction Stop
            if ($p.pv) { return $p.pv }
        } catch { }
    }
    return $null
}
