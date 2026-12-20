$ErrorActionPreference = 'SilentlyContinue'
$projectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dataDir = Join-Path $projectRoot 'data'
$cfCfg = Join-Path $projectRoot 'cloudflared\config.yml'
$cfgPath = Join-Path $projectRoot 'config.json'

$localPort = 18765
$remotePort = 18766
if (Test-Path $cfgPath) {
  try {
    $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
    if ($cfg.localPort) { $localPort = [int]$cfg.localPort }
    if ($cfg.remotePort) { $remotePort = [int]$cfg.remotePort }
  } catch {
    # fall back to default ports
  }
}

$stoppedPids = New-Object 'System.Collections.Generic.HashSet[int]'

foreach ($name in @('cloudflared', 'bridge')) {
  $pidFile = Join-Path $dataDir "$name.pid"
  if (Test-Path $pidFile) {
    $pidVal = (Get-Content $pidFile | Select-Object -First 1)
    if ($pidVal -match '^\d+$') {
      $targetId = [int]$pidVal
      $proc = Get-Process -Id $targetId -ErrorAction SilentlyContinue
      if ($proc) {
        Stop-Process -Id $targetId -Force -ErrorAction SilentlyContinue
        [void]$stoppedPids.Add($targetId)
        Write-Host "Stopped $name (PID $targetId)"
      } else {
        Write-Host "Removed stale $name pid file (PID $targetId not running)."
      }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }
}

# Fallback 1: orphan cloudflared running this project's tunnel config
$escapedCfCfg = [regex]::Escape($cfCfg)
$orphanCf = Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue |
  Where-Object {
    $_.CommandLine -and (
      $_.CommandLine -match $escapedCfCfg -or
      $_.CommandLine -match 'mcp-cloud-bridge'
    )
  }
foreach ($p in $orphanCf) {
  $targetId = [int]$p.ProcessId
  if (-not $stoppedPids.Contains($targetId)) {
    Stop-Process -Id $targetId -Force -ErrorAction SilentlyContinue
    [void]$stoppedPids.Add($targetId)
    Write-Host "Stopped orphan cloudflared (PID $targetId)"
  }
}

# Fallback 2: orphan node bridge holding configured localPort/remotePort
$bridgeCandidatePids = New-Object 'System.Collections.Generic.HashSet[int]'
$listeners = Get-NetTCPConnection -LocalPort @($localPort, $remotePort) -State Listen -ErrorAction SilentlyContinue
foreach ($l in $listeners) {
  if ($l.OwningProcess -gt 0) {
    [void]$bridgeCandidatePids.Add([int]$l.OwningProcess)
  }
}

$nodeProcs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue
foreach ($p in $nodeProcs) {
  $targetId = [int]$p.ProcessId
  if ($stoppedPids.Contains($targetId)) { continue }
  $cmd = [string]$p.CommandLine
  $isPortHolder = $bridgeCandidatePids.Contains($targetId)
  $matchesCmd = ($cmd -match 'src[/\\]server\.mjs') -and ($isPortHolder -or ($cmd -match 'mcp-cloud-bridge'))
  if ($matchesCmd) {
    Stop-Process -Id $targetId -Force -ErrorAction SilentlyContinue
    [void]$stoppedPids.Add($targetId)
    Write-Host "Stopped orphan bridge (PID $targetId)"
  }
}

if ($stoppedPids.Count -eq 0) {
  Write-Host 'mcp-cloud-bridge and cloudflared are not running.'
} else {
  for ($i = 0; $i -lt 10; $i++) {
    $stillListening = Get-NetTCPConnection -LocalPort @($localPort, $remotePort) -State Listen -ErrorAction SilentlyContinue
    if (-not $stillListening) { break }
    Start-Sleep -Milliseconds 200
  }
}
