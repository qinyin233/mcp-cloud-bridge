$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dataDir = Join-Path $projectRoot 'data'
. (Join-Path $PSScriptRoot 'instance.ps1')

foreach ($name in @('cloudflared', 'bridge')) {
  $instance = Get-BridgeInstance $name
  if (!$instance) {
    Write-Host "$name is not running."
    continue
  }
  # Keep the verified process object instead of opening a second target by PID.
  Stop-Process -InputObject $instance -Force -ErrorAction Stop
  if (!$instance.WaitForExit(5000)) { throw "Timed out stopping $name." }
  foreach ($suffix in @('pid', 'instance.json')) {
    Remove-Item -LiteralPath (Join-Path $dataDir "$name.$suffix") -Force
  }
  Write-Host "Stopped $name (PID $($instance.Id))"
}
