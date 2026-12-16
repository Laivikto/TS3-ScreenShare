# 开发调试卸载：仅删除本插件文件；默认保留个人配置（-PurgeConfig 可一并删除）
param(
    [string]$Ts3ConfigDir = (Join-Path $env:APPDATA 'TS3Client'),
    [switch]$PurgeConfig
)
$Root = Get-ProjectRoot
$plugins = Join-Path $Ts3ConfigDir 'plugins'
$dll = Join-Path $plugins 'TS3ScreenShare_win64.dll'
$helper = Join-Path $plugins 'TS3ScreenShare'
if (Get-Process ts3client_win64 -ErrorAction SilentlyContinue) {
    Write-Output 'WARN: TeamSpeak 3 正在运行；请先退出 TS3（不要强制结束正在使用的客户端），再执行卸载。'
    exit 1
}
if (Test-Path $dll) { Remove-Item $dll -Force; Write-Output ('已删除 ' + $dll) } else { Write-Output '插件 DLL 不存在（可能已卸载）' }
if (Test-Path $helper) { Remove-Item -Recurse -Force $helper; Write-Output ('已删除 ' + $helper) }
if ($PurgeConfig) {
    $data = if ($env:TS3SS_DATA_DIR) { $env:TS3SS_DATA_DIR } else { Join-Path $env:APPDATA 'TS3ScreenShare' }
    if (Test-Path $data) { Remove-Item -Recurse -Force $data; Write-Output ('已删除个人配置与日志目录 ' + $data) }
} else {
    Write-Output '个人设置与日志已保留在 %APPDATA%\TS3ScreenShare（如需清理请添加 -PurgeConfig 或手动删除）。'
}
Write-Output '卸载完成。TS3 原有语音配置、服务器与用户身份文件未被修改。'
