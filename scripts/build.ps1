# 编译 TS3 插件 DLL 与独立辅助程序（Windows x64）
param(
    [ValidateSet('Debug', 'Release')]
    [string]$Configuration = 'Release',
    [switch]$SkipApp
)
. (Join-Path $PSScriptRoot 'common.ps1')
$Root = Get-ProjectRoot
Initialize-ProjectEnv -Root $Root

$gcc = Find-Gcc -Root $Root
$cmake = Find-CMake -Root $Root
$ninja = Find-Ninja -Root $Root
$dotnet = Find-Dotnet -Root $Root
if (-not $gcc) { throw '未找到 gcc（请先运行 scripts\setup.ps1）' }
if ($gcc -match ' ') { throw ('gcc 路径含空格会导致链接失败，请将 MinGW 放到无空格路径: ' + $gcc) }
if (-not $cmake) { throw '未找到 cmake（请先运行 scripts\setup.ps1）' }
if (-not $ninja) { throw '未找到 ninja（请先运行 scripts\setup.ps1）' }
if (-not (Test-Path (Join-Path $Root 'third_party\ts3sdk\include\ts3_functions.h'))) { throw '缺少 TS3 SDK，请先运行 scripts\setup.ps1' }

$gccBin = Split-Path -Parent $gcc
$env:Path = $gccBin + ';' + (Split-Path -Parent $ninja) + ';' + $env:Path

$buildPlugin = Join-Path $Root 'build\plugin'
New-Item -ItemType Directory -Force $buildPlugin | Out-Null
# 先编译版本资源（项目路径含空格时 CMake 自带 RC 规则会拆错 include 路径，手工调用 windres 更可靠）
$windres = Join-Path $gccBin 'windres.exe'
if (Test-Path $windres) {
    $res = Join-Path $buildPlugin 'ts3plugin.res'
    & $windres -O coff -i (Join-Path $Root 'plugin\ts3plugin.rc') -o $res 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $res)) { throw '版本资源 windres 编译失败' }
}
Write-Output '=== 配置并编译插件 DLL ==='
& $cmake -S $Root -B $buildPlugin -G Ninja "-DCMAKE_BUILD_TYPE=$Configuration" "-DCMAKE_C_COMPILER=$gcc" "-DCMAKE_MAKE_PROGRAM=$ninja"
if ($LASTEXITCODE -ne 0) { throw 'CMake 配置失败' }
& $cmake --build $buildPlugin
if ($LASTEXITCODE -ne 0) { throw '插件编译失败' }
$dll = Join-Path $buildPlugin 'bin\TS3ScreenShare_win64.dll'
if (-not (Test-Path $dll)) { throw ('插件 DLL 未生成: ' + $dll) }
Write-Output ("插件 DLL: " + $dll + " (" + (Get-Item $dll).Length + " 字节)")

if (-not $SkipApp) {
    if (-not $dotnet) { throw '未找到 dotnet（请先运行 scripts\setup.ps1）' }
    $outDir = Join-Path $Root 'build\app-122'
    if (Test-Path $outDir) {
        $running = Get-Process ScreenShare -ErrorAction SilentlyContinue
        if ($running) { Write-Output 'WARN: 检测到 ScreenShare.exe 正在运行，可能锁定 build\app-122 中文件；建议先关闭。' }
    }
    Write-Output '=== 发布辅助程序（自包含 .NET 8，win-x64）==='
    & $dotnet publish (Join-Path $Root 'app\ScreenShare.csproj') -c $Configuration -r win-x64 --self-contained true -o $outDir
    if ($LASTEXITCODE -ne 0) { throw '辅助程序发布失败' }
    $exe = Join-Path $outDir 'ScreenShare.exe'
    if (-not (Test-Path $exe)) { throw ('辅助程序未生成: ' + $exe) }
    if (-not (Test-Path (Join-Path $outDir 'wwwroot\index.html'))) { throw '辅助程序缺少 wwwroot 资源' }
    Write-Output ("辅助程序: " + $exe + " (" + (Get-Item $exe).Length + " 字节)")
    # 工作区/目录可能带 Low 完整性标签，EXE 会继承标签并以 Low Integrity 运行（无法写用户 AppData）
    & icacls $exe /setintegritylevel Medium 2>&1 | Out-Null
}

Write-Output '构建完成。'
