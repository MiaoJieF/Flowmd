# Packages the release executable into a portable zip.
# Portable mode is activated by the `Flowmd.portable` marker file next to Flowmd.exe:
# recovery drafts and the WebView2 profile (settings / localStorage) then live in FlowmdData/.
param(
  [string]$Version = "0.1.0"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$releaseDir = Join-Path $root "src-tauri\target\release"
$exeCandidates = @(
  (Join-Path $releaseDir "Flowmd.exe"),
  (Join-Path $releaseDir "flowmd.exe")
)
$exe = $exeCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $exe) {
  throw "Release executable not found under $releaseDir. Run 'pnpm tauri build' first."
}

$outRoot = Join-Path $root "release"
$stage = Join-Path $outRoot "Flowmd"
if (Test-Path -LiteralPath $stage) {
  Remove-Item -LiteralPath $stage -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $stage | Out-Null

Copy-Item -LiteralPath $exe -Destination (Join-Path $stage "Flowmd.exe")
# Marker file: presence (not content) enables portable mode.
[System.IO.File]::WriteAllText((Join-Path $stage "Flowmd.portable"), "")
$readme = @"
Flowmd $Version 便携版
======================

1. 解压整个 Flowmd 文件夹到任意可写目录（U 盘、同步盘、普通文件夹均可），双击 Flowmd.exe 运行。
2. 同目录下的 Flowmd.portable 是便携模式标记文件，请勿删除。
3. 便携模式下，恢复草稿、设置偏好与 WebView2 数据都保存在同目录的 FlowmdData 文件夹中，
   不会写入 %APPDATA% / %LOCALAPPDATA%。FlowmdData 可随文件夹一起拷贝迁移；删除它即恢复初始设置。
4. 若要关联 .md / .markdown / .mdz 文件或自动更新，请使用 NSIS 安装版（Flowmd_${Version}_x64-setup.exe）。
5. 便携版不会自动安装文件关联；更新请下载新版便携 zip 并覆盖本文件夹（保留 FlowmdData）。
"@
[System.IO.File]::WriteAllText((Join-Path $stage "README.txt"), $readme, [System.Text.UTF8Encoding]::new($false))

$zip = Join-Path $outRoot "Flowmd_${Version}_x64_portable.zip"
if (Test-Path -LiteralPath $zip) {
  Remove-Item -LiteralPath $zip -Force
}
Compress-Archive -LiteralPath $stage -DestinationPath $zip -CompressionLevel Optimal
Write-Output "Portable package: $zip ($([math]::Round((Get-Item -LiteralPath $zip).Length / 1MB, 2)) MB)"