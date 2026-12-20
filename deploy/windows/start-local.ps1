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

$bridgePidFile = Join-Path $dataDir 'bridge.pid'
$bridgeOutLog = Join-Path $dataDir 'bridge.out.log'
$bridgeErrLog = Join-Path $dataDir 'bridge.err.log'
$cfPidFile = Join-Path $dataDir 'cloudflared.pid'
$cfOutLog = Join-Path $dataDir 'cloudflared.out.log'
$cfErrLog = Join-Path $dataDir 'cloudflared.err.log'

function Test-PidRunning($pidFile) {
  if (Test-Path $pidFile) {
    $pidVal = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($pidVal -match '^\d+$') {
      $proc = Get-Process -Id ([int]$pidVal) -ErrorAction SilentlyContinue
      if ($proc) { return [int]$pidVal }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }
  return $null
}

$existingBridge = Test-PidRunning $bridgePidFile
if ($existingBridge) {
  Write-Host "mcp-cloud-bridge already running (PID $existingBridge)"
} else {
  $p = Start-Process -FilePath node `
    -ArgumentList '--no-warnings=ExperimentalWarning', 'src/server.mjs' `
    -WorkingDirectory $projectRoot `
    -RedirectStandardOutput $bridgeOutLog `
    -RedirectStandardError $bridgeErrLog `
    -WindowStyle Hidden `
    -PassThru
  $p.Id | Set-Content $bridgePidFile
  Start-Sleep -Milliseconds 800
  if (Get-Process -Id $p.Id -ErrorAction SilentlyContinue) {
    Write-Host "mcp-cloud-bridge started (PID $($p.Id))"
  } else {
    throw "mcp-cloud-bridge failed to start. Check $bridgeErrLog"
  }
}

$existingCf = Test-PidRunning $cfPidFile
if ($existingCf) {
  Write-Host "Local cloudflared already running (PID $existingCf)"
} else {
  $c = Start-Process -FilePath $cfExe `
    -ArgumentList 'tunnel', '--no-autoupdate', '--loglevel', 'warn', '--config', $cfCfg, '--protocol', $Protocol, 'run', $TunnelName `
    -WorkingDirectory $projectRoot `
    -RedirectStandardOutput $cfOutLog `
    -RedirectStandardError $cfErrLog `
    -WindowStyle Hidden `
    -PassThru
  $c.Id | Set-Content $cfPidFile
  Start-Sleep -Seconds 2
  if (Get-Process -Id $c.Id -ErrorAction SilentlyContinue) {
    Write-Host "Local cloudflared tunnel started (PID $($c.Id), protocol=$Protocol, tunnel=$TunnelName)"
  } else {
    throw "Local cloudflared failed to start. Check $cfErrLog"
  }
}
