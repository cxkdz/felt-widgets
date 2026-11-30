param([string]$Installer = '')
$ErrorActionPreference = 'Stop'
$sourceRoot = Split-Path -Parent $PSScriptRoot
$version = (Get-Content (Join-Path $sourceRoot 'package.json') -Raw | ConvertFrom-Json).version
if (-not $Installer) { $Installer = Join-Path $sourceRoot "dist\FeltBoard-Setup-$version-x64.exe" }
if (-not (Test-Path -LiteralPath $Installer)) { throw 'Build the installer first.' }
if (Test-Path 'HKCU:\Software\FeltBoard') { throw 'An installed copy already exists. Run this acceptance test only on a profile without an installed copy.' }
$reportRoot = Join-Path $sourceRoot 'verification\installer-acceptance'
New-Item -ItemType Directory -Path $reportRoot -Force | Out-Null
$installRoot = Join-Path $env:LOCALAPPDATA 'Programs\FeltBoard-Acceptance\安装 测试'
if (Test-Path -LiteralPath $installRoot) { throw 'Acceptance install folder exists; inspect it before reuse.' }
$dataRoot = Join-Path (Split-Path $env:LOCALAPPDATA -Parent) ('LocalLow\FeltBoard-InstallerAcceptance-' + [Guid]::NewGuid().ToString('N'))
$testHome = Join-Path $dataRoot 'selftest-home'
New-Item -ItemType Directory -Path $testHome -Force | Out-Null
Set-Content -LiteralPath (Join-Path $dataRoot 'acceptance-preserve.txt') -Value 'Installer must preserve user data.' -Encoding utf8
$names = @('FELT_DATA_DIR','PATH','USERPROFILE','APPDATA','LOCALAPPDATA','DOTNET_BUNDLE_EXTRACT_BASE_DIR','ELECTRON_RUN_AS_NODE')
$previous = @{}
foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name,'Process') }
try {
  $env:FELT_DATA_DIR = $dataRoot
  $env:USERPROFILE = $testHome
  $env:APPDATA = Join-Path $testHome 'AppData\Roaming'
  $env:LOCALAPPDATA = Join-Path $testHome 'AppData\Local'
  New-Item -ItemType Directory -Path $env:APPDATA,$env:LOCALAPPDATA -Force | Out-Null
  $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
  $env:ELECTRON_RUN_AS_NODE = '1' # The native launcher must remove this inherited host value.
  Write-Output 'Installing silently to a Chinese path containing spaces, without system Node or .NET on PATH...'
  $process = Start-Process -FilePath $Installer -ArgumentList "/S /NOSHORTCUTS /D=$installRoot" -WindowStyle Hidden -Wait -PassThru
  if ($process.ExitCode -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $installRoot 'FeltBoard.exe'))) { throw "Silent install failed: $($process.ExitCode)" }
  foreach ($run in 1,2) {
    Write-Output "Running installed native launcher acceptance pass $run..."
    $process = Start-Process -FilePath (Join-Path $installRoot 'FeltBoard.exe') -ArgumentList '--distribution-selftest' -WindowStyle Hidden -Wait -PassThru
    $resultFile = Join-Path $dataRoot 'distribution-selftest.json'
    if (Test-Path -LiteralPath $resultFile) { Copy-Item -LiteralPath $resultFile -Destination (Join-Path $reportRoot "run-$run.json") -Force }
    if ($process.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $resultFile)) { throw "Installed smoke pass $run failed: $($process.ExitCode); inspect isolated data root: $dataRoot" }
    $result = Get-Content -LiteralPath $resultFile -Raw | ConvertFrom-Json
    if (-not $result.passed) { throw "Installed smoke report failed on pass $run" }
    Write-Output "Pass $run succeeded."
  }
  Write-Output 'Uninstalling and checking that user data remains...'
  $process = Start-Process -FilePath (Join-Path $installRoot 'Uninstall.exe') -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw "Uninstall failed: $($process.ExitCode)" }
  if (Test-Path -LiteralPath (Join-Path $installRoot 'FeltBoard.exe')) { throw 'Uninstall left program executable.' }
  if (Test-Path 'HKCU:\Software\FeltBoard') { throw 'Uninstall left its registration.' }
  if (-not (Test-Path -LiteralPath (Join-Path $dataRoot 'acceptance-preserve.txt'))) { throw 'Uninstall removed user data.' }
  $summary = [ordered]@{ passed=$true; noSystemNodeOnPath=$true; inheritedElectronRunAsNodeRemoved=$true; chineseAndSpacedInstallPath=$true; firstStart=$true; restartPersistence=$true; uninstall=$true; userDataPreserved=$true; sha256=(Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLower(); isolatedDataRoot=$dataRoot }
  $summary | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $reportRoot 'summary.json') -Encoding utf8
  $summary | ConvertTo-Json
} finally {
  foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name,$previous[$name],'Process') }
}
