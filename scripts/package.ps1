# 生成 V1.2.2 发布产物：单文件 TS3-ScreenShare.exe、官方 .ts3_plugin、发布 ZIP、源码 ZIP、中文文档与 SHA256
# 全部先在 build\package-122\out 构建校验，再发布到 dist\v1.2.2；不会在构建失败时删除已有发布。
. (Join-Path $PSScriptRoot 'common.ps1')
$Root = Get-ProjectRoot
Initialize-ProjectEnv -Root $Root
$Version = '1.2.2'
$Dist = Join-Path $Root ('dist\v' + $Version)
$Dll = Join-Path $Root 'build\plugin\bin\TS3ScreenShare_win64.dll'
$AppDir = Join-Path $Root 'build\app-122'
if (-not (Test-Path $Dll)) { throw '缺少插件 DLL，请先运行 scripts\build.ps1' }
if (-not (Test-Path (Join-Path $AppDir 'ScreenShare.exe'))) { throw '缺少辅助程序产物，请先运行 scripts\build.ps1' }
if (-not (Test-Path (Join-Path $AppDir 'wwwroot\net-core.js'))) { throw '辅助程序缺少 net-core.js，请先运行 scripts\build.ps1' }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function New-FilesOnlyZip([string]$SourceDir, [string]$OutZip) {
    if (Test-Path $OutZip) { Remove-Item -Force $OutZip }
    $zip = [System.IO.Compression.ZipFile]::Open($OutZip, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        $files = Get-ChildItem $SourceDir -Recurse -File -Force | Sort-Object FullName
        foreach ($f in $files) {
            $rel = $f.FullName.Substring($SourceDir.Length + 1).Replace('\', '/')
            $entry = $zip.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)
            $in = [System.IO.File]::OpenRead($f.FullName)
            try {
                $os = $entry.Open()
                try { $in.CopyTo($os) } finally { $os.Dispose() }
            } finally { $in.Dispose() }
        }
    } finally { $zip.Dispose() }
}

function Publish-One([string]$Src, [string]$Dst, [bool]$Required = $true) {
    $dir = Split-Path -Parent $Dst
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force $dir | Out-Null }
    if (Test-Path $Dst) {
        try { Remove-Item -Force $Dst -ErrorAction Stop }
        catch {
            $old = Join-Path $Root ('build\old-file-' + [Guid]::NewGuid().ToString('N') + '-' + (Split-Path $Dst -Leaf))
            try {
                Move-Item -Path $Dst -Destination $old -Force -ErrorAction Stop
                Write-Output ('旧文件被占用，已移到 build 暂存（不影响运行中的旧实例）：' + (Split-Path $Dst -Leaf))
            } catch {
                if ($Required) { throw ('无法替换发布文件（可能正在运行）：' + $Dst) }
                Write-Output ('WARN 无法替换占用中的文件，保留现有文件：' + $Dst)
                return $false
            }
        }
    }
    Copy-Item $Src $Dst -Force -ErrorAction Stop
    return $true
}

$Stage = Join-Path $Root 'build\package-122'
if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
$Out = Join-Path $Stage 'out'
New-Item -ItemType Directory -Force $Out | Out-Null
$Ts3Stage = Join-Path $Stage 'ts3'
$ZipStage = Join-Path $Stage 'zip\TS3-ScreenShare-win64'
$HelperRel = 'plugins\TS3ScreenShare'
foreach ($d in @($Ts3Stage, $ZipStage)) {
    New-Item -ItemType Directory -Force (Join-Path $d $HelperRel) | Out-Null
}

Copy-Item (Join-Path $Root 'packaging\package.ini') (Join-Path $Ts3Stage 'package.ini') -Force
Copy-Item (Join-Path $Root 'packaging\package.ini') (Join-Path $ZipStage 'package.ini') -Force

foreach ($stageRoot in @($Ts3Stage, $ZipStage)) {
    $plugDir = Join-Path $stageRoot 'plugins'
    New-Item -ItemType Directory -Force $plugDir | Out-Null
    Copy-Item $Dll (Join-Path $plugDir 'TS3ScreenShare_win64.dll') -Force
    $helperDst = Join-Path $stageRoot $HelperRel
    if (Test-Path $helperDst) { Remove-Item -Recurse -Force $helperDst }
    New-Item -ItemType Directory -Force $helperDst | Out-Null
    Copy-Item (Join-Path $AppDir '*') $helperDst -Recurse -Force
    Get-ChildItem $helperDst -Force | Where-Object { $_.Name -in @('signaling', 'docs', 'licenses', 'README.md', 'CHANGELOG.md', 'ScreenShare.pdb') } | ForEach-Object { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue }
    Get-ChildItem $helperDst -Recurse -Include '*.pdb','*.log','config.json' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    [System.IO.File]::WriteAllText((Join-Path $helperDst 'version.txt'), $Version + "`n", (New-Object System.Text.UTF8Encoding($false)))
    Copy-Item (Join-Path $Root 'licenses') (Join-Path $helperDst 'licenses') -Recurse -Force
    Copy-Item (Join-Path $Root 'docs') (Join-Path $helperDst 'docs') -Recurse -Force
    Copy-Item (Join-Path $Root 'README.md') (Join-Path $helperDst 'README.md') -Force
    Copy-Item (Join-Path $Root 'LICENSE') (Join-Path $helperDst 'LICENSE') -Force
    Copy-Item (Join-Path $Root 'CHANGELOG.md') (Join-Path $helperDst 'CHANGELOG.md') -Force
}

Copy-Item (Join-Path $Root 'README.md') (Join-Path $ZipStage 'README.md') -Force
Copy-Item (Join-Path $Root 'README.zh.md') (Join-Path $ZipStage 'README.zh.md') -Force
Copy-Item (Join-Path $Root 'LICENSE') (Join-Path $ZipStage 'LICENSE') -Force
Copy-Item (Join-Path $Root 'CHANGELOG.md') (Join-Path $ZipStage 'CHANGELOG.md') -Force
Copy-Item (Join-Path $Root 'docs') (Join-Path $ZipStage 'docs') -Recurse -Force
Copy-Item (Join-Path $Root 'licenses') (Join-Path $ZipStage 'licenses') -Recurse -Force

$shaManifest = Join-Path $Stage 'payload-sha256.txt'
$manifestLines = @()
foreach ($f in (Get-ChildItem (Join-Path $Ts3Stage 'plugins') -Recurse -File | Sort-Object FullName)) {
    $rel = $f.FullName.Substring((Join-Path $Ts3Stage 'plugins').Length + 1).Replace('\', '/')
    $hash = (Get-FileHash $f.FullName -Algorithm SHA256).Hash.ToLower()
    $manifestLines += ($hash + '  ' + $rel)
}
[System.IO.File]::WriteAllText($shaManifest, (($manifestLines -join "`n") + "`n"), (New-Object System.Text.UTF8Encoding($false)))

$Ts3PkgOut = Join-Path $Out 'TS3-ScreenShare.ts3_plugin'
$ZipPkgOut = Join-Path $Out 'TS3-ScreenShare-win64.zip'
$SourcePkgOut = Join-Path $Out 'TS3-ScreenShare-source.zip'
$ManagerOut = Join-Path $Out 'TS3-ScreenShare.exe'
$DocsOut = Join-Path $Out 'docs'
New-Item -ItemType Directory -Force $DocsOut | Out-Null
New-FilesOnlyZip -SourceDir $Ts3Stage -OutZip $Ts3PkgOut
New-FilesOnlyZip -SourceDir $ZipStage -OutZip $ZipPkgOut

$zip = [System.IO.Compression.ZipFile]::OpenRead($Ts3PkgOut)
$names = @($zip.Entries | ForEach-Object { $_.FullName.Replace('\', '/') })
$zip.Dispose()
$dirEntries = @($names | Where-Object { $_ -like '*/' })
if ($dirEntries.Count -gt 0) { throw ('官方插件包包含目录条目（package_inst 会解压失败）: ' + ($dirEntries -join ', ')) }
$required = @('package.ini', 'plugins/TS3ScreenShare_win64.dll', 'plugins/TS3ScreenShare/ScreenShare.exe',
    'plugins/TS3ScreenShare/cast.png','plugins/TS3ScreenShare/live.png','plugins/TS3ScreenShare/wwwroot/cast.png',
    'plugins/TS3ScreenShare/version.txt', 'plugins/TS3ScreenShare/default-config.json',
    'plugins/TS3ScreenShare/wwwroot/index.html', 'plugins/TS3ScreenShare/wwwroot/app.js',
    'plugins/TS3ScreenShare/wwwroot/net-core.js', 'plugins/TS3ScreenShare/wwwroot/app.css',
    'plugins/TS3ScreenShare/locales/zh-CN.json')
$missingReq = @()
foreach ($r in $required) { if (-not ($names -contains $r)) { $missingReq += $r } }
if ($missingReq.Count -gt 0) { throw ('安装包缺少必要文件: ' + ($missingReq -join ', ')) }
$sensitive = @($names | Where-Object { $_ -match '(^|/)(\.env|config\.json|screenshots|[^/]+\.log|\.git|signaling|node_modules|tests)(/|$)' })
if ($sensitive.Count -gt 0) { throw ('安装包疑似包含敏感/本地/废弃文件: ' + ($sensitive -join ', ')) }
$ini = Get-Content (Join-Path $Ts3Stage 'package.ini') -Encoding UTF8 -Raw
if ($ini -notmatch '(?m)^Version\s*=\s*1\.2\.2\s*$' -or $ini -notmatch '(?m)^Platforms\s*=\s*win64\s*$' -or $ini -notmatch '(?m)^Type\s*=\s*Plugin\s*$') { throw 'package.ini 字段不符合 V1.2.2 规范' }
Write-Output ("官方 .ts3_plugin 校验通过：共 " + $names.Count + " 个文件条目，无目录条目")

$SrcStage = Join-Path $Stage 'src\TS3-ScreenShare-source'
New-Item -ItemType Directory -Force $SrcStage | Out-Null
foreach ($d in @('app', 'plugin', 'core', 'relay-web', 'docs', 'installer', 'packaging', 'scripts', 'tests', 'licenses')) {
    $srcDir = Join-Path $Root $d
    if (-not (Test-Path $srcDir)) { continue }
    $dstDir = Join-Path $SrcStage $d
    New-Item -ItemType Directory -Force $dstDir | Out-Null
    Copy-Item (Join-Path $srcDir '*') $dstDir -Recurse -Force
    Get-ChildItem $dstDir -Recurse -Directory -Include 'obj', 'bin', 'node_modules', '__pycache__' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    Get-ChildItem $dstDir -Recurse -File -Include '*.log', '*.pdb', '*.exe', '*.dll', 'config.json' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
}
foreach ($f in @('README.md', 'README.zh.md', 'CHANGELOG.md', 'CMakeLists.txt', 'CMakePresets.json', 'LICENSE', 'NuGet.Config', '.gitignore')) {
    if (Test-Path (Join-Path $Root $f)) { Copy-Item (Join-Path $Root $f) (Join-Path $SrcStage $f) -Force }
}
Get-ChildItem $SrcStage -Recurse -Directory -Filter '.tools' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
New-FilesOnlyZip -SourceDir $SrcStage -OutZip $SourcePkgOut

$DocMap = @{
    'INSTALL.md' = '使用说明.md'
    'CHANGELOG.md' = '更新日志.md'
    'TEST_REPORT.md' = '安装卸载测试报告.md'
    'PERMISSION_ANALYSIS.md' = '权限问题分析报告.md'
    'KNOWN_ISSUES.md' = '已知问题.md'
}
foreach ($k in $DocMap.Keys) {
    $src = if ($k -eq 'CHANGELOG.md') { Join-Path $Root 'CHANGELOG.md' } else { Join-Path $Root ('docs\' + $k) }
    if (-not (Test-Path $src)) { throw ('缺少文档: ' + $src) }
    Copy-Item $src (Join-Path $DocsOut $DocMap[$k]) -Force
}

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw '未找到 .NET Framework csc.exe，无法编译安装维护程序' }
& $csc /nologo /target:winexe "/win32icon:$Root\app\cast.ico" /codepage:65001 /optimize+ "/win32manifest:$Root\installer\installer.manifest" "/out:$ManagerOut" "/resource:$Ts3PkgOut,TS3SS.payload.ts3_plugin" "/resource:$shaManifest,TS3SS.payload.sha256" /r:System.dll /r:System.Core.dll /r:System.Windows.Forms.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:System.Drawing.dll "$Root\installer\Installer.cs" "$Root\installer\InstallerForm.cs" 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $ManagerOut)) { throw '安装维护程序编译失败' }

New-Item -ItemType Directory -Force $Dist | Out-Null
Publish-One -Src $Ts3PkgOut -Dst (Join-Path $Dist 'TS3-ScreenShare.ts3_plugin') | Out-Null
Publish-One -Src $ZipPkgOut -Dst (Join-Path $Dist 'TS3-ScreenShare-win64.zip') | Out-Null
Publish-One -Src $SourcePkgOut -Dst (Join-Path $Dist 'TS3-ScreenShare-source.zip') | Out-Null
foreach ($k in $DocMap.Keys) { Publish-One -Src (Join-Path $DocsOut $DocMap[$k]) -Dst (Join-Path $Dist $DocMap[$k]) | Out-Null }
if (Test-Path (Join-Path $Dist 'licenses')) { Remove-Item -Recurse -Force (Join-Path $Dist 'licenses') }
Copy-Item (Join-Path $Root 'licenses') (Join-Path $Dist 'licenses') -Recurse -Force
$exeDst = Join-Path $Dist 'TS3-ScreenShare.exe'
$exePublished = Publish-One -Src $ManagerOut -Dst $exeDst -Required $false
if (-not $exePublished) { throw '安装管理器发布失败，请关闭已打开的目标版本并重试' }

if (Test-Path $exeDst) { & icacls "$exeDst" /setintegritylevel Medium 2>&1 | Out-Null }
$sumFiles = @(
    $exeDst,
    (Join-Path $Dist 'TS3-ScreenShare.ts3_plugin'),
    (Join-Path $Dist 'TS3-ScreenShare-win64.zip'),
    (Join-Path $Dist 'TS3-ScreenShare-source.zip'),
    (Join-Path $Dist '使用说明.md'),
    (Join-Path $Dist '更新日志.md'),
    (Join-Path $Dist '安装卸载测试报告.md'),
    (Join-Path $Dist '权限问题分析报告.md'),
    (Join-Path $Dist '已知问题.md'))
$sums = @()
foreach ($f in $sumFiles) {
    if (-not (Test-Path $f)) { throw ('缺少发布文件: ' + $f) }
    $hash = (Get-FileHash $f -Algorithm SHA256).Hash.ToLower()
    $sums += ($hash + '  ' + (Split-Path -Leaf $f))
}
$sumPath = Join-Path $Dist 'SHA256SUMS.txt'
[IO.File]::WriteAllText($sumPath, (($sums -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))

foreach ($f in $sumFiles) { Write-Output ('发布: ' + (Split-Path -Leaf $f)) }
Write-Output '发布: SHA256SUMS.txt'
Write-Output ('SHA256: ' + (($sums | ForEach-Object { ($_ -split '  ')[0] }) -join ', '))
try { Remove-Item -Recurse -Force $Stage -ErrorAction Stop } catch { Write-Output ('WARN 临时目录未完全清理: ' + $_.Exception.Message) }

