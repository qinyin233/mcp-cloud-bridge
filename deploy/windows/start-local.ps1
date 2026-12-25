param(
  [string]$Protocol = "http2",
  [string]$TunnelName = "dot-bridge"
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dataDir = Join-Path $projectRoot 'data'
$cfExe = Join-Path $projectRoot 'bin\cloudflared.exe'
$cfCfg = Join-Path $projectRoot 'cloudflared\config.yml'

$useTunnel = Test-Path -LiteralPath $cfCfg -PathType Leaf
if ($useTunnel -and !(Test-Path -LiteralPath $cfExe -PathType Leaf)) {
  $inPath = Get-Command cloudflared.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($inPath) {
    $cfExe = $inPath.Source
  } else {
    throw "Missing cloudflared binary. Place cloudflared.exe in bin\ or install it on PATH."
  }
}
. (Join-Path $PSScriptRoot 'instance.ps1')
$bridgeEntry = Join-Path $projectRoot 'src\server.mjs'
$nodeExe = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (!$nodeExe) { throw 'Node.js 22.22.1 or later is required on PATH.' }
& $nodeExe --no-warnings=ExperimentalWarning (Join-Path $projectRoot 'deploy\prepare.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Bridge startup checks failed.' }
Protect-BridgeDataDirectory
$existingBridge = Get-BridgeInstance 'bridge'
$existingCf = Get-BridgeInstance 'cloudflared'
if ($existingBridge) {
  Write-Host "Local bridge already running (PID $($existingBridge.Id))"
} else {
  $originalConfig = $env:DOT_BRIDGE_CONFIG
  try {
    if ($originalConfig) { $env:DOT_BRIDGE_CONFIG = (Resolve-Path -LiteralPath $originalConfig).ProviderPath }
    $p = Start-Process -FilePath $nodeExe `
      -ArgumentList '--no-warnings=ExperimentalWarning', ('"' + $bridgeEntry + '"') `
      -WorkingDirectory $projectRoot `
      -RedirectStandardOutput (Join-Path $dataDir 'bridge.out.log') `
      -RedirectStandardError (Join-Path $dataDir 'bridge.err.log') `
      -WindowStyle Hidden `
      -PassThru
  } finally {
    $env:DOT_BRIDGE_CONFIG = $originalConfig
  }
  Start-Sleep -Milliseconds 800
  if ($p.HasExited) { throw 'Bridge failed to start. Check data\bridge.err.log' }
  Save-BridgeInstance 'bridge' $p $bridgeEntry
  Write-Host "Local bridge started (PID $($p.Id))"
}

if ($existingCf) {
  Write-Host "Local cloudflared already running (PID $($existingCf.Id))"
} elseif (!$useTunnel) {
  Write-Host "Skipping cloudflared because $cfCfg was not found."
} else {
  $c = Start-Process -FilePath $cfExe `
    -ArgumentList 'tunnel', '--no-autoupdate', '--loglevel', 'warn', '--config', ('"' + $cfCfg + '"'), '--protocol', $Protocol, 'run', ('"' + $TunnelName + '"') `
    -WorkingDirectory $projectRoot `
    -RedirectStandardOutput (Join-Path $dataDir 'cloudflared.out.log') `
    -RedirectStandardError (Join-Path $dataDir 'cloudflared.err.log') `
    -WindowStyle Hidden `
    -PassThru
  Start-Sleep -Seconds 2
  if ($c.HasExited) { throw 'Local cloudflared failed to start. Check data\cloudflared.err.log' }
  Save-BridgeInstance 'cloudflared' $c $cfCfg
  Write-Host "Local cloudflared started (PID $($c.Id), protocol=$Protocol, tunnel=$TunnelName)"
}
