param(
  [string]$Protocol = "http2",
  [string]$TunnelName = "mcp-cloud-bridge"
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dataDir = Join-Path $projectRoot 'data'
$cfExe = Join-Path $projectRoot 'bin\cloudflared.exe'
$cfCfg = Join-Path $projectRoot 'cloudflared\config.yml'

if (-not (Test-Path $cfExe)) {
  $inPath = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($inPath) {
    $cfExe = $inPath.Source
  } else {
    throw "Missing cloudflared binary. Place cloudflared.exe in bin\ or install it on PATH."
  }
}
if (-not (Test-Path $cfCfg)) {
  throw "Missing $cfCfg. Copy docs\cloudflare-tunnel.example.yml to cloudflared\config.yml first."
}

New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

. (Join-Path $PSScriptRoot 'instance.ps1')
Protect-BridgeDataDirectory
$bridgeEntry = Join-Path $projectRoot 'src\server.mjs'
$nodeExe = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$existingBridge = Get-BridgeInstance 'bridge'
$existingCf = Get-BridgeInstance 'cloudflared'
if ($existingBridge) {
  Write-Host "Local bridge already running (PID $($existingBridge.Id))"
} else {
  $p = Start-Process -FilePath $nodeExe `
    -ArgumentList '--no-warnings=ExperimentalWarning', ('"' + $bridgeEntry + '"') `
    -WorkingDirectory $projectRoot `
    -RedirectStandardOutput (Join-Path $dataDir 'bridge.out.log') `
    -RedirectStandardError (Join-Path $dataDir 'bridge.err.log') `
    -WindowStyle Hidden `
    -PassThru
  Start-Sleep -Milliseconds 800
  if ($p.HasExited) { throw 'Bridge failed to start. Check data\bridge.err.log' }
  Save-BridgeInstance 'bridge' $p $bridgeEntry
  Write-Host "Local bridge started (PID $($p.Id))"
}

if ($existingCf) {
  Write-Host "Local cloudflared already running (PID $($existingCf.Id))"
} else {
  $c = Start-Process -FilePath $cfExe `
    -ArgumentList 'tunnel', '--no-autoupdate', '--loglevel', 'warn', '--config', ('"' + $cfCfg + '"'), '--protocol', $Protocol, 'run', $TunnelName `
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
