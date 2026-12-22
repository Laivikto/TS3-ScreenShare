# 开发调试安装：把插件 DLL 与辅助程序复制到 TeamSpeak 3 用户插件目录
param(
    [string]$Ts3ConfigDir = (Join-Path $env:APPDATA 'TS3Client'),
    [switch]$NoBackup
)
. (Join-Path $PSScriptRoot 'common.ps1')
$Root = Get-ProjectRoot
$dll = Join-Path $Root 'build\plugin\bin\TS3ScreenShare_win64.dll'
$appDir = Join-Path $Root 'build\app-122'
if (-not (Test-Path $dll)) { throw '缺少 build\plugin\bin\TS3ScreenShare_win64.dll，请先运行 build.ps1' }
if (-not (Test-Path (Join-Path $appDir 'ScreenShare.exe'))) { throw '缺少 build\app-122\ScreenShare.exe，请先运行 build.ps1' }

if (Get-Process ts3client_win64 -ErrorAction SilentlyContinue) {
    Write-Output 'WARN: TeamSpeak 3 正在运行，DLL 可能被占用；请退出 TS3 后再安装，或安装后重启 TS3。'
}
$plugins = Join-Path $Ts3ConfigDir 'plugins'
New-Item -ItemType Directory -Force $plugins | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$dstDll = Join-Path $plugins 'TS3ScreenShare_win64.dll'
if ((Test-Path $dstDll) -and -not $NoBackup) { Copy-Item $dstDll ($dstDll + '.bak-' + $stamp) -Force }
Copy-Item $dll $dstDll -Force

$dstHelper = Join-Path $plugins 'TS3ScreenShare'
if (Test-Path $dstHelper) {
    if (-not $NoBackup) {
        $bak = Join-Path $plugins ('TS3ScreenShare.bak-' + $stamp)
        Move-Item $dstHelper $bak -Force
        Write-Output ('旧辅助程序目录已备份到: ' + $bak)
    } else {
        Remove-Item -Recurse -Force $dstHelper
    }
}
Copy-Item $appDir $dstHelper -Recurse -Force
# 许可证与信令服务器
Copy-Item (Join-Path $Root 'licenses') (Join-Path $dstHelper 'licenses') -Recurse -Force
$sigDir = Join-Path $dstHelper 'signaling'
New-Item -ItemType Directory -Force $sigDir | Out-Null
foreach ($f in @('server.js', 'package.json', 'Dockerfile', 'docker-compose.yml', '.env.example', 'README.md')) {
    $src = Join-Path $Root ('signaling\' + $f)
    if (Test-Path $src) { Copy-Item $src (Join-Path $sigDir $f) -Force }
}
Write-Output ('插件已安装到: ' + $plugins)
Write-Output ('辅助程序目录: ' + $dstHelper)
Write-Output '请重启 TeamSpeak 3 使插件生效；默认信令服务器地址 ws://127.0.0.1:8080（可在辅助程序“网络设置”修改）。'
